/**
 * Encryption at rest for the credential store's `data` column.
 *
 * A 256-bit master key lives in the OS credential vault (macOS Keychain, Windows
 * Credential Manager, a Secret Service keyring on Linux). Every sealed row
 * carries its own random salt; HKDF-SHA256 derives that row's AES-256-GCM key and
 * nonce from the master key and the salt, so no key/nonce pair repeats. Hosts
 * without a vault (headless Linux, WSL, containers, macOS with `HOME` pointed away
 * from the login keychain) and macOS builds without a Team ID signature get no
 * cipher, and their credentials stay plaintext in the owner-only `agent.db`.
 *
 * `OMP_CREDENTIAL_KEY_FILE` names a file that holds the master key instead of the
 * vault: base64, owner-only, created on first need. Every omp that sees the same
 * file reads and seals with the same key whatever its signature or session
 * (an ad-hoc build, a launchd job, an SSH login), which the vault cannot promise:
 * its entry opens without a prompt only to the signer that stored it.
 *
 * Uses `node:crypto`: the SQLite store is synchronous and WebCrypto is not.
 *
 * @example
 * ```ts ignore
 * const cipher = await loadCredentialCipher({ create: true });
 * const sealed = cipher?.seal(JSON.stringify(credential));
 * const data = sealed && cipher?.open(sealed);
 * ```
 *
 * On macOS the vault entry opens without a dialog only to the signing team that
 * stored it. A build of another team takes the entry over on its first vault
 * access ({@link migrateVaultKey}), from the key `migrate-credential-key.sh
 * export` saved or from the previous team's omp that the Homebrew formula
 * installs beside it.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { Database, SQLiteError } from "bun:sqlite";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	APP_NAME,
	acquireFileLock,
	type FileLockHandle,
	getAgentDbPath,
	getBaseConfigRoot,
	isBunTestRuntime,
	isEexist,
	isEnoent,
	logger,
	ptree,
	VERSION,
} from "@oh-my-pi/pi-utils";
import { $ } from "bun";

/** The master key's vault entry, shared by every agent dir and profile on this machine. */
const VAULT_ENTRY = { service: "sh.omp.agent", name: "credential-key" } as const;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HKDF_INFO = Buffer.from("omp credential v1");
/** Tests and the CLIs they spawn (which inherit `NODE_ENV=test`) never reach the real vault. */
const TEST_PROCESS = isBunTestRuntime() || Bun.env.NODE_ENV === "test" || Bun.env.BUN_ENV === "test";
/** `CS_OPS_TEAMID`: the running process's signing Team ID; fails with `ENOENT` when the signature has none. */
const CS_OPS_TEAMID = 14;
/**
 * The omp of the team that signed earlier releases, installed by the Homebrew formula in `libexec` beside this build:
 * the one program that reads that team's vault entry without a dialog ({@link migrateVaultKey}).
 */
const PREVIOUS_TEAM_OMP = "omp-previous-signing-team";
/** How long the previous team's omp may take to print the key; a Keychain dialog nobody answers would block it for good. */
const PREVIOUS_TEAM_OMP_TIMEOUT_MS = 30_000;
/** How long a previous team's omp killed by {@link PREVIOUS_TEAM_OMP_TIMEOUT_MS} is skipped before it is run again. */
const READER_TIMEOUT_RECORD_MS = 24 * 60 * 60 * 1000;
/** `errSecItemNotFound`, as `security delete-generic-password` exits when there is no entry to delete. */
const SECURITY_ITEM_NOT_FOUND = 44;
/** `fcntl` command that flushes a file to the drive's media; macOS's `fsync` stops at the drive's volatile cache. */
const F_FULLFSYNC = 51;
/** `SQLITE_CANTOPEN`, the primary result code in the low byte of every extended `SQLITE_CANTOPEN_*` code. */
const SQLITE_CANTOPEN = 14;

/** A sealed `data` column and the per-row salt it was sealed with, both base64. */
export interface SealedCredential {
	data: string;
	salt: string;
}

/** AES-256-GCM sealing of credential rows under one master key. */
export class CredentialCipher {
	readonly #key: Buffer;

	/** @throws {Error} when `masterKey` is not 32 bytes. */
	constructor(masterKey: Uint8Array) {
		if (masterKey.byteLength !== KEY_BYTES) throw new Error(`Credential master key must be ${KEY_BYTES} bytes`);
		this.#key = Buffer.from(masterKey);
	}

	/** Seal `plaintext` under a fresh salt. */
	seal(plaintext: string): SealedCredential {
		const salt = randomBytes(SALT_BYTES);
		const { key, nonce } = this.#derive(salt);
		const cipher = createCipheriv("aes-256-gcm", key, nonce);
		const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
		return { data: data.toString("base64"), salt: salt.toString("base64") };
	}

