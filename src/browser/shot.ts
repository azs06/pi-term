import { FULL_PAGE_PART, FULL_PAGE_PARTS, imageType, SCREENSHOT_JPEG_QUALITY } from "../screenshot.ts";

/**
 * Screenshots for a chat in the cloud workspace, which has no Chromium: Browser Run's `screenshot` quick action opens the
 * page. The files are the ones the machine's script writes (src/screenshot.ts screenshotCommand), so the tool reads them
 * the same way. Kitesurf takes them (light, no pixel-perfect drawing), Chromium when it can't, as pages are read
 * (src/web/extension.ts browserFetch); one engine draws all of a page's parts.
 */
export type Shot = { readonly url: string; readonly width: number; readonly height: number; readonly full: boolean; readonly png: boolean };
export type Engine = "kitesurf" | "chromium";
/** Keeps one file, by name, as it comes: a long page's pictures together are too much to hold in memory. */
export type SaveShot = (name: string, bytes: Uint8Array) => Promise<void>;
/** Takes the pictures and says which engine drew them; throws saying why it couldn't, or once `signal` aborts. */
export type CloudShot = (shot: Shot, save: SaveShot, signal: AbortSignal) => Promise<{ readonly engine: Engine }>;

/** Pages of a long one opened at once: Browser Run limits how many browsers an account runs. */
const AT_ONCE = 2;
/** The most of one picture held: this object has 128 MB for every chat. */
const MOST_BYTES = 24 * 1024 * 1024;

class TooBig extends Error {
	constructor(
		message: string,
		readonly size: ReturnType<typeof jpegSize>,
	) {
		super(message);
	}
}

export function cloudShot(browser: BrowserRun): CloudShot {
	const draw = async (engine: Engine, { url, width, height, full, png }: Shot, save: SaveShot, stopped: AbortSignal): Promise<void> => {
		// One picture that fails ends this engine's others at once: the next engine needs the time.
		const failed = new AbortController();
		const signal = AbortSignal.any([stopped, failed.signal]);
		const take = async (type: "jpeg" | "png", part?: { fullPage: true } | { clip: { x: number; y: number; width: number; height: number } }): Promise<Uint8Array> => {
			signal.throwIfAborted();
			const response = await until(
				signal,
				browser.quickAction("screenshot", {
					url,
					...(engine === "kitesurf" && { browser: "kitesurf" as const }),
					viewport: { width, height, isMobile: width < 600 },
					gotoOptions: { waitUntil: "load", timeout: 20_000 },
					waitForTimeout: 1_500,
					// Each part is a page load of its own: scrolled through, so what loads as it comes into view is there.
					...(full && { scrollPage: true }),
					screenshotOptions: { type, ...(type === "jpeg" && { quality: SCREENSHOT_JPEG_QUALITY }), ...part },
					cacheTTL: 0,
				}),
			);
			if (!response.ok) throw new Error(`it answered ${response.status}: ${new TextDecoder().decode((await read(signal, response, 2_000)).bytes).slice(0, 300)}`);
			const { bytes, more } = await read(signal, response, MOST_BYTES);
			if (more) throw new TooBig(`its picture is over ${MOST_BYTES / 1024 / 1024} MB`, jpegSize(bytes));
			if (imageType(bytes) !== `image/${type}`) throw new Error(`it didn't answer with a ${type} picture`);
			return bytes;
		};
		if (!full) {
			await save("shot.jpg", await take("jpeg"));
			if (png) await save("shot.png", await take("png"));
			return;
		}
		// Too heavy to hold whole, it is long: its parts, up to the most there are, still fit.
		const whole = await take("jpeg", { fullPage: true }).catch((error: unknown) => {
			if (error instanceof TooBig && error.size !== undefined && error.size.height > FULL_PAGE_PART) return error;
			throw error;
		});
		const size = whole instanceof TooBig ? whole.size : jpegSize(whole);
		if (size === undefined) throw new Error("its picture has no size");
		const parts = Math.min(FULL_PAGE_PARTS, Math.ceil(size.height / FULL_PAGE_PART));
		const jobs: { name: string; type: "jpeg" | "png"; y: number }[] = [];
		if (parts === 1) await save("shot-1.jpg", whole as Uint8Array);
		for (let i = 0; i < parts; i++) {
			if (parts > 1) jobs.push({ name: `shot-${i + 1}.jpg`, type: "jpeg", y: i * FULL_PAGE_PART });
			if (png) jobs.push({ name: `shot-${i + 1}.png`, type: "png", y: i * FULL_PAGE_PART });
		}
		const work = async () => {
			for (let job = jobs.shift(); job !== undefined; job = jobs.shift()) {
				const clip = { x: 0, y: job.y, width: size.width, height: Math.min(FULL_PAGE_PART, size.height - job.y) };
				const bytes = await take(job.type, { clip });
				// An engine that passed over `clip` drew something else: the top of the page, for every part.
				if (job.type === "jpeg" && jpegSize(bytes)?.height !== clip.height) throw new Error("it drew another part of the page than asked");
				await save(job.name, bytes);
			}
		};
		// Both end before another engine draws or the folder goes: a picture that came late would be written over that.
		const ends = await Promise.allSettled(
			Array.from({ length: AT_ONCE }, () =>
				work().catch((error: unknown) => {
					jobs.length = 0;
					failed.abort(error);
					throw error;
				}),
			),
		);
		for (const end of ends) if (end.status === "rejected") throw end.reason;
		await save("parts.json", new TextEncoder().encode(JSON.stringify({ parts, height: size.height, cut: size.height > FULL_PAGE_PARTS * FULL_PAGE_PART, pane: false })));
	};
	return async (shot, save, signal) => {
		const failures: string[] = [];
		for (const engine of ["kitesurf", "chromium"] as const) {
			try {
				await draw(engine, shot, save, signal);
				return { engine };
			} catch (error) {
				if (signal.aborted) throw signal.reason;
				failures.push(`${engine}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		throw new Error(failures.join(" | "));
	};
}

/** An answer of at most `most` bytes; of a longer one only its first piece (`more`), and the rest is not waited for. */
async function read(signal: AbortSignal, response: Response, most: number): Promise<{ bytes: Uint8Array; more: boolean }> {
	const reader = response.body?.getReader();
	const pieces: Uint8Array[] = [];
	let size = 0;
	try {
		while (reader !== undefined && size <= most) {
			const { done, value } = await until(signal, reader.read());
			if (done) break;
			pieces.push(value);
			size += value.byteLength;
		}
	} finally {
		void reader?.cancel().catch(() => {});
	}
	if (size > most) return { bytes: pieces[0]!.subarray(0, most), more: true };
	return { bytes: new Uint8Array(await new Blob(pieces as Uint8Array<ArrayBuffer>[]).arrayBuffer()), more: false };
}

/** What `work` gives, unless `signal` aborts first: Browser Run's calls take no signal. */
function until<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		const stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		// Aborted already: no event comes any more.
		if (signal.aborted) stop();
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
	});
}

/** A JPEG's size in pixels, from its frame header. */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | undefined {
	if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
	for (let at = 2; at + 8 < bytes.length && bytes[at] === 0xff; ) {
		const marker = bytes[at + 1]!;
		// A frame header (SOF0–SOF15) but for the tables that share its range (DHT, JPG, DAC).
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: (bytes[at + 5]! << 8) | bytes[at + 6]!, width: (bytes[at + 7]! << 8) | bytes[at + 8]! };
		at += 2 + ((bytes[at + 2]! << 8) | bytes[at + 3]!);
	}
	return undefined;
}
