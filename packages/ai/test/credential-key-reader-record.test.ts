/**
 * The record of a previous signing team's omp that failed (`credential-key.reader-failed`): a real failure skips the
 * reader for good, a timeout only for a day, and the record is owner-only like the key files.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	PreviousTeamOmpTimeoutError,
	readerFailedBefore,
	readPreviousTeamKey,
	recordReaderFailure,
} from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { getConfigDirName, TempDir } from "@oh-my-pi/pi-utils";

const DAY_MS = 24 * 60 * 60 * 1000;
const run = "19.4.9-spare.6 1234 1700000000000";

function reader(dir: string, body: string): string {
	const file = path.join(dir, "omp-previous-signing-team");
	fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return file;
}

describe("previous signing team's omp failure record", () => {
	let home: TempDir;
	let record: string;

	beforeEach(() => {
		home = TempDir.createSync("pi-credential-reader-record-");
		vi.spyOn(os, "homedir").mockReturnValue(home.path());
		record = path.join(home.path(), getConfigDirName(), "credential-key.reader-failed");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		home.removeSync();
	});

	it("tells a reader killed by its timeout from one that exits without a key", async () => {
		const slow = reader(home.path(), "exec sleep 30");
		const timedOut = readPreviousTeamKey(slow, 200);
		await expect(timedOut).rejects.toBeInstanceOf(PreviousTeamOmpTimeoutError);

		const broken = reader(home.path(), "echo locked >&2; exit 1");
		const failed = await readPreviousTeamKey(broken, 5_000).catch((error: unknown) => error);
		expect(failed).not.toBeInstanceOf(PreviousTeamOmpTimeoutError);
		expect((failed as Error).message).toEndWith("printed no master key (exit 1): locked");
	});

	it("returns the key of a reader that exited with it as its timer fired", async () => {
		const key = Buffer.alloc(32, 7).toString("base64");
		// The shell exits 0 at once; the background sleep holds stdout open past the 200 ms timer.
		const finished = reader(home.path(), `echo ${key}; sleep 1 &`);
		expect(await readPreviousTeamKey(finished, 200)).toBe(key);
	});

	it("kills what a timed-out reader started in its process group", async () => {
		const survived = path.join(home.path(), "survived");
		// The subshell holds stdout; were it left alive it would create the file a second later.
		const forking = reader(home.path(), `(sleep 1; touch "${survived}") &\nwait`);
		await expect(readPreviousTeamKey(forking, 200)).rejects.toBeInstanceOf(PreviousTeamOmpTimeoutError);
		// A real process's clock, which fake timers cannot advance: wait past the moment it would have touched the file.
		await Bun.sleep(1_500);
		expect(fs.existsSync(survived)).toBe(false);
	});

	it("rejects within its timeout while a backgrounded sleep 30 in another session holds stdout", async () => {
		const pidFile = path.join(home.path(), "escaped.pid");
		// Like a daemon: setsid leaves the reader's process group and the exiting subshell reparents the sleep, so no
		// group or tree kill reaches it and only no longer reading the pipe ends the wait. The reader holds stdout until
		// perl has escaped (its pid file is renamed into place after setsid), so the timeout never lands before the escape.
		const escaping = reader(
			home.path(),
			`(perl -MPOSIX -e 'POSIX::setsid(); open(my $f, ">", "$ARGV[0].tmp"); print $f $$; close $f; rename("$ARGV[0].tmp", $ARGV[0]); sleep 30' "${pidFile}" &)\nuntil [ -f "${pidFile}" ]; do sleep 0.01; done\nexec sleep 30`,
		);
		const started = Date.now();
		try {
			await expect(readPreviousTeamKey(escaping, 1_500)).rejects.toBeInstanceOf(PreviousTeamOmpTimeoutError);
			expect(Date.now() - started).toBeLessThan(3_500);
		} finally {
			// Absent only when perl started too slowly to escape and died with the reader's group.
			if (fs.existsSync(pidFile)) {
				const pid = Number(fs.readFileSync(pidFile, "utf8"));
				if (pid > 1) process.kill(pid, "SIGKILL");
			}
		}
	});

	it("skips a reader that timed out for a day only, and writes the record owner-only", async () => {
		const now = Date.now();
		await recordReaderFailure(run, new PreviousTeamOmpTimeoutError("/opt/omp-previous-signing-team", 30_000));

		expect(fs.statSync(record).mode & 0o777).toBe(0o600);
		expect(await readerFailedBefore(run)).toBe(true);
		vi.spyOn(Date, "now").mockReturnValue(now + DAY_MS - 60_000);
		expect(await readerFailedBefore(run)).toBe(true);
		vi.spyOn(Date, "now").mockReturnValue(now + DAY_MS + 60_000);
		expect(await readerFailedBefore(run)).toBe(false);
	});

	it("skips a reader that failed for good, for this run only, replacing a world-readable record", async () => {
		fs.mkdirSync(path.dirname(record), { recursive: true });
		fs.writeFileSync(record, `${run}\nan earlier omp's record: the error on the second line\n`, { mode: 0o644 });
		expect(await readerFailedBefore(run)).toBe(false);

		await recordReaderFailure(run, new Error("printed no master key (exit 1)"));

		expect(fs.statSync(record).mode & 0o777).toBe(0o600);
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 365 * DAY_MS);
		expect(await readerFailedBefore(run)).toBe(true);
		expect(await readerFailedBefore("19.4.9-spare.7 1234 1700000000000")).toBe(false);
	});

	it("ignores a record expiring more than a day ahead", async () => {
		fs.mkdirSync(path.dirname(record), { recursive: true });
		const farAhead = new Date(Date.now() + 30 * DAY_MS).toISOString();
		fs.writeFileSync(record, `${run}\nexpires ${farAhead}\ntimed out\n`, { mode: 0o600 });
		expect(await readerFailedBefore(run)).toBe(false);
	});
});
