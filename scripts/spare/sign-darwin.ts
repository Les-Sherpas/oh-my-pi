/**
 * Signs the fork's darwin binaries with the fork's Developer ID Application identity, and verifies them before anything
 * ships.
 *
 * Why the team is checked: omp seals stored logins (provider OAuth, MCP OAuth, named secrets) under a master key kept in
 * the login Keychain (`sh.omp.agent` / `credential-key`, packages/ai/src/auth/credential-cipher.ts). macOS lets read that
 * item only the programs whose designated requirement is in its access list and whose Team ID is in its partition list;
 * omp itself refuses the vault when its signature carries no Team ID (an ad-hoc build, whose hash changes every build,
 * would prompt for the login password on each upgrade). So:
 *   - an ad-hoc or unsigned fork build cannot open any credential: every MCP server goes 401, provider logins vanish;
 *   - a build signed by another team or identifier than the previous one prompts again for Keychain access.
 * Every fork release is therefore signed by the team in `APPLE_TEAM_ID` ({@link signingTeamId}, the team notarization
 * submits as) with identifier `omp-<target>`, which keeps the designated requirement identical across releases: the access
 * granted once survives every upgrade. Only a Developer ID Application certificate can be notarized, so no other ships.
 */
import { X509Certificate } from "node:crypto";
import * as path from "node:path";
import { $ } from "bun";
import { REPO_ROOT } from "./version";

/** The common-name prefix of Apple's certificate for distributing outside the App Store, the only one notarization takes. */
export const DEVELOPER_ID_APPLICATION = "Developer ID Application: ";
const ENTITLEMENTS = path.join(REPO_ROOT, "scripts", "macos-entitlements.plist");

/**
 * The Team ID every fork darwin binary is signed by: `APPLE_TEAM_ID`, the `release` environment secret notarization uses.
 * @throws when it is unset, since no binary may ship without a team to check it against.
 */
export function signingTeamId(): string {
	const team = Bun.env.APPLE_TEAM_ID;
	if (!team) {
		throw new Error(
			"APPLE_TEAM_ID is not set: it names the Apple team the darwin binaries are signed and notarized by (FORK.md, Signing)",
		);
	}
	return team;
}

/** The code signing identifier of a darwin target's binary; part of the designated requirement the Keychain trusts. */
export function darwinSigningIdentifier(target: string): string {
	return `omp-${target}`;
}

/** What `codesign -dvv` reports about a binary's signature. */
export interface CodeSignature {
	identifier: string | undefined;
	/** `undefined` for ad-hoc and unsigned binaries (`TeamIdentifier=not set`). */
	teamIdentifier: string | undefined;
	/** The leaf certificate's common name (the first `Authority=` line); `undefined` when ad-hoc or unsigned. */
	authority: string | undefined;
	adhoc: boolean;
	hardenedRuntime: boolean;
}

/** Parses the stderr of `codesign -dvv <file>`. */
export function parseCodesignDisplay(output: string): CodeSignature {
	const field = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(output)?.[1]?.trim();
	const team = field("TeamIdentifier");
	return {
		identifier: field("Identifier"),
		teamIdentifier: team && team !== "not set" ? team : undefined,
		authority: field("Authority"),
		adhoc: field("Signature") === "adhoc",
		hardenedRuntime: /^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*\bruntime\b/m.test(output),
	};
}

/** Why `signature` must not ship as `target`'s binary signed by `team`, or `undefined` when it may. */
export function darwinSignatureProblem(signature: CodeSignature, target: string, team: string): string | undefined {
	const consequence =
		"omp would not open the credentials an earlier fork build sealed (every MCP server 401, provider logins gone)";
	if (signature.adhoc || !signature.teamIdentifier) {
		return `omp-${target} is ${signature.adhoc ? "ad-hoc signed" : "not signed by a team"}: ${consequence}`;
	}
	if (signature.teamIdentifier !== team) {
		return `omp-${target} is signed by team ${signature.teamIdentifier}, not the fork's ${team}: macOS would ask for Keychain access again and ${consequence} until it is granted`;
	}
	if (!signature.authority?.startsWith(DEVELOPER_ID_APPLICATION)) {
		return `omp-${target} is signed by "${signature.authority}", not a Developer ID Application certificate: Apple's notary service refuses it and Gatekeeper warns on download`;
	}
	const identifier = darwinSigningIdentifier(target);
	if (signature.identifier !== identifier) {
		return `omp-${target} has signing identifier ${signature.identifier}, not ${identifier}: the Keychain access granted to earlier releases names ${identifier}`;
	}
	if (!signature.hardenedRuntime) return `omp-${target} is signed without the hardened runtime`;
	return undefined;
}

