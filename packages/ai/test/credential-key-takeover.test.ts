/**
 * The check that guards a takeover of the vault entry by another signing team: the saved key must open every sealed
 * credential in every agent.db that shares the entry, wherever omp put it, or the entry is kept.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CredentialCipher, sealedCredentialMismatch, vaultSealedDbs } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { APP_NAME, getConfigDirName, TempDir } from "@oh-my-pi/pi-utils";

const keyA = Buffer.alloc(32, 1).toString("base64");
const keyB = Buffer.alloc(32, 2).toString("base64");

function sealedDb(file: string, key: string, table = "auth_credentials"): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	using db = new Database(file);
	db.run(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, data TEXT NOT NULL, salt TEXT)`);
	const sealed = new CredentialCipher(Buffer.from(key, "base64")).seal('{"type":"api_key","key":"sk-test"}');
	db.run(`INSERT INTO ${table} (data, salt) VALUES (?, ?)`, [sealed.data, sealed.salt]);
}

describe("credential key takeover check", () => {
	let home: TempDir;
	const xdgDataHome = Bun.env.XDG_DATA_HOME;

	beforeEach(() => {
		home = TempDir.createSync("pi-credential-takeover-");
		vi.spyOn(os, "homedir").mockReturnValue(home.path());
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (xdgDataHome === undefined) delete Bun.env.XDG_DATA_HOME;
		else Bun.env.XDG_DATA_HOME = xdgDataHome;
		home.removeSync();
	});

	it("lists the agent.db of every profile, XDG data home and recorded agent dir", async () => {
		const root = path.join(home.path(), getConfigDirName());
		fs.mkdirSync(path.join(root, "profiles", "work"), { recursive: true });
		fs.mkdirSync(path.join(home.path(), ".local", "share", APP_NAME, "profiles", "xdg-work"), { recursive: true });
		const xdg = path.join(home.path(), "xdg-data");
		fs.mkdirSync(path.join(xdg, APP_NAME, "profiles", "other"), { recursive: true });
		Bun.env.XDG_DATA_HOME = xdg;
		const custom = path.join(home.path(), "custom-agent", "agent.db");
		fs.writeFileSync(path.join(root, "credential-key.dbs"), `${custom}\nnot/absolute\n`);

		const dbs = await vaultSealedDbs();

		expect(dbs).toEqual(
			expect.arrayContaining([
				path.join(root, "agent", "agent.db"),
				path.join(root, "profiles", "work", "agent", "agent.db"),
				path.join(home.path(), ".local", "share", APP_NAME, "agent.db"),
				path.join(home.path(), ".local", "share", APP_NAME, "profiles", "xdg-work", "agent.db"),
				path.join(xdg, APP_NAME, "agent.db"),
				path.join(xdg, APP_NAME, "profiles", "other", "agent.db"),
				custom,
			]),
		);
		expect(dbs).not.toContain("not/absolute");
	});

	it("refuses a key that opens one agent.db but not another one sharing the entry", async () => {
		const own = path.join(home.path(), getConfigDirName(), "agent", "agent.db");
		const custom = path.join(home.path(), "custom-agent", "agent.db");
		sealedDb(own, keyA);
		sealedDb(custom, keyB, "user_secrets");

		expect(await sealedCredentialMismatch(keyA, [own])).toBeUndefined();
		expect(await sealedCredentialMismatch(keyA, [own, custom])).toBe(
			`does not open the sealed credentials in ${custom}`,
		);
	});

	it("refuses, without throwing, when an agent.db cannot be read or none holds a sealed row", async () => {
		const own = path.join(home.path(), getConfigDirName(), "agent", "agent.db");
		const broken = path.join(home.path(), getConfigDirName(), "profiles", "broken", "agent", "agent.db");
		sealedDb(own, keyA);
		fs.mkdirSync(path.dirname(broken), { recursive: true });
		fs.writeFileSync(broken, "not a database, but 32+ bytes of something else");

		expect(await sealedCredentialMismatch(keyA, [own, broken])).toStartWith(
			`cannot be checked against ${broken}, which cannot be read (`,
		);
		expect(await sealedCredentialMismatch(keyA, [path.join(home.path(), "missing.db")])).toBe(
			"cannot be checked: no agent.db holds a sealed credential",
		);
	});
});
