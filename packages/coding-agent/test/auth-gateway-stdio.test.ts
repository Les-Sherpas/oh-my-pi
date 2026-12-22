import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type ModelKind, modelKind } from "@oh-my-pi/pi-catalog/types";
import { selectorCandidates, stdioModelResolver } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-stdio";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { sse, textEvents, toolEvents } from "../../ai/test/fixtures/openai-responses-server";
import { createCodexTestToken } from "../../ai/test/helpers/tai5";
import { readSse } from "../../ai/test/helpers/tai7";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

const fast = getBundledModel("google", "gemini-3.5-flash")!;
const mini = getBundledModel("openai", "gpt-4o-mini")!;
const vertex = getBundledModel("google-vertex", "gemini-3.5-flash")!;
const models = [fast, mini, vertex];
const registry = { getAll: () => models, getAvailable: () => models };
const key = (model: typeof fast) => `${model.provider}/${model.id}`;

describe("auth-gateway stdio model selectors", () => {
	function candidates(selector: string, config: Parameters<typeof Settings.isolated>[0] = {}, primary?: typeof fast) {
		const settings = Settings.isolated(config);
		if (primary) settings.setModelRole("smol", key(primary));
		return selectorCandidates(selector, settings, registry);
	}

	const inherited = { default: [key(vertex)] };
	const roleChain = { smol: [key(vertex), key(fast)] };

	it("uses the first resolvable selector, with role defaults only supplying the primary", () => {
		expect(candidates("@commit")).toEqual([]);
		expect(candidates("@smol")).toEqual([fast]);
		expect(candidates("@smol", {}, vertex)).toEqual([vertex]);
		expect(candidates("@commit,@smol", { "retry.fallbackChains": roleChain }, fast)).toEqual([fast, vertex]);
		expect(candidates("@smol", { "retry.fallbackChains": roleChain })).toEqual([fast, vertex]);
	});

	it("inherits default chains only when the role has no explicit chain", () => {
		expect(candidates("@smol", { "retry.fallbackChains": inherited })).toEqual([fast, vertex]);
		expect(candidates("@smol", { "retry.fallbackChains": { ...inherited, smol: [] } })).toEqual([fast]);
		expect(candidates("@smol", { "retry.modelFallback": false, "retry.fallbackChains": inherited })).toEqual([fast]);
	});

	it("prefers a model-keyed chain to the role chain for configured or default primaries", () => {
		const config = { "retry.fallbackChains": { smol: [key(mini)], [key(fast)]: [key(vertex)] } };
		expect(candidates("@smol", config, fast)).toEqual([fast, vertex]);
		expect(candidates("@smol", config)).toEqual([fast, vertex]);
	});

	it("expands role fallbacks transitively without retrying models in a cycle", () => {
		expect(
			candidates("@smol", {
				"retry.fallbackChains": {
					smol: [key(vertex)],
					[key(vertex)]: [key(mini), key(fast)],
					[key(mini)]: [key(vertex)],
				},
			}),
		).toEqual([fast, vertex, mini]);
	});

	it("follows a concrete model's own chain and stops at the first resolvable entry", () => {
		expect(candidates(key(fast))).toEqual([fast]);
		expect(
			candidates(`${key(mini)},${key(fast)}`, { "retry.fallbackChains": { [key(mini)]: [key(vertex)] } }),
		).toEqual([mini, vertex]);
	});

	describe("on a judge route", () => {
		const jev = getBundledModel("typesafe", "jev-1.14.0")!;
		const catalog = [...models, jev];
		const byKind = (kind: ModelKind | "all" = "chat") =>
			kind === "all" ? catalog : catalog.filter(model => modelKind(model) === kind);
		const kinded = { getAll: byKind, getAvailable: byKind };

		it("resolves a judge model id and the judge role to the judge runner", () => {
			const settings = Settings.isolated({});
			expect(selectorCandidates(key(jev), settings, kinded, "judge")).toEqual([jev]);
			expect(selectorCandidates("@judge", settings, kinded, "judge")).toEqual([jev]);
		});

		it("keeps judge models out of chat routes", () => {
			expect(selectorCandidates(key(jev), Settings.isolated({}), kinded)).toEqual([]);
		});
	});
});

describe("auth-gateway stdio model resolver", () => {
	// A video job id is stateless: a fresh process must poll it without having submitted it.
	it("resolves an unrouted id only to the available video model it names", () => {
		const video = getBundledModel("openrouter", "alibaba/wan-2.6")!;
		const catalog = [fast, video];
		const resolve = stdioModelResolver(new Map(), {
			getAvailable: (kind: ModelKind | "all" = "chat") => catalog.filter(model => modelKind(model) === kind),
		});
		expect(resolve(key(video))).toBe(video);
		expect(resolve(key(fast))).toBeUndefined();
	});
});

