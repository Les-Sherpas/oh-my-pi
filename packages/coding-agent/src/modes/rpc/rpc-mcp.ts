/**
 * Typed MCP commands for RPC hosts: `mcp_test` and `mcp_reauth` answer with the structured values of
 * `mcp/connection-test.ts` and `mcp/reauth-outcome.ts`; a started login ends with an `mcp_reauth_result` frame.
 *
 * The `/mcp test` and `/mcp reauth` slash commands print text for people and stay as they are; nothing here
 * reads their output, and hosts never need to.
 */
import { getMCPConfigPath, logger } from "@oh-my-pi/pi-utils";
import { isMcpServerEnabled, mcpServerOverrideLists } from "../../mcp/config";
import { readMCPConfigFile } from "../../mcp/config-writer";
import { type McpServerTest, mcpTestRefused, testMcpConnection, toMcpServerTest } from "../../mcp/connection-test";
import type { MCPManager } from "../../mcp/manager";
import {
	type FoundMcpServer,
	findMcpServerForAuth,
	reauthorizeMcpServer,
	reconnectMcpManagerServer,
} from "../../mcp/oauth-reauth";
import { classifyMcpReauthFailure } from "../../mcp/reauth-outcome";
import { cfgMcpEnableProjectConfig } from "../../mcp/settings";
import type { AgentSession } from "../../session/agent-session";
import { openPath } from "../../utils/open";
import type { RpcMcpConnectionState, RpcMcpReauthResultFrame, RpcMcpReauthStart } from "./rpc-types";

export interface RpcMcpHost {
	session: AgentSession;
	/** The session's live manager, when it has one. */
	mcpManager?: MCPManager;
}

function findServer(name: string, host: RpcMcpHost): Promise<FoundMcpServer | null> {
	return findMcpServerForAuth(name, host.session.sessionManager.getCwd(), host.mcpManager, {
		preferManager: true,
		enableProjectConfig: cfgMcpEnableProjectConfig.get(host.session.settings),
	});
}

/** Enabled as `/mcp enable|disable` and the entry's own `enabled` flag decide together. */
async function isServerEnabled(name: string, found: FoundMcpServer, host: RpcMcpHost): Promise<boolean> {
	const userConfig = await readMCPConfigFile(getMCPConfigPath("user", host.session.sessionManager.getCwd()));
	return isMcpServerEnabled(name, found.config, mcpServerOverrideLists(userConfig));
}

async function testOne(name: string, host: RpcMcpHost, signal: AbortSignal): Promise<McpServerTest> {
	const found = await findServer(name, host);
	if (!found) return toMcpServerTest(mcpTestRefused(name, "not_found", `Server "${name}" not found.`));
	if (!(await isServerEnabled(name, found, host))) {
		return toMcpServerTest(mcpTestRefused(name, "disabled", `Server "${name}" is disabled.`));
	}
	const outcome = await testMcpConnection(name, found.config, {
		authStorage: host.session.modelRegistry.authStorage,
		cwd: host.session.sessionManager.getCwd(),
		manager: host.mcpManager,
		signal,
	});
	return toMcpServerTest(outcome);
}

/** `mcp_test`: one result per name, in order; servers are tested concurrently. */
export function testMcpServers(
	names: readonly string[],
	host: RpcMcpHost,
	signal: AbortSignal,
): Promise<McpServerTest[]> {
	return Promise.all(names.map(name => testOne(name, host, signal)));
}

export interface RpcMcpReauthRun {
	host: RpcMcpHost;
	name: string;
	/** Let omp open the authorization URL on its own machine. */
	openBrowser: boolean;
	/** Host abort and disconnect cancel a login through this. */
	signal: AbortSignal;
	output: (frame: RpcMcpReauthResultFrame) => void;
	/** Registers the login that outlives the `mcp_reauth` response, so shutdown can drain it. */
	track: (flow: Promise<void>) => void;
}

/**
 * `mcp_reauth`: resolves `started` once the browser flow waits at its authorization URL, or `failed` when it
 * cannot start. After `started`, exactly one `mcp_reauth_result` frame follows, written after the response.
 */
export async function startMcpReauth(run: RpcMcpReauthRun): Promise<RpcMcpReauthStart> {
	const { host, name } = run;
	const found = await findServer(name, host);
	if (!found) {
		return { name, state: "failed", reason: { code: "not_found", message: `Server "${name}" not found.` } };
	}
	const start = Promise.withResolvers<RpcMcpReauthStart>();
	let started = false;
	const flow = reauthorizeMcpServer(name, found, {
		authStorage: host.session.modelRegistry.authStorage,
		signal: run.signal,
		cwd: host.session.sessionManager.getCwd(),
		onAuth: info => {
			started = true;
			if (run.openBrowser) openPath(info.url);
			start.resolve({
				name,
				state: "started",
				authorizationUrl: info.url,
				...(info.instructions ? { instructions: info.instructions } : {}),
			});
		},
	}).then(
		async () => {
			const connection = await reconnect(name, found, host).catch((error: unknown) => {
				logger.warn("MCP reconnect after reauthorization failed", { name, error });
				return undefined;
			});
			await afterResponse();
			run.output({ type: "mcp_reauth_result", name, state: "completed", ...(connection ? { connection } : {}) });
		},
		async (failure: unknown) => {
			const reason = classifyMcpReauthFailure(failure);
			if (!started) {
				start.resolve({ name, state: "failed", reason });
				return;
			}
			await afterResponse();
			run.output({ type: "mcp_reauth_result", name, state: "failed", reason });
		},
	);
	run.track(flow);
	return start.promise;
}

/** Applies the fresh credential to this session's live server, when it has one. */
async function reconnect(
	name: string,
	found: FoundMcpServer,
	host: RpcMcpHost,
): Promise<RpcMcpConnectionState | undefined> {
	const state = await reconnectMcpManagerServer(host.mcpManager, name, found.config);
	if (state && host.mcpManager) await host.session.refreshMCPTools(host.mcpManager.getTools());
	return state;
}

/** A macrotask turn: the `started` response is written by the continuation of `startMcpReauth`'s caller. */
function afterResponse(): Promise<void> {
	return Bun.sleep(0);
}
