/**
 * Wire definitions for the typed MCP commands: `mcp_test`, `mcp_reauth`, and the terminal `mcp_reauth_result`
 * frame. Every reason a host reads is a closed enum; a failure no code names is the `unknown` variant.
 */
import { doc, type WireDefs } from "./dsl";

export const mcpDefs = {
	McpTestState: doc(
		"'open' | 'needs_login' | 'failed'",
		"`open`: the server connected and listed its tools. `needs_login`: it refused with an auth challenge. `failed`: anything else.",
	),
	McpTestFailureCode:
		"'not_found' | 'disabled' | 'credential_sealed' | 'auth_required' | 'timeout' | 'connect_failed' | 'connection_closed' | 'malformed_response' | 'server_error' | 'http_error' | 'cancelled' | 'unknown'",
	McpTestFailure: doc(
		{ code: "McpTestFailureCode", message: "string" },
		"Why a test did not end `open`; `message` is display text, branch on `code`.",
	),
	McpServerTest: doc(
		{
			name: "string",
			state: "McpTestState",
			"tools?": doc("number.integer", "Tools the server lists; present when `state` is `open`."),
			"reason?": doc("McpTestFailure", "Present when `state` is not `open`."),
		},
		"Outcome of testing one MCP server.",
	),
	McpReauthFailureCode:
		"'not_found' | 'disabled' | 'stdio_unsupported' | 'mcp_remote_unsupported' | 'oauth_not_required' | 'client_id_required' | 'cancelled' | 'unknown'",
	McpReauthFailure: doc(
		{ code: "McpReauthFailureCode", message: "string" },
		"Why a reauthorization did not complete; `message` is display text, branch on `code`.",
	),
	McpConnectionState: "'connected' | 'connecting' | 'disconnected'",
	McpReauthResultEvent: doc(
		{
			type: "'mcp_reauth_result'",
			name: "string",
			state: "'completed' | 'failed'",
			"reason?": doc("McpReauthFailure", "Present when `state` is `failed`."),
			"connection?": doc(
				"McpConnectionState",
				"State of the live server after its credential was applied; absent when this session holds no live connection for it.",
			),
		},
		"Terminal frame of an `mcp_reauth` that answered `started`: exactly one per started reauthorization.",
	),
} satisfies WireDefs;
