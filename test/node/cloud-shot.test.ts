import { describe, expect, it } from "vitest";
import { browserRunConnector } from "../../src/browser/browser.ts";
import { type CloudShot, cloudShot, jpegSize, type Shot } from "../../src/browser/shot.ts";
import { FULL_PAGE_PART, fullPageOf } from "../../src/screenshot.ts";

/** A JPEG's first bytes: an APP0 segment, then a frame header saying `height`. */
const jpeg = (height: number, width = 390) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, height >> 8, height & 255, width >> 8, width & 255, 3, 0]);

/** The files it saved, as the tool keeps them, with the engine. */
async function take(shoot: CloudShot, shot: Shot, signal = new AbortController().signal) {
	const files: Record<string, Uint8Array> = {};
	const { engine } = await shoot(shot, async (name, bytes) => void (files[name] = bytes), signal);
	return { files, engine };
}

function browserRun(height: number) {
	const asked: any[] = [];
	const browser = {
		quickAction: async (action: string, options: any) => {
			asked.push({ action, ...options });
			return new Response(options.screenshotOptions.type === "png" ? new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) : jpeg(options.screenshotOptions.clip?.height ?? height));
		},
	};
	return { shoot: cloudShot(browser as any), asked };
}
const PHONE = { url: "https://apps.example/preview/x/t/", width: 390, height: 844 };

describe("screenshots by Browser Run", () => {
	it("takes the viewport, and a PNG beside it when it is kept", async () => {
		const { shoot, asked } = browserRun(844);
		expect(Object.keys((await take(shoot, { ...PHONE, full: false, png: true })).files).sort()).toEqual(["shot.jpg", "shot.png"]);
		expect(asked[0]).toMatchObject({ action: "screenshot", browser: "kitesurf", url: PHONE.url, viewport: { width: 390, height: 844, isMobile: true } });
		expect(asked.map((each) => each.screenshotOptions.quality)).toEqual([85, undefined]); // refused with a PNG
	});

	it("cuts a long page into parts, as the machine's script does", async () => {
		const { shoot, asked } = browserRun(2 * FULL_PAGE_PART + 100);
		const { files } = await take(shoot, { ...PHONE, full: true, png: false });
		expect(Object.keys(files).sort()).toEqual(["parts.json", "shot-1.jpg", "shot-2.jpg", "shot-3.jpg"]);
		expect(fullPageOf(files["parts.json"]!)).toEqual({ parts: 3, height: 3300, cut: false, pane: false });
		expect(asked.slice(1).map((each) => each.screenshotOptions.clip)).toEqual([0, 1600, 3200].map((y) => ({ x: 0, y, width: 390, height: y === 3200 ? 100 : 1600 })));
		const { files: endless } = await take(browserRun(60_000).shoot, { ...PHONE, full: true, png: false });
		expect(fullPageOf(endless["parts.json"]!)).toMatchObject({ parts: 8, cut: true });
		const short = browserRun(500);
		expect(Object.keys((await take(short.shoot, { ...PHONE, full: true, png: false })).files)).toHaveLength(2);
		expect(short.asked).toHaveLength(1);
	});

	it("has Chromium take the whole page when Kitesurf can't", async () => {
		const asked: (string | undefined)[] = [];
		const browser = {
			quickAction: async (_action: string, options: any) => {
				asked.push(options.browser);
				return options.browser === "kitesurf" ? new Response("{}", { status: 200 }) : new Response(jpeg(500));
			},
		};
		expect(await take(cloudShot(browser as any), { ...PHONE, full: true, png: false })).toMatchObject({ engine: "chromium" });
		expect(asked).toEqual(["kitesurf", undefined]);
	});

	it("scrolls through a whole page for every part, and doesn't take a part drawn elsewhere for it", async () => {
		const { shoot, asked } = browserRun(4000);
		await take(shoot, { ...PHONE, full: true, png: false });
		expect(asked.every((each) => each.scrollPage === true)).toBe(true);
		// Kitesurf passing over `clip`: Chromium takes them all.
		const browser = { quickAction: async (_action: string, { browser, screenshotOptions }: any) => new Response(jpeg(browser === "kitesurf" ? 4000 : (screenshotOptions.clip?.height ?? 4000))) };
		expect((await take(cloudShot(browser as any), { ...PHONE, full: true, png: false })).engine).toBe("chromium");
	});

	it("drops a part that hangs once another failed, and has Chromium draw them all", async () => {
		const saved: string[] = [];
		const browser = {
			quickAction: async (_action: string, { browser, screenshotOptions: { type, clip } }: any) => {
				if (browser === "kitesurf" && clip && type === "jpeg") throw new Error("broken");
				if (browser === "kitesurf" && type === "png") await new Promise(() => {});
				return new Response(type === "png" ? new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, browser === "kitesurf" ? 1 : 2]) : jpeg(clip?.height ?? 4000));
			},
		};
		await cloudShot(browser as any)({ ...PHONE, full: true, png: true }, async (name, bytes) => void (name.endsWith(".png") && saved.push(`${name} ${bytes.at(-1)}`)), new AbortController().signal);
		expect(saved.filter((each) => each.startsWith("shot-1.png")).at(-1)).toBe("shot-1.png 2");
	});

	it("holds no more of an answer than it can, and stops while an error's words are still coming", async () => {
		const endless = (head?: Uint8Array) => new ReadableStream<Uint8Array>({ start: (to) => void (head && to.enqueue(head)), pull: (to) => to.enqueue(new Uint8Array(1024 * 1024)) });
		const huge = cloudShot({ quickAction: async () => new Response(endless()) } as any);
		await expect(take(huge, { ...PHONE, full: false, png: false })).rejects.toThrow("over 24 MB");
		const heavy = cloudShot({ quickAction: async (_action: string, { screenshotOptions: { clip } }: any) => new Response(clip ? jpeg(clip.height) : endless(jpeg(32_000))) } as any);
		expect(fullPageOf((await take(heavy, { ...PHONE, full: true, png: false })).files["parts.json"]!)).toMatchObject({ parts: 8, height: 32_000, cut: true });
		const stop = new AbortController();
		const stalled = take(cloudShot({ quickAction: async () => new Response(new ReadableStream({}), { status: 500 }) } as any), { ...PHONE, full: false, png: false }, stop.signal);
		setTimeout(() => stop.abort(new Error("stopped")), 10);
		await expect(stalled).rejects.toThrow("stopped");
	});

	it("ends though it was stopped just as an answer's body began", async () => {
		const stop = new AbortController();
		const response = new Response(new ReadableStream({}), { status: 200 });
		const shoot = cloudShot({ quickAction: async () => (queueMicrotask(() => stop.abort(new Error("stopped"))), response) } as any);
		await expect(take(shoot, { ...PHONE, full: false, png: false }, stop.signal)).rejects.toThrow("stopped");
	});

	it("ends when the run is stopped, and opens nothing more", async () => {
		const stop = new AbortController();
		let opened = 0;
		const shoot = cloudShot({ quickAction: () => (opened++, new Promise(() => {})) } as any);
		const taking = take(shoot, { ...PHONE, full: false, png: false }, stop.signal);
		stop.abort(new Error("stopped"));
		await expect(taking).rejects.toThrow("stopped");
		expect(opened).toBe(1);
	});

	it("says why it couldn't", async () => {
		const shoot = cloudShot({ quickAction: async () => new Response("Rate limit exceeded", { status: 429 }) } as any);
		await expect(take(shoot, { ...PHONE, full: false, png: false })).rejects.toThrow("kitesurf: it answered 429: Rate limit exceeded | chromium: it answered 429: Rate limit exceeded");
		expect(jpegSize(new Uint8Array([1, 2, 3]))).toBeUndefined();
	});
});

