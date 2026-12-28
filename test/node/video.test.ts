import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clock, MAX_FRAMES, NO_FFMPEG, watchVideoTool } from "../../src/video.ts";
import type { TimedTranscriber } from "../../src/voice.ts";

const ok = <T>(value: T) => ({ ok: true as const, value });
type Block = { type: string; text?: string; data?: string; mimeType?: string };
type Result = { isError?: boolean; output: Block[] };
const watch = (args: object, env?: unknown, transcribe?: TimedTranscriber): Promise<Result> => (watchVideoTool(transcribe) as any).execute(args, { env, conversationId: ROOT_CONVERSATION_ID }, {} as never);
const texts = (result: Result) => result.output.filter((block) => block.type === "text").map((block) => block.text!);
const images = (result: Result) => result.output.filter((block) => block.type === "image");

/** A machine that runs the tool's commands for real, here. */
function real(env: NodeJS.ProcessEnv = process.env) {
	const commands: string[] = [];
	return {
		commands,
		env: {
			absolutePath: async (path: string) => ok(resolve("/tmp", path)),
			exec: async (command: string, options: { onOutput?: (text: string) => void }) => {
				commands.push(command);
				const ran = spawnSync("/bin/bash", ["-c", command], { encoding: "utf8", env });
				options.onOutput?.(ran.stdout + ran.stderr);
				return ok({ exitCode: ran.status });
			},
			readBinaryFile: async (path: string) => (existsSync(path) ? ok(new Uint8Array(readFileSync(path))) : { ok: false as const, error: { message: `no ${path}` } }),
		},
	};
}

