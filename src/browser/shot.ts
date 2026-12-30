import { FULL_PAGE_PART, FULL_PAGE_PARTS, imageType, SCREENSHOT_JPEG_QUALITY } from "../screenshot.ts";

/**
 * Screenshots for a chat in the cloud workspace, which has no Chromium: Browser Run's `screenshot` quick action opens the
 * page. The files are the ones the machine's script writes (src/screenshot.ts screenshotCommand), so the tool reads them
 * the same way. Kitesurf takes them (light, no pixel-perfect drawing), Chromium when it can't, as pages are read
 * (src/web/extension.ts browserFetch); one engine draws all of a page's parts.
 */
export type Shot = { readonly url: string; readonly width: number; readonly height: number; readonly full: boolean; readonly png: boolean };
export type Engine = "kitesurf" | "chromium";
/** Takes the pictures, by file name, and says which engine drew them; throws saying why it couldn't. */
export type CloudShot = (shot: Shot) => Promise<{ readonly files: Record<string, Uint8Array>; readonly engine: Engine }>;

/** Pages of a long one opened at once: Browser Run limits how many browsers an account runs. */
const AT_ONCE = 2;

export function cloudShot(browser: BrowserRun): CloudShot {
	const draw = async (engine: Engine, { url, width, height, full, png }: Shot): Promise<Record<string, Uint8Array>> => {
		const take = async (type: "jpeg" | "png", part: { fullPage: true } | { clip: { x: number; y: number; width: number; height: number } } | undefined): Promise<Uint8Array> => {
			const response = await browser.quickAction("screenshot", {
				url,
				...(engine === "kitesurf" && { browser: "kitesurf" as const }),
				viewport: { width, height },
				gotoOptions: { waitUntil: "load", timeout: 30_000 },
				waitForTimeout: 1_500,
				screenshotOptions: { type, ...(type === "jpeg" && { quality: SCREENSHOT_JPEG_QUALITY }), ...part },
				cacheTTL: 0,
			});
			if (!response.ok) throw new Error(`it answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
			const bytes = new Uint8Array(await response.arrayBuffer());
			if (imageType(bytes) !== `image/${type}`) throw new Error(`it didn't answer with a ${type} picture`);
			return bytes;
		};
		if (!full) {
			const [jpg, lossless] = await Promise.all([take("jpeg", undefined), png ? take("png", undefined) : undefined]);
			return { "shot.jpg": jpg, ...(lossless && { "shot.png": lossless }) };
		}
		const whole = await take("jpeg", { fullPage: true });
		const tall = jpegHeight(whole);
		if (tall === undefined) throw new Error("its picture is not a JPEG");
		const parts = Math.min(FULL_PAGE_PARTS, Math.ceil(tall / FULL_PAGE_PART));
		const files: Record<string, Uint8Array> = {};
		const jobs: [string, () => Promise<Uint8Array>][] = [];
		for (let i = 0; i < parts; i++) {
			const clip = { x: 0, y: i * FULL_PAGE_PART, width, height: Math.min(FULL_PAGE_PART, tall - i * FULL_PAGE_PART) };
			if (parts === 1) files["shot-1.jpg"] = whole;
			else jobs.push([`shot-${i + 1}.jpg`, () => take("jpeg", { clip })]);
			if (png) jobs.push([`shot-${i + 1}.png`, () => take("png", { clip })]);
		}
		await Promise.all(
			Array.from({ length: AT_ONCE }, async () => {
				for (let job = jobs.shift(); job !== undefined; job = jobs.shift()) files[job[0]] = await job[1]();
			}),
		);
		files["parts.json"] = new TextEncoder().encode(JSON.stringify({ parts, height: tall, cut: tall > FULL_PAGE_PARTS * FULL_PAGE_PART, pane: false }));
		return files;
	};
	return async (shot) => {
		const failures: string[] = [];
		for (const engine of ["kitesurf", "chromium"] as const) {
			try {
				return { files: await draw(engine, shot), engine };
			} catch (error) {
				failures.push(`${engine}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		throw new Error(failures.join(" | "));
	};
}

/** A JPEG's height in pixels, from its frame header. */
export function jpegHeight(bytes: Uint8Array): number | undefined {
	if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
	for (let at = 2; at + 6 < bytes.length && bytes[at] === 0xff; ) {
		const marker = bytes[at + 1]!;
		// A frame header (SOF0–SOF15) but for the tables that share its range (DHT, JPG, DAC).
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return (bytes[at + 5]! << 8) | bytes[at + 6]!;
		at += 2 + ((bytes[at + 2]! << 8) | bytes[at + 3]!);
	}
	return undefined;
}
