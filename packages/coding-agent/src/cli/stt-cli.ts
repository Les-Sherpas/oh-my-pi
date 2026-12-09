import * as fs from "node:fs/promises";
import * as path from "node:path";
import { shutdownSttClient, sttClient } from "../stt/asr-client";
import { downloadSttModel, isSttModelCached } from "../stt/downloader";
import { sha256OfFile } from "../stt/hub-download";
import {
	DEFAULT_STT_MODEL_KEY,
	getSttModelSpec,
	type SttModelKey,
	type SttModelSpec,
	sttModelCacheDir,
} from "../stt/models";
import { decodeWav } from "../stt/wav";

export type SttAction = "status" | "download" | "remove" | "transcribe";

export interface SttCommandArgs {
	action: SttAction;
	/** The WAV file `transcribe` reads. */
	file?: string;
	flags: { json?: boolean; model?: string; language?: string; verify?: boolean };
}

function emit(
	json: boolean | undefined,
	value: Record<string, unknown>,
	text: string,
	stream: NodeJS.WriteStream = process.stdout,
): void {
	stream.write(json ? `${JSON.stringify(value)}\n` : `${text}\n`);
}

function resolveModel(key: string | undefined): SttModelSpec & { key: SttModelKey } {
	const spec = getSttModelSpec(key ?? DEFAULT_STT_MODEL_KEY);
	if (!spec) throw new Error(`Unknown speech model: ${key}`);
	return spec;
}

/** Every file of a tier that is fetched (model files, external weights). */
function modelFiles(spec: SttModelSpec): string[] {
	return spec.engine === "sherpa" ? [...Object.values(spec.files), ...spec.externalData] : [];
}

/** The download's whole size when every file is pinned. */
function expectedBytes(spec: SttModelSpec): number | undefined {
	if (spec.engine !== "sherpa" || !spec.checksums) return undefined;
	return Object.values(spec.checksums).reduce((sum, file) => sum + file.bytes, 0);
}

async function treeBytes(dir: string): Promise<number> {
	const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
	let total = 0;
	for (const entry of entries) {
		const entryPath = path.join(dir, entry.name);
		if (entry.isDirectory()) total += await treeBytes(entryPath);
		else
			total += await fs.stat(entryPath).then(
				stats => stats.size,
				() => 0,
			);
	}
	return total;
}

async function verifyFiles(spec: SttModelSpec): Promise<{ verified: boolean; failed: string[] }> {
	if (spec.engine !== "sherpa" || !spec.checksums) return { verified: false, failed: [] };
	const dir = sttModelCacheDir(spec);
	const failed: string[] = [];
	for (const file of modelFiles(spec)) {
		const pinned = spec.checksums[file];
		const digest = await sha256OfFile(path.join(dir, file)).catch(() => undefined);
		if (!pinned || digest !== pinned.sha256) failed.push(file);
	}
	return { verified: failed.length === 0, failed };
}

async function status(args: SttCommandArgs): Promise<void> {
	const spec = resolveModel(args.flags.model);
	const dir = sttModelCacheDir(spec);
	const installed = await isSttModelCached(spec.key);
	const pinned = spec.engine === "sherpa" ? spec.checksums : undefined;
	const check = installed && args.flags.verify ? await verifyFiles(spec) : undefined;
	const value = {
		model: spec.key,
		label: spec.label,
		repo: spec.repo,
		revision: spec.engine === "sherpa" ? (spec.revision ?? null) : null,
		pinned: pinned !== undefined,
		installed,
		path: dir,
		bytesOnDisk: await treeBytes(dir),
		expectedBytes: expectedBytes(spec) ?? null,
		...(check ? { verified: check.verified, failedFiles: check.failed } : {}),
	};
	emit(
		args.flags.json,
		value,
		`${spec.label} (${spec.key}): ${installed ? "installed" : "not installed"}, ${value.bytesOnDisk} bytes at ${dir}${
			check ? (check.verified ? ", checksums verified" : `, checksum mismatch: ${check.failed.join(", ")}`) : ""
		}`,
	);
	if (check && !check.verified) process.exitCode = 1;
}

async function download(args: SttCommandArgs): Promise<void> {
	const spec = resolveModel(args.flags.model);
	const expected = expectedBytes(spec);
	let lastPercent = -1;
	try {
		await downloadSttModel(spec.key, progress => {
			// The worker's total grows as each file starts; a pinned tier knows the whole size up front.
			const total = expected ?? progress.total;
			const percent = expected ? Math.min(100, Math.floor((progress.loaded / expected) * 100)) : progress.percent;
			if (percent === lastPercent) return;
			lastPercent = percent;
			emit(
				args.flags.json,
				{
					event: "progress",
					model: spec.key,
					percent,
					loaded: progress.loaded,
					total,
					file: progress.file ?? null,
				},
				`\r${spec.label}: ${percent}%`,
				args.flags.json ? process.stdout : process.stderr,
			);
		});
		const check = await verifyFiles(spec);
		if (spec.engine === "sherpa" && spec.checksums && !check.verified) {
			throw new Error(`Checksum mismatch after download: ${check.failed.join(", ")}`);
		}
		const bytes = await treeBytes(sttModelCacheDir(spec));
		emit(args.flags.json, { event: "done", model: spec.key, bytes }, `\n${spec.label} ready (${bytes} bytes)`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		emit(
			args.flags.json,
			{ event: "error", model: spec.key, error: message },
			`\nerror: ${message}`,
			args.flags.json ? process.stdout : process.stderr,
		);
		process.exitCode = 1;
	} finally {
		await shutdownSttClient();
	}
}

async function remove(args: SttCommandArgs): Promise<void> {
	const spec = resolveModel(args.flags.model);
	const dir = sttModelCacheDir(spec);
	const freedBytes = await treeBytes(dir);
	await fs.rm(dir, { recursive: true, force: true });
	emit(
		args.flags.json,
		{ model: spec.key, removed: freedBytes > 0, freedBytes },
		`${spec.label}: freed ${freedBytes} bytes`,
	);
}

async function transcribe(args: SttCommandArgs): Promise<void> {
	const spec = resolveModel(args.flags.model);
	if (!args.file) throw new Error("transcribe needs a WAV file: omp stt transcribe <file.wav>, or - for stdin");
	if (!(await isSttModelCached(spec.key))) {
		throw new Error(`${spec.label} is not installed; run \`omp stt download\` first (transcription never downloads)`);
	}
	// `-` reads the WAV from stdin, so a caller's audio never has to touch the disk.
	const bytes = args.file === "-" ? await Bun.stdin.arrayBuffer() : await Bun.file(args.file).arrayBuffer();
	const audio = decodeWav(new Uint8Array(bytes));
	const startedAt = performance.now();
	try {
		const text = await sttClient.transcribe(spec.key, audio.samples, { language: args.flags.language });
		const elapsedMs = Math.round(performance.now() - startedAt);
		emit(
			args.flags.json,
			{
				text: text.trim(),
				model: spec.key,
				language: args.flags.language ?? null,
				audioSeconds: Number(audio.durationSeconds.toFixed(3)),
				elapsedMs,
			},
			text.trim(),
		);
	} finally {
		await shutdownSttClient();
	}
}

export async function runSttCommand(args: SttCommandArgs): Promise<void> {
	try {
		if (args.action === "status") await status(args);
		else if (args.action === "download") await download(args);
		else if (args.action === "remove") await remove(args);
		else await transcribe(args);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		emit(
			args.flags.json,
			{ event: "error", error: message },
			`error: ${message}`,
			args.flags.json ? process.stdout : process.stderr,
		);
		process.exitCode = 1;
	}
}
