import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import { runSttCommand } from "@oh-my-pi/pi-coding-agent/cli/stt-cli";
import { getSttModelSpec, type SherpaSttModelSpec, sttModelCacheDir } from "@oh-my-pi/pi-coding-agent/stt/models";
import { encodePcm16Wav } from "@oh-my-pi/pi-coding-agent/stt/wav";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";

const spec = getSttModelSpec("fluid-speech-pro") as SherpaSttModelSpec;
let agentDir: string;
let previousAgentDir: string;
let out: string[];

beforeEach(async () => {
	previousAgentDir = getAgentDir();
	agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "omp-stt-cli-"));
	setAgentDir(agentDir);
	out = [];
	spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
		out.push(String(chunk));
		return true;
	});
	process.exitCode = 0;
});

afterEach(async () => {
	mock.restore();
	setAgentDir(previousAgentDir);
	process.exitCode = 0;
	await fs.rm(agentDir, { recursive: true, force: true });
});

const lines = () =>
	out
		.join("")
		.trim()
		.split("\n")
		.map(line => JSON.parse(line));

async function installFakeModel(): Promise<string> {
	const dir = sttModelCacheDir(spec);
	await fs.mkdir(dir, { recursive: true });
	for (const file of [...Object.values(spec.files), ...spec.externalData]) await Bun.write(path.join(dir, file), "x");
	return dir;
}

it("pins Fluid Speech Pro: revision and the size and SHA-256 of every file it fetches", () => {
	expect(spec.revision).toMatch(/^[0-9a-f]{40}$/);
	const fetched = [...Object.values(spec.files), ...spec.externalData].sort();
	expect(Object.keys(spec.checksums ?? {}).sort()).toEqual(fetched);
	for (const pinned of Object.values(spec.checksums ?? {})) expect(pinned.sha256).toMatch(/^[0-9a-f]{64}$/);
});

it("status reports a missing model with its pinned size and where it would live", async () => {
	await runSttCommand({ action: "status", flags: { json: true } });
	const [status] = lines();
	expect(status).toMatchObject({
		model: "fluid-speech-pro",
		revision: spec.revision,
		pinned: true,
		installed: false,
		bytesOnDisk: 0,
		path: sttModelCacheDir(spec),
	});
	expect(status.expectedBytes).toBe(Object.values(spec.checksums ?? {}).reduce((sum, f) => sum + f.bytes, 0));
});

it("status --verify fails on files whose digest is not the pinned one", async () => {
	await installFakeModel();
	await runSttCommand({ action: "status", flags: { json: true, verify: true } });
	const [status] = lines();
	expect(status.installed).toBe(true);
	expect(status.verified).toBe(false);
	expect(status.failedFiles).toContain("vocab.txt");
	expect(process.exitCode).toBe(1);
});

it("remove deletes the model's files and says how much it freed", async () => {
	const dir = await installFakeModel();
	await runSttCommand({ action: "remove", flags: { json: true } });
	const [removed] = lines();
	expect(removed).toMatchObject({ model: "fluid-speech-pro", removed: true });
	expect(removed.freedBytes).toBeGreaterThan(0);
	expect(await fs.exists(dir)).toBe(false);
});

it("transcribe refuses to run without an installed model instead of downloading one", async () => {
	const wav = path.join(agentDir, "note.wav");
	await Bun.write(wav, encodePcm16Wav([new Float32Array(1600)]));
	await runSttCommand({ action: "transcribe", file: wav, flags: { json: true } });
	const [error] = lines();
	expect(error.event).toBe("error");
	expect(error.error).toContain("not installed; run `omp stt download` first");
	expect(process.exitCode).toBe(1);
});

it("rejects an unknown model by name", async () => {
	await runSttCommand({ action: "status", flags: { json: true, model: "nope" } });
	expect(lines()[0].error).toBe("Unknown speech model: nope");
});
