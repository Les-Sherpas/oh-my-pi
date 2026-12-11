/**
 * RPC `mcp_test` and `mcp_reauth`: typed results from a real fake MCP server over HTTP. Nothing here parses
 * slash-command text; every assertion reads a state or a closed reason code.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import type { RpcMcpHost } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mcp";
import { startMcpReauth, testMcpServers } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mcp";
import type { RpcMcpReauthResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as openUtil from "@oh-my-pi/pi-coding-agent/utils/open";
import { getMCPConfigPath } from "@oh-my-pi/pi-utils";
import {
	credentialFor,
	EXPANDED_SERVER_URL,
	freshAuthStorage,
	rejectConnect,
	routeFetch,
	TOKEN_URL,
	tokenEndpoint,
	useMcpTestEnv,
	writeEnvServer,
	writeMcpConfig,
} from "./helpers/halve-mcp-command";
import { type FakeMcpBehavior, startFakeMcpServer } from "./helpers/fake-mcp-http";

const AUTHORIZE_URL = "https://auth.example.com/authorize";

describe("RPC mcp_test and mcp_reauth", () => {
	const env = useMcpTestEnv();
	let authStorage: AuthStorage;
	let stops: Array<() => void>;

	function host(): RpcMcpHost {
		const session = {
			modelRegistry: { authStorage },
			settings: Settings.isolated(),
			sessionManager: { getCwd: () => env.projectDir },
			refreshMCPTools: async () => {},
		} as unknown as AgentSession;
		return { session };
	}

	function serve(behavior: FakeMcpBehavior): string {
		const server = startFakeMcpServer(behavior);
		stops.push(server.stop);
		return server.url;
	}

	beforeEach(() => {
		authStorage = freshAuthStorage();
		stops = [];
	});

	afterEach(async () => {
		for (const stop of stops) stop();
		await disposeLocalMcpHost();
	});

	test("mcp_test: an open server reports its tool count, a 401 refusal reports needs_login, in request order", async () => {
		const openUrl = serve({ tools: ["read", "write", "search"] });
		const challengedUrl = serve({
			refuse: {
				challenge: 'Bearer resource_metadata="http://127.0.0.1/.well-known/oauth-protected-resource"',
				body: { error: "unauthorized" },
			},
		});
		await writeMcpConfig(getMCPConfigPath("project"), {
			mcpServers: {
				good: { type: "http", url: openUrl, timeout: 5_000 },
				locked: { type: "http", url: challengedUrl, timeout: 5_000 },
			},
		});

		const servers = await testMcpServers(["locked", "good"], host(), new AbortController().signal);

		expect(servers).toEqual([
			{
				name: "locked",
				state: "needs_login",
				reason: { code: "auth_required", message: expect.stringContaining("401") },
			},
			{ name: "good", state: "open", tools: 3 },
		]);
	});

	test("mcp_test: unknown, disabled and unreachable servers each carry their own reason code", async () => {
		const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
		const deadUrl = `http://127.0.0.1:${closed.port}/mcp`;
		closed.stop(true);
		await writeMcpConfig(getMCPConfigPath("project"), {
			mcpServers: {
				off: { type: "http", url: deadUrl, enabled: false },
				dead: { type: "http", url: deadUrl, timeout: 5_000 },
			},
		});

		const servers = await testMcpServers(["missing", "off", "dead"], host(), new AbortController().signal);

		expect(servers.map(server => [server.name, server.state, server.reason?.code])).toEqual([
			["missing", "failed", "not_found"],
			["off", "failed", "disabled"],
			["dead", "failed", "connect_failed"],
		]);
	});

	test("mcp_test: a host abort reports cancelled", async () => {
		const url = serve({ tools: ["read"] });
		await writeMcpConfig(getMCPConfigPath("project"), { mcpServers: { good: { type: "http", url } } });
		const abort = new AbortController();
		abort.abort();

		const [result] = await testMcpServers(["good"], host(), abort.signal);

		expect(result).toMatchObject({ name: "good", state: "failed", reason: { code: "cancelled" } });
	});

	describe("mcp_reauth", () => {
		function run(
			name: string,
			frames: RpcMcpReauthResultFrame[],
			options: { signal?: AbortSignal; openBrowser?: boolean } = {},
		) {
			const flows: Promise<void>[] = [];
			const started = startMcpReauth({
				host: host(),
				name,
				openBrowser: options.openBrowser ?? false,
				signal: options.signal ?? new AbortController().signal,
				output: frame => frames.push(frame),
				track: flow => flows.push(flow),
			});
			return { started, flows };
		}

		test("answers failed with the refusal's code for a stdio server and for an unknown name, and sends no frame", async () => {
			await writeMcpConfig(getMCPConfigPath("project"), {
				mcpServers: { local: { type: "stdio", command: "local-server" } },
			});
			const frames: RpcMcpReauthResultFrame[] = [];

			const stdio = run("local", frames);
			const unknown = run("missing", frames);

			expect(await stdio.started).toMatchObject({
				name: "local",
				state: "failed",
				reason: { code: "stdio_unsupported" },
			});
			expect(await unknown.started).toMatchObject({
				name: "missing",
				state: "failed",
				reason: { code: "not_found" },
			});
			await Promise.all(stdio.flows);
			expect(frames).toEqual([]);
		});

		test("answers started with the authorization URL, then a completed frame once the login lands", async () => {
			await writeEnvServer({ oauth: { clientId: "public-client", callbackPort: 38474 } });
			rejectConnect();
			const open = vi.spyOn(openUtil, "openPath").mockImplementation(() => {});
			const realFetch = globalThis.fetch;
			routeFetch({ [TOKEN_URL]: tokenEndpoint([]) }, realFetch);
			const frames: RpcMcpReauthResultFrame[] = [];

			const { started, flows } = run("envserver", frames);
			const start = await started;

			expect(start.state).toBe("started");
			expect(start.authorizationUrl).toStartWith(`${AUTHORIZE_URL}?`);
			expect(open).not.toHaveBeenCalled();
			expect(frames).toEqual([]);

			const authorizeUrl = new URL(start.authorizationUrl!);
			const callback = new URL(authorizeUrl.searchParams.get("redirect_uri")!);
			callback.searchParams.set("code", "the-code");
			callback.searchParams.set("state", authorizeUrl.searchParams.get("state")!);
			await realFetch(callback.toString());
			await Promise.all(flows);

			expect(frames).toEqual([{ type: "mcp_reauth_result", name: "envserver", state: "completed" }]);
			expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toMatchObject({ access: "fresh-access" });
		});

		test("a host abort after started ends in a failed frame coded cancelled and stores no credential", async () => {
			await writeEnvServer({ oauth: { clientId: "public-client", callbackPort: 38475 } });
			rejectConnect();
			const open = vi.spyOn(openUtil, "openPath").mockImplementation(() => {});
			const abort = new AbortController();
			const frames: RpcMcpReauthResultFrame[] = [];

			const { started, flows } = run("envserver", frames, { signal: abort.signal, openBrowser: true });
			const start = await started;
			expect(start.state).toBe("started");
			expect(open).toHaveBeenCalledWith(start.authorizationUrl);
			abort.abort();
			await Promise.all(flows);

			expect(frames).toEqual([
				{
					type: "mcp_reauth_result",
					name: "envserver",
					state: "failed",
					reason: { code: "cancelled", message: expect.any(String) },
				},
			]);
			expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toBeUndefined();
		});
	});
});
