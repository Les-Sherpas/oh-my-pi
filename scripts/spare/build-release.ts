#!/usr/bin/env bun
/**
 * Builds the fork's standalone omp binaries for one fork version into dist/spare/<version>/, with SHA256SUMS.
 *
 * Usage: bun scripts/spare/build-release.ts <upstream>-spare.<n> [--targets darwin-arm64,linux-x64]
 *
 * Darwin targets must build on macOS: each is signed with the fork's Developer ID Application identity of the team in
 * APPLE_TEAM_ID (sign-darwin.ts: Team ID and identifier stay the same across releases, so omp keeps reading the
 * credentials it sealed in the Keychain) and verified; the build fails before compiling when that identity is missing,
 * and never writes an ad-hoc darwin binary. Notarization is a separate step (notarize-darwin.sh).
 * The workspace package.json versions and the fetched addons are restored or removed afterwards.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $ } from "bun";
import { fetchUpstreamNative } from "./fetch-natives";
import { findSigningIdentity, signDarwinBinary, signingTeamId, verifyDarwinBinary } from "./sign-darwin";
import { FORMULA_TARGETS, parseForkVersion, REPO_ROOT, stampWorkspaceVersions } from "./version";

const fork = parseForkVersion(process.argv[2]);
const targetsFlag = process.argv.indexOf("--targets");
const targets = targetsFlag >= 0 ? process.argv[targetsFlag + 1].split(",") : [...FORMULA_TARGETS];
const darwinTargets = targets.filter(t => t.startsWith("darwin-"));
if (darwinTargets.length > 0 && process.platform !== "darwin") {
	throw new Error(`${darwinTargets.join(", ")} must build on macOS (codesign)`);
}
const signingTeam = darwinTargets.length > 0 ? signingTeamId() : undefined;
const signingIdentity = signingTeam ? await findSigningIdentity(signingTeam) : undefined;

const upstreamTag = `v${fork.upstream}`;
if ((await $`git rev-parse -q --verify refs/tags/${upstreamTag}`.cwd(REPO_ROOT).quiet().nothrow()).exitCode !== 0) {
	await $`git fetch --no-tags origin refs/tags/${upstreamTag}:refs/tags/${upstreamTag}`.cwd(REPO_ROOT);
}
const rustDrift = (
	await $`git diff --name-only ${upstreamTag} HEAD -- crates Cargo.toml Cargo.lock`.cwd(REPO_ROOT).text()
).trim();
if (rustDrift) {
	throw new Error(
		`the stack changes Rust sources since ${upstreamTag}, so upstream's npm natives no longer match it:\n${rustDrift}\n` +
			"build the natives from source (bun run build:native per target) before shipping this stack",
	);
}

const outDir = path.join(REPO_ROOT, "dist", "spare", fork.version);
await fs.mkdir(outDir, { recursive: true });
const restoreVersions = await stampWorkspaceVersions(fork);
const fetchedAddons: string[] = [];
try {
	for (const target of targets) {
		const addon = await fetchUpstreamNative(target, fork.upstream);
		fetchedAddons.push(addon);
		await $`bun scripts/stamp-native-version.ts ${addon} --version ${fork.version}`.cwd(REPO_ROOT);
	}
	await $`bun scripts/ci-release-build-binaries.ts --targets ${targets.join(",")}`
		.cwd(REPO_ROOT)
		.env({ ...process.env, PI_FORK: "les-sherpas" });
} finally {
	await restoreVersions();
	for (const addon of fetchedAddons) await fs.rm(addon, { force: true });
}

const sums: string[] = [];
for (const target of targets) {
	const name = `omp-${target}`;
	const dest = path.join(outDir, name);
	await fs.rename(path.join(REPO_ROOT, "packages", "coding-agent", "binaries", name), dest);
	if (signingIdentity && signingTeam && darwinTargets.includes(target)) {
		await signDarwinBinary(dest, target, signingIdentity);
		await verifyDarwinBinary(dest, target, signingTeam);
	}
	const sha = new Bun.CryptoHasher("sha256").update(await fs.readFile(dest)).digest("hex");
	sums.push(`${sha}  ${name}`);
}
await Bun.write(path.join(outDir, "SHA256SUMS"), `${sums.join("\n")}\n`);
console.log(`built ${fork.version} into ${outDir}:\n${sums.join("\n")}`);
