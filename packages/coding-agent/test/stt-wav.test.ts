import { expect, it } from "bun:test";
import { decodeWav, encodePcm16Wav } from "@oh-my-pi/pi-coding-agent/stt/wav";

it("round-trips 16 kHz mono 16-bit PCM", () => {
	const source = Float32Array.from([0, 0.5, -0.5, 1, -1]);
	const decoded = decodeWav(encodePcm16Wav([source]));
	expect(decoded.sampleRate).toBe(16_000);
	expect(decoded.samples.length).toBe(5);
	expect(decoded.samples[1]).toBeCloseTo(0.5, 3);
	expect(decoded.samples[2]).toBeCloseTo(-0.5, 3);
});

it("resamples 48 kHz to 16 kHz and reports the duration", () => {
	const samples = new Int16Array(48_000).fill(8000);
	const decoded = decodeWav(encodePcm16Wav([samples], 48_000));
	expect(decoded.samples.length).toBe(16_000);
	expect(decoded.durationSeconds).toBeCloseTo(1, 5);
	expect(decoded.samples[100]).toBeCloseTo(8000 / 0x8000, 4);
});

it("averages stereo channels", () => {
	const wav = encodePcm16Wav([Int16Array.from([16384, -16384, 16384, 0])]);
	new DataView(wav.buffer).setUint16(22, 2, true);
	const decoded = decodeWav(wav);
	expect(decoded.channels).toBe(2);
	expect(Array.from(decoded.samples)).toEqual([0, 0.25]);
});

it("rejects what it cannot read with a message that says why", () => {
	expect(() => decodeWav(new TextEncoder().encode("not a wav file at all"))).toThrow("no RIFF/WAVE header");
	const compressed = encodePcm16Wav([new Int16Array(4)]);
	new DataView(compressed.buffer).setUint16(20, 2, true);
	expect(() => decodeWav(compressed)).toThrow("Unsupported WAV encoding (format 2, 16-bit)");
});
