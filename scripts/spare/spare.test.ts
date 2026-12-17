import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { darwinSignatureProblem, parseCodesignDisplay, verifyDarwinBinary } from "./sign-darwin";
import { tapGithub } from "./tap-github";
import { linuxFormulaSha, type TapRelease } from "./tap-release";

const checkTag = path.join(import.meta.dir, "check-tag.sh");
const linuxReleaseTree = path.join(import.meta.dir, "linux-release-tree.sh");
const checkReleaseCommit = path.join(import.meta.dir, "check-release-commit.sh");

describe("tapGithub", () => {
	const answering = (status: number): typeof fetch =>
		(async () => new Response("body", { status })) as unknown as typeof fetch;

	test("returns the expected 404 of a lookup so the caller can create the release", async () => {
		const response = await tapGithub("t", answering(404)).request("https://x/releases/tags/v", {}, true);
		expect(response.status).toBe(404);
	});

	test("fails on a 404 nobody expected, e.g. an upload to a missing release", async () => {
		await expect(tapGithub("t", answering(404)).request("https://x/assets", { method: "POST" })).rejects.toThrow(
			"POST https://x/assets: HTTP 404",
		);
	});

	test("fails on a refused formula PUT even when 404 is allowed elsewhere", async () => {
		await expect(
			tapGithub("t", answering(422)).request("https://x/contents", { method: "PUT" }, true),
		).rejects.toThrow("HTTP 422");
	});
});

describe("linuxFormulaSha", () => {
	const sha = "ab".repeat(32);
	const releaseWith = (digest: string | null): TapRelease => ({
		id: 1,
		assets: [
			{ id: 2, name: "omp-linux-x64", digest },
			{ id: 3, name: "omp-linux-arm64", digest: `sha256:${"cd".repeat(32)}` },
		],
	});
	const resolve = (release: TapRelease | undefined, dryRun: boolean) =>
		linuxFormulaSha(release, "omp-linux-x64", "omp-v19.4.9-spare.5", "Les-Sherpas/homebrew-tap", dryRun);

	test("takes the publishing run's sha256 from the asset's digest on the tap release, not another asset's", () => {
		expect(resolve(releaseWith(`sha256:${sha}`), false)).toBe(sha);
	});

	test("prints a placeholder in a dry run that cannot read the release, where the darwin dist holds no Linux sums", () => {
		expect(resolve(undefined, true)).toBe(
			"<sha256 of omp-linux-x64 on omp-v19.4.9-spare.5, not readable in this dry run>",
		);
	});

	test("refuses to publish a formula whose Linux asset is missing or carries no sha256 digest", () => {
		expect(() => resolve(undefined, false)).toThrow("has no omp-linux-x64 with a sha256 digest (got no asset)");
		expect(() => resolve(releaseWith(null), false)).toThrow("(got no asset)");
		expect(() => resolve(releaseWith("sha512:00"), false)).toThrow("(got sha512:00)");
	});
});

