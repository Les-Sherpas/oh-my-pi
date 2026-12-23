#!/usr/bin/env bun
/**
 * Publishes the darwin binaries of a built fork release (dist/spare/<version>/ from build-release.ts) to the Les-Sherpas
 * tap, the private tap Overlord and Mimic also ship through, then writes Formula/omp.rb from omp.rb.template. The tap's
 * `omp-v<version>` release and its Linux assets come from the joined release lane. The formula uses GitHub's actual
 * Linux asset digests, which must match the digests verified by that lane. Darwin binaries upload before the formula.
 *
 * Usage: APPLE_TEAM_ID=<team> HOMEBREW_TAP_TOKEN=<token with Les-Sherpas/homebrew-tap contents read-write> \
 *          bun scripts/spare/publish-tap.ts <upstream>-spare.<n> [--dry-run]
 * Publishing also requires LINUX_X64_SHA and LINUX_ARM64_SHA from the release's publish-linux job.
 * --dry-run prints the formula and touches nothing; without HOMEBREW_TAP_TOKEN it shows the Linux sha256 as placeholders.
 * Refuses (dry run included) when a darwin binary differs from SHA256SUMS or is not signed by the fork's Developer ID
 * Application identity of the team in APPLE_TEAM_ID (sign-darwin.ts): an ad-hoc omp cannot open the credentials earlier
 * fork builds sealed. Runs on macOS.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { signingTeamId, verifyDarwinBinary } from "./sign-darwin";
import { tapGithub } from "./tap-github";
import { linuxFormulaSha, TapRelease } from "./tap-release";
import { FORMULA_TARGETS, parseForkVersion, REPO_ROOT } from "./version";

const TAP_REPO = "Les-Sherpas/homebrew-tap";
const API = `https://api.github.com/repos/${TAP_REPO}`;

const ContentsFile = type({ sha: "string" });

const fork = parseForkVersion(process.argv[2]);
const dryRun = process.argv.includes("--dry-run");
const releaseTag = `omp-v${fork.version}`;
const distDir = path.join(REPO_ROOT, "dist", "spare", fork.version);
const darwinTargets = FORMULA_TARGETS.filter(target => target.startsWith("darwin-"));
const signingTeam = signingTeamId();

const token = Bun.env.HOMEBREW_TAP_TOKEN;
if (!token && !dryRun)
	throw new Error(`HOMEBREW_TAP_TOKEN is not set: it must push contents and releases to ${TAP_REPO}`);
const github = token ? tapGithub(token).request : undefined;

const found = github ? await github(`${API}/releases/tags/${releaseTag}`, {}, true) : undefined;
const release = found && found.status !== 404 ? TapRelease.assert(await found.json()) : undefined;

const shaByAsset = new Map<string, string>();
for (const line of (await Bun.file(path.join(distDir, "SHA256SUMS")).text()).split("\n")) {
	const [sha, name] = line.split(/\s+/);
	if (sha && name) shaByAsset.set(name, sha);
}
let formula = await Bun.file(path.join(import.meta.dir, "omp.rb.template")).text();
formula = formula.replaceAll("{{VERSION}}", fork.version);
for (const target of FORMULA_TARGETS) {
	const asset = `omp-${target}`;
	let sha: string;
	if (darwinTargets.includes(target)) {
		const listed = shaByAsset.get(asset);
		if (!listed) throw new Error(`${distDir}/SHA256SUMS has no ${asset}: build every darwin target first`);
		const file = path.join(distDir, asset);
		const actual = new Bun.CryptoHasher("sha256").update(await fs.readFile(file)).digest("hex");
		if (actual !== listed)
			throw new Error(`${file} has sha256 ${actual}, but SHA256SUMS says ${listed}: rebuild the release`);
		await verifyDarwinBinary(file, target, signingTeam);
		sha = listed;
	} else {
		sha = linuxFormulaSha(release, asset, releaseTag, TAP_REPO, dryRun);
		if (!dryRun) {
			const expected = target === "linux-x64" ? Bun.env.LINUX_X64_SHA : Bun.env.LINUX_ARM64_SHA;
			if (sha !== expected) throw new Error(`${TAP_REPO}@${releaseTag} has no attested digest for ${asset}`);
		}
	}
	formula = formula
		.replaceAll(`{{URL:${target}}}`, `https://github.com/${TAP_REPO}/releases/download/${releaseTag}/${asset}`)
		.replaceAll(`{{SHA256:${target}}}`, sha);
}
if (dryRun) {
	console.log(formula);
	process.exit(0);
}
if (!github || !release)
	throw new Error(`${TAP_REPO} has no release ${releaseTag}: fork-release.yml's publish-linux job creates it`);

for (const target of darwinTargets) {
	const asset = `omp-${target}`;
	const stale = release.assets.find(a => a.name === asset);
	if (stale) await github(`${API}/releases/assets/${stale.id}`, { method: "DELETE" });
	const upload = `https://uploads.github.com/repos/${TAP_REPO}/releases/${release.id}/assets?name=${asset}`;
	await github(upload, {
		method: "POST",
		headers: { "Content-Type": "application/octet-stream" },
		body: await fs.readFile(path.join(distDir, asset)),
	});
	console.log(`uploaded ${asset} to ${TAP_REPO}@${releaseTag}`);
}

const current = await github(`${API}/contents/Formula/omp.rb`, {}, true);
const previousSha = current.status === 404 ? undefined : ContentsFile.assert(await current.json()).sha;
await github(`${API}/contents/Formula/omp.rb`, {
	method: "PUT",
	body: JSON.stringify({
		message: `omp ${fork.version}`,
		content: Buffer.from(formula).toString("base64"),
		...(previousSha ? { sha: previousSha } : {}),
	}),
});
console.log(`wrote Formula/omp.rb for ${fork.version} to ${TAP_REPO}`);
