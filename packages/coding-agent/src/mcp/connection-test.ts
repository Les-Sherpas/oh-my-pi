/**
 * The outcome of one live MCP connection test (`/mcp test`, RPC `mcp_test`).
 *
 * Every renderer (TUI text, slash-command text, RPC) reads this value; none re-derives the state or the reason
 * from an error message. Failure codes are a closed set: a failure no code names is `unknown`, never free text.
 */
import type { AuthStorage } from "../session/auth-storage";
import { errorMessage, logger } from "@oh-my-pi/pi-utils";
import {
	connectToServer,
	disconnectServer,
	type HostedMCPConnection,
	listTools,
	MCPConnectionTimeoutError,
} from "./client";
import { MCPSealedCredentialError, MCPTransportError } from "./errors";
import { MCPManager } from "./manager";
import { analyzeAuthError } from "./oauth-discovery";
import type { MCPServerConfig } from "./types";

export type McpTestState = "open" | "needs_login" | "failed";

/**
 * Why a test did not end `open`.
 * - `needs_login` state: `auth_required` (the server answered 401/403 or an auth challenge), `credential_sealed`.
 * - `failed` state: everything else.
 */
export type McpTestFailureCode =
	| "not_found"
	| "disabled"
	| "credential_sealed"
	| "auth_required"
	| "timeout"
	| "connect_failed"
	| "connection_closed"
	| "malformed_response"
	| "server_error"
	| "http_error"
	| "cancelled"
	| "unknown";

export interface McpTestFailure {
	code: McpTestFailureCode;
	/** Diagnostic text for display; branch on `code`, never on this. */
	message: string;
}

/** What the wire carries for one tested server. */
export interface McpServerTest {
	name: string;
	state: McpTestState;
	/** Tools the server lists; present when `state` is `open`. */
	tools?: number;
	/** Present when `state` is not `open`. */
	reason?: McpTestFailure;
}

/** A server that answered: what the TUI and slash commands print about it. */
export interface McpOpenTest {
	name: string;
	state: "open";
	tools: number;
	toolNames: string[];
	server: { name: string; version: string };
}

/** A server that did not answer, with the reason. */
export interface McpUnopenTest {
	name: string;
	state: "needs_login" | "failed";
	reason: McpTestFailure;
}

export type McpConnectionTest = McpOpenTest | McpUnopenTest;

/** The failed result for a server the test never reached (`not_found`, `disabled`). */
export function mcpTestRefused(name: string, code: "not_found" | "disabled", message: string): McpUnopenTest {
	return { name, state: "failed", reason: { code, message } };
}

/** The wire projection of a connection test: the fields a host reads, nothing else. */
export function toMcpServerTest(test: McpConnectionTest): McpServerTest {
	return test.state === "open"
		? { name: test.name, state: "open", tools: test.tools }
		: { name: test.name, state: test.state, reason: test.reason };
}

const TRANSPORT_FAILURE_CODES: Record<MCPTransportError["failure"], McpTestFailureCode> = {
	connect: "connect_failed",
	timeout: "timeout",
	eof: "connection_closed",
	reset: "connection_closed",
	closed: "connection_closed",
	malformed_response: "malformed_response",
	json_rpc: "server_error",
	http_status: "http_error",
	unknown: "unknown",
};

/** Classify why a connect or `tools/list` threw; auth refusals are the only `needs_login` outcome. */
export function classifyMcpTestFailure(
	name: string,
	config: MCPServerConfig,
	error: unknown,
	signal?: AbortSignal,
): McpUnopenTest {
	const message = errorMessage(error);
	if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
		return { name, state: "failed", reason: { code: "cancelled", message } };
	}
	if (error instanceof MCPSealedCredentialError) {
		return { name, state: "needs_login", reason: { code: "credential_sealed", message } };
	}
	if (error instanceof MCPConnectionTimeoutError) {
		return { name, state: "failed", reason: { code: "timeout", message } };
	}
	const asError = error instanceof Error ? error : new Error(message);
	const url = config.type === "http" || config.type === "sse" ? config.url : undefined;
	if (analyzeAuthError(asError, url).requiresAuth) {
		return { name, state: "needs_login", reason: { code: "auth_required", message } };
	}
	const code = error instanceof MCPTransportError ? TRANSPORT_FAILURE_CODES[error.failure] : "unknown";
	return { name, state: "failed", reason: { code, message } };
}

export interface McpConnectionTestOptions {
	authStorage: AuthStorage;
	cwd: string;
	/** The host's live manager, whose `prepareConfig` honors its state; a throwaway one is built without it. */
	manager?: MCPManager;
	signal?: AbortSignal;
}

/**
 * Connect to `config` live (a stored discovery would pass for a server that is down), list its tools, and
 * disconnect. Never throws: every failure is a result.
 */
export async function testMcpConnection(
	name: string,
	config: MCPServerConfig,
	options: McpConnectionTestOptions,
): Promise<McpConnectionTest> {
	let connection: HostedMCPConnection | undefined;
	try {
		let manager = options.manager;
		if (!manager) {
			manager = new MCPManager(options.cwd);
			manager.setAuthStorage(options.authStorage);
		}
		const resolved = await manager.prepareConfig(config);
		connection = await connectToServer(name, resolved, { live: true, cwd: options.cwd, signal: options.signal });
		const tools = await listTools(connection, { signal: options.signal });
		return {
			name,
			state: "open",
			tools: tools.length,
			toolNames: tools.map(tool => tool.name),
			server: { name: connection.serverInfo.name, version: connection.serverInfo.version },
		};
	} catch (error) {
		return classifyMcpTestFailure(name, config, error, options.signal);
	} finally {
		if (connection) {
			// Awaited so a stdio child or HTTP session is released before the next attempt; a close failure is logged.
			await disconnectServer(connection).catch(closeError => {
				logger.warn("MCP disconnect after connection test failed", { name, error: closeError });
			});
		}
	}
}