describe("check-tag.sh", () => {
	let dir: string | undefined;
	afterEach(async () => {
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	});

	async function repoWithBranch(): Promise<{ onBranch: string; offBranch: string }> {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "check-tag-"));
		const git = (...args: string[]) => $`git -c user.name=t -c user.email=t@t ${args}`.cwd(dir!).quiet();
		await git("init", "-q", "-b", "les-sherpas");
		await git("commit", "-q", "--allow-empty", "-m", "on branch");
		const onBranch = (await git("rev-parse", "HEAD").text()).trim();
		await git("switch", "-q", "-c", "stray");
		await git("commit", "-q", "--allow-empty", "-m", "off branch");
		const offBranch = (await git("rev-parse", "HEAD").text()).trim();
		await git("remote", "add", "origin", dir!);
		return { onBranch, offBranch };
	}

	test("accepts a commit on les-sherpas", async () => {
		const { onBranch } = await repoWithBranch();
		expect((await $`bash ${checkTag} ${onBranch}`.cwd(dir!).quiet().nothrow()).exitCode).toBe(0);
	});

	test("refuses a tagged commit that is not on les-sherpas", async () => {
		const { offBranch } = await repoWithBranch();
		const result = await $`bash ${checkTag} ${offBranch}`.cwd(dir!).quiet().nothrow();
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toContain("not on origin/les-sherpas");
	});

	// A depth-1 clone of les-sherpas, as Woodpecker clones on Linux agents, with a tag fetched into it.
	async function shallowCloneWithTag(onBranch: boolean): Promise<{ clone: string; tagged: string }> {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "check-tag-"));
		const source = path.join(dir, "source");
		const clone = path.join(dir, "clone");
		const git = (cwd: string, ...args: string[]) => $`git -c user.name=t -c user.email=t@t ${args}`.cwd(cwd).quiet();
		await fs.mkdir(source);
		await git(source, "init", "-q", "-b", "les-sherpas");
		await git(source, "commit", "-q", "--allow-empty", "-m", "base");
		if (!onBranch) await git(source, "switch", "-q", "-c", "stray");
		await git(source, "commit", "-q", "--allow-empty", "-m", "tagged");
		const tagged = (await git(source, "rev-parse", "HEAD").text()).trim();
		await git(source, "tag", "v1.0.0-spare.1");
		if (!onBranch) await git(source, "switch", "-q", "les-sherpas");
		for (const n of [1, 2, 3, 4]) await git(source, "commit", "-q", "--allow-empty", "-m", `later ${n}`);
		await git(dir, "clone", "-q", "--depth", "1", "--no-tags", "--branch", "les-sherpas", `file://${source}`, clone);
		await git(clone, "fetch", "-q", "--no-tags", "origin", "+refs/tags/v1.0.0-spare.1:refs/tags/v1.0.0-spare.1");
		return { clone, tagged };
	}

	test("accepts a commit on les-sherpas older than a shallow clone's depth", async () => {
		const { clone, tagged } = await shallowCloneWithTag(true);
		const result = await $`bash ${checkTag} ${tagged}`.cwd(clone).quiet().nothrow();
		expect(result.stderr.toString()).toBe("");
		expect(result.exitCode).toBe(0);
	});

	test("refuses a commit off les-sherpas in a shallow clone once the branch's history is complete", async () => {
		const { clone, tagged } = await shallowCloneWithTag(false);
		const result = await $`bash ${checkTag} ${tagged}`.cwd(clone).quiet().nothrow();
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toContain("not on origin/les-sherpas");
	});
});