/**
 * The SHA-1 of the codesigning identity to sign with: `SPARE_CODESIGN_IDENTITY` (a SHA-1 or a name codesign accepts)
 * when set, else the one valid Developer ID Application identity in the keychain search list whose certificate is issued
 * to `team`.
 * @throws when none or several match, naming what was found.
 */
export async function findSigningIdentity(team: string): Promise<string> {
	if (process.platform !== "darwin") throw new Error("darwin binaries are signed on macOS (codesign)");
	const override = Bun.env.SPARE_CODESIGN_IDENTITY;
	if (override) return override;
	const listing = await $`security find-identity -v -p codesigning`.quiet().text();
	const identities = [...listing.matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"(.+)"$/gm)].map(m => ({
		sha: m[1],
		name: m[2],
	}));
	const matching: string[] = [];
	for (const { sha, name } of identities) {
		if (name.startsWith(DEVELOPER_ID_APPLICATION) && (await certificateTeam(name, sha)) === team) matching.push(sha);
	}
	if (matching.length === 1) return matching[0];
	const found = identities.map(i => `${i.sha} "${i.name}"`).join(", ") || "none";
	throw new Error(
		matching.length === 0
			? `no Developer ID Application identity of team ${team} in the keychain search list (found: ${found}); import the fork's signing identity (scripts/spare/import-signing-identity.sh) or set SPARE_CODESIGN_IDENTITY`
			: `several Developer ID Application identities of team ${team} (${matching.join(", ")}); pick one with SPARE_CODESIGN_IDENTITY`,
	);
}

/** The OU (Team ID) of the certificate named `name` whose SHA-1 is `sha`. */
async function certificateTeam(name: string, sha: string): Promise<string | undefined> {
	const output = await $`security find-certificate -a -Z -p -c ${name}`.quiet().nothrow().text();
	for (const block of output.split(/^SHA-256 hash:/m)) {
		if (!new RegExp(`^SHA-1 hash: ${sha}$`, "m").test(block)) continue;
		const pem = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(block)?.[0];
		if (!pem) continue;
		return /^OU=(.+)$/m.exec(new X509Certificate(pem).subject)?.[1];
	}
	return undefined;
}

/** Re-signs `file` (the `target` binary) with `identity`, hardened runtime, a secure timestamp and omp's entitlements. */
export async function signDarwinBinary(file: string, target: string, identity: string): Promise<void> {
	await $`codesign --force --sign ${identity} --identifier ${darwinSigningIdentifier(target)} --options runtime --timestamp --entitlements ${ENTITLEMENTS} ${file}`.quiet();
}

/** @throws when `file` is not a valid signature fit to ship as `target` signed by `team` ({@link darwinSignatureProblem}). */
export async function verifyDarwinBinary(file: string, target: string, team: string): Promise<void> {
	if (process.platform !== "darwin") throw new Error(`verifying omp-${target}'s signature needs macOS (codesign)`);
	const strict = await $`codesign --verify --strict ${file}`.quiet().nothrow();
	if (strict.exitCode !== 0) {
		throw new Error(`omp-${target} has no valid signature: ${strict.stderr.toString().trim()}`);
	}
	const display = await $`codesign -dvv ${file}`.quiet().nothrow();
	const problem = darwinSignatureProblem(parseCodesignDisplay(display.stderr.toString()), target, team);
	if (problem) throw new Error(`refusing to ship: ${problem}`);
}
