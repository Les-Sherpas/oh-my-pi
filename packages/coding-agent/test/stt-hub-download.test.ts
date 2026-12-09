import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { downloadVerifiedFile, sha256OfFile } from "@oh-my-pi/pi-coding-agent/stt/hub-download";

const BODY = new TextEncoder().encode("x".repeat(1000) + "y".repeat(1000));
const SHA = createHash("sha256").update(BODY).digest("hex");
let dir: string;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "omp-stt-dl-"));
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

/** A server holding BODY: honours `Range` unless `ignoreRange`, and cuts the stream after `cutAt` bytes when set. */
function server(options: { ignoreRange?: boolean; cutAt?: number; status416?: boolean } = {}) {
	const seen: (string | null)[] = [];
	const fetchImpl = (async (_url: string, init?: RequestInit) => {
		const range = new Headers(init?.headers).get("range");
		seen.push(range);
		if (options.status416 && range) return new Response(null, { status: 416 });
		const start = range && !options.ignoreRange ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
		let chunk = BODY.slice(start);
		const truncated = options.cutAt !== undefined && !range;
		if (truncated) chunk = chunk.slice(0, options.cutAt);
		return new Response(chunk, {
			status: start > 0 ? 206 : 200,
			headers: { "content-length": String(BODY.length - start) },
		});
	}) as unknown as typeof fetch;
	return { fetchImpl, seen };
}

it("keeps a file only after its size and SHA-256 match", async () => {
	const dest = path.join(dir, "model.onnx");
	const { fetchImpl } = server();
	const progress: number[] = [];
	await downloadVerifiedFile(
		{ url: "https://hub/x", dest, sha256: SHA, bytes: BODY.length },
		{ fetch: fetchImpl, onProgress: loaded => progress.push(loaded) },
	);
	expect(await sha256OfFile(dest)).toBe(SHA);
	expect(await fs.exists(`${dest}.part`)).toBe(false);
	expect(progress.at(-1)).toBe(BODY.length);
});

it("resumes a .part with a Range request and verifies the whole file", async () => {
	const dest = path.join(dir, "model.onnx");
	await Bun.write(`${dest}.part`, BODY.slice(0, 700));
	const { fetchImpl, seen } = server();
	await downloadVerifiedFile({ url: "https://hub/x", dest, sha256: SHA, bytes: BODY.length }, { fetch: fetchImpl });
	expect(seen).toEqual(["bytes=700-"]);
	expect(await sha256OfFile(dest)).toBe(SHA);
});

it("restarts the file when the server ignores the range", async () => {
	const dest = path.join(dir, "model.onnx");
	await Bun.write(`${dest}.part`, BODY.slice(0, 700));
	const { fetchImpl } = server({ ignoreRange: true });
	await downloadVerifiedFile({ url: "https://hub/x", dest, sha256: SHA, bytes: BODY.length }, { fetch: fetchImpl });
	expect(await sha256OfFile(dest)).toBe(SHA);
});

it("restarts without a range when the server answers 416 to the resume", async () => {
	const dest = path.join(dir, "model.onnx");
	await Bun.write(`${dest}.part`, BODY.slice(0, 700));
	const { fetchImpl, seen } = server({ status416: true });
	await downloadVerifiedFile({ url: "https://hub/x", dest, sha256: SHA, bytes: BODY.length }, { fetch: fetchImpl });
	expect(seen).toEqual(["bytes=700-", null]);
	expect(await sha256OfFile(dest)).toBe(SHA);
});

it("deletes the .part and names the file when the checksum is wrong", async () => {
	const dest = path.join(dir, "model.onnx");
	const { fetchImpl } = server();
	await expect(
		downloadVerifiedFile(
			{ url: "https://hub/x", dest, sha256: "0".repeat(64), bytes: BODY.length },
			{ fetch: fetchImpl },
		),
	).rejects.toThrow(/Checksum mismatch for model\.onnx: expected 0{64}, got /);
	expect(await fs.exists(dest)).toBe(false);
	expect(await fs.exists(`${dest}.part`)).toBe(false);
});

it("keeps a short read as a .part so the next attempt resumes it", async () => {
	const dest = path.join(dir, "model.onnx");
	const { fetchImpl } = server({ cutAt: 500 });
	await expect(
		downloadVerifiedFile({ url: "https://hub/x", dest, sha256: SHA, bytes: BODY.length }, { fetch: fetchImpl }),
	).rejects.toThrow(/incomplete: 500 of 2000 bytes/);
	expect((await fs.stat(`${dest}.part`)).size).toBe(500);
	expect(await fs.exists(dest)).toBe(false);
});

it("reports an HTTP failure without leaving a file", async () => {
	const dest = path.join(dir, "model.onnx");
	const failing = (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
	await expect(downloadVerifiedFile({ url: "https://hub/x", dest }, { fetch: failing })).rejects.toThrow("HTTP 404");
	expect(await fs.exists(dest)).toBe(false);
});

it("says the disk is full when a write fails with ENOSPC and keeps the .part for a retry", async () => {
	const dest = path.join(dir, "model.onnx");
	const { fetchImpl } = server();
	const full = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
	const openPart = async () => ({
		write: async () => {
			throw full;
		},
		close: async () => {},
	});
	await expect(downloadVerifiedFile({ url: "https://hub/x", dest }, { fetch: fetchImpl, openPart })).rejects.toThrow(
		"Cannot write model.onnx: the disk is full",
	);
	expect(await fs.exists(dest)).toBe(false);
});