describe("linux-release-tree.sh", () => {
	let dir: string | undefined;
	afterEach(async () => {
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	});

	test("checks out a release tag from a shallow clone of les-sherpas with no credentials", async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "release-tree-"));
		const source = path.join(dir, "source");
		const clone = path.join(dir, "clone");
		const git = (cwd: string, ...args: string[]) => $`git -c user.name=t -c user.email=t@t ${args}`.cwd(cwd).quiet();
		await fs.mkdir(path.join(source, "scripts/spare"), { recursive: true });
		await fs.copyFile(checkTag, path.join(source, "scripts/spare/check-tag.sh"));
		await git(source, "init", "-q", "-b", "les-sherpas");
		await git(source, "add", ".");
		await git(source, "commit", "-q", "-m", "upstream release");
		await git(source, "tag", "v1.0.0");
		await git(source, "commit", "-q", "--allow-empty", "-m", "patch");
		const tagged = (await git(source, "rev-parse", "HEAD").text()).trim();
		await git(source, "tag", "v1.0.0-spare.1");
		await git(source, "commit", "-q", "--allow-empty", "-m", "later");
		await git(dir, "clone", "-q", "--depth", "1", "--no-tags", "--branch", "les-sherpas", `file://${source}`, clone);

		const result = await $`bash ${linuxReleaseTree}`
			.cwd(clone)
			.env({ ...process.env, CI_PIPELINE_EVENT: "tag", CI_COMMIT_TAG: "v1.0.0-spare.1" })
			.quiet()
			.nothrow();
		expect(result.stderr.toString()).not.toContain("FATAL");
		expect(result.exitCode).toBe(0);
		expect(await Bun.file(path.join(clone, "release.env")).text()).toBe(
			"TAG=v1.0.0-spare.1\nVERSION=1.0.0-spare.1\n",
		);
		expect((await git(path.join(clone, "release-tree"), "rev-parse", "HEAD").text()).trim()).toBe(tagged);
	});

	// les-sherpas: v1.0.0 (upstream), the commit to dry-run (untagged), a later one; v1.0.0-spare.1 is released on another
	// commit, so a COMMIT build may name 1.0.0-spare.2 but never 1.0.0-spare.1.
	async function cloneWithUntaggedCommit(): Promise<{ clone: string; commit: string }> {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "release-commit-"));
		const source = path.join(dir, "source");
		const clone = path.join(dir, "clone");
		const git = (cwd: string, ...args: string[]) => $`git -c user.name=t -c user.email=t@t ${args}`.cwd(cwd).quiet();
		await fs.mkdir(path.join(source, "scripts/spare"), { recursive: true });
		await fs.copyFile(checkTag, path.join(source, "scripts/spare/check-tag.sh"));
		await fs.copyFile(checkReleaseCommit, path.join(source, "scripts/spare/check-release-commit.sh"));
		await git(source, "init", "-q", "-b", "les-sherpas");
		await git(source, "add", ".");
		await git(source, "commit", "-q", "-m", "upstream release");
		await git(source, "tag", "v1.0.0");
		await git(source, "commit", "-q", "--allow-empty", "-m", "released");
		await git(source, "tag", "v1.0.0-spare.1");
		await git(source, "commit", "-q", "--allow-empty", "-m", "to dry-run");
		const commit = (await git(source, "rev-parse", "HEAD").text()).trim();
		await git(source, "commit", "-q", "--allow-empty", "-m", "later");
		await git(dir, "clone", "-q", "--depth", "1", "--no-tags", "--branch", "les-sherpas", `file://${source}`, clone);
		return { clone, commit };
	}

	test("checks out an untagged les-sherpas commit as the unreleased release its VERSION names", async () => {
		const { clone, commit } = await cloneWithUntaggedCommit();
		const result = await $`bash ${linuxReleaseTree}`
			.cwd(clone)
			.env({
				...process.env,
				CI_PIPELINE_EVENT: "manual",
				TAG: "",
				COMMIT: commit,
				VERSION: "1.0.0-spare.2",
				DRY_RUN: "true",
			})
			.quiet()
			.nothrow();
		expect(result.stderr.toString()).not.toContain("FATAL");
		expect(result.exitCode).toBe(0);
		expect(await Bun.file(path.join(clone, "release.env")).text()).toBe(
			"TAG=v1.0.0-spare.2\nVERSION=1.0.0-spare.2\n",
		);
		const tree = path.join(clone, "release-tree");
		expect((await $`git rev-parse HEAD`.cwd(tree).quiet().text()).trim()).toBe(commit);
		expect((await $`git tag --list v1.0.0-spare.2`.cwd(clone).quiet().text()).trim()).toBe("");
	});

	test.each([
		["a run that would not be a dry run", { DRY_RUN: "false" }, "a dry run only"],
		["a TAG beside the commit", { TAG: "v1.0.0-spare.1" }, "not both"],
		["a version already tagged", { VERSION: "1.0.0-spare.1" }, "already released"],
	])("refuses a COMMIT build with %s, before checking anything out", async (_, override, diagnostic) => {
		const { clone, commit } = await cloneWithUntaggedCommit();
		const result = await $`bash ${linuxReleaseTree}`
			.cwd(clone)
			.env({
				...process.env,
				CI_PIPELINE_EVENT: "manual",
				TAG: "",
				COMMIT: commit,
				VERSION: "1.0.0-spare.2",
				DRY_RUN: "true",
				...override,
			})
			.quiet()
			.nothrow();
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toContain(diagnostic);
		expect(fs.stat(path.join(clone, "release-tree"))).rejects.toThrow("ENOENT");
	});
});

