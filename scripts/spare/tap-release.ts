/**
 * The tap's `omp-v<version>` release as publish-tap.ts reads it, and where the formula's Linux sha256 comes from.
 * fork-release.yml's linux job builds the Linux binaries and attaches them to that release; its darwin job never has
 * them in its dist/, so their sha256 is the asset digest GitHub computed, never a local SHA256SUMS.
 */
import { type } from "@oh-my-pi/omptype";

export const TapRelease = type({
	id: "number",
	assets: type({ id: "number", name: "string", "digest?": "string | null" }).array(),
});
export type TapRelease = typeof TapRelease.infer;

/**
 * The sha256 the formula names for the Linux binary `asset`: the digest of that asset on `release`. A dry run without
 * the release (no token, or not created yet) gets a placeholder; a publishing run without a sha256 digest throws.
 */
export function linuxFormulaSha(
	release: TapRelease | undefined,
	asset: string,
	releaseTag: string,
	tapRepo: string,
	dryRun: boolean,
): string {
	const digest = release?.assets.find(a => a.name === asset)?.digest;
	const fromRelease = digest ? /^sha256:([0-9a-f]{64})$/.exec(digest)?.[1] : undefined;
	if (fromRelease) return fromRelease;
	if (dryRun) return `<sha256 of ${asset} on ${releaseTag}, not readable in this dry run>`;
	throw new Error(
		`${tapRepo}@${releaseTag} has no ${asset} with a sha256 digest (got ${digest ?? "no asset"}): fork-release.yml's linux job builds and attaches the Linux binaries before the darwin job runs`,
	);
}
