import { APP_NAME, createPreview, currentApp, deletePreview, PREVIEW_PREFIX } from "./store.ts";

/**
 * GET `/apps/<name>/pdf` (pi-term's Worker, behind sign-in): an app's current version as an A4 PDF, drawn by Browser Run
 * (the BROWSER binding's `pdf` quick action). Browser Run can't pass the apps host's Access, so it opens a preview link
 * (store.ts) made for this one render and deleted after it; the link and its token stay here. The browser may load only
 * what is under that link (and data:/blob:), so it can't be sent anywhere else, a sign-in page included. It renders with
 * fresh storage: what a page keeps in the reader's localStorage isn't in the PDF.
 */

/** A4 at 96 px an inch is 794 × 1123; less 10 mm (38 px) margins. The page lays out at this width, so scripts see it too. */
const VIEWPORT = { width: 718, height: 1047, deviceScaleFactor: 2 };
const MARGIN = "10mm";
const LOAD_MS = 30_000;
const SETTLE_MS = 15_000;
const PRINT_MS = 30_000;
/** The whole request, should Browser Run never answer. */
export const PDF_DEADLINE_MS = 75_000;
/** Set on <html> once SETTLE is done, and waited for. */
const READY = "data-piterm-pdf-ready";

/**
 * Run in the page after it has loaded: every <details> opened (its `name` dropped first, or opening one of a group would
 * close the rest), lazy pictures asked for, then, after what that drew, fonts and pictures waited for (8 s at most).
 */
export const SETTLE = `(async () => {
	if (!/^https?:$/.test(location.protocol)) return;
	const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const open = () => {
		for (const details of document.querySelectorAll("details")) {
			details.removeAttribute("name");
			details.open = true;
		}
		for (const img of document.images) img.loading = "eager";
	};
	open();
	await wait(500);
	open();
	await Promise.race([Promise.all([document.fonts.ready, ...[...document.images].map((img) => img.decode().catch(() => {}))]), wait(8000)]);
	const paint = [document.documentElement, document.body].map((el) => el && getComputedStyle(el).backgroundColor).find((color) => color && color !== "rgba(0, 0, 0, 0)" && color !== "transparent");
	if (paint) document.head.append(Object.assign(document.createElement("style"), { textContent: "@page { background: " + paint + " }" }));
	document.documentElement.setAttribute("${READY}", "");
})();`;

const KEEP_COLOURS = "*, *::before, *::after { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }";

const regexEscape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const failed = (status: number, error: string) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

/** What to tell the user when Browser Run fails; `detail` is its own words, the preview link already taken out. */
export function renderFailure(status: number, detail: string): Response {
	if (status === 429 || /rate limit|time limit exceeded|code: 429/i.test(detail)) return failed(429, "Browser Run is at its limit (too many renders, or out of browser time). Try again later.");
	// Also when the marker SETTLE sets never comes: the app sent the browser to another address (blocked, so an error page).
	if (/timeout|timed out/i.test(detail)) return failed(504, "The page didn't finish loading in time, or it sends the browser to another address, so there is no PDF.");
	if (/net::ERR_|network error/i.test(detail)) return failed(502, "The renderer couldn't open the app. Check that the apps host lets /preview through without sign-in (docs/apps.md).");
	return failed(502, `Browser Run couldn't render the page${detail ? `: ${detail.slice(0, 200)}` : "."}`);
}

async function errorText(response: Response): Promise<string> {
	const text = await response.text().catch(() => "");
	try {
		const body = JSON.parse(text) as { errors?: { message?: string }[]; error?: string };
		return body.errors?.map((e) => e.message).join("; ") || body.error || text;
	} catch {
		return text;
	}
}

export async function appPdf(bucket: R2Bucket, browser: BrowserRun | undefined, appsUrl: string, name: string, deadlineMs = PDF_DEADLINE_MS): Promise<Response> {
	const app = APP_NAME.test(name) ? await currentApp(bucket, name) : undefined;
	if (app === undefined) return failed(404, `there is no app ${name}`);
	if (app.demo) return failed(400, "A demo can't be downloaded as a PDF.");
	if (browser === undefined) return failed(501, "PDF downloads aren't set up: PiTerm has no Browser Rendering binding (BROWSER).");
	const preview = await createPreview(bucket, name);
	if (preview === undefined) return failed(404, `there is no app ${name}`);
	const url = `${appsUrl.replace(/\/$/, "")}/${PREVIEW_PREFIX}/${name}/${preview.token}/`;
	// Browser Run's errors can quote the address it was on: the token never leaves this function.
	const scrub = (text: string) => text.replaceAll(url, `${name}'s page`).replaceAll(preview.token, "…");
	const render = async (): Promise<Response> => {
		const response = await browser.quickAction("pdf", {
			url,
			allowRequestPattern: [`^${regexEscape(url)}`, "^data:", "^blob:"],
			viewport: VIEWPORT,
			emulateMediaType: "screen",
			gotoOptions: { waitUntil: "networkidle0", timeout: LOAD_MS },
			addStyleTag: [{ content: KEEP_COLOURS }],
			addScriptTag: [{ content: SETTLE }],
			waitForSelector: { selector: `html[${READY}]`, timeout: SETTLE_MS },
			pdfOptions: { format: "a4", printBackground: true, margin: { top: MARGIN, right: MARGIN, bottom: MARGIN, left: MARGIN }, timeout: PRINT_MS },
			cacheTTL: 0,
		});
		if (!response.ok) {
			const detail = scrub(await errorText(response));
			console.warn(`PDF of app ${name}: Browser Run answered ${response.status}: ${detail.slice(0, 500)}`);
			return renderFailure(response.status, detail);
		}
		const pdf = await response.arrayBuffer();
		if (new TextDecoder().decode(pdf.slice(0, 5)) !== "%PDF-") {
			console.warn(`PDF of app ${name}: Browser Run's answer is not a PDF (${response.headers.get("content-type")})`);
			return failed(502, "Browser Run didn't answer with a PDF.");
		}
		return new Response(pdf, {
			headers: {
				"content-type": "application/pdf",
				"content-disposition": `attachment; filename="${name}.pdf"`,
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
			},
		});
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const deadline = new Promise<Response>((resolve) => {
			timer = setTimeout(() => resolve(failed(504, "Making the PDF took too long, so it was given up. Try again.")), deadlineMs);
		});
		return await Promise.race([render(), deadline]);
	} catch (error) {
		const detail = scrub(error instanceof Error ? error.message : String(error));
		console.warn(`PDF of app ${name}: ${detail.slice(0, 500)}`);
		return renderFailure(500, detail);
	} finally {
		clearTimeout(timer);
		await deletePreview(bucket, name, preview.token).catch(() => {});
	}
}
