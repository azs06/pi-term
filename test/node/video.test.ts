import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clock, MAX_FRAMES, NO_FFMPEG, watchVideoTool } from "../../src/video.ts";
import { type TimedTranscriber, workersAiTimedTranscriber } from "../../src/voice.ts";

const ok = <T>(value: T) => ({ ok: true as const, value });
type Block = { type: string; text?: string; data?: string; mimeType?: string };
type Result = { isError?: boolean; output: Block[] };
const watch = (args: object, env?: unknown, transcribe?: TimedTranscriber, context: object = {}): Promise<Result> => (watchVideoTool(transcribe) as any).execute(args, { env, conversationId: ROOT_CONVERSATION_ID }, context as never);
const texts = (result: Result) => result.output.filter((block) => block.type === "text").map((block) => block.text!);
const images = (result: Result) => result.output.filter((block) => block.type === "image");

/** A machine that runs the tool's commands for real, here. */
function real(env: NodeJS.ProcessEnv = process.env) {
	const commands: string[] = [];
	return {
		commands,
		env: {
			absolutePath: async (path: string) => ok(resolve("/tmp", path)),
			canonicalPath: async (path: string) => (existsSync(path) ? ok(realpathSync(path)) : { ok: false as const, error: { message: `no ${path}` } }),
			fileInfo: async (path: string) => {
				const stat = lstatSync(path);
				return ok({ kind: stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other", size: stat.size });
			},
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
		expect(texts(await watch({ path: "/tmp/a.mp4", end: 0 }, real().env))[0]).toBe("end must be after start");
		expect(texts(await watch({ path: "/tmp/mp4" }, real().env))[0]).toContain("only .mp4");
		expect(texts(await watch({ path: "/tmp/no-such-video.mp4" }, real().env))[0]).toContain("Could not read /tmp/no-such-video.mp4");
	});

	it("runs nothing on a link to a file the machine's file access refuses, or on what isn't a file", async () => {
		const machine = real();
		const env = { ...machine.env, canonicalPath: async () => ok("/private/secret.mp4"), fileInfo: async (path: string) => ({ ok: false as const, error: { message: `${path} is not allowed` } }) };
		expect(texts(await watch({ path: "/tmp/link.mp4" }, env))[0]).toBe("Could not read /tmp/link.mp4: /private/secret.mp4 is not allowed");
		const dir = mkdtempSync("/tmp/watch-video-pipe-");
		try {
			expect(spawnSync("mkfifo", [`${dir}/pipe.mp4`]).status).toBe(0);
			expect(texts(await watch({ path: `${dir}/pipe.mp4` }, machine.env))[0]).toBe(`${dir}/pipe.mp4 is not a file`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		expect(machine.commands).toEqual([]);
	});

	it("says why when ffmpeg is killed, which prints nothing", async () => {
		const dir = mkdtempSync("/tmp/watch-video-killed-");
		try {
			writeFileSync(`${dir}/ffprobe`, "#!/bin/sh\nkill -9 $$\n", { mode: 0o755 });
			writeFileSync(`${dir}/a.mp4`, "x");
			const result = await watch({ path: `${dir}/a.mp4` }, real({ ...process.env, PATH: `${dir}:${process.env.PATH}` }).env);
			expect(texts(result)[0]).toContain("not a video ffmpeg can read: stopped by SIGKILL");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("says plainly when the machine has no ffmpeg, and cleans up", async () => {
		const commands: string[] = [];
		const env = {
			absolutePath: async (path: string) => ok(path),
			canonicalPath: async (path: string) => ok(path),
			fileInfo: async () => ok({ kind: "file" }),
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

describe("workersAiTimedTranscriber", () => {
	const heard = (answer: object) => workersAiTimedTranscriber({ run: async () => answer } as unknown as Ai)(new Uint8Array(3));

	it("gives each stretch its time, and none that Whisper didn't say", async () => {
		expect(await heard({ text: "a b", segments: [{ start: 0, text: " a " }, { start: 2.5, text: " " }, { start: null, text: "b" }, { text: "c" }] })).toEqual([{ start: 0, text: "a" }, { text: "b" }, { text: "c" }]);
	});

	it("falls back to the whole text, and to nothing", async () => {
		expect(await heard({ text: " all of it " })).toEqual([{ text: "all of it" }]);
		expect(await heard({ segments: [] })).toEqual([]);
	});

	it("passes the signal on", async () => {
		let given: unknown;
		const { signal } = new AbortController();
		await workersAiTimedTranscriber({ run: async (_model: string, _input: object, options: object) => ((given = options), {}) } as unknown as Ai)(new Uint8Array(3), signal);
		expect(given).toEqual({ signal });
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
		expect(texts(result)[0]).toBe(`${clip}: 0:10.0 long, 1280×720. 4 frames, in order:`);
		expect(texts(result).slice(1, 5)).toEqual(["Frame 1, at 0:01.3:", "Frame 2, at 0:03.8:", "Frame 3, at 0:06.3:", "Frame 4, at 0:08.8:"]);
		expect(images(result).map(pixel)).toEqual(["red", "red", "blue", "blue"].map((colour) => ({ size: "768,432", colour })));
		expect(texts(result).at(-1)).toContain("[0:01.5] Hello.");
		expect(heard).toBeGreaterThan(1000);
		// Nothing of it is left on the machine.
		expect(existsSync(/mkdir -p '([^']+)'/.exec(machine.commands[0]!)![1]!)).toBe(false);
	});

	it("watches a part of it, and says so", async () => {
		const result = await watch({ path: clip, start: 6, end: 60, frames: 2 }, real().env, async () => [{ start: 1, text: "Later." }]);
		expect(texts(result)[0]).toContain("2 frames from 0:06.0 to 0:10.0, in order:");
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
		expect(texts(await watch({ path: sound }, real().env))[0]).toContain("no moving picture, only audio");
		const cover = make("cover.mp4", "-f", "lavfi", "-i", "sine=d=1", "-f", "lavfi", "-i", "color=red:s=64x64:r=1:d=1", "-map", "0", "-map", "1", "-frames:v", "1", "-c:v", "png", "-disposition:v", "attached_pic");
		expect(texts(await watch({ path: cover }, real().env))[0]).toContain("no moving picture, only audio, a cover");
		writeFileSync(`${dir}/concat.mp4`, "ffconcat version 1.0\nfile 'one.mp4'\n");
		make("one.mp4", "-f", "lavfi", "-i", "color=red:s=64x64:r=10:d=1", "-pix_fmt", "yuv420p");
		const listed = await watch({ path: `${dir}/concat.mp4` }, real().env);
		expect(images(listed)).toEqual([]);
		expect(texts(listed)[0]).toContain("not a video ffmpeg can read");
		writeFileSync(`${dir}/list.mp4`, "#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nhttp://127.0.0.1:9/a.ts\n#EXT-X-ENDLIST\n");
		expect((await watch({ path: `${dir}/list.mp4` }, real().env)).isError).toBe(true);
	});

	it("leaves the video's own metadata out of the sound it reads", async () => {
		writeFileSync(`${dir}/meta.txt`, `;FFMETADATA1\ncomment=${"x".repeat(5_000_000)}\n`);
		const big = make("big.mkv", "-i", clip, "-i", `${dir}/meta.txt`, "-map", "0", "-map_metadata", "1", "-c", "copy");
		let heard = 0;
		await watch({ path: big, frames: 1 }, real().env, async (audio) => ((heard = audio.byteLength), []));
		expect(heard).toBeGreaterThan(1000);
		expect(heard).toBeLessThan(100_000);
	});

	it("stops waiting for the speech when the user stops, and still cleans up", async () => {
		const machine = real();
		const stop = new AbortController();
		const result = await watch({ path: clip, frames: 1 }, machine.env, () => (stop.abort(new Error("stopped")), new Promise(() => {})), { abortSignal: stop.signal });
		expect(texts(result).at(-1)).toContain("(stopped)");
		expect(machine.commands.at(-1)).toMatch(/^rm -rf /);
	});

	it("watches a gif, a link to a video, and one whose times don't start at 0", async () => {
		const gif = make("moving.gif", ...colours, "-filter_complex", "[0][1]concat=n=2:v=1,scale=160:-1");
		expect(images(await watch({ path: gif, frames: 2 }, real().env)).map((block) => pixel(block).colour)).toEqual(["red", "blue"]);
		symlinkSync(clip, `${dir}/link.mp4`);
		expect(texts(await watch({ path: `${dir}/link.mp4`, frames: 1 }, real().env, async () => []))).toEqual([`${dir}/link.mp4: 0:10.0 long, 1280×720. 1 frame:`, "Frame 1, at 0:05.0:", "No speech was heard."]);
		const late = spawnSync("ffmpeg", ["-v", "error", ...colours, "-filter_complex", "[0][1]concat=n=2:v=1", "-output_ts_offset", "100", "-f", "matroska", "-live", "1", "-"], { maxBuffer: 1 << 26 });
		writeFileSync(`${dir}/late.mkv`, late.stdout);
		const watched = await watch({ path: `${dir}/late.mkv`, frames: 2 }, real().env);
		expect(texts(watched)[0]).toContain("0:09.9 long");
		expect(images(watched).map((block) => pixel(block).colour)).toEqual(["red", "blue"]);
	});

	it("takes a recording of one picture as long as its sound, and hears only the part asked for", async () => {
		const slide = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=red:s=320x240:r=10:d=0.1", "-f", "lavfi", "-i", "sine=d=8", "-map", "0", "-map", "1", "-c:v", "libvpx", "-c:a", "libopus", "-f", "webm", "-live", "1", "-"], { maxBuffer: 1 << 26 });
		writeFileSync(`${dir}/slide.webm`, slide.stdout);
		const heard: number[] = [];
		const listen = async (audio: Uint8Array) => (heard.push(audio.byteLength), []);
		const whole = await watch({ path: `${dir}/slide.webm`, frames: 2 }, real().env, listen);
		expect(texts(whole)[0]).toMatch(/: 0:0[78]\.\d long/);
		expect(images(whole)).toHaveLength(1);
		await watch({ path: `${dir}/slide.webm`, frames: 2, end: 2 }, real().env, listen);
		expect(heard[1]!).toBeLessThan(heard[0]! / 2);
	});

	it("doesn't show what a killed ffmpeg left half written", async () => {
		const bin = mkdtempSync("/tmp/watch-video-half-");
		try {
			// Killed halfway through the first frame; after that it finds none, which it calls a success.
			writeFileSync(`${bin}/ffmpeg`, `#!/bin/bash\n[ -f ${bin}/ran ] && exit 0\ntouch ${bin}/ran\nprintf '\\xff\\xd8\\xff\\xe0half' > "\${@: -1}"\nkill -9 $$\n`, { mode: 0o755 });
			const result = await watch({ path: clip, frames: 2 }, real({ ...process.env, PATH: `${bin}:${process.env.PATH}` }).env);
			expect(images(result)).toEqual([]);
			expect(texts(result)[0]).toContain("no frame could be read");
		} finally {
			rmSync(bin, { recursive: true, force: true });
		}
	});
});