describe("darwin release signatures", () => {
	const TEAM = "2A799699M5";
	const DEVELOPER_ID = `Authority=Developer ID Application: Les Sherpas (${TEAM})`;
	const display = (identifier: string, flags: string, signature: string, team: string, authority = DEVELOPER_ID) =>
		[
			`Executable=/tmp/${identifier}`,
			`Identifier=${identifier}`,
			"Format=Mach-O thin (arm64)",
			`CodeDirectory v=20500 size=2285244 flags=${flags} hashes=71403+7 location=embedded`,
			signature,
			"Info.plist=not bound",
			authority,
			"Authority=Developer ID Certification Authority",
			"Authority=Apple Root CA",
			`TeamIdentifier=${team}`,
			"Sealed Resources=none",
		].join("\n");
	const fork = display("omp-darwin-arm64", "0x10000(runtime)", "Signature size=4779", TEAM);
	const adhoc = display("omp-darwin-arm64", "0x2(adhoc)", "Signature=adhoc", "not set", "");
	const stock = display("omp-darwin-arm64", "0x10000(runtime)", "Signature size=8964", "VTLHGQC72S");

	test("ships a hardened-runtime binary signed by the fork's team under its target identifier", () => {
		expect(darwinSignatureProblem(parseCodesignDisplay(fork), "darwin-arm64", TEAM)).toBeUndefined();
	});

	test.each([
		["an ad-hoc build", adhoc, "darwin-arm64", "ad-hoc signed"],
		["another team's build", stock, "darwin-arm64", "team VTLHGQC72S"],
		["another target's identifier", fork, "darwin-x64", "signing identifier omp-darwin-arm64"],
		[
			"the team's Apple Development certificate",
			display(
				"omp-darwin-arm64",
				"0x10000(runtime)",
				"Signature size=4779",
				TEAM,
				`Authority=Apple Development: Loup Peluso (${TEAM})`,
			),
			"darwin-arm64",
			"not a Developer ID Application certificate",
		],
		[
			"a build without the hardened runtime",
			display("omp-darwin-arm64", "0x0(none)", "Signature size=4779", TEAM),
			"darwin-arm64",
			"hardened runtime",
		],
	])("refuses %s", (_label, output, target, reason) => {
		expect(darwinSignatureProblem(parseCodesignDisplay(output), target, TEAM)).toContain(reason);
	});

	test.skipIf(process.platform !== "darwin")("refuses to ship a real ad-hoc signed binary", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "spare-sign-"));
		try {
			const file = path.join(dir, "omp-darwin-arm64");
			await fs.copyFile("/usr/bin/true", file);
			await $`codesign --force --sign - --identifier omp-darwin-arm64 ${file}`.quiet();
			await expect(verifyDarwinBinary(file, "darwin-arm64", TEAM)).rejects.toThrow(
				"refusing to ship: omp-darwin-arm64 is ad-hoc signed",
			);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});

describe("linux-apt-wait.sh", () => {
	const script = path.join(import.meta.dir, "linux-apt-wait.sh");
	const TAG = "v1.0.0-spare.4";
	const SHA = "0123456789abcdef0123456789abcdef01234567";
	let dir: string | undefined;

	afterEach(async () => {
		if (dir) await fs.rm(dir, { recursive: true, force: true });
		dir = undefined;
	});

	/**
	 * Runs the wait against a fake GitHub: the runs list holds run 41 for an older tag on the same commit and run 42 for
	 * TAG; each read of run 42's jobs answers the next of `jobStates` ("<status> <conclusion>", the last one repeats).
	 * `sleep` only counts its calls.
	 */
	async function waitFor(jobStates: string[], waitMinutes = 100) {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "spare-apt-wait-"));
		const bin = path.join(dir, "bin");
		await fs.mkdir(bin);
		const runs = {
			workflow_runs: [
				{ id: 41, run_number: 7, head_branch: "v1.0.0-spare.3" },
				{ id: 42, run_number: 6, head_branch: TAG },
			],
		};
		await Bun.write(path.join(dir, "runs.json"), JSON.stringify(runs));
		await Bun.write(path.join(dir, "states"), `${jobStates.join("\n")}\n`);
		const shim = async (name: string, body: string) => {
			const file = path.join(bin, name);
			await Bun.write(file, `#!/bin/bash\n${body}\n`);
			await fs.chmod(file, 0o755);
		};
		await shim(
			"curl",
			`url="\${@: -1}"
case "$url" in
  *"/workflows/fork-release.yml/runs?event=push&head_sha=${SHA}&"*) cat "${dir}/runs.json" ;;
  */runs/42/jobs*)
    state=$(head -n1 "${dir}/states")
    [ "$(wc -l <"${dir}/states")" -le 1 ] || { tail -n +2 "${dir}/states" >"${dir}/states.next" && mv "${dir}/states.next" "${dir}/states"; }
    printf '{"jobs":[{"name":"darwin","status":"queued","conclusion":null},{"name":"linux","status":"%s","conclusion":%s}]}' \\
      "\${state% *}" "$([ "\${state#* }" = null ] && echo null || echo "\\"\${state#* }\\"")" ;;
  *) echo "unexpected $url" >&2; exit 22 ;;
esac`,
		);
		await shim("sleep", `echo x >>"${dir}/slept"`);
		const result = await $`bash ${script} ${TAG} ${SHA}`
			.env({ ...process.env, PATH: `${bin}:/usr/bin:/bin`, DEB_WAIT_MINUTES: String(waitMinutes) })
			.quiet()
			.nothrow();
		const slept = (await Bun.file(path.join(dir, "slept")).exists())
			? (await Bun.file(path.join(dir, "slept")).text()).split("\n").filter(Boolean).length
			: 0;
		return { exitCode: result.exitCode, stderr: result.stderr.toString(), slept };
	}

	test("waits while the tag's linux job runs and succeeds once it succeeded", async () => {
		const { exitCode, slept } = await waitFor(["queued null", "in_progress null", "completed success"]);
		expect(exitCode).toBe(0);
		expect(slept).toBe(2);
	});

	test("fails at once, with the run's link, when the tag's linux job failed", async () => {
		const { exitCode, stderr, slept } = await waitFor(["completed failure"]);
		expect(exitCode).toBe(1);
		expect(slept).toBe(0);
		expect(stderr).toContain("ended failure");
		expect(stderr).toContain("https://github.com/Les-Sherpas/oh-my-pi/actions/runs/42");
	});

	test("fails at the deadline while the job still runs, naming its state", async () => {
		const { exitCode, stderr } = await waitFor(["in_progress null"], 0);
		expect(exitCode).toBe(1);
		expect(stderr).toContain("after 0 min");
		expect(stderr).toContain("in_progress");
	});
});

