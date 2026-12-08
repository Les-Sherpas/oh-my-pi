#!/usr/bin/env bun
/**
 * Fetches upstream's published natives addons (`@oh-my-pi/pi-natives-<platform>-<arch>@<upstream>` on npm) into
 * packages/natives/native/, verifying npm's sha512 integrity. The fork carries no Rust patch, so upstream's addon of
 * the release the stack sits on is what a source build would produce; build-release.ts refuses to run once a patch
 * touches crates/.
 *
 * Usage: bun scripts/spare/fetch-natives.ts [<platform>-<arch>...]   (default: this host; version: packages/natives)
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { $ } from "bun";
import { REPO_ROOT } from "./version";

export const NATIVE_DIR = path.join(REPO_ROOT, "packages", "natives", "native");

const NpmVersionMeta = type({ dist: { tarball: "string", integrity: "string" } });
const PackageManifest = type({ version: "string" });

export function hostPlatformTag(): string {
	return `${process.platform}-${process.arch}`;
}

/** Downloads the addon of `platformTag` at `upstreamVersion`; returns its path in packages/natives/native/. */
export async function fetchUpstreamNative(platformTag: string, upstreamVersion: string): Promise<string> {
	const pkg = `@oh-my-pi/pi-natives-${platformTag}`;
	const metaUrl = `https://registry.npmjs.org/${pkg.replace("/", "%2f")}/${upstreamVersion}`;
	const meta = await fetch(metaUrl);
	if (!meta.ok) throw new Error(`${pkg}@${upstreamVersion}: ${metaUrl} answered HTTP ${meta.status}`);
	const { dist } = NpmVersionMeta.assert(await meta.json());
	const tarball = await fetch(dist.tarball);
	if (!tarball.ok) throw new Error(`${dist.tarball} answered HTTP ${tarball.status}`);
	const bytes = new Uint8Array(await tarball.arrayBuffer());
	const expected = dist.integrity.replace(/^sha512-/, "");
	const actual = new Bun.CryptoHasher("sha512").update(bytes).digest("base64");
	if (actual !== expected) throw new Error(`${dist.tarball}: sha512 ${actual}, npm says ${expected}`);

	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "spare-natives-"));
	try {
		const archive = path.join(scratch, "package.tgz");
		await Bun.write(archive, bytes);
		await $`tar -xzf ${archive} -C ${scratch}`.quiet();
		const filename = `pi_natives.${platformTag}.node`;
		const dest = path.join(NATIVE_DIR, filename);
		await fs.copyFile(path.join(scratch, "package", filename), dest);
		return dest;
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}
}

export async function nativesPackageVersion(): Promise<string> {
	const manifest = await Bun.file(path.join(REPO_ROOT, "packages", "natives", "package.json")).json();
	return PackageManifest.assert(manifest).version;
}

if (import.meta.main) {
	const tags = process.argv.slice(2);
	const version = await nativesPackageVersion();
	for (const tag of tags.length > 0 ? tags : [hostPlatformTag()]) {
		console.log(`fetched ${await fetchUpstreamNative(tag, version)} (${version})`);
	}
}
