/**
 * `mcp_test` and `mcp_reauth` as a host sees them: JSON lines to a real `runRpcMode` process, typed JSON back.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getMCPConfigPath, isRecord, removeWithRetries } from "@oh-my-pi/pi-utils";
import { type FakeMcpServer, startFakeMcpServer } from "./helpers/fake-mcp-http";

const FIXTURE = path.join(import.meta.dir, "fixtures", "mcp-rpc-agent.ts");
/**
 * Each test boots a real omp RPC process (SDK imports and a session) before its first command: ~1s idle,
 * past 10s on a loaded machine, so bun's 5s default cannot hold it.
 */
const RPC_TEST_TIMEOUT_MS = 60_000;

type Frame = Record<string, unknown>;

interface RpcProcess {
	frames: Frame[];
	until(predicate: (frame: Frame) => boolean): Promise<Frame>;
	send(command: Frame): void;
	stop(): void;
}

/** One omp RPC process: send commands, await frames by predicate. */
async function startRpc(cwd: string): Promise<RpcProcess> {
	const child = Bun.spawn([process.execPath, FIXTURE], {
		cwd,
		env: { ...process.env, PI_CODING_AGENT_DIR: cwd, PI_NO_TITLE: "1" },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
	});
	const frames: Frame[] = [];
	const waiters: Array<() => void> = [];
	void (async () => {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
			buffer += decoder.decode(chunk, { stream: true });
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line) {
					const parsed: unknown = JSON.parse(line);
					if (isRecord(parsed)) frames.push(parsed);
				}
				newline = buffer.indexOf("\n");
			}
			for (const wake of waiters.splice(0)) wake();
		}
	})();
	const until = async (predicate: (frame: Frame) => boolean): Promise<Frame> => {
		for (;;) {
			const found = frames.find(predicate);
			if (found) return found;
			const { promise, resolve } = Promise.withResolvers<void>();
			waiters.push(resolve);
			await promise;
		}
	};
	const send = (command: Frame) => {
		child.stdin.write(`${JSON.stringify(command)}\n`);
		child.stdin.flush();
	};
	await until(frame => frame.type === "ready");
	return { frames, until, send, stop: () => child.kill() };
}

describe("RPC MCP commands over the wire", () => {
	let directory: string | undefined;
	const servers: FakeMcpServer[] = [];
	let rpc: RpcProcess | undefined;

	afterEach(async () => {
		rpc?.stop();
		rpc = undefined;
		for (const server of servers.splice(0)) server.stop();
		if (directory) await removeWithRetries(directory);
		directory = undefined;
	});

	async function setup(mcpServers: Record<string, unknown>) {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-mcp-"));
		await Bun.write(getMCPConfigPath("project", directory), JSON.stringify({ mcpServers }));
		rpc = await startRpc(directory);
		return rpc;
	}

	test(
		"mcp_test answers one typed result per server: open with its tools, needs_login on a 401",
		async () => {
			const open = startFakeMcpServer({ tools: ["read", "write"] });
			const locked = startFakeMcpServer({
				refuse: { challenge: 'Bearer realm="fake"', body: { error: "unauthorized" } },
			});
			servers.push(open, locked);
			const { send, until } = await setup({
				good: { type: "http", url: open.url, timeout: 5_000 },
				locked: { type: "http", url: locked.url, timeout: 5_000 },
			});

			send({ id: "t1", type: "mcp_test", names: ["good", "locked", "missing"] });
			const response = await until(frame => frame.type === "response" && frame.id === "t1");

			expect(response).toMatchObject({ command: "mcp_test", success: true });
			expect(response.data).toEqual({
				servers: [
					{ name: "good", state: "open", tools: 2 },
					{
						name: "locked",
						state: "needs_login",
						reason: { code: "auth_required", message: expect.any(String) },
					},
					{ name: "missing", state: "failed", reason: { code: "not_found", message: expect.any(String) } },
				],
			});
		},
		RPC_TEST_TIMEOUT_MS,
	);

	test(
		"mcp_reauth answers started with the authorization URL, and the completed frame follows the response",
		async () => {
			const tokens = { access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 3600 };
			const refusal = { challenge: 'Bearer realm="fake"', body: {} as object };
			const refusing = startFakeMcpServer({ refuse: refusal }, { "/token": tokens });
			servers.push(refusing);
			// The refusal names this same server's OAuth endpoints.
			refusal.body = { authorization_url: `${refusing.origin}/authorize`, token_url: `${refusing.origin}/token` };
			const { send, until, frames } = await setup({
				locked: {
					type: "http",
					url: refusing.url,
					timeout: 5_000,
					oauth: { clientId: "public-client", callbackPort: 38481 },
				},
				local: { type: "stdio", command: "local-server" },
			});

			send({ id: "r0", type: "mcp_reauth", name: "local", openBrowser: false });
			const refused = await until(frame => frame.type === "response" && frame.id === "r0");
			expect(refused.data).toMatchObject({ name: "local", state: "failed", reason: { code: "stdio_unsupported" } });

			send({ id: "r1", type: "mcp_reauth", name: "locked", openBrowser: false });
			const response = await until(frame => frame.type === "response" && frame.id === "r1");
			const start = response.data as { state: string; authorizationUrl: string };
			expect(start.state).toBe("started");
			const authorizeUrl = new URL(start.authorizationUrl);
			expect(authorizeUrl.origin + authorizeUrl.pathname).toBe(`${refusing.origin}/authorize`);

			const callback = new URL(authorizeUrl.searchParams.get("redirect_uri")!);
			callback.searchParams.set("code", "the-code");
			callback.searchParams.set("state", authorizeUrl.searchParams.get("state")!);
			await fetch(callback);
			const result = await until(frame => frame.type === "mcp_reauth_result");

			expect(result).toEqual({ type: "mcp_reauth_result", name: "locked", state: "completed" });
			expect(frames.indexOf(result)).toBeGreaterThan(frames.indexOf(response));
			expect(frames.filter(frame => frame.type === "mcp_reauth_result")).toHaveLength(1);
		},
		RPC_TEST_TIMEOUT_MS,
	);
});