	/**
	 * The plaintext of a {@link seal}ed row.
	 * @throws {Error} when the row was sealed under another master key or altered.
	 */
	open(sealed: SealedCredential): string {
		const bytes = Buffer.from(sealed.data, "base64");
		if (bytes.length < TAG_BYTES) throw new Error("Sealed credential is truncated");
		const { key, nonce } = this.#derive(Buffer.from(sealed.salt, "base64"));
		const decipher = createDecipheriv("aes-256-gcm", key, nonce);
		decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
		return Buffer.concat([decipher.update(bytes.subarray(0, bytes.length - TAG_BYTES)), decipher.final()]).toString(
			"utf8",
		);
	}

	#derive(salt: Buffer): { key: Buffer; nonce: Buffer } {
		const okm = Buffer.from(hkdfSync("sha256", this.#key, salt, HKDF_INFO, KEY_BYTES + NONCE_BYTES));
		return { key: okm.subarray(0, KEY_BYTES), nonce: okm.subarray(KEY_BYTES) };
	}
}

let unlocked: CredentialCipher | undefined;
let trusted: boolean | undefined;
let teamRead = false;
let team: string | null | undefined;
let vaultKeyMigration: Promise<void> | undefined;
const recordedVaultDbs = new Set<string>();

/**
 * Whether this process may reach the OS vault without a password dialog nobody
 * asked for. macOS grants a keychain item to the signer of the program that
 * stored it; an ad-hoc signed omp (every local build) has no signer, only a hash
 * that changes with each build, so each build would ask for the login password
 * again. Such builds leave the vault alone: they write credentials in plaintext
 * and read rows a signed build sealed as unopenable. Source runs execute signed
 * bun. Off macOS, or when the signature cannot be inspected, the vault is used.
 */
function vaultTrusted(): boolean {
	trusted ??= process.platform !== "darwin" || processTeamId() !== null;
	return trusted;
}

/** This process's signing Team ID: `null` when its signature has none, `undefined` when it cannot be inspected. */
function processTeamId(): string | null | undefined {
	if (teamRead) return team;
	teamRead = true;
	try {
		const libSystem = dlopen("libSystem.B.dylib", {
			csops: { args: [FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
		});
		try {
			// An 8-byte blob header, then the NUL-terminated 10-character Team ID.
			const blob = new Uint8Array(64);
			if (libSystem.symbols.csops(process.pid, CS_OPS_TEAMID, ptr(blob), blob.byteLength) !== 0) {
				team = null;
			} else {
				const end = blob.indexOf(0, 8);
				team = Buffer.from(blob.subarray(8, end === -1 ? blob.length : end)).toString("latin1");
			}
		} finally {
			libSystem.close();
		}
	} catch {
		team = undefined;
	}
	return team;
}

/**
 * Hand this build the vault entry a build of another signing team stored, once per machine and without a dialog.
 * macOS opens `sh.omp.agent` silently only to the team that stored it, so the first release signed by a new team would
 * ask for the login password, and an omp nobody watches (run by Overlord, on a server) would read every sealed login as
 * absent. Awaited before this process's first vault access, on macOS only; a failure is logged and leaves the vault as
 * it was, to be retried by the next process.
 */
function migrateVaultKey(): Promise<void> {
	if (process.platform !== "darwin") return Promise.resolve();
	vaultKeyMigration ??= runVaultKeyMigration().catch(error => {
		logger.warn("Could not move the credential master key to this build's signing team", {
			error: error instanceof Error ? error.message : String(error),
		});
	});
	return vaultKeyMigration;
}

/**
 * Where a key waiting to be stored in the vault is kept: `credential-key.migration` in the base config root, written by
 * `migrate-credential-key.sh export`, or by {@link runVaultKeyMigration} before it deletes the entry.
 */
function pendingKeyPath(): string {
	return path.join(getBaseConfigRoot(), "credential-key.migration");
}

/**
 * The entry is deleted only once the key it holds is known and saved to the pending key file ({@link pendingKeyPath}).
 * When this build can open the entry only through a dialog, that key is the one the previous team's omp
 * ({@link PREVIOUS_TEAM_OMP}) reads from it, which opens whatever the entry sealed; a pending key that differs from it is
 * stale: set aside as `credential-key.migration.stale-<time>`, never stored. A previous team's omp that fails is recorded
 * in `credential-key.reader-failed` ({@link recordReaderFailure}), and later processes of the same omp skip it rather
 * than wait on it again, up to {@link PREVIOUS_TEAM_OMP_TIMEOUT_MS} each: for good after a real failure, for
 * {@link READER_TIMEOUT_RECORD_MS} after a timeout (a Keychain still locked at boot); a newer omp, a reinstalled reader or
 * `omp auth key` ({@link readCredentialMasterKey}) runs it again. With no previous team's omp, or one that fails or is
 * skipped, a pending key is used only when it opens every sealed credential in every agent.db sharing the entry
 * ({@link vaultSealedDbs}, {@link sealedCredentialMismatch}); otherwise (a row it cannot open, a database that cannot
 * be read) it is refused once: set aside as `credential-key.migration.refused-<time>` and the entry kept, so later
 * processes do not check it again. The pending file and its directory reach the disk before the delete (`security`
 * deletes any team's entry without a dialog); the key is stored again by this build and the file removed once the vault
 * returns it.
 *
 * `credential-key.team` records this build's Team ID whenever the entry ends up in its hands: already readable without
 * a dialog (whatever moved it, and whether or not a previous team's omp is installed), absent (this build will create
 * it), or just taken over. Later processes read that one small file and stop. It is never written while the entry
 * stays another team's (no previous team's omp, one that failed, a refused pending key), so for a checker an absent
 * marker means "still another team's entry, or no migration ran" (another OS, a build without a Team ID).
 */
async function runVaultKeyMigration(): Promise<void> {
	const ownTeam = processTeamId();
	if (!ownTeam) return;
	const root = getBaseConfigRoot();
	const pending = pendingKeyPath();
	const marker = path.join(root, "credential-key.team");
	if ((await readKeyFile(pending)) === null && (await readTeamMarker(marker)) === ownTeam) return;
	const previousOmp = path.join(path.dirname(await fs.realpath(process.execPath)), "..", "libexec", PREVIOUS_TEAM_OMP);
	const readerRun = await previousTeamReaderRun(previousOmp);
	await fs.mkdir(root, { recursive: true, mode: 0o700 });
	// The lock vault key creation takes, held up to 60 s: the holder may be waiting on the previous team's omp.
	const lock = await acquireFileLock(path.join(root, "credential-key"), { retries: 600, retryDelayMs: 100 });
	try {
		const pendingKey = await readKeyFile(pending);
		if (pendingKey !== null && !isMasterKey(pendingKey)) {
			throw new Error(`${pending} does not hold a ${KEY_BYTES}-byte base64 master key: restore it, or delete it`);
		}
		if (pendingKey === null && (await readTeamMarker(marker)) === ownTeam) return;
		const entry = await probeVaultEntry();
		let key: string;
		if (entry.state === "held") {
			if (pendingKey !== null && pendingKey !== entry.key) await setAsideStaleKey(pending);
			else await fs.rm(pending, { force: true });
			await Bun.write(marker, `${ownTeam}\n`);
			return;
		}
		if (entry.state === "absent") {
			if (pendingKey === null) {
				await Bun.write(marker, `${ownTeam}\n`);
				return;
			}
			key = pendingKey;
		} else {
			let entryKey: string | undefined;
			let readerError: unknown;
			// Read under the lock: another process may have recorded a failure while this one waited for it.
			const runReader = readerRun !== null && !(await readerFailedBefore(readerRun));
			if (runReader) {
				try {
					entryKey = await readPreviousTeamKey(previousOmp);
				} catch (error) {
					readerError = error;
					await recordReaderFailure(readerRun, error);
				}
			}
			if (entryKey !== undefined) {
				if (pendingKey !== null && pendingKey !== entryKey) await setAsideStaleKey(pending);
				if (pendingKey !== entryKey) await writeKeyFile(pending, entryKey, false);
				key = entryKey;
			} else if (pendingKey === null) {
				if (runReader) throw readerError;
				return;
			} else {
				const mismatch = await sealedCredentialMismatch(pendingKey, await vaultSealedDbs());
				if (mismatch !== undefined) {
					const aside = await setAsideKey(pending, "refused");
					const reader =
						readerRun === null
							? ""
							: runReader
								? `, and ${readerError instanceof Error ? readerError.message : String(readerError)}`
								: `, and ${previousOmp} failed on an earlier start (${readerFailurePath()})`;
					logger.warn(
						`Kept the credential master key entry of another signing team: ${pending} ${mismatch}${reader}, so it may not be the key the entry holds. The file was moved to ${aside}; if it holds the entry's key, move it back and run migrate-credential-key.sh import`,
					);
					return;
				}
				key = pendingKey;
			}
		}
		// The key's only copy once the entry is gone: its bytes and its name in the directory must survive a power loss.
		await syncToDisk(pending);
		await syncToDisk(root);
		const deleted =
			await $`/usr/bin/security delete-generic-password -s ${VAULT_ENTRY.service} -a ${VAULT_ENTRY.name}`
				.quiet()
				.nothrow();
		if (deleted.exitCode !== 0 && deleted.exitCode !== SECURITY_ITEM_NOT_FOUND) {
			throw new Error(
				`security delete-generic-password exited ${deleted.exitCode} (${deleted.stderr.toString().trim()}); ${pending} keeps the key`,
			);
		}
		await Bun.secrets.set({ ...VAULT_ENTRY, value: key });
		if ((await Bun.secrets.get(VAULT_ENTRY)) !== key) {
			throw new Error(`the vault does not return the key just stored; ${pending} keeps it`);
		}
		await fs.rm(pending, { force: true });
		await Bun.write(marker, `${ownTeam}\n`);
		logger.info("Moved the credential master key to this build's signing team", { team: ownTeam });
	} finally {
		lock.release();
	}
}

/** Move a pending key file that is not the vault's key out of the way, keeping it: it may still open old rows. */
async function setAsideStaleKey(file: string): Promise<void> {
	const aside = await setAsideKey(file, "stale");
	logger.warn("Set aside a credential master key file that differs from the vault's key", { file: aside });
}

/** Rename `file` to `<file>.<reason>-<time>`; the new path. */
async function setAsideKey(file: string, reason: "stale" | "refused"): Promise<string> {
	const aside = `${file}.${reason}-${Date.now()}`;
	await fs.rename(file, aside);
	return aside;
}

/** `credential-key.reader-failed` in the base config root: the run of the previous team's omp that last failed. */
function readerFailurePath(): string {
	return path.join(getBaseConfigRoot(), "credential-key.reader-failed");
}

/**
 * What a run of the previous team's omp at `file` is recorded under when it fails: this omp's version, and the reader's
 * size and modification time, so a newer omp or a reinstalled reader runs it again. `null` when there is no reader.
 */
async function previousTeamReaderRun(file: string): Promise<string | null> {
	try {
		const { size, mtimeMs } = await fs.stat(file);
		return `${VERSION} ${size} ${mtimeMs}`;
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

/**
 * Whether `run` of the previous team's omp is the one {@link recordReaderFailure} recorded, and the record has not
 * expired. A record in another shape (an earlier omp's), or one expiring more than {@link READER_TIMEOUT_RECORD_MS}
 * ahead (hand-edited, or written before the clock went back), is no record.
 */
export async function readerFailedBefore(run: string): Promise<boolean> {
	let lines: string[];
	try {
		lines = (await Bun.file(readerFailurePath()).text()).split("\n", 2);
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
	if (lines[0] !== run) return false;
	const expiry = lines[1] ?? "";
	if (expiry === "expires never") return true;
	const until = expiry.startsWith("expires ") ? Date.parse(expiry.slice("expires ".length)) : Number.NaN;
	const now = Date.now();
	return until > now && until <= now + READER_TIMEOUT_RECORD_MS;
}

/**
 * Record, owner-only, that `run` of the previous team's omp failed with `error`: the run on the first line, then
 * `expires never` for a real failure or `expires <ISO time>` {@link READER_TIMEOUT_RECORD_MS} ahead for a
 * {@link PreviousTeamOmpTimeoutError}, then the error.
 */
export async function recordReaderFailure(run: string, error: unknown): Promise<void> {
	const file = readerFailurePath();
	const timedOut = error instanceof PreviousTeamOmpTimeoutError;
	const expiry = timedOut ? new Date(Date.now() + READER_TIMEOUT_RECORD_MS).toISOString() : "never";
	await writeKeyFile(
		file,
		`${run}\nexpires ${expiry}\n${error instanceof Error ? error.message : String(error)}`,
		false,
	);
	logger.warn(
		timedOut
			? `The previous signing team's omp timed out; recorded in ${file}, so starts of this omp skip it until ${expiry}. \`omp auth key\` runs it again`
			: `The previous signing team's omp failed; recorded in ${file}, so later starts of this omp skip it. A newer omp, or \`omp auth key\`, runs it again`,
	);
}

/**
 * Flush `file`, a file or a directory, to stable storage: `F_FULLFSYNC` on macOS, where `fsync` leaves the data in the
 * drive's cache; `fsync` elsewhere, and where the file system refuses `F_FULLFSYNC`.
 */
async function syncToDisk(file: string): Promise<void> {
	const handle = await fs.open(file, "r");
	try {
		if (process.platform === "darwin") {
			const libSystem = dlopen("libSystem.B.dylib", {
				fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
			});
			try {
				if (libSystem.symbols.fcntl(handle.fd, F_FULLFSYNC) === 0) return;
			} finally {
				libSystem.close();
			}
		}
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/**
 * Every agent.db that may hold rows sealed under the vault entry's key, which every agent dir and profile on this
 * machine shares: this process's; the default profile's and each named profile's under the base config root and under
 * the XDG data home (`$XDG_DATA_HOME/omp` and `~/.local/share/omp`); and each one an omp loading the vault key recorded
 * in `credential-key.dbs` ({@link recordVaultDb}), wherever `PI_CODING_AGENT_DIR` put it.
 */
export async function vaultSealedDbs(): Promise<string[]> {
	const root = getBaseConfigRoot();
	const dbs = new Set([getAgentDbPath(), path.join(root, "agent", "agent.db")]);
	for (const name of await listDirectory(path.join(root, "profiles"))) {
		dbs.add(path.join(root, "profiles", name, "agent", "agent.db"));
	}
	const dataHomes = new Set([path.join(os.homedir(), ".local", "share")]);
	if (Bun.env.XDG_DATA_HOME) dataHomes.add(path.resolve(Bun.env.XDG_DATA_HOME));
	for (const dataHome of dataHomes) {
		const app = path.join(dataHome, APP_NAME);
		dbs.add(path.join(app, "agent.db"));
		for (const name of await listDirectory(path.join(app, "profiles"))) {
			dbs.add(path.join(app, "profiles", name, "agent.db"));
		}
	}
	for (const file of await readVaultDbRegistry()) dbs.add(file);
	return [...dbs];
}

/** The entries of directory `dir`; none when it does not exist. */
async function listDirectory(dir: string): Promise<string[]> {
	try {
		return await fs.readdir(dir);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

/** `credential-key.dbs` in the base config root: the agent.db files omp loaded the vault key for, one path a line. */
function vaultDbRegistryPath(): string {
	return path.join(getBaseConfigRoot(), "credential-key.dbs");
}

async function readVaultDbRegistry(): Promise<string[]> {
	try {
		return (await Bun.file(vaultDbRegistryPath()).text()).split("\n").filter(line => path.isAbsolute(line));
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

/**
 * Add `dbPath` to `credential-key.dbs` unless it is listed, so a takeover of the vault entry by another signing team
 * ({@link runVaultKeyMigration}) checks it wherever it lives. macOS only: the entry changes team there alone.
 */
async function recordVaultDb(dbPath: string): Promise<void> {
	if (process.platform !== "darwin" || !path.isAbsolute(dbPath) || dbPath.includes("\n")) return;
	if (recordedVaultDbs.has(dbPath)) return;
	recordedVaultDbs.add(dbPath);
	try {
		if ((await readVaultDbRegistry()).includes(dbPath)) return;
		const registry = vaultDbRegistryPath();
		await fs.mkdir(path.dirname(registry), { recursive: true, mode: 0o700 });
		// One short O_APPEND write: concurrent recorders add whole lines, at worst one twice.
		await fs.appendFile(registry, `${dbPath}\n`, { mode: 0o600 });
	} catch (error) {
		logger.warn("Could not record an agent.db sealed under the credential master key", {
			dbPath,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/**
 * Why `key` may not be the vault entry's key, or `undefined` when it opens every sealed credential, at least one, in
 * `dbs`. A database that exists but cannot be read counts against the key: the takeover it guards cannot be undone.
 */
export async function sealedCredentialMismatch(key: string, dbs: Iterable<string>): Promise<string | undefined> {
	const cipher = new CredentialCipher(Buffer.from(key, "base64"));
	let checked = 0;
	for (const file of dbs) {
		if (!(await Bun.file(file).exists())) continue;
		let rows: SealedCredential[];
		try {
			rows = await readSealedRows(file);
		} catch (error) {
			return `cannot be checked against ${file}, which cannot be read (${error instanceof Error ? error.message : String(error)})`;
		}
		try {
			for (const row of rows) cipher.open(row);
		} catch {
			return `does not open the sealed credentials in ${file}`;
		}
		checked += rows.length;
	}
	return checked === 0 ? `cannot be checked: no agent.db holds a sealed credential` : undefined;
}

/**
 * The sealed credentials and user secrets in the agent.db at `file`. Read-only first; a WAL database whose sidecar
 * files a read-only connection cannot recreate fails with `SQLITE_CANTOPEN` or one of its extended codes, and is then
 * opened read-write, never created (as `mnemopi/config.ts` probes its banks).
 */
async function readSealedRows(file: string): Promise<SealedCredential[]> {
	try {
		return querySealedRows(new Database(file, { readonly: true }));
	} catch (error) {
		if (!(error instanceof SQLiteError) || (error.errno & 0xff) !== SQLITE_CANTOPEN) throw error;
		logger.warn("Opening an agent.db read-write for the credential key check: a read-only open failed", {
			file,
			error: error.message,
			wal: await Bun.file(`${file}-wal`).exists(),
			shm: await Bun.file(`${file}-shm`).exists(),
		});
		return querySealedRows(new Database(file, { readwrite: true, create: false }));
	}
}

function querySealedRows(opened: Database): SealedCredential[] {
	using db = opened;
	const rows: SealedCredential[] = [];
	for (const table of ["auth_credentials", "user_secrets"]) {
		const known = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null;
		if (!known) continue;
		rows.push(...(db.query(`SELECT data, salt FROM ${table} WHERE salt IS NOT NULL`).all() as SealedCredential[]));
	}
	return rows;
}

/** The Team ID `credential-key.team` records; `null` when there is none. */
async function readTeamMarker(file: string): Promise<string | null> {
	try {
		return (await Bun.file(file).text()).trim();
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

/**
 * The vault entry as this build reads it with Keychain dialogs turned off for the process
 * (`SecKeychainSetUserInteractionAllowed`): `"dialog"` when only a dialog would open it (another team's entry, or a
 * locked keychain). Bun.secrets rejects a refused read rather than returning `null`, so `"absent"` means no entry.
 */
async function probeVaultEntry(): Promise<{ state: "held"; key: string } | { state: "absent" | "dialog" }> {
	const security = dlopen("/System/Library/Frameworks/Security.framework/Security", {
		SecKeychainSetUserInteractionAllowed: { args: [FFIType.u8], returns: FFIType.i32 },
	});
	try {
		const status = security.symbols.SecKeychainSetUserInteractionAllowed(0);
		if (status !== 0) throw new Error(`SecKeychainSetUserInteractionAllowed(false) failed with OSStatus ${status}`);
		try {
			const key = await Bun.secrets.get(VAULT_ENTRY);
			return key === null ? { state: "absent" } : { state: "held", key };
		} catch {
			return { state: "dialog" };
		} finally {
			security.symbols.SecKeychainSetUserInteractionAllowed(1);
		}
	} finally {
		security.close();
	}
}

/** The previous team's omp was killed after {@link PREVIOUS_TEAM_OMP_TIMEOUT_MS}: likely a Keychain still locked, not a broken reader. */
export class PreviousTeamOmpTimeoutError extends Error {
	constructor(file: string, timeoutMs: number) {
		super(`${file} auth key printed no master key within ${timeoutMs} ms and was killed`);
		this.name = "PreviousTeamOmpTimeoutError";
	}
}

/**
 * The master key the previous team's omp at `file` prints (`omp auth key`), reading the entry that team stored.
 * It runs in its own session and process group: at `timeoutMs` the whole group is SIGKILLed and its pipes stop being
 * read, so neither a descendant it left in the group nor one in another session holding stdout outlasts the timeout.
 * @throws {PreviousTeamOmpTimeoutError} when it runs past `timeoutMs`; {@link Error} when it prints no key.
 */
export async function readPreviousTeamKey(file: string, timeoutMs = PREVIOUS_TEAM_OMP_TIMEOUT_MS): Promise<string> {
	const child = ptree.spawn([file, "auth", "key"], { timeout: timeoutMs, detached: true });
	const { stdout, stderr, exitCode, exitError } = await child.wait({ allowNonZero: true, allowAbort: true });
	const key = stdout.trim();
	// A reader that printed its key and exited as the timer fired still counts: the key, not the timer, decides.
	if (exitCode === 0 && isMasterKey(key)) return key;
	if (exitError instanceof ptree.TimeoutError) throw new PreviousTeamOmpTimeoutError(file, timeoutMs);
	const signal = child.proc.signalCode;
	const reason = signal ? `killed by ${signal}` : `exit ${exitCode}`;
	throw new Error(`${file} auth key printed no master key (${reason}): ${stderr.trim().split("\n").at(-1) ?? ""}`);
}

/** Whether `value` is a master key as the vault and key files hold it: 32 bytes, base64. */
function isMasterKey(value: string): boolean {
	const key = Buffer.from(value, "base64");
	return key.length === KEY_BYTES && key.toString("base64") === value;
}

/**
 * Whether storing a vault entry can land without a dialog. macOS resolves the
 * user's keychains under `$HOME`; with HOME overridden (test harnesses spawning
 * the CLI, sandboxes) there is no default keychain, reads quietly find nothing,
 * and a store pops "Keychain Not Found" instead of failing.
 */
async function vaultWritable(): Promise<boolean> {
	if (process.platform !== "darwin") return true;
	return Bun.file(path.join(os.homedir(), "Library", "Keychains", "login.keychain-db")).exists();
}

/**
 * `OMP_CREDENTIAL_KEY_FILE`, resolved; `undefined` when unset or empty, and in
 * test processes, which never use a key file they inherited from the host.
 */
function credentialKeyFile(): string | undefined {
	if (TEST_PROCESS) return undefined;
	const value = Bun.env.OMP_CREDENTIAL_KEY_FILE?.trim();
	return value ? path.resolve(value) : undefined;
}

/** The master key `file` holds, base64; `null` when the file does not exist. */
async function readKeyFile(file: string): Promise<string | null> {
	try {
		return (await fs.readFile(file, "utf8")).trim();
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

/**
 * Write `value` to `file`, owner-only (a key file, or the {@link readerFailurePath reader record}), never leaving a
 * partial file readable: a temporary file is linked into place (`exclusive`: fails with `EEXIST` when `file` exists) or
 * renamed over it.
 */
async function writeKeyFile(file: string, value: string, exclusive: boolean): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	const handle = await fs.open(temporary, "wx", 0o600);
	try {
		try {
			await handle.writeFile(`${value}\n`);
			// No partial key under the final name after a crash; runVaultKeyMigration flushes further before a delete.
			await handle.sync();
		} finally {
			await handle.close();
		}
		if (exclusive) await fs.link(temporary, file);
		else await fs.rename(temporary, file);
	} finally {
		await fs.rm(temporary, { force: true });
	}
}

/**
 * The cipher for the master key in `file` ({@link credentialKeyFile}); with
 * `create`, a missing file first gets a fresh key. Of two processes creating it
 * at once, the first link wins and both seal under its key. `undefined` when the
 * file is missing and `create` is not set.
 * @throws {Error} when the file cannot be read or does not hold a 32-byte base64 key.
 */
export async function loadCredentialKeyFile(
	file: string,
	options: { create?: boolean } = {},
): Promise<CredentialCipher | undefined> {
	let stored = await readKeyFile(file);
	if (stored === null && options.create) {
		try {
			await writeKeyFile(file, randomBytes(KEY_BYTES).toString("base64"), true);
		} catch (error) {
			if (!isEexist(error)) throw error;
		}
		stored = await readKeyFile(file);
	}
	if (stored === null) return undefined;
	if (!isMasterKey(stored)) {
		throw new Error(
			`The credential master key file ${file} (OMP_CREDENTIAL_KEY_FILE) does not hold a ${KEY_BYTES}-byte base64 key: restore it, or delete it to start a new key (credentials sealed under the old one then need a new login)`,
		);
	}
	const { mode } = await fs.stat(file);
	if (mode & 0o077) {
		logger.warn(
			`The credential master key file ${file} (OMP_CREDENTIAL_KEY_FILE) is readable by other users (mode ${(mode & 0o777).toString(8)}): run chmod 600 on it`,
		);
	}
	return new CredentialCipher(Buffer.from(stored, "base64"));
}

/**
 * The cipher for the master key in {@link credentialKeyFile the key file} when
 * one is set, else in the OS credential vault; with `create`, a missing key is
 * generated and stored first. Memoized once found. `undefined` when the vault is
 * unavailable or, without `create`, holds no key, or when another process is
 * still creating it. Without a key file, test processes and
 * {@link vaultTrusted untrusted} builds get no cipher. `dbPath` names the
 * agent.db the key opens or seals; a vault key's is recorded for a later change
 * of signing team ({@link recordVaultDb}).
 * @throws {Error} when the key file is unreadable or malformed.
 */
export async function loadCredentialCipher(
	options: { create?: boolean; dbPath?: string } = {},
): Promise<CredentialCipher | undefined> {
	const keyFile = credentialKeyFile();
	if (!keyFile && options.dbPath && !TEST_PROCESS && vaultTrusted()) await recordVaultDb(options.dbPath);
	if (unlocked) return unlocked;
	if (keyFile) {
		unlocked = await loadCredentialKeyFile(keyFile, options);
		return unlocked;
	}
	if (TEST_PROCESS || !vaultTrusted()) return undefined;
	await migrateVaultKey();
	try {
		let stored = await Bun.secrets.get(VAULT_ENTRY);
		if (stored === null && options.create && (await vaultWritable())) stored = await createVaultKey();
		if (stored === null) return undefined;
		const key = Buffer.from(stored, "base64");
		if (key.length !== KEY_BYTES) {
			logger.warn("The credential master key in the OS vault is malformed; credentials stay unencrypted", {
				service: VAULT_ENTRY.service,
				name: VAULT_ENTRY.name,
			});
			return undefined;
		}
		unlocked = new CredentialCipher(key);
		return unlocked;
	} catch (error) {
		logger.debug("OS credential vault unavailable; credentials stay unencrypted", { error });
		return undefined;
	}
}

/**
 * Store a fresh master key in the vault unless another process stored one first;
 * the stored key, base64, or `null` when the creation lock cannot be taken.
 * Two first runs creating keys at once would each seal rows under a key the other
 * overwrote, so creation is serialized across processes by a file lock under the
 * base config root, which every profile and agent dir shares like the vault entry
 * does. Never a database lock: a vault call can wait on a keyring prompt for as
 * long as the user leaves it, and a write lock held that long blocks every other
 * omp (#21953).
 */
async function createVaultKey(): Promise<string | null> {
	const root = getBaseConfigRoot();
	await fs.mkdir(root, { recursive: true, mode: 0o700 });
	let lock: FileLockHandle;
	try {
		lock = await acquireFileLock(path.join(root, "credential-key"));
	} catch (error) {
		logger.warn("Could not take the credential master key creation lock; credentials stay unencrypted", {
			error,
		});
		return null;
	}
	try {
		// A migration that failed after deleting the entry left its key there: a fresh key would bury it.
		if (process.platform === "darwin" && (await readKeyFile(pendingKeyPath())) !== null) {
			logger.warn("A credential master key waits in credential-key.migration; not creating a new one");
			return null;
		}
		const stored = await Bun.secrets.get(VAULT_ENTRY);
		if (stored !== null) return stored;
		await Bun.secrets.set({ ...VAULT_ENTRY, value: randomBytes(KEY_BYTES).toString("base64") });
		// Seal under what the vault returns, not what was handed to it.
		return await Bun.secrets.get(VAULT_ENTRY);
	} finally {
		lock.release();
	}
}

/**
 * Whether this host can hold the master key without asking anyone: always with
 * a {@link credentialKeyFile key file}; else a read of the (possibly missing)
 * vault entry, which never prompts, must succeed. Headless hosts (SSH sessions,
 * CI, Linux without a display), tests and {@link vaultTrusted untrusted} builds
 * answer `false` without touching the vault.
 */
export async function credentialVaultAvailable(): Promise<boolean> {
	if (credentialKeyFile()) return true;
	const env = Bun.env;
	const headless =
		Boolean(env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT || env.CI) ||
		(process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY);
	if (TEST_PROCESS || headless || !vaultTrusted()) return false;
	await migrateVaultKey();
	try {
		await Bun.secrets.get(VAULT_ENTRY);
		return true;
	} catch (error) {
		logger.debug("OS credential vault unavailable; new credentials stay unencrypted", { error });
		return false;
	}
}

/**
 * The master key in the {@link credentialKeyFile key file} or the OS vault,
 * base64, for moving it to another machine (`omp auth key`); `null` when there
 * is none yet. Asked for on purpose, so a previous signing team's omp that
 * failed on an earlier start ({@link recordReaderFailure}) is run again.
 * @throws {Error} when the vault is unavailable, or in a test process.
 */
export async function readCredentialMasterKey(): Promise<string | null> {
	if (TEST_PROCESS) throw new Error("The OS credential vault is off limits to tests");
	const keyFile = credentialKeyFile();
	if (keyFile) return readKeyFile(keyFile);
	if (process.platform === "darwin") await fs.rm(readerFailurePath(), { force: true });
	await migrateVaultKey();
	return Bun.secrets.get(VAULT_ENTRY);
}

/**
 * Replace the master key in the {@link credentialKeyFile key file} or the OS
 * vault and use it for the rest of this process.
 * `SqliteAuthCredentialStore.rekey` calls it before writing the re-sealed rows.
 * @throws {Error} when the key cannot be stored, or in a test process.
 */
export async function storeCredentialMasterKey(masterKey: Uint8Array): Promise<CredentialCipher> {
	if (TEST_PROCESS) throw new Error("The OS credential vault is off limits to tests");
	const cipher = new CredentialCipher(masterKey);
	const value = Buffer.from(masterKey).toString("base64");
	const keyFile = credentialKeyFile();
	if (keyFile) {
		await writeKeyFile(keyFile, value, false);
	} else {
		await migrateVaultKey();
		await Bun.secrets.set({ ...VAULT_ENTRY, value });
	}
	unlocked = cipher;
	return cipher;
}

/** The cipher an earlier {@link loadCredentialCipher} found in this process; lets synchronous openers read sealed rows. */
export function unlockedCredentialCipher(): CredentialCipher | undefined {
	return unlocked;
}