describe("watch_video", () => {
	it("refuses what it can't open", async () => {
		expect(texts(await watch({ path: "/tmp/a.mp4" }))[0]).toContain("No machine");
		expect(texts(await watch({ path: "/tmp/a.txt" }, real().env))[0]).toContain("only .mp4");
		expect(texts(await watch({ path: "/etc/a.mp4" }, real().env))[0]).toBe("only videos under /tmp, ~/workspace or ~/cloud; /etc/a.mp4 is not");
		expect(texts(await watch({ path: "/tmp/../etc/a.mp4" }, real().env))[0]).toContain("/etc/a.mp4 is not");
		expect(texts(await watch({ path: "/tmp/a.mp4", start: 5, end: 5 }, real().env))[0]).toBe("end must be after start");
	});

	it("says plainly when the machine has no ffmpeg, and cleans up", async () => {
		const commands: string[] = [];
		const env = {
			absolutePath: async (path: string) => ok(path),
			exec: async (command: string, options: { onOutput?: (text: string) => void }) => {
				commands.push(command);
				options.onOutput?.("ffprobe is not installed");
				return ok({ exitCode: commands.length === 1 ? NO_FFMPEG : 0 });
			},
		};
		const result = await watch({ path: "/tmp/a.mp4" }, env);
		expect(result.isError).toBe(true);
		expect(texts(result)[0]).toContain("ffmpeg isn't installed");
		expect(commands[1]).toMatch(/^rm -rf '\/tmp\/pi-term-video-/);
	});

	it("writes times as a player does", () => {
		expect([0, 75.25, 59.96, 3675].map(clock)).toEqual(["0:00.0", "1:15.3", "1:00.0", "1:01:15.0"]);
	});
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
describe.skipIf(!hasFfmpeg)("watch_video with real ffmpeg", () => {
	let dir: string;
	const make = (name: string, ...args: string[]) => {
		const made = spawnSync("ffmpeg", ["-v", "error", "-y", ...args, `${dir}/${name}`], { encoding: "utf8" });
		if (made.status !== 0) throw new Error(made.stderr);
		return `${dir}/${name}`;
	};
	// Red for 5 s, then blue for 5 s.
	const colours = ["-f", "lavfi", "-i", "color=red:s=1280x720:d=5:r=10", "-f", "lavfi", "-i", "color=blue:s=1280x720:d=5:r=10"];
	let clip: string;
	beforeAll(() => {
		dir = mkdtempSync("/tmp/watch-video-");
		clip = make("it's a clip.mp4", ...colours, "-f", "lavfi", "-i", "sine=d=10", "-filter_complex", "[0][1]concat=n=2:v=1[v]", "-map", "[v]", "-map", "2:a", "-pix_fmt", "yuv420p");
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	/** The middle pixel of a frame, and its size. */
	const pixel = (block: Block) => {
		writeFileSync(`${dir}/look.jpg`, Buffer.from(block.data!, "base64"));
		const size = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", `${dir}/look.jpg`], { encoding: "utf8" }).stdout.trim();
		const [r, , b] = spawnSync("ffmpeg", ["-v", "error", "-i", `${dir}/look.jpg`, "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).stdout;
		return { size, colour: r! > 200 && b! < 60 ? "red" : b! > 200 && r! < 60 ? "blue" : `${r},${b}` };
	};

	it("shows frames in order with their times, and the speech at the video's own times", async () => {
		const machine = real();
		let heard = 0;
		const result = await watch({ path: clip, frames: 4 }, machine.env, async (audio) => {
			heard = audio.byteLength;
			return [{ start: 1.5, text: "Hello." }];
		});
		expect(result.isError).toBeUndefined();
		expect(texts(result)[0]).toBe(`${clip}: 0:10.0 long, 1280×720. 4 frames:`);
		expect(texts(result).slice(1, 5)).toEqual(["At 0:01.3:", "At 0:03.8:", "At 0:06.3:", "At 0:08.8:"]);
		expect(images(result).map(pixel)).toEqual(["red", "red", "blue", "blue"].map((colour) => ({ size: "768,432", colour })));
		expect(texts(result).at(-1)).toContain("[0:01.5] Hello.");
		expect(heard).toBeGreaterThan(1000);
		// Nothing of it is left on the machine.
		expect(existsSync(/mkdir -p '([^']+)'/.exec(machine.commands[0]!)![1]!)).toBe(false);
	});

	it("watches a part of it, and says so", async () => {
		const result = await watch({ path: clip, start: 6, end: 60, frames: 2 }, real().env, async () => [{ start: 1, text: "Later." }]);
		expect(texts(result)[0]).toContain("2 frames from 0:06.0 to 0:10.0:");
		expect(images(result).map((block) => pixel(block).colour)).toEqual(["blue", "blue"]);
		expect(texts(result).at(-1)).toContain("[0:07.0] Later.");
		expect(texts(await watch({ path: clip, start: 11 }, real().env))[0]).toContain("the video is 10.0 s long");
	});

	it("keeps the frames when the speech can't be written down", async () => {
		const result = await watch({ path: clip, frames: 1 }, real().env, async () => Promise.reject(new Error("busy")));
		expect(images(result)).toHaveLength(1);
		expect(texts(result).at(-1)).toContain("could not be written down (busy)");
	});

	it("takes a silent recording that doesn't say how long it is, as browsers make them", async () => {
		const piped = spawnSync("ffmpeg", ["-v", "error", ...colours, "-filter_complex", "[0][1]concat=n=2:v=1", "-f", "matroska", "-live", "1", "-"], { maxBuffer: 1 << 26 });
		writeFileSync(`${dir}/live.mkv`, piped.stdout);
		const result = await watch({ path: `${dir}/live.mkv`, frames: 2 }, real().env);
		expect(images(result).map((block) => pixel(block).colour)).toEqual(["red", "blue"]);
		expect(texts(result).at(-1)).toBe("The video has no sound.");
	});

	it("takes one-frame videos, portrait ones and the most frames", async () => {
		const one = make("one.mp4", "-f", "lavfi", "-i", "color=red:s=720x1280:r=10", "-frames:v", "1", "-pix_fmt", "yuv420p");
		const single = await watch({ path: one }, real().env);
		expect(images(single).length).toBeGreaterThan(0);
		expect(pixel(images(single)[0]!)).toEqual({ size: "432,768", colour: "red" });
		expect(images(await watch({ path: clip, frames: MAX_FRAMES }, real().env))).toHaveLength(MAX_FRAMES);
	});

	it("fails with ffmpeg's reason for a file that isn't a video, or has only sound, and opens no playlist", async () => {
		writeFileSync(`${dir}/fake.mp4`, "not a video");
		const fake = await watch({ path: `${dir}/fake.mp4` }, real().env);
		expect(fake.isError).toBe(true);
		expect(texts(fake)[0]).toContain("not a video ffmpeg can read");
		const sound = make("sound.mp4", "-f", "lavfi", "-i", "sine=d=1");
		expect(texts(await watch({ path: sound }, real().env))[0]).toContain("no picture, only audio");
		writeFileSync(`${dir}/list.mp4`, "#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nhttp://127.0.0.1:9/a.ts\n#EXT-X-ENDLIST\n");
		expect((await watch({ path: `${dir}/list.mp4` }, real().env)).isError).toBe(true);
	});
});
