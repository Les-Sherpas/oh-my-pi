/**
 * The credential master key kept in a file (`OMP_CREDENTIAL_KEY_FILE`): created
 * once, owner-only, and the same key for every process that reads the file, so a
 * row one omp seals another opens whatever its signature or session.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadCredentialKeyFile } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth/sqlite-credential-store";
import type { AuthCredential } from "@oh-my-pi/pi-ai/auth/types";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

const PROVIDER = "mcp_oauth:profile:default:https://mcp.example.com/mcp";
const login: AuthCredential = {
	type: "oauth",
	access: "secret-access",
	refresh: "secret-refresh",
	expires: 1,
};

describe("credential master key file", () => {
	let dir: TempDir;
	let keyFile: string;
	let dbPath: string;

	beforeEach(() => {
		dir = TempDir.createSync("pi-credential-key-file-");
		keyFile = path.join(dir.path(), "keys", "credential.key");
		dbPath = path.join(dir.path(), "agent.db");
	});

	afterEach(() => {
		dir.removeSync();
	});

	it("is created owner-only with a 32-byte key only when asked to", async () => {
		expect(await loadCredentialKeyFile(keyFile)).toBeUndefined();
		expect(fs.existsSync(keyFile)).toBe(false);

		expect(await loadCredentialKeyFile(keyFile, { create: true })).toBeDefined();
		expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
		expect(Buffer.from(fs.readFileSync(keyFile, "utf8").trim(), "base64")).toHaveLength(32);
		expect(fs.readdirSync(path.dirname(keyFile))).toEqual(["credential.key"]);
	});

	it("lets a login sealed by one process be read by another that loads the same file", async () => {
		const writer = await loadCredentialKeyFile(keyFile, { create: true });
		const writerStore = new SqliteAuthCredentialStore(new Database(dbPath), { cipher: writer, encrypt: true });
		await writerStore.upsertAuthCredential(PROVIDER, login);
		writerStore.close();
		{
			using db = new Database(dbPath, { readonly: true });
			const row = db.query("SELECT data, salt FROM auth_credentials").get() as { data: string; salt: string | null };
			expect(row.salt).not.toBeNull();
			expect(row.data).not.toContain("secret");
		}

		// A session: its own process, so its own cipher read back from the file.
		const reader = await loadCredentialKeyFile(keyFile);
		const session = new SqliteAuthCredentialStore(new Database(dbPath), { cipher: reader, encrypt: true });
		expect(session.listAuthCredentials(PROVIDER).map(row => row.credential)).toEqual([login]);
		session.close();

		// Without the key (the ad-hoc build's lot before the file existed) the row is unreadable.
		const locked = new SqliteAuthCredentialStore(new Database(dbPath));
		expect(locked.listAuthCredentials(PROVIDER)).toEqual([]);
		locked.close();
	});

	it("gives two processes creating it at once the same key", async () => {
		const [first, second] = await Promise.all([
			loadCredentialKeyFile(keyFile, { create: true }),
			loadCredentialKeyFile(keyFile, { create: true }),
		]);
		const sealed = first!.seal("token");
		expect(second!.open(sealed)).toBe("token");
		expect(fs.readdirSync(path.dirname(keyFile))).toEqual(["credential.key"]);
	});

	it("refuses a file that does not hold a 32-byte base64 key, naming it", async () => {
		fs.mkdirSync(path.dirname(keyFile), { recursive: true });
		fs.writeFileSync(keyFile, "not-a-key\n");
		await expect(loadCredentialKeyFile(keyFile, { create: true })).rejects.toThrow(keyFile);
		expect(fs.readFileSync(keyFile, "utf8")).toBe("not-a-key\n");
	});

	it("warns when other users can read the key file, and stays quiet for an owner-only one", async () => {
		// The logger is process-wide: work an earlier test left running (a usage fetch) can warn inside this window.
		const warn = vi.spyOn(logger, "warn");
		const keyFileWarnings = () => warn.mock.calls.filter(([message]) => message.includes(keyFile));
		try {
			await loadCredentialKeyFile(keyFile, { create: true });
			expect(keyFileWarnings()).toEqual([]);

			fs.chmodSync(keyFile, 0o644);
			expect(await loadCredentialKeyFile(keyFile)).toBeDefined();
			expect(keyFileWarnings()).toHaveLength(1);
			expect(keyFileWarnings()[0]?.[0]).toContain("mode 644");
		} finally {
			warn.mockRestore();
		}
	});
});
