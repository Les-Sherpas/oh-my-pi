import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { tapGithub } from "./tap-github";

const checkTag = path.join(import.meta.dir, "check-tag.sh");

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

describe("check-tag.sh", () => {
	let dir: string | undefined;
	afterEach(async () => {
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	});

	async function repoWithBranch(): Promise<{ onBranch: string; offBranch: string }> {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "check-tag-"));
		const git = (...args: string[]) => $`git -c user.name=t -c user.email=t@t ${args}`.cwd(dir!).quiet();
		await git("init", "-q", "-b", "spare-cycles");
		await git("commit", "-q", "--allow-empty", "-m", "on branch");
		const onBranch = (await git("rev-parse", "HEAD").text()).trim();
		await git("switch", "-q", "-c", "stray");
		await git("commit", "-q", "--allow-empty", "-m", "off branch");
		const offBranch = (await git("rev-parse", "HEAD").text()).trim();
		await git("remote", "add", "origin", dir!);
		return { onBranch, offBranch };
	}

	test("accepts a commit on spare-cycles", async () => {
		const { onBranch } = await repoWithBranch();
		expect((await $`bash ${checkTag} ${onBranch}`.cwd(dir!).quiet().nothrow()).exitCode).toBe(0);
	});

	test("refuses a tagged commit that is not on spare-cycles", async () => {
		const { offBranch } = await repoWithBranch();
		const result = await $`bash ${checkTag} ${offBranch}`.cwd(dir!).quiet().nothrow();
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toContain("not on origin/spare-cycles");
	});
});
