/**
 * Voice notes: audio recorded in the app becomes text (Workers AI Whisper) and is saved like a typed quick capture
 * (src/capture.ts). The audio itself is not kept.
 */

export type Transcriber = (audio: Uint8Array, contentType: string) => Promise<string>;

/** About two minutes of compressed speech; the app stops recording before this. */
export const MAX_VOICE_BYTES = 8 * 1024 * 1024;
const AUDIO_TYPES = /^audio\/(webm|mp4|mpeg|ogg|wav|x-m4a|aac)(;.*)?$/;

export function validAudio(bytes: Uint8Array, contentType: string): string | undefined {
	if (!AUDIO_TYPES.test(contentType)) return "not an audio recording (webm, mp4, mpeg, ogg, wav, m4a, aac)";
	if (bytes.length === 0) return "the recording is empty";
	if (bytes.length > MAX_VOICE_BYTES) return "the recording is too long";
	return undefined;
}

function base64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

/** A stretch of speech and when it starts, in seconds, when the transcriber says. */
export type SpeechSegment = { readonly start?: number; readonly text: string };
export type TimedTranscriber = (audio: Uint8Array, signal?: AbortSignal) => Promise<readonly SpeechSegment[]>;

/** Speech with its times, for a video's sound (src/video.ts). */
export function workersAiTimedTranscriber(ai: Ai): TimedTranscriber {
	return async (audio, signal) => {
		const result = (await ai.run("@cf/openai/whisper-large-v3-turbo", { audio: base64(audio), vad_filter: true }, { signal })) as { text?: string; segments?: { start?: number | null; text?: string }[] };
		const segments = (result.segments ?? []).flatMap(({ start, text }) => (text?.trim() ? [{ ...(typeof start === "number" && Number.isFinite(start) ? { start } : {}), text: text.trim() }] : []));
		const whole = (result.text ?? "").trim();
		return segments.length > 0 ? segments : whole === "" ? [] : [{ text: whole }];
	};
}

/** Voice activity detection keeps silence from adding invented words. */
export function workersAiTranscriber(ai: Ai): Transcriber {
	return async (audio) => {
		const result = (await ai.run("@cf/openai/whisper-large-v3-turbo", { audio: base64(audio), vad_filter: true })) as { text?: string };
		return (result.text ?? "").trim();
	};
}
