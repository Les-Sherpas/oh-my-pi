#!/usr/bin/env bun
/**
 * Publishes the darwin binaries of a built fork release (dist/spare/<version>/ from build-release.ts) to the Les-Sherpas
 * tap, the private tap Overlord and Mimic also ship through, then writes Formula/omp.rb from omp.rb.template. The tap's
 * `omp-v<version>` release and its Linux binaries come from linux-deb.yaml, which runs first and on its own: the formula
 * takes their sha256 from the release (the asset digest GitHub computes), so the darwin build never gates the Linux
 * assets. The darwin binaries upload before the formula moves, so it never names a missing asset.
 *
 * Usage: HOMEBREW_TAP_TOKEN=<token with Les-Sherpas/homebrew-tap contents read-write> \
 *          bun scripts/spare/publish-tap.ts <upstream>-spare.<n> [--dry-run]
 * --dry-run prints the formula and touches nothing; without HOMEBREW_TAP_TOKEN it shows the Linux sha256 as placeholders.
 * Refuses (dry run included) when a darwin binary differs from SHA256SUMS or is not signed by the fork's pinned identity
 * (sign-darwin.ts): an ad-hoc omp cannot open the credentials earlier fork builds sealed. Runs on macOS.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { verifyDarwinBinary } from "./sign-darwin";
import { tapGithub } from "./tap-github";
import { FORMULA_TARGETS, parseForkVersion, REPO_ROOT } from "./version";

const TAP_REPO = "Les-Sherpas/homebrew-tap";
const API = `https://api.github.com/repos/${TAP_REPO}`;

const Release = type({
	id: "number",
	assets: type({ id: "number", name: "string", "digest?": "string | null" }).array(),
});
const ContentsFile = type({ sha: "string" });

const fork = parseForkVersion(process.argv[2]);
const dryRun = process.argv.includes("--dry-run");
const releaseTag = `omp-v${fork.version}`;
const distDir = path.join(REPO_ROOT, "dist", "spare", fork.version);
const darwinTargets = FORMULA_TARGETS.filter(target => target.startsWith("darwin-"));

const token = Bun.env.HOMEBREW_TAP_TOKEN;
if (!token && !dryRun)
	throw new Error(`HOMEBREW_TAP_TOKEN is not set: it must push contents and releases to ${TAP_REPO}`);
const github = token ? tapGithub(token).request : undefined;

const found = github ? await github(`${API}/releases/tags/${releaseTag}`, {}, true) : undefined;
const release = found && found.status !== 404 ? Release.assert(await found.json()) : undefined;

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
		await verifyDarwinBinary(file, target);
		sha = listed;
	} else {
		const digest = release?.assets.find(a => a.name === asset)?.digest;
		const fromRelease = digest && /^sha256:([0-9a-f]{64})$/.exec(digest)?.[1];
		if (fromRelease) sha = fromRelease;
		else if (dryRun) sha = `<sha256 of ${asset} on ${releaseTag}, not readable in this dry run>`;
		else {
			throw new Error(
				`${TAP_REPO}@${releaseTag} has no ${asset} with a sha256 digest (got ${digest ?? "no asset"}): linux-deb.yaml builds and attaches the Linux binaries, and release.yaml runs after it`,
			);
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
if (!github || !release) throw new Error(`${TAP_REPO} has no release ${releaseTag}: linux-deb.yaml creates it`);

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
