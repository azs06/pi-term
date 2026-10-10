import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { CAPTURE_KIND } from "../src/capture.ts";
import { MAX_VOICE_BYTES, validAudio } from "../src/voice.ts";

const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
let heard: string;
let calls: { size: number; type: string }[];

beforeEach(() => {
	heard = "Buy oat milk and call Sam";
	calls = [];
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(main.provider);
		return {
			models,
			model: { provider: "faux", modelId: "tools" },
			transcribe: async (audio, type) => {
				calls.push({ size: audio.length, type });
				return heard;
			},
		};
	});
});

it("takes only audio of a sane size", () => {
	expect(validAudio(new Uint8Array(10), "audio/mp4")).toBeUndefined();
	expect(validAudio(new Uint8Array(10), "audio/webm;codecs=opus")).toBeUndefined();
	expect(validAudio(new Uint8Array(10), "text/plain")).toMatch(/not an audio/);
	expect(validAudio(new Uint8Array(0), "audio/mp4")).toMatch(/empty/);
	expect(validAudio(new Uint8Array(MAX_VOICE_BYTES + 1), "audio/mp4")).toMatch(/too long/);
});

it("transcribes a voice note and saves it like a typed capture", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("voice"));
	const post = (body: BodyInit, type: string, requestId = "v1") => stub.fetch(`https://agent/capture/voice?requestId=${requestId}`, { method: "POST", body, headers: { "content-type": type } });

	expect((await post("hi", "text/plain")).status).toBe(400);
	const saved = (await (await post(new Uint8Array([1, 2, 3]), "audio/mp4")).json()) as { id: string; written: boolean; text: string };
	expect(saved).toEqual({ id: "v1", written: false, text: "Buy oat milk and call Sam" });
	expect(calls).toEqual([{ size: 3, type: "audio/mp4" }]);

	heard = "";
	expect((await post(new Uint8Array([1]), "audio/mp4", "v2")).status).toBe(422);

	const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any) => Promise<string>) => Promise<string>;
	const notes = JSON.parse(
		await run(stub, async (instance) => {
			const page = await instance.root.entries({}, 500, undefined, BACKGROUND_CONTEXT);
			return JSON.stringify(page.items.filter((entry: any) => entry.kind === CAPTURE_KIND).map((entry: any) => entry.data.text));
		}),
	);
	expect(notes).toEqual(["(voice) Buy oat milk and call Sam"]);
});
