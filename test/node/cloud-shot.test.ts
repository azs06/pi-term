import { describe, expect, it } from "vitest";
import { browserRunConnector } from "../../src/browser/browser.ts";
import { cloudShot, jpegHeight } from "../../src/browser/shot.ts";
import { FULL_PAGE_PART, fullPageOf } from "../../src/screenshot.ts";

/** A JPEG's first bytes: an APP0 segment, then a frame header saying `height`. */
const jpeg = (height: number) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, height >> 8, height & 255, 1, 134, 3, 0]);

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
		expect(Object.keys((await shoot({ ...PHONE, full: false, png: true })).files).sort()).toEqual(["shot.jpg", "shot.png"]);
		expect(asked[0]).toMatchObject({ action: "screenshot", browser: "kitesurf", url: PHONE.url, viewport: { width: 390, height: 844 } });
		expect(asked.map((each) => each.screenshotOptions.quality)).toEqual([85, undefined]); // refused with a PNG
	});

	it("cuts a long page into parts, as the machine's script does", async () => {
		const { shoot, asked } = browserRun(2 * FULL_PAGE_PART + 100);
		const { files } = await shoot({ ...PHONE, full: true, png: false });
		expect(Object.keys(files).sort()).toEqual(["parts.json", "shot-1.jpg", "shot-2.jpg", "shot-3.jpg"]);
		expect(fullPageOf(files["parts.json"]!)).toEqual({ parts: 3, height: 3300, cut: false, pane: false });
		expect(asked.slice(1).map((each) => each.screenshotOptions.clip)).toEqual([0, 1600, 3200].map((y) => ({ x: 0, y, width: 390, height: y === 3200 ? 100 : 1600 })));
		const { files: endless } = await browserRun(60_000).shoot({ ...PHONE, full: true, png: false });
		expect(fullPageOf(endless["parts.json"]!)).toMatchObject({ parts: 8, cut: true });
		const short = browserRun(500);
		expect(Object.keys((await short.shoot({ ...PHONE, full: true, png: false })).files)).toHaveLength(2);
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
		expect(await cloudShot(browser as any)({ ...PHONE, full: true, png: false })).toMatchObject({ engine: "chromium" });
		expect(asked).toEqual(["kitesurf", undefined]);
	});

	it("says why it couldn't", async () => {
		const shoot = cloudShot({ quickAction: async () => new Response("Rate limit exceeded", { status: 429 }) } as any);
		await expect(shoot({ ...PHONE, full: false, png: false })).rejects.toThrow("kitesurf: it answered 429: Rate limit exceeded | chromium: it answered 429: Rate limit exceeded");
		expect(jpegHeight(new Uint8Array([1, 2, 3]))).toBeUndefined();
	});
});

describe("the browser's session", () => {
	const socket = { accept() {} };
	const connection = (sessionId: string, live: boolean) => ({ sessionId, webSocket: { fetch: async () => (live ? { status: 101, webSocket: socket } : { status: 404, webSocket: null }) } });

	it("starts a new one when the kept one has ended, though connectSession still answers", async () => {
		let launched = 0;
		const connect = (live: boolean) => browserRunConnector({ connectSession: async (id: string) => connection(id, live), launch: async () => (launched++, connection("new", true)) } as any);
		expect((await connect(true).connect("kept")).sessionId).toBe("kept");
		expect(launched).toBe(0);
		expect((await connect(false).connect("kept")).sessionId).toBe("new");
		expect(launched).toBe(1);
	});
});
