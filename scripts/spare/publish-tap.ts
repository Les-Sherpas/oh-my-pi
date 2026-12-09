#!/usr/bin/env bun
/**
 * Publishes a built fork release (dist/spare/<version>/ from build-release.ts) to the Les-Sherpas tap, the private tap
 * Overlord and Mimic also ship through: uploads every formula binary to the tap's `omp-v<version>` release, then writes
 * Formula/omp.rb from omp.rb.template. The binaries upload before the formula moves, so it never names a missing asset.
 *
 * Usage: HOMEBREW_TAP_TOKEN=<token with Les-Sherpas/homebrew-tap contents read-write> \
 *          bun scripts/spare/publish-tap.ts <upstream>-spare.<n> [--dry-run]
 * --dry-run prints the formula and touches nothing.
 * Refuses (dry run included) when an asset differs from SHA256SUMS or a darwin binary is not signed by the fork's
 * pinned identity (sign-darwin.ts): an ad-hoc omp cannot open the credentials earlier fork builds sealed. Runs on macOS.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { verifyDarwinBinary } from "./sign-darwin";
import { tapGithub } from "./tap-github";
import { FORMULA_TARGETS, parseForkVersion, REPO_ROOT } from "./version";

const TAP_REPO = "Les-Sherpas/homebrew-tap";
const API = `https://api.github.com/repos/${TAP_REPO}`;

const Release = type({ id: "number", assets: type({ id: "number", name: "string" }).array() });
const ContentsFile = type({ sha: "string" });

const fork = parseForkVersion(process.argv[2]);
const dryRun = process.argv.includes("--dry-run");
const releaseTag = `omp-v${fork.version}`;
const distDir = path.join(REPO_ROOT, "dist", "spare", fork.version);

const shaByAsset = new Map<string, string>();
for (const line of (await Bun.file(path.join(distDir, "SHA256SUMS")).text()).split("\n")) {
	const [sha, name] = line.split(/\s+/);
	if (sha && name) shaByAsset.set(name, sha);
}
let formula = await Bun.file(path.join(import.meta.dir, "omp.rb.template")).text();
formula = formula.replaceAll("{{VERSION}}", fork.version);
for (const target of FORMULA_TARGETS) {
	const asset = `omp-${target}`;
	const sha = shaByAsset.get(asset);
	if (!sha) throw new Error(`${distDir}/SHA256SUMS has no ${asset}: build every formula target first`);
	const file = path.join(distDir, asset);
	const actual = new Bun.CryptoHasher("sha256").update(await fs.readFile(file)).digest("hex");
	if (actual !== sha) throw new Error(`${file} has sha256 ${actual}, but SHA256SUMS says ${sha}: rebuild the release`);
	if (target.startsWith("darwin-")) await verifyDarwinBinary(file, target);
	formula = formula
		.replaceAll(`{{URL:${target}}}`, `https://github.com/${TAP_REPO}/releases/download/${releaseTag}/${asset}`)
		.replaceAll(`{{SHA256:${target}}}`, sha);
}
if (dryRun) {
	console.log(formula);
	process.exit(0);
}

const token = Bun.env.HOMEBREW_TAP_TOKEN;
if (!token) throw new Error(`HOMEBREW_TAP_TOKEN is not set: it must push contents and releases to ${TAP_REPO}`);
const github = tapGithub(token).request;

let found = await github(`${API}/releases/tags/${releaseTag}`, {}, true);
if (found.status === 404) {
	found = await github(`${API}/releases`, {
		method: "POST",
		body: JSON.stringify({
			tag_name: releaseTag,
			name: `omp ${fork.version}`,
			body: `omp ${fork.version}, built from https://github.com/spare-cycles/oh-my-pi/releases/tag/v${fork.version}`,
		}),
	});
}
const release = Release.assert(await found.json());

for (const target of FORMULA_TARGETS) {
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