describe.skipIf(process.platform === "win32")("auth-gateway stdio process", () => {
	it.each(["json", "sse"])(
		"replays same-model Codex %s output across exact Responses stdio invocations",
		async format => {
			using dir = TempDir.createSync("omp-gw-codex-replay-");
			const token = createCodexTestToken();
			const reasoning = {
				type: "reasoning",
				id: "rs_opaque",
				summary: [],
				encrypted_content: "opaque-fixture+/=",
			};
			const call = {
				type: "function_call",
				id: "fc_lookup",
				call_id: "call_lookup",
				name: "lookup",
				arguments: "{}",
				status: "completed",
			};
			const seen: { token: string | null; body: Record<string, unknown> }[] = [];
			using server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				async fetch(req) {
					if (req.method === "GET") return Response.json({ data: [] });
					const body = await req.json();
					if (!isRecord(body)) return new Response(null, { status: 400 });
					seen.push({ token: req.headers.get("authorization"), body });
					return sse(
						seen.length === 1
							? [
									{
										type: "response.output_item.added",
										output_index: 0,
										item: { ...reasoning, encrypted_content: undefined },
									},
									{ type: "response.output_item.done", output_index: 0, item: reasoning },
									{
										type: "response.output_item.added",
										output_index: 1,
										item: { ...call, arguments: "", status: "in_progress" },
									},
									{ type: "response.output_item.done", output_index: 1, item: call },
									{ type: "response.completed", response: { id: "resp_lookup", status: "completed" } },
								]
							: textEvents("Done", "resp_done"),
					);
				},
			});
			await Bun.write(
				dir.join("models.yml"),
				JSON.stringify({
					providers: {
						replay: {
							api: "openai-codex-responses",
							baseUrl: `${server.url.href}v1`,
							apiKey: token,
							models: ["primary", "other"].map(id => ({
								id,
								name: id,
								reasoning: true,
								input: ["text"],
								contextWindow: 128_000,
								maxTokens: 8192,
								thinking: { mode: "effort", efforts: ["low", "high"] },
							})),
						},
					},
				}),
			);
			const tools = [{ type: "function", name: call.name, parameters: { type: "object", properties: {} } }];
			const invoke = async (selector: string, input: unknown[], stream = false) => {
				const proc = Bun.spawn([process.execPath, cliEntry, "auth-gateway", "stdio", "--exact-model"], {
					cwd: dir.path(),
					env: {
						PATH: process.env.PATH,
						HOME: dir.path(),
						PI_CODING_AGENT_DIR: dir.path(),
						OMP_DAEMON_DIR: dir.join("daemon"),
					},
					stdin: new Blob([
						`${JSON.stringify({
							id: 1,
							path: "/v1/responses",
							body: { model: selector, input, tools, reasoning: { effort: "low" }, stream },
						})}\n`,
					]),
					stdout: "pipe",
					stderr: "pipe",
				});
				const [stdout, stderr, status] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				expect(status, stderr).toBe(0);
				const [, reply] = Bun.JSONL.parse(stdout.trim()) as [
					unknown,
					{ status: number; body: string | { output: Record<string, unknown>[] } },
				];
				expect(reply.status, JSON.stringify(reply.body)).toBe(200);
				if (typeof reply.body !== "string") return reply.body.output;
				const frames = await readSse(new Response(reply.body).body!);
				const terminal = frames.find(frame => frame.event === "response.completed");
				const completed = terminal?.data.response as { output: Record<string, unknown>[] } | undefined;
				expect(completed?.output).toEqual([reasoning, call]);
				return frames.filter(frame => frame.event === "response.output_item.done").map(frame => frame.data.item);
			};
			const user = { role: "user", content: "Look up the fixture" };
			const output = await invoke("replay/primary:high", [user], format === "sse");
			expect(output).toMatchObject([
				{ type: "reasoning", id: reasoning.id, encrypted_content: reasoning.encrypted_content },
				{ type: "function_call", call_id: call.call_id, name: call.name },
			]);
			const result = { type: "function_call_output", call_id: call.call_id, output: "lookup result" };
			const history = [user, ...output, result];
			await invoke("replay/primary:high", history);
			expect(seen[1]).toMatchObject({
				token: `Bearer ${token}`,
				body: {
					model: "primary",
					reasoning: { effort: "high" },
					input: [
						expect.objectContaining({ role: "user" }),
						// Codex's store:false request transformer intentionally strips stored item IDs.
						{ type: "reasoning", summary: [], encrypted_content: reasoning.encrypted_content },
						{
							type: "function_call",
							call_id: call.call_id,
							name: call.name,
							arguments: call.arguments,
							status: call.status,
						},
						result,
					],
				},
			});

			expect(output).toEqual([reasoning, call]);
			if (format === "sse") return;

			const normalized = [
				expect.objectContaining({ role: "user" }),
				{ type: "function_call", call_id: call.call_id, name: call.name, arguments: "{}" },
				result,
			];
			await invoke("replay/other", history);
			expect(seen[2]?.body).toMatchObject({ model: "other", reasoning: { effort: "low" } });
			expect(seen[2]?.body.input).toEqual(normalized);

			await invoke("replay/primary:high", [
				user,
				{ ...reasoning, encrypted_content: "not-an-issued-item" },
				call,
				result,
			]);
			expect(seen[3]?.body.input).toEqual(normalized);
		},
		15_000,
	);

	it("uses the chosen credential and strict tool without executing tools or falling back", async () => {
		using dir = TempDir.createSync("omp-gw-exact-");
		const seen: { token: string | null; body: Record<string, unknown> }[] = [];
		const args = '{"summary":"Synthetic ticket updated"}';
		using server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req) {
				if (req.method === "GET") return Response.json({ data: [] });
				const body = await req.json();
				if (!isRecord(body)) return new Response(null, { status: 400 });
				const native = new URL(req.url).pathname === "/v1/responses";
				if (native || Array.isArray(body.tools)) seen.push({ token: req.headers.get("authorization"), body });
				if (native) {
					if ("tool_choice" in body) return new Response("Unsupported tool_choice", { status: 400 });
					return sse(
						Array.isArray(body.tools) && body.tools.length > 0
							? toolEvents("ticket_state", args, "resp_tool", "call_1")
							: textEvents("No tools offered", "resp_text"),
					);
				}
				if (body.model === "unavailable") {
					return Response.json({ error: { message: "Synthetic provider unavailable" } }, { status: 403 });
				}
				const calls = [
					{ index: 0, id: "call_1", type: "function", function: { name: "ticket_state", arguments: args } },
				];
				const chunk = (delta: object, finish_reason: string | null) =>
					`data: ${JSON.stringify({ id: "synthetic", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
				return new Response(
					`${chunk({ role: "assistant", tool_calls: calls }, null)}${chunk({}, "tool_calls")}data: [DONE]\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		const model = (id: string, supportsTools = true) => ({
			id,
			name: id,
			reasoning: true,
			supportsTools,
			input: ["text"],
			contextWindow: 128_000,
			maxTokens: 8192,
		});
		const provider = (apiKey: string, ...models: typeof configuredModels) => ({
			baseUrl: `${server.url.href}v1`,
			api: "openai-completions",
			apiKey,
			models,
			compat: { supportsStrictMode: true, supportsReasoningEffort: true },
		});
		const configuredModels = [
			model("chosen-model"),
			model("chosen-model:low"),
			model("unavailable"),
			model("no-tools", false),
		];
		await Bun.write(
			dir.join("models.yml"),
			JSON.stringify({
				providers: {
					chosen: provider("sk-synthetic-chosen", ...configuredModels),
					alternative: provider("sk-synthetic-alternative", model("fallback")),
					native: {
						...provider("sk-synthetic-native", model("auto-only")),
						api: "openai-responses",
						compat: { supportsStrictMode: true, supportsToolChoice: false },
					},
				},
			}),
		);
		await Bun.write(
			dir.join("config.yml"),
			JSON.stringify({ retry: { fallbackChains: { "chosen/unavailable": ["alternative/fallback"] } } }),
		);
		const parameters = {
			type: "object",
			properties: { summary: { type: "string" } },
			required: ["summary"],
			additionalProperties: false,
		};
		const tools = [{ type: "function", name: "ticket_state", strict: true, parameters }];
		const selectors = [
			"chosen/chosen-model:high",
			"chosen/chosen-model:low",
			"chosen/unavailable",
			"chosen/chosen-mod",
			"chosen/no-tools",
		];
		const nativeModel = "native/auto-only";
		const requests = selectors.map((model, id) =>
			JSON.stringify({
				id,
				path: "/v1/responses",
				body: { model, input: "Synthetic ticket", tools, tool_choice: "auto", max_output_tokens: 4096 },
			}),
		);
		for (const [id, tool_choice, offered] of [
			["native-auto", "auto", tools],
			["native-default", undefined, tools],
			["native-required", "required", tools],
			["native-named", { type: "function", name: "ticket_state" }, tools],
			["native-none", "none", tools],
			["native-empty", "none", []],
		] as const) {
			requests.push(
				JSON.stringify({
					id,
					path: "/v1/responses",
					body: {
						model: nativeModel,
						input: "Synthetic ticket",
						tools: offered,
						tool_choice,
						max_output_tokens: 4096,
					},
				}),
			);
		}
		requests.push(
			JSON.stringify({
				id: "messages-string-choice",
				path: "/v1/messages",
				body: {
					model: nativeModel,
					messages: [{ role: "user", content: "Synthetic ticket" }],
					tools: [{ name: "ticket_state", input_schema: parameters }],
					tool_choice: "auto",
					max_tokens: 4096,
				},
			}),
		);
		const proc = Bun.spawn([process.execPath, cliEntry, "auth-gateway", "stdio", "--exact-model"], {
			cwd: dir.path(),
			env: {
				PATH: process.env.PATH,
				HOME: dir.path(),
				PI_CODING_AGENT_DIR: dir.path(),
				OMP_DAEMON_DIR: dir.join("daemon"),
			},
			stdin: new Blob([`${requests.join("\n")}\n`]),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, status] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(status, stderr).toBe(0);
		const [ready, ...replies] = stdout
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(ready).toMatchObject({ ready: true });
		const byId = new Map(replies.map(reply => [reply.id, reply]));
		expect(byId.get(0)).toMatchObject({
			status: 200,
			body: {
				model: "chosen/chosen-model",
				status: "completed",
				output: [{ type: "function_call", name: "ticket_state", arguments: args }],
			},
		});
		expect(byId.get(1)).toMatchObject({ status: 200, body: { model: "chosen/chosen-model:low" } });
		expect(byId.get(2)?.status).not.toBe(200);
		expect(byId.get(3)?.status).toBe(404);
		expect(byId.get(4)).toMatchObject({
			status: 400,
			body: { error: { message: 'Model "chosen/no-tools" does not support tool calls' } },
		});
		for (const id of ["native-auto", "native-default"]) {
			expect(byId.get(id)).toMatchObject({
				status: 200,
				body: {
					model: nativeModel,
					status: "completed",
					output: [{ type: "function_call", name: "ticket_state", arguments: args }],
				},
			});
		}
		for (const id of ["native-required", "native-named", "native-none"]) {
			expect(byId.get(id)).toMatchObject({
				status: 400,
				body: { error: { message: `Model "${nativeModel}" does not support tool calls` } },
			});
		}
		expect(byId.get("messages-string-choice")?.status).toBe(400);
		expect(byId.get("native-empty")).toMatchObject({
			status: 200,
			body: { model: nativeModel, status: "completed", output: [{ type: "message" }] },
		});
		const nativeRequests = seen.filter(request => request.body.model === "auto-only");
		const nativeToolRequests = nativeRequests.filter(
			request => Array.isArray(request.body.tools) && request.body.tools.length > 0,
		);
		expect(nativeToolRequests).toHaveLength(2);
		for (const request of nativeToolRequests) {
			expect(request).toMatchObject({ token: "Bearer sk-synthetic-native", body: { tools } });
		}
		for (const { body } of nativeRequests) expect(body).not.toHaveProperty("tool_choice");
		expect(seen.map(request => request.body.model).sort()).toEqual([
			"auto-only",
			"auto-only",
			"auto-only",
			"chosen-model",
			"chosen-model:low",
			"unavailable",
		]);
		expect(seen.find(request => request.body.model === "chosen-model")).toMatchObject({
			token: "Bearer sk-synthetic-chosen",
			body: {
				max_completion_tokens: 4096,
				reasoning_effort: "high",
				tools: [{ type: "function", function: { name: "ticket_state", strict: true, parameters } }],
			},
		});
	}, 15_000);

	// Responses used to be cut off at 128 KiB when stdin ended before the reader caught up.
	it("delivers a response larger than the pipe buffer whole after its input ends", async () => {
		using agentDir = TempDir.createSync("omp-gw-stdio-");
		const id = "x".repeat(300_000);
		const requestPath = agentDir.join("request.jsonl");
		await Bun.write(requestPath, `${JSON.stringify({ id, path: "/v1/unknown" })}\n`);
		// `sleep` keeps the reply unread until the gateway has had time to quit; nothing it emits marks that.
		const script = `"${process.execPath}" "${cliEntry}" auth-gateway stdio < "${requestPath}" | (sleep 3; cat)`;
		const proc = Bun.spawn(["bash", "-c", script], {
			cwd: agentDir.path(),
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir.path() },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
		});
		const output = await new Response(proc.stdout).text();
		expect(await proc.exited).toBe(0);
		const lines = output.trim().split("\n");
		expect(JSON.parse(lines.at(-1)!).id).toBe(id);
	}, 30_000);
});
