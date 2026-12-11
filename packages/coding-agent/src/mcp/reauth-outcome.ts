/**
 * The typed outcome of an MCP reauthorization (RPC `mcp_reauth`): a closed failure code beside display text.
 *
 * The reauth engine (`oauth-reauth.ts`) throws its own errors; {@link classifyMcpReauthFailure} reads their types
 * (never their messages). A failure no code names is `unknown`.
 */
import { MCPOAuthClientIdRequiredError } from "./oauth-flow";
import { MCPOAuthCancelledError, McpReauthRefusalError } from "./oauth-reauth";

/** Refusals the engine raises before any browser flow starts; carried by {@link McpReauthRefusalError}. */
export type McpReauthRefusalCode = "disabled" | "stdio_unsupported" | "mcp_remote_unsupported" | "oauth_not_required";

export type McpReauthFailureCode = McpReauthRefusalCode | "not_found" | "client_id_required" | "cancelled" | "unknown";

export interface McpReauthFailure {
	code: McpReauthFailureCode;
	/** Diagnostic text for display; branch on `code`, never on this. */
	message: string;
}

/** The typed reason a reauthorization threw. Cancellation is a reason, not an exception to handle apart. */
export function classifyMcpReauthFailure(error: unknown): McpReauthFailure {
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof MCPOAuthCancelledError) return { code: "cancelled", message };
	if (error instanceof McpReauthRefusalError) return { code: error.code, message };
	if (error instanceof MCPOAuthClientIdRequiredError) return { code: "client_id_required", message };
	return { code: "unknown", message };
}
