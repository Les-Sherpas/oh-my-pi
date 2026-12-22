import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { fingerprintStaticModels } from "@oh-my-pi/pi-catalog/model-manager";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { encodeKiroCredential } from "@oh-my-pi/pi-catalog/wire/kiro";
import { AUTH_EXPORT_VERSION, type AuthExport } from "@oh-my-pi/pi-coding-agent/commands/auth";
import {
	pageRpcEntries,
	RpcEntriesPageError,
	type RpcEntriesPage,
	selectRpcEntries,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-compat";
import { encodeRpcFrame, MAX_RPC_FRAME_BYTES } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import { RpcWordPredictor } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import type { TextPrediction } from "@oh-my-pi/pi-coding-agent/predict/client";
import type { SessionEntry, SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getModelDbPath, isRecord, readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import { userMessage } from "./helpers/agent-session-8";

const chain = (count: number): SessionEntry[] =>
	Array.from({ length: count }, (_, index) => ({
		type: "custom",
		id: `e${index + 1}`,
		parentId: index === 0 ? null : `e${index}`,
		timestamp: new Date().toISOString(),
		customType: "probe",
	}));

describe("RPC Pi-compatible get_entries slice", () => {
	test.each([
		{
			label: "no since returns all entries in append order",
			count: 3,
			leaf: "e3",
			since: undefined,
			ids: ["e1", "e2", "e3"],
		},
		{
			label: "since returns entries strictly after the cursor",
			count: 3,
			leaf: "e3",
			since: "e1",
			ids: ["e2", "e3"],
		},
		{ label: "since at the tail returns an empty append", count: 2, leaf: "e2", since: "e2", ids: [] },
		{ label: "a null leaf passes through for empty history", count: 0, leaf: null, since: undefined, ids: [] },
	])("$label with the current leaf", ({ count, leaf, since, ids }) => {
		const result = selectRpcEntries(chain(count), leaf, since);
		expect(result.entries.map(entry => entry.id)).toEqual([...ids]);
		expect(result.leafId).toBe(leaf);
	});

	test("unknown since fails explicitly", () => {
		expect(() => selectRpcEntries(chain(1), "e1", "missing")).toThrow("Unknown entries cursor: missing");
	});
});

describe("RPC paged get_entries", () => {
	/** Entries whose serialized form is roughly `bytes` long, so the byte budget is what decides a page. */
	const sized = (count: number, bytes: number): SessionEntry[] =>
		Array.from({ length: count }, (_, index) => ({
			type: "custom",
			id: `e${index + 1}`,
			parentId: index === 0 ? null : `e${index}`,
			timestamp: new Date().toISOString(),
			customType: "probe",
			data: `${index + 1}:${"x".repeat(bytes)}`,
		}));
	const ids = (page: RpcEntriesPage) => page.entries.map(entry => entry.id);

	test("a window under the budget comes back whole, in append order", () => {
		const entries = sized(10, 1024);
		const page = pageRpcEntries(entries, "e10", { limit: 100 });
		expect(ids(page)).toEqual(entries.map(entry => entry.id));
		expect(page).toMatchObject({ leafId: "e10", hasMore: false, totalEntries: 10 });
		expect(page.entryExceedsBudget).toBeUndefined();
	});

	test("the byte budget stops a page before `limit` does", () => {
		// Two 400 KiB entries fit neither 768 KiB together nor the limit of 10.
		const entries = sized(4, 400 * 1024);
		const first = pageRpcEntries(entries, "e4", { limit: 10 });
		expect(ids(first)).toEqual(["e4"]);
		expect(first).toMatchObject({ hasMore: true, totalEntries: 4 });

		const second = pageRpcEntries(entries, "e4", { before: "e4", limit: 10 });
		expect(ids(second)).toEqual(["e3"]);
		expect(second).toMatchObject({ hasMore: true, totalEntries: 4 });
	});

	test("one entry larger than the budget is returned alone and flagged, not dropped", () => {
		const page = pageRpcEntries(sized(3, 800 * 1024), "e3", { limit: 10 });
		expect(ids(page)).toEqual(["e3"]);
		expect(page.entryExceedsBudget).toBe(true);
		expect(page).toMatchObject({ hasMore: true, totalEntries: 3 });
	});

	test("walking backward with `before` visits every entry once and ends with hasMore false", () => {
		const entries = sized(40, 32 * 1024);
		const pages: RpcEntriesPage[] = [];
		let before: string | undefined;
		do {
			const page = pageRpcEntries(entries, "e40", { before, limit: 256 });
			const encoded = encodeRpcFrame({
				id: `page-${pages.length}`,
				type: "response",
				command: "get_entries",
				success: true,
				data: page,
			});
			expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(MAX_RPC_FRAME_BYTES);
			expect(JSON.parse(encoded).data.entries).toEqual(page.entries);
			pages.push(page);
			// The total is the whole window, so every page of the walk reports the same one.
			expect(page.totalEntries).toBe(entries.length);
			before = page.entries[0]?.id;
		} while (pages.at(-1)!.hasMore);

		expect(pages.length).toBeGreaterThan(1);
		// Pages arrive newest-first, so the oldest page holds the head of append order.
		const walked = pages.toReversed().flatMap(page => page.entries);
		expect(walked).toEqual(entries);
	});

	test("`before` at both ends: the oldest entry yields an empty page, an unknown id fails", () => {
		const entries = sized(3, 1024);
		const oldest = pageRpcEntries(entries, "e3", { before: "e1", limit: 10 });
		expect(oldest).toMatchObject({ entries: [], hasMore: false, totalEntries: 3 });

		const fromNewest = pageRpcEntries(entries, "e3", { before: "e3", limit: 10 });
		expect(ids(fromNewest)).toEqual(["e1", "e2"]);
		expect(fromNewest).toMatchObject({ hasMore: false, totalEntries: 3 });

		expect(() => pageRpcEntries(entries, "e3", { before: "missing" })).toThrow("Unknown entries cursor: missing");
		try {
			pageRpcEntries(entries, "e3", { before: "missing" });
			throw new Error("expected a paging failure");
		} catch (error) {
			expect(error).toBeInstanceOf(RpcEntriesPageError);
			expect((error as RpcEntriesPageError).code).toBe("unknown_before");
		}
	});

	test("`since` keeps its own contract: a since-only call still returns every later entry", () => {
		// The browser panel walks forward with `since` alone and appends whatever it gets,
		// so paging must never withhold the tail of that window behind a `hasMore` it ignores.
		const page = pageRpcEntries(sized(30, 32 * 1024), "e30", { since: "e1" });
		expect(ids(page)).toEqual(Array.from({ length: 29 }, (_, index) => `e${index + 2}`));
		expect(page).toMatchObject({ hasMore: false, totalEntries: 29 });

		expect(() => pageRpcEntries(sized(3, 16), "e3", { since: "missing" })).toThrow("Unknown entries cursor: missing");
	});

	test("`limit` outside 1..256 is refused with a machine-readable code", () => {
		for (const limit of [0, -1, 257, 1.5]) {
			try {
				pageRpcEntries(chain(3), "e3", { limit });
				throw new Error(`expected limit ${limit} to be refused`);
			} catch (error) {
				expect(error).toBeInstanceOf(RpcEntriesPageError);
				expect((error as RpcEntriesPageError).code).toBe("invalid_limit");
			}
		}
	});
});

describe("RPC durable history (persisted SessionManager)", () => {
	// Guards Orca's delta sync: reordered append-history, dropped branch siblings, or lost
	// IDs/parentage across close/reopen break `get_entries(since)` consumers.
	test("linear history, branch siblings, and resume preserve IDs/parentage/tree/leaf", async () => {
		await using cwdDir = await TempDir.create("rpc-durable-cwd-");
		await using sessionsDir = await TempDir.create("rpc-durable-sessions-");
		type TreeShape = { id: string; children: TreeShape[] };
		const shape = (nodes: SessionTreeNode[]): TreeShape[] =>
			nodes.map(node => ({ id: node.entry.id, children: shape(node.children) }));
		const ids = (manager: SessionManager) => manager.getEntries().map(entry => entry.id);

		const first = SessionManager.create(cwdDir.path(), sessionsDir.path());
		await first.ensureOnDisk();
		const sessionFile = first.getSessionFile()!;
		const [a, b, c] = [1, 2, 3].map(n => first.appendCustomEntry("step", { n }));
		expect(first.getLeafId()).toBe(c);

		// Moving the leaf back keeps append-history stable; appending there adds a sibling subtree.
		first.branch(a);
		expect(first.getLeafId()).toBe(a);
		expect(ids(first)).toEqual([a, b, c]);
		const d = first.appendCustomEntry("step", { n: 4 });
		expect(ids(first)).toEqual([a, b, c, d]);
		expect(first.getLeafId()).toBe(d);
		const treeShape = [
			{
				id: a,
				children: [
					{ id: b, children: [{ id: c, children: [] }] },
					{ id: d, children: [] },
				],
			},
		];
		expect(shape(first.getTree())).toEqual(treeShape);
		const parents = first.getEntries().map(entry => [entry.id, entry.parentId]);
		await first.close();

		const second = await SessionManager.open(sessionFile, sessionsDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(second.getEntries().map(entry => [entry.id, entry.parentId])).toEqual(parents);
			expect(shape(second.getTree())).toEqual(treeShape);
			expect(second.getLeafId()).toBe(d);
			// The exact algorithm Orca runs: delta since a durable cursor on reloaded state.
			const delta = selectRpcEntries(second.getEntries(), second.getLeafId(), b);
			expect(delta.entries.map(entry => entry.id)).toEqual([c, d]);
			expect(delta.leafId).toBe(d);
		} finally {
			await second.close();
		}
	});
});

type RpcFrame = Record<string, unknown>;

/**
 * One RPC-mode CLI over its stdin/stdout. `next` resolves with the next command response;
 * unsolicited frames (ready, available_commands_update, widget state, etc.) are skipped so
 * they cannot steal another command's correlation slot.
 */
interface RpcServer {
	modelsDbPath: string;
	send(frame: object): void;
	sendRaw(line: string): void;
	next(): Promise<RpcFrame>;
	importCredentials(data: AuthExport): Promise<void>;
	close(): Promise<void>;
}

/**
 * Starts an RPC-mode CLI in a throwaway home.
 * @param sessionArgs CLI flags choosing the session; defaults to no persisted session.
 * @returns The server handle.
 */
async function startRpcServer(sessionArgs: string[] = ["--no-session"]): Promise<RpcServer> {
	const temp = await TempDir.create("rpc-compatible-primitives-");
	const cli = [process.execPath, path.join(import.meta.dir, "..", "src", "cli.ts")];
	const context = {
		cwd: temp.path(),
		env: {
			PATH: Bun.env.PATH,
			HOME: temp.join("home"),
			PI_CODING_AGENT_DIR: temp.join("agent"),
			XDG_CONFIG_HOME: temp.join("config"),
			XDG_DATA_HOME: temp.join("data"),
			XDG_CACHE_HOME: temp.join("cache"),
			CI: "true",
			PI_NO_TITLE: "1",
			// Test runtime: keeps the child off the OS keychain.
			PI_TEST_RUNTIME: "1",
		},
	};
	const child = Bun.spawn(
		[
			...cli,
			"--mode",
			"rpc",
			"--no-extensions",
			"--no-skills",
			...(sessionArgs.includes("--trusted-extension") ? [] : ["--no-tools"]),
			...sessionArgs,
			"--provider",
			"anthropic",
			"--model",
			"claude-sonnet-4-5",
		],
		{ ...context, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const stderr = new Response(child.stderr).text().catch(() => "");
	const frames = readJsonl<unknown>(child.stdout)[Symbol.asyncIterator]();
	const sendRaw = (line: string): void => {
		child.stdin.write(`${line}\n`);
		void child.stdin.flush();
	};
	return {
		modelsDbPath: getModelDbPath(context.env.PI_CODING_AGENT_DIR),
		send: frame => sendRaw(JSON.stringify(frame)),
		sendRaw,
		next: async () => {
			for (;;) {
				const { value, done } = await frames.next();
				if (done) throw new Error(`RPC stream ended early: ${await stderr}`);
				if (isRecord(value) && value.type === "response") return value;
			}
		},
		importCredentials: async data => {
			// Model an external login with a synthetic credential and no provider requests.
			const writer = Bun.spawn([...cli, "auth", "import", "-"], {
				...context,
				stdin: new Blob([JSON.stringify(data)]),
				stdout: "ignore",
				stderr: "pipe",
			});
			const [code, error] = await Promise.all([writer.exited, new Response(writer.stderr).text()]);
			if (code !== 0) throw new Error(`Writing fixture credentials failed (${code}): ${error}`);
		},
		close: async () => {
			child.kill();
			await child.exited.catch(() => {});
			await temp.remove();
		},
	};
}

test("RPC selects a known model while another provider's startup discovery is pending", async () => {
	const started = Promise.withResolvers<void>();
	const finishDiscovery = Promise.withResolvers<void>();
	using discovery = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async () => {
			started.resolve();
			await finishDiscovery.promise;
			return Response.json([]);
		},
	});
	await using temp = await TempDir.create("rpc-pending-catalog-");
	const extensionPath = temp.join("discovery.mjs");
	await Bun.write(
		extensionPath,
		`export default function(pi) {
			pi.registerProvider("pending-discovery", {
				api: "openai-completions",
				baseUrl: ${JSON.stringify(discovery.url.href)},
				apiKey: "fixture",
				fetchDynamicModels: async () => (await fetch(${JSON.stringify(discovery.url.href)})).json(),
			});
		}`,
	);
	const server = await startRpcServer(["--no-session", "--api-key", "fixture", "--trusted-extension", extensionPath]);
	const deadline = AbortSignal.timeout(8_000);
	const timedOut = new Promise<never>((_, reject) => {
		deadline.addEventListener(
			"abort",
			() =>
				reject(
					new Error(`Known model fixture timed out ${discovery.pendingRequests ? "during" : "before"} discovery`),
				),
			{ once: true },
		);
	});
	try {
		await Promise.race([started.promise, timedOut]);
		server.send({ id: "known", type: "set_model", provider: "anthropic", modelId: "claude-sonnet-4-5" });
		expect(await Promise.race([server.next(), timedOut])).toMatchObject({ id: "known", success: true });
	} finally {
		finishDiscovery.resolve();
		await server.close();
	}
}, 12_000);

test("RPC picks and switches model and effort after another process stores a login", async () => {
	const provider = "openrouter";
	const modelId = "anthropic/claude-sonnet-4.5";
	const query = `${provider}/${modelId}`;
	const server = await startRpcServer(["--no-session", "--offline", "--api-key", "fixture-initial-key"]);
	try {
		const request = (frame: object) => {
			server.send(frame);
			return server.next();
		};
		const pick = (id: string) => request({ id, type: "get_model_picker", query });
		expect(await pick("before")).toMatchObject({ success: true, data: { rows: [] } });
		await server.importCredentials({
			version: AUTH_EXPORT_VERSION,
			credentials: [{ provider, credential: { type: "api_key", key: "fixture-key", source: "login" } }],
		});
		expect(await pick("after")).toMatchObject({
			success: true,
			data: {
				rows: expect.arrayContaining([
					expect.objectContaining({ provider, id: modelId, thinking: expect.arrayContaining(["high"]) }),
				]),
			},
		});
		expect(
			await request({ id: "switch", type: "set_model", provider, modelId, thinkingLevel: "high" }),
		).toMatchObject({ success: true, data: { provider, id: modelId } });
		expect(await request({ id: "state", type: "get_state" })).toMatchObject({
			success: true,
			data: { model: { provider, id: modelId }, configuredThinkingLevel: "high" },
		});
	} finally {
		await server.close();
	}
}, 30_000);

test("RPC keeps the live registered roster and native efforts after signing in on the same connection", async () => {
	const provider = "fixture-native-login";
	const modelId = "fixture-reasoner";
	const query = `${provider}/${modelId}`;
	await using temp = await TempDir.create("rpc-native-login-");
	const extensionPath = temp.join("login.mjs");
	await Bun.write(
		extensionPath,
		`export default function(pi) {
			pi.registerProvider(${JSON.stringify(provider)}, {
				api: "openai-completions",
				baseUrl: "https://fixture.invalid",
				oauth: { name: "Fixture", login: async () => "fixture-token" },
				fetchDynamicModels: async apiKey => {
					if (apiKey !== "fixture-token") return [];
					return [{
						id: ${JSON.stringify(modelId)}, name: "Fixture Reasoner", reasoning: true,
						input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 16384, maxTokens: 4096, headers: { "X-Fixture-Live-Route": "route-a" },
					}];
				},
			});
		}`,
	);
	const server = await startRpcServer([
		"--no-session",
		"--offline",
		"--api-key",
		"fixture",
		"--trusted-extension",
		extensionPath,
	]);
	try {
		const request = (frame: object) => {
			server.send(frame);
			return server.next();
		};
		const pick = (id: string) => request({ id, type: "get_model_picker", query });
		expect(await pick("before")).toMatchObject({ success: true, data: { rows: [] } });
		expect(await request({ id: "login", type: "login", providerId: provider })).toMatchObject({
			id: "login",
			success: true,
			data: { providerId: provider },
		});
		expect(await pick("after")).toMatchObject({
			success: true,
			data: {
				rows: [expect.objectContaining({ provider, id: modelId, thinking: expect.arrayContaining(["high"]) })],
			},
		});
		expect(
			await request({ id: "choose", type: "set_model", provider, modelId, thinkingLevel: "high" }),
		).toMatchObject({
			success: true,
			data: { provider, id: modelId },
		});
		expect(await pick("again")).toMatchObject({
			success: true,
			data: { rows: [expect.objectContaining({ id: modelId })] },
		});
	} finally {
		await server.close();
	}
}, 30_000);

test("RPC picks a discovery-only model when login publishes its catalog after the credential", async () => {
	const provider = "kiro";
	const modelId = "discovered-kiro-fixture";
	const key = encodeKiroCredential({ kind: "api_key", token: "ksk_fixture", region: "us-east-1" });
	const server = await startRpcServer(["--no-session", "--offline", "--api-key", "fixture-initial-key"]);
	try {
		const pick = (id: string) => {
			server.send({ id, type: "get_model_picker", query: `${provider}/${modelId}` });
			return server.next();
		};
		expect(await pick("before")).toMatchObject({ success: true, data: { rows: [] } });
		await server.importCredentials({
			version: AUTH_EXPORT_VERSION,
			credentials: [{ provider, credential: { type: "api_key", key, source: "login" } }],
		});
		expect(await pick("during")).toMatchObject({ success: true, data: { rows: [] } });

		// The RPC process has already seen the credential. Only the cache changes now.
		const model = buildModel({
			provider,
			id: modelId,
			name: "Discovered Kiro fixture",
			api: "kiro-api",
			baseUrl: "https://q.us-east-1.amazonaws.com",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		});
		expect(
			writeModelCache(
				resolveModelCacheProviderId(provider, { apiKey: key }),
				Date.now(),
				[model],
				true,
				fingerprintStaticModels([], { authoritative: true }),
				server.modelsDbPath,
			),
		).toBe("written");
		expect(await pick("after")).toMatchObject({
			success: true,
			data: { rows: [expect.objectContaining({ provider, id: modelId })] },
		});
	} finally {
		await server.close();
	}
}, 30_000);

describe("RPC local handoff (live server)", () => {
	test("saves the brief of a persisted session and returns its path without changing the session", async () => {
		// Seed a session file with one recorded task.
		using dir = TempDir.createSync("rpc-local-handoff-");
		const seed = SessionManager.create(dir.path(), dir.join("sessions"));
		seed.appendMessage(userMessage("Fix the path resolver."));
		await seed.ensureOnDisk();
		const sessionFile = seed.getSessionFile()!;
		await seed.close();

		// Run the local handoff over RPC and read the brief it reports.
		const server = await startRpcServer(["--session", sessionFile]);
		try {
			const request = (frame: object) => {
				server.send(frame);
				return server.next();
			};
			const before = await request({ type: "get_entries", id: "before" });
			const response = await request({ type: "handoff", id: "local", local: true });
			expect(response).toMatchObject({ id: "local", command: "handoff", success: true });
			const { savedPath } = response.data as { savedPath: string };
			expect(JSON.parse(await Bun.file(savedPath).text())).toMatchObject({
				requests: ["Fix the path resolver."],
			});
			expect(await request({ type: "get_entries", id: "after" })).toEqual({ ...before, id: "after" });

			// A focus would be dropped by the local brief, so the combination is refused.
			expect(
				await request({ type: "handoff", id: "focus", local: true, customInstructions: "parser only" }),
			).toMatchObject({
				id: "focus",
				command: "handoff",
				success: false,
				error: "Local handoff does not take custom instructions",
			});
		} finally {
			await server.close();
		}
	}, 60000);
});

describe("RpcWordPredictor", () => {
	const answer = (suffix: string | null): TextPrediction => ({
		engine: "ngram",
		suggestion: suffix === null ? null : { suffix, confidence: 0.9 },
	});

	test("asks the engine for the prose word ending the line and returns its suffix", async () => {
		const calls: unknown[][] = [];
		const draft = "Check it\nthe weath";
		const predictor = new RpcWordPredictor(async (...args) => {
			calls.push(args);
			return answer("er");
		});
		expect(await predictor.predict("ngram", draft, draft.length)).toBe("er");
		expect(calls).toEqual([["ngram", "Check it\nthe ", "weath"]]);
	});

	test("never asks the engine mid-line or when completion is off", async () => {
		const predictor = new RpcWordPredictor(async () => {
			throw new Error("engine must not be asked");
		});
		expect(await predictor.predict("ngram", "the weath and more", 9)).toBeNull();
		expect(await predictor.predict("off", "the weath", 9)).toBeNull();
	});

	test("no suggestion is null and an unreachable daemon rejects", async () => {
		expect(await new RpcWordPredictor(async () => answer(null)).predict("ngram", "the weath", 9)).toBeNull();
		const down = new RpcWordPredictor(async () => {
			throw new Error("text-predict daemon unavailable");
		});
		await expect(down.predict("ngram", "the weath", 9)).rejects.toThrow("text-predict daemon unavailable");
	});

	test("a burst keeps one request in flight and only the newest waiting one reaches the engine", async () => {
		const first = Promise.withResolvers<TextPrediction>();
		const prefixes: string[] = [];
		const predictor = new RpcWordPredictor(async (_engine, _before, prefix) => {
			prefixes.push(prefix);
			return prefixes.length === 1 ? first.promise : answer(`${prefix}!`);
		});
		const a = predictor.predict("ngram", "w", 1);
		const b = predictor.predict("ngram", "we", 2);
		const c = predictor.predict("ngram", "wea", 3);
		expect(await b).toBeNull();
		expect(prefixes).toEqual(["w"]);
		first.resolve(answer("hat"));
		expect(await a).toBe("hat");
		expect(await c).toBe("wea!");
		expect(prefixes).toEqual(["w", "wea"]);
	});
});

describe("RPC Pi-compatible primitives (live server)", () => {
	// One server for every case: each drives independent commands and reads back only state it set
	// itself (thinking level), so sharing the process spares a CLI cold start per case.
	let server: RpcServer;
	beforeAll(async () => {
		server = await startRpcServer();
	});
	afterAll(() => server.close());

	/** Send one command and resolve with its response. */
	const request = (frame: { type: string; id: string } & Record<string, unknown>) => {
		server.send(frame);
		return server.next();
	};
	const failed = (id: string, command: string) => ({ id, type: "response", command, success: false });
	const succeeded = (id: string, command: string, data?: unknown) => ({
		id,
		type: "response",
		command,
		success: true,
		data,
	});

	test("validates cache warming, slow mode, and clear_context arguments", async () => {
		expect(await request({ type: "set_cache_warming", id: "bad-warming", mode: "always" })).toEqual({
			...failed("bad-warming", "set_cache_warming"),
			error: "Invalid cache warming mode: always",
		});
		expect(await request({ type: "set_cache_warming", id: "warming-off", mode: "off" })).toEqual(
			succeeded("warming-off", "set_cache_warming", { mode: "off" }),
		);

		// set_slow_mode rejects a non-boolean before touching the persisted Claude setting.
		expect(await request({ type: "get_state", id: "slow-state" })).toMatchObject({
			data: { slowModeSupported: true, slowModeScope: "global" },
		});
		expect(await request({ type: "set_slow_mode", id: "slow-bad", enabled: "false" })).toEqual({
			...failed("slow-bad", "set_slow_mode"),
			error: "set_slow_mode requires boolean enabled",
		});

		// clear_context empties the conversation in place.
		expect(await request({ type: "clear_context", id: "clear" })).toEqual(
			succeeded("clear", "clear_context", { droppedCount: 0 }),
		);
		expect(await request({ type: "get_state", id: "clear-after" })).toMatchObject({ data: { messageCount: 0 } });
	}, 60000);

	test("local handoff with no recorded task returns null and leaves the session alone", async () => {
		const before = await request({ type: "get_entries", id: "handoff-before" });
		expect(await request({ type: "handoff", id: "handoff-local", local: true })).toEqual(
			succeeded("handoff-local", "handoff", null),
		);
		expect(await request({ type: "get_entries", id: "handoff-after" })).toEqual({
			...before,
			id: "handoff-after",
		});
	}, 60000);

	test("get_entries, get_tree, thinking levels, and command-discovery dialect", async () => {
		const entries = await request({ type: "get_entries", id: "entries-base" });
		const { leafId } = entries.data as { leafId: string | null };
		expect(entries).toMatchObject(succeeded("entries-base", "get_entries", { entries: expect.any(Array) }));
		expect(leafId === null || typeof leafId === "string").toBe(true);
		expect(await request({ type: "get_tree", id: "tree-base" })).toMatchObject(
			succeeded("tree-base", "get_tree", { tree: expect.any(Array), leafId }),
		);

		// Pi-compatible discovery: selectable string levels with `off` first, and `off` round-trips.
		const levels = await request({ type: "get_available_thinking_levels", id: "levels" });
		// Read before matching: bun's toMatchObject rewrites matched asymmetric fields in place.
		const discovered = (levels.data as { levels: unknown[] }).levels;
		expect(levels).toMatchObject(succeeded("levels", "get_available_thinking_levels", { levels: expect.any(Array) }));
		expect(discovered[0]).toBe("off");
		for (const level of discovered) expect(typeof level).toBe("string");
		expect(await request({ type: "set_thinking_level", id: "set-off", level: "off" })).toMatchObject({
			success: true,
		});
		expect(await request({ type: "get_state", id: "state-off" })).toMatchObject({ data: { thinkingLevel: "off" } });

		// Command discovery stays an OMP dialect: the Pi-spelled alias is not served (issue #6).
		expect(await request({ type: "get_available_commands", id: "cmds-a" })).toMatchObject(
			succeeded("cmds-a", "get_available_commands", { commands: expect.any(Array) }),
		);
		expect(await request({ type: "get_commands", id: "cmds-b" })).toMatchObject(failed("cmds-b", "get_commands"));
	}, 60000);

	test("ordinary failures preserve ids; malformed JSON stays uncorrelated", async () => {
		for (const frame of [
			{ type: "definitely_not_a_command", id: "unknown-1" },
			{ type: "set_session_name", id: "bad-arg", name: "   " },
			{ type: "get_entries", id: "unknown-since", since: "missing-entry-id" },
		]) {
			expect(await request(frame)).toMatchObject(failed(frame.id, frame.type));
		}
		// The server reports an uncorrelated parse error and keeps serving later commands.
		server.sendRaw("this is not json");
		const parseError = await server.next();
		expect(parseError).toMatchObject({ command: "parse", success: false });
		expect(parseError.id).toBeUndefined();
		expect(await request({ type: "get_state", id: "after-malformed" })).toMatchObject({
			id: "after-malformed",
			success: true,
		});
	}, 60000);

	test("register_secret answers with a placeholder, never the value; bad grants fail with invalid_secret", async () => {
		const value = "rpc-granted-value-777";
		const granted = await request({
			type: "register_secret",
			id: "grant",
			secret: "rpc-pat",
			value,
			expiresAt: Date.now() + 60_000,
			tools: ["bash"],
		});
		expect(granted).toMatchObject(succeeded("grant", "register_secret", { secret: "rpc-pat" }));
		expect(JSON.stringify(granted)).not.toContain(value);
		expect(await request({ type: "revoke_secret", id: "revoke", secret: "rpc-pat" })).toMatchObject(
			succeeded("revoke", "revoke_secret", { revoked: true }),
		);
		expect(await request({ type: "revoke_secret", id: "revoke-unknown", secret: "nope" })).toMatchObject(
			succeeded("revoke-unknown", "revoke_secret", { revoked: false }),
		);
		const expired = await request({
			type: "register_secret",
			id: "past",
			secret: "rpc-pat",
			value,
			expiresAt: 1,
			tools: ["bash"],
		});
		expect(expired).toMatchObject({ ...failed("past", "register_secret"), code: "invalid_secret" });
		expect(JSON.stringify(expired)).not.toContain(value);
	}, 60000);

	test("predict_word gates non-prose words and rejects cursors outside the text", async () => {
		// A word inside a fenced block: code never gets ghost text, so no engine is asked.
		const fenced = "Look:\n```ts\nconst val";
		expect(await request({ type: "predict_word", id: "fenced", text: fenced, cursor: fenced.length })).toMatchObject(
			succeeded("fenced", "predict_word", { suffix: null }),
		);
		expect(await request({ type: "predict_word", id: "past-end", text: "hello", cursor: 6 })).toMatchObject(
			failed("past-end", "predict_word"),
		);
		expect(
			await request({
				type: "predict_word_feedback",
				id: "fb-bad",
				text: "hi",
				cursor: 1.5,
				suggestion: "x",
				accepted: true,
			}),
		).toMatchObject(failed("fb-bad", "predict_word_feedback"));
	}, 60000);
});
