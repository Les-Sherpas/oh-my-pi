/** A server whose stored login is sealed for another omp build fails with that cause, not a bare 401. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { CredentialCipher } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { MCPSealedCredentialError } from "@oh-my-pi/pi-coding-agent/mcp/errors";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { TempDir } from "@oh-my-pi/pi-utils";

const SEALED_ID = "mcp_oauth_sealed";
const config = (credentialId: string): MCPServerConfig => ({
	type: "http",
	url: "https://mcp.example.com/mcp",
	auth: { type: "oauth", credentialId, tokenUrl: "https://example.com/oauth/token" },
});

describe("MCPManager with a login sealed for another build", () => {
	let dir: TempDir;
	let dbPath: string;

	beforeEach(async () => {
		dir = TempDir.createSync("omp-mcp-sealed-");
		dbPath = path.join(dir.path(), "agent.db");
		const sealing = new SqliteAuthCredentialStore(new Database(dbPath), {
			cipher: new CredentialCipher(new Uint8Array(32).fill(7)),
			encrypt: true,
		});
		await sealing.upsertAuthCredential(SEALED_ID, {
			type: "oauth",
			access: "access-0",
			refresh: "refresh-0",
			expires: Date.now() + 3_600_000,
		});
		sealing.close();
	});

	afterEach(() => {
		dir.removeSync();
	});

	it("names the sealed credential as the cause, and leaves servers with no stored login alone", async () => {
		// No cipher: what an omp signed by another team than the one that sealed the rows gets.
		const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(dbPath)));
		try {
			await auth.credentials.reload();
			const manager = new MCPManager(process.cwd());
			manager.setAuthStorage(auth);

			const sealed = manager.prepareConfig(config(SEALED_ID));
			await expect(sealed).rejects.toBeInstanceOf(MCPSealedCredentialError);
			await expect(sealed).rejects.toThrow("credential present but sealed for another omp build");

			const neverLoggedIn = await manager.prepareConfig(config("mcp_oauth_absent"));
			expect(neverLoggedIn.type === "http" ? neverLoggedIn.headers?.Authorization : "").toBeUndefined();

			// reauth's unauthenticated probe must still reach the server.
			await expect(manager.prepareConfig(config(SEALED_ID), { oauth: false })).resolves.toBeDefined();
		} finally {
			auth.close();
		}
	});
});