describe("the browser's session", () => {
	const socket = { accept() {} };
	const connection = (sessionId: string, status: number) => ({ sessionId, webSocket: { fetch: async () => ({ status, webSocket: status === 101 ? socket : null }) } });

	it("starts a new one when the kept one has ended, though connectSession still answers", async () => {
		let launched = 0;
		const connect = (status: number) => browserRunConnector({ connectSession: async (id: string) => connection(id, status), launch: async () => (launched++, connection("new", 101)) } as any);
		expect((await connect(101).connect("kept")).sessionId).toBe("kept");
		expect(launched).toBe(0);
		expect((await connect(404).connect("kept")).sessionId).toBe("new");
		expect(launched).toBe(1);
		// A refusal that may pass keeps it, with what the user is logged in to.
		await expect(connect(503).connect("kept")).rejects.toThrow("(503)");
		const failing = (why: string) => browserRunConnector({ connectSession: async () => Promise.reject(new Error(why)), launch: async () => (launched++, connection("new", 101)) } as any);
		for (const why of ["Network connection lost.", "Connection ended unexpectedly", "Session token expired", "Connect timed out after 410 ms"]) await expect(failing(why).connect("kept")).rejects.toThrow(why);
		expect(launched).toBe(1);
		expect((await failing("Session not found").connect("kept")).sessionId).toBe("new");
	});
});
