import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";

/** One file to fetch: where from, where to, and the digest and size it must have. */
export interface VerifiedFile {
	url: string;
	dest: string;
	/** Lowercase hex SHA-256 of the complete file; absent for an unpinned file. */
	sha256?: string;
	/** Exact size of the complete file in bytes; absent for an unpinned file. */
	bytes?: number;
}

export interface PartHandle {
	write(chunk: Uint8Array): Promise<unknown>;
	close(): Promise<void>;
}

export interface VerifiedDownloadHooks {
	fetch?: typeof fetch;
	/** Opens the `.part` file (`fs.open` by default); a test passes one whose writes fail. */
	openPart?: (file: string, flags: "a" | "w") => Promise<PartHandle>;
	signal?: AbortSignal;
	/** `loaded` and `total` count the whole file, bytes resumed from a `.part` included. */
	onProgress?: (loaded: number, total: number) => void;
}

async function hashFile(file: string, hasher: ReturnType<typeof createHash>): Promise<void> {
	for await (const chunk of createReadStream(file)) hasher.update(chunk as Uint8Array);
}

async function sizeOf(file: string): Promise<number> {
	return fs
		.stat(file)
		.then(stats => stats.size)
		.catch(() => 0);
}

/**
 * Download `file` into `dest`, through a `dest.part` sidecar renamed only once the bytes check out. An interrupted fetch
 * resumes from the `.part` with a `Range` request (the digest covers the resumed bytes too); a server that ignores the
 * range restarts the file. A file whose size or SHA-256 differs from the pinned one is never kept: the `.part` is
 * deleted on a digest mismatch (resuming cannot fix wrong bytes) and kept on a short read (resuming completes it).
 * Write failures, a full disk included, surface with the file's name and leave the `.part` for the next attempt.
 */
export async function downloadVerifiedFile(file: VerifiedFile, hooks: VerifiedDownloadHooks = {}): Promise<void> {
	const doFetch = hooks.fetch ?? fetch;
	const part = `${file.dest}.part`;
	const name = file.dest.split("/").pop() ?? file.dest;

	let resumeFrom = await sizeOf(part);
	if (file.bytes !== undefined && resumeFrom > file.bytes) {
		await fs.rm(part, { force: true });
		resumeFrom = 0;
	}

	let hasher = createHash("sha256");
	let loaded = 0;
	let total = file.bytes ?? 0;

	if (resumeFrom > 0 && file.bytes !== undefined && resumeFrom === file.bytes) {
		await hashFile(part, hasher);
		loaded = resumeFrom;
	} else {
		const headers: Record<string, string> = resumeFrom > 0 ? { Range: `bytes=${resumeFrom}-` } : {};
		let response = await doFetch(file.url, { redirect: "follow", headers, signal: hooks.signal });
		if (response.status === 416 && resumeFrom > 0) {
			await fs.rm(part, { force: true });
			resumeFrom = 0;
			response = await doFetch(file.url, { redirect: "follow", signal: hooks.signal });
		}
		if (!response.ok || !response.body) throw new Error(`Failed to download ${name}: HTTP ${response.status}`);

		const resumed = resumeFrom > 0 && response.status === 206;
		if (resumed) {
			await hashFile(part, hasher);
			loaded = resumeFrom;
		} else {
			hasher = createHash("sha256");
		}
		const length = Number(response.headers.get("content-length") ?? 0);
		if (length > 0) total = resumed ? resumeFrom + length : length;

		const handle = await (hooks.openPart ?? fs.open)(part, resumed ? "a" : "w");
		const reader = response.body.getReader();
		try {
			hooks.onProgress?.(loaded, total || loaded);
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value) continue;
				try {
					await handle.write(value);
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code;
					const reason = code === "ENOSPC" ? "the disk is full" : ((error as Error).message ?? String(error));
					throw new Error(`Cannot write ${name}: ${reason}`);
				}
				hasher.update(value);
				loaded += value.byteLength;
				hooks.onProgress?.(loaded, total || loaded);
			}
		} finally {
			await handle.close();
			await reader.cancel().catch(() => {});
		}
	}

	if (file.bytes !== undefined && loaded !== file.bytes) {
		throw new Error(`${name} is incomplete: ${loaded} of ${file.bytes} bytes (a retry resumes it)`);
	}
	const digest = hasher.digest("hex");
	if (file.sha256 !== undefined && digest !== file.sha256) {
		await fs.rm(part, { force: true });
		throw new Error(`Checksum mismatch for ${name}: expected ${file.sha256}, got ${digest}`);
	}
	await fs.rename(part, file.dest);
}

/** The SHA-256 of a complete file on disk, lowercase hex. */
export async function sha256OfFile(file: string): Promise<string> {
	const hasher = createHash("sha256");
	await hashFile(file, hasher);
	return hasher.digest("hex");
}
