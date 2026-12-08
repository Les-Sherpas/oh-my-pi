/**
 * The spare-cycles fork's version scheme: `<upstream>-spare.<n>` (e.g. `19.4.9-spare.1`), tagged `v<upstream>-spare.<n>`
 * on the `spare-cycles` branch. The branch keeps upstream's `version` fields; a release stamps the fork version into
 * every workspace package.json at build time only, so the patch stack never conflicts on a version bump.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";

export const REPO_ROOT = path.join(import.meta.dir, "..", "..");

/** The targets the tap formula ships, as `ci-release-build-binaries.ts` ids. */
export const FORMULA_TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] as const;

const VersionedManifest = type({ "version?": "string" });

export interface ForkVersion {
	/** `19.4.9-spare.1` */
	version: string;
	/** `19.4.9`: the upstream release tag (`v19.4.9`) the stack sits on. */
	upstream: string;
}

export function parseForkVersion(text: string | undefined): ForkVersion {
	const match = text ? /^v?((\d+\.\d+\.\d+)-spare\.\d+)$/.exec(text) : null;
	if (!match) throw new Error(`fork version must be <major.minor.patch>-spare.<n> (e.g. 19.4.9-spare.1), got ${text}`);
	return { version: match[1], upstream: match[2] };
}

/** Stamps `fork.version` into every workspace package.json at `fork.upstream`; returns a function restoring them. */
export async function stampWorkspaceVersions(fork: ForkVersion): Promise<() => Promise<void>> {
	const originals = new Map<string, string>();
	const packagesDir = path.join(REPO_ROOT, "packages");
	for (const entry of await fs.readdir(packagesDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const manifestPath = path.join(packagesDir, entry.name, "package.json");
		let text: string;
		try {
			text = await Bun.file(manifestPath).text();
		} catch {
			continue;
		}
		if (VersionedManifest.assert(JSON.parse(text)).version !== fork.upstream) continue;
		originals.set(manifestPath, text);
		await Bun.write(manifestPath, text.replace(`"version": "${fork.upstream}"`, `"version": "${fork.version}"`));
	}
	const utils = path.join(packagesDir, "utils", "package.json");
	if (!originals.has(utils)) {
		const actual = VersionedManifest.assert(await Bun.file(utils).json()).version;
		throw new Error(`packages/utils is at ${actual}, not ${fork.upstream}: the branch is not on v${fork.upstream}`);
	}
	return async () => {
		for (const [manifestPath, text] of originals) await Bun.write(manifestPath, text);
	};
}
