/** The loudness of float PCM `samples` as their RMS, clamped to 0–1 (0 for no samples or non-finite input). */
export function rmsLevel(samples: Float32Array): number {
	if (samples.length === 0) return 0;
	let sumSquares = 0;
	for (let index = 0; index < samples.length; index++) {
		const sample = samples[index] ?? 0;
		sumSquares += sample * sample;
	}
	const level = Math.sqrt(sumSquares / samples.length);
	return Number.isFinite(level) && level > 0 ? Math.min(1, level) : 0;
}

/** Convert float PCM (`[-1, 1]`) to 16-bit PCM samples, clamping out-of-range input. */
export function floatToPcm16(samples: Float32Array, target = new Int16Array(samples.length)): Int16Array {
	for (let index = 0; index < samples.length; index++) {
		const clamped = Math.max(-1, Math.min(1, samples[index]!));
		target[index] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
	}
	return target;
}

/**
 * Encode 16 kHz mono PCM chunks as a 16-bit little-endian WAV file. Float chunks are
 * converted with {@link floatToPcm16}; `Int16Array` chunks are copied as-is.
 */
export function encodePcm16Wav(chunks: readonly (Float32Array | Int16Array)[], sampleRate = 16_000): Uint8Array {
	let sampleCount = 0;
	for (const chunk of chunks) sampleCount += chunk.length;

	const channelCount = 1;
	const bytesPerSample = 2;
	const dataBytes = sampleCount * bytesPerSample;
	const wav = new Uint8Array(44 + dataBytes);
	const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);

	writeAscii(wav, 0, "RIFF");
	view.setUint32(4, 36 + dataBytes, true);
	writeAscii(wav, 8, "WAVE");
	writeAscii(wav, 12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, channelCount, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * channelCount * bytesPerSample, true);
	view.setUint16(32, channelCount * bytesPerSample, true);
	view.setUint16(34, bytesPerSample * 8, true);
	writeAscii(wav, 36, "data");
	view.setUint32(40, dataBytes, true);

	// Every supported host is little-endian, so the Int16 view writes WAV byte order directly.
	const pcm = new Int16Array(wav.buffer, wav.byteOffset + 44, sampleCount);
	let offset = 0;
	for (const chunk of chunks) {
		if (chunk instanceof Int16Array) pcm.set(chunk, offset);
		else floatToPcm16(chunk, pcm.subarray(offset, offset + chunk.length));
		offset += chunk.length;
	}
	return wav;
}

function writeAscii(target: Uint8Array, offset: number, text: string): void {
	for (let index = 0; index < text.length; index++) target[offset + index] = text.charCodeAt(index);
}

const SPEECH_SAMPLE_RATE = 16_000;

export interface DecodedWav {
	/** Mono float samples in [-1, 1] at 16 kHz, the input the speech models take. */
	samples: Float32Array;
	/** The file's own sample rate. */
	sampleRate: number;
	channels: number;
	durationSeconds: number;
}

/**
 * Decode a WAV file (16-bit PCM, 24-bit PCM or 32-bit float, any channel count and rate, plain or extensible header)
 * into 16 kHz mono float samples: channels are averaged and the rate converted by linear interpolation. Anything
 * else (compressed formats, other bit depths, a missing `fmt `/`data` chunk) throws with what the file holds.
 */
export function decodeWav(bytes: Uint8Array): DecodedWav {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const tag = (at: number): string => String.fromCharCode(...bytes.subarray(at, at + 4));
	if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE")
		throw new Error("Not a WAV file (no RIFF/WAVE header)");

	let format: { code: number; channels: number; sampleRate: number; bits: number } | undefined;
	let data: { start: number; length: number } | undefined;
	for (let at = 12; at + 8 <= bytes.length;) {
		const id = tag(at);
		const size = view.getUint32(at + 4, true);
		const body = at + 8;
		if (id === "fmt " && body + 16 <= bytes.length) {
			let code = view.getUint16(body, true);
			if (code === 0xfffe && size >= 40 && body + 26 <= bytes.length) code = view.getUint16(body + 24, true);
			format = {
				code,
				channels: view.getUint16(body + 2, true),
				sampleRate: view.getUint32(body + 4, true),
				bits: view.getUint16(body + 14, true),
			};
		} else if (id === "data") {
			data = { start: body, length: Math.min(size, bytes.length - body) };
			break;
		}
		at = body + size + (size % 2);
	}
	if (!format) throw new Error("WAV file has no fmt chunk");
	if (!data) throw new Error("WAV file has no data chunk");
	const { code, channels, sampleRate, bits } = format;
	const supported = (code === 1 && (bits === 16 || bits === 24)) || (code === 3 && bits === 32);
	if (!supported)
		throw new Error(`Unsupported WAV encoding (format ${code}, ${bits}-bit); use 16-bit PCM or 32-bit float`);
	if (channels < 1 || sampleRate < 1) throw new Error("WAV header is invalid (no channels or sample rate)");

	const bytesPerSample = bits / 8;
	const frames = Math.floor(data.length / (bytesPerSample * channels));
	const mono = new Float32Array(frames);
	for (let frame = 0; frame < frames; frame++) {
		let sum = 0;
		for (let channel = 0; channel < channels; channel++) {
			const at = data.start + (frame * channels + channel) * bytesPerSample;
			if (code === 3) sum += view.getFloat32(at, true);
			else if (bits === 16) sum += view.getInt16(at, true) / 0x8000;
			else
				sum +=
					((view.getUint8(at + 2) << 24) | (view.getUint8(at + 1) << 16) | (view.getUint8(at) << 8)) / 0x80000000;
		}
		mono[frame] = sum / channels;
	}

	const outLength = Math.floor((frames * SPEECH_SAMPLE_RATE) / sampleRate);
	let samples = mono;
	if (sampleRate !== SPEECH_SAMPLE_RATE) {
		samples = new Float32Array(outLength);
		const step = sampleRate / SPEECH_SAMPLE_RATE;
		for (let index = 0; index < outLength; index++) {
			const position = index * step;
			const left = Math.floor(position);
			const right = Math.min(left + 1, frames - 1);
			const fraction = position - left;
			samples[index] = mono[left]! * (1 - fraction) + mono[right]! * fraction;
		}
	}
	return { samples, sampleRate, channels, durationSeconds: frames / sampleRate };
}