describe("migrate-credential-key.sh", () => {
	const script = path.join(import.meta.dir, "migrate-credential-key.sh");
	const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
	let home: string | undefined;

	afterEach(async () => {
		if (home) await fs.rm(home, { recursive: true, force: true });
		home = undefined;
	});

	/** A PATH of shims for omp, security, codesign and sqlite3 that log every call to `calls`. */
	async function shims(version: string, team: string) {
		home = await fs.mkdtemp(path.join(os.tmpdir(), "spare-migrate-"));
		const bin = path.join(home, "bin");
		await fs.mkdir(bin);
		await Bun.write(path.join(home, "vault"), `${KEY}\n`);
		const shim = async (name: string, body: string) => {
			const file = path.join(bin, name);
			await Bun.write(
				file,
				`#!/bin/bash
echo "${name} $*" >>"${home}/calls"
${body}
`,
			);
			await fs.chmod(file, 0o755);
		};
		await shim(
			"omp",
			`case "$*" in
  --version) echo "omp/${version}" ;;
  "auth key") cat "${home}/vault" ;;
  "auth key -") cat >"${home}/vault" ;;
esac`,
		);
		await shim("security", `rm -f "${home}/vault"`);
		await shim("codesign", `echo "TeamIdentifier=${team}" >&2`);
		await shim("sqlite3", `touch "${home}/db.pre-fork-migration"`);
		const env = {
			...process.env,
			HOME: home,
			PATH: `${bin}:/usr/bin:/bin`,
			OMP_KEY_MIGRATION_FILE: path.join(home, "key.migration"),
			OMP_AGENT_DB: path.join(home, "db"),
		};
		const run = (phase: string) => $`bash ${script} ${phase}`.env(env).quiet().nothrow();
		const calls = async () => (await Bun.file(path.join(home!, "calls")).text()).trim().split("\n");
		return { run, calls, keyfile: env.OMP_KEY_MIGRATION_FILE };
	}

	test("export saves the key owner-only and import re-stores it under the fork only after the old item is gone", async () => {
		const stock = await shims("19.4.9", "VTLHGQC72S");
		expect((await stock.run("export")).exitCode).toBe(0);
		expect((await fs.stat(stock.keyfile)).mode & 0o777).toBe(0o600);
		expect(await Bun.file(stock.keyfile).text()).toBe(`${KEY}\n`);

		const fork = await shims("19.4.9-spare.2", "2A799699M5");
		await fs.writeFile(fork.keyfile, `${KEY}\n`);
		const result = await fork.run("import");
		expect(result.exitCode).toBe(0);
		const calls = await fork.calls();
		const deleted = calls.findIndex(c => c.startsWith("security delete-generic-password -s sh.omp.agent"));
		const stored = calls.indexOf("omp auth key -");
		expect(deleted).toBeGreaterThan(-1);
		expect(stored).toBeGreaterThan(deleted);
		expect(await Bun.file(fork.keyfile).exists()).toBe(false);
	});

	test.each([
		["a stock build", "19.4.9", "VTLHGQC72S", "is not a fork build"],
		["a fork build signed by the stock team", "19.4.9-spare.2", "VTLHGQC72S", "signed by the stock team"],
		["an unsigned fork build", "19.4.9-spare.2", "", "signed by no team"],
	])("import refuses %s before touching the Keychain", async (_label, version, team, reason) => {
		const { run, calls, keyfile } = await shims(version, team);
		await fs.writeFile(keyfile, `${KEY}\n`);
		const result = await run("import");
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toContain(reason);
		expect((await calls()).some(c => c.startsWith("security"))).toBe(false);
		expect(await Bun.file(keyfile).exists()).toBe(true);
	});
});
