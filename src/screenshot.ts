import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { MAX_RESULT_IMAGE_CHARS } from "./result-limits.ts";
import { RUNNER_BROWSER_DIR } from "./runner/protocol.ts";
import { MAX_REQUEST_IMAGE_CHARS } from "./tool-images.ts";
import type { CloudShot } from "./browser/shot.ts";
import { WORKSPACE } from "./workspace/paths.ts";

/**
 * Screenshots on the run's machine (tracker rank 24): headless Chromium opens a page, usually the agent's own dev
 * server on localhost, and the picture comes back to the model. The cloud image ships Chromium (cloud/Dockerfile); on
 * the Mac it uses only the headless browser the runner's install offers (runner/install.sh --browser), and says
 * screenshots aren't set up when it isn't there. This complements the `browser` tool (Browser Run), which can't reach
 * a machine's localhost. In the cloud workspace, which has no browser, Browser Run takes it (src/browser/shot.ts).
 */

export const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
/** Approximate decoded size of one stored image row (`1.4 MB`), matching `pt_tool_images` / `src/result-limits.ts`. */
const SINGLE_IMAGE_LIMIT = `${((MAX_RESULT_IMAGE_CHARS * 0.75) / (1024 * 1024)).toFixed(1)} MB`;
/** Approximate decoded total across all parts of a `full_page` capture (`4.3 MB`), matching the per-request image budget. */
const FULL_PAGE_IMAGE_LIMIT = `${((MAX_REQUEST_IMAGE_CHARS * 0.75) / (1024 * 1024)).toFixed(1)} MB`;
/** JPEG quality for screenshots sent to the model: much smaller than lossless PNG while keeping UI text crisp. */
export const SCREENSHOT_JPEG_QUALITY = 85;
/** A whole page (`full_page`) comes as parts this tall at most, top to bottom: a model reads a tall strip badly. */
export const FULL_PAGE_PART = 1600;
/** The most of them: a page longer than this many is cut there, and the result says so. */
export const FULL_PAGE_PARTS = 8;
/** How long the script may take over a whole page, and the command that runs it a little longer. */
const FULL_PAGE_SECONDS = 100;
/** What the script writes beside a whole page's parts (parts.json). */
type FullPage = { parts: number; height: number; cut: boolean; pane: boolean };

export function fullPageOf(bytes: Uint8Array): FullPage | undefined {
	try {
		const { parts, height, cut, pane } = JSON.parse(new TextDecoder().decode(bytes)) as Partial<FullPage>;
		if (!Number.isInteger(parts) || parts! < 1 || parts! > FULL_PAGE_PARTS || !Number.isFinite(height) || height! < 0) return undefined;
		return { parts: parts!, height: Math.round(height!), cut: cut === true, pane: pane === true };
	} catch {
		return undefined;
	}
}

/**
 * Which pages the tool opens: http(s), and file:// pages inside the folders a machine lets the agent use (the
 * workspace, ~/cloud, /tmp). The URL is parsed as the browser will parse it (`\` is a separator and `..`, `%2e%2e`
 * resolve), and the resolved path is what's checked, so no spelling of a path climbs out of those folders. This keeps
 * the tool to its purpose; it is not the boundary: a page there can still embed other file:// URLs, and what the
 * browser can read is decided by the machine's sandbox, as for any command.
 */
const SAFE_FILE_PATH = /^(?:\/tmp\/|\/(?:Users|home)\/[^/]+\/(?:workspace|cloud)\/)/;
export function isAllowedPageUrl(url: string): boolean {
	if (/\s/.test(url)) return false;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol === "http:" || parsed.protocol === "https:") return /^https?:\/\//i.test(url);
	if (parsed.protocol !== "file:" || parsed.host !== "") return false;
	let path: string;
	try {
		path = decodeURIComponent(parsed.pathname);
	} catch {
		return false;
	}
	// After resolving, a `..` or a separator still hiding in an escape (%2f, %5c) means the browser could read the path otherwise.
	return SAFE_FILE_PATH.test(path) && !/[\\\0]/.test(path) && !path.split("/").includes("..");
}

/**
 * On a Mac, the runner's own headless browser and nothing else (double-quoted for the shell, so $HOME expands): Chrome
 * in /Applications can't load inside the runner's sandbox, and a browser found anywhere else would take screenshots
 * after the user said no (install.sh --no-browser removes this one).
 */
const RUNNER_BROWSER = `"$HOME/${RUNNER_BROWSER_DIR}/current/chrome-headless-shell"`;
/** Elsewhere (the cloud machine, Linux), the first of these on PATH: the cloud image's Chromium, then other names. */
const BROWSERS = ["chromium", "chromium-browser", "google-chrome"];

/** The exit code for a Mac where the runner's browser isn't there, or quit as it started. */
export const NOT_SET_UP_ON_MAC = 4;
/** The exit code for a page that loaded without the title asked of it (SHOT_SCRIPT). */
export const PAGE_NOT_AS_EXPECTED = 6;

export const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Runs on the machine (`node -e`, as Node is on both): start the browser with a DevTools port, set the viewport through
 * DevTools (the window size flag can't go narrower than 500px, so phone widths would lay out wrong), load the page,
 * let it settle, and write the screenshot. Node's own WebSocket, so nothing to install. Arguments: browser, url, width,
 * height, folder, optionally the title the page must have by then ("" for none), optionally "full" for the whole
 * page (scrolled through first, then written as shot-1.<ext>, shot-2.<ext>…, each FULL_PAGE_PART tall at most,
 * FULL_PAGE_PARTS at most, with parts.json beside them saying how many: FullPage), and optionally the capture format
 * ("jpeg" for the model, "both" to also keep lossless .png for save_to, or "png"/omitted for PNG only, as view_image
 * uses for SVG). The title (a page that says so whether what it shows loaded: it fails with PAGE_NOT_AS_EXPECTED when
 * the page has another, with that title as the reason). `--no-sandbox`: Chromium's own sandbox needs user namespaces,
 * which containers usually lack; the machine is the sandbox.
 */
export const SHOT_SCRIPT = `
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const [browser, url, width, height, dir, expected, full, mode] = process.argv.slice(1);
const wantJpeg = mode === "jpeg" || mode === "both";
const wantPng = mode !== "jpeg";
// On a Mac, a browser that can't run at all means screenshots aren't set up there.
const unusable = process.platform === "darwin" ? ${NOT_SET_UP_ON_MAC} : 5;
const fail = (message, code = 5) => { console.error(message); chrome?.kill("SIGKILL"); process.exit(code); };
// A whole page has its scrolling and several captures after the load: longer, inside the command's own time.
const limit = full === "full" ? ${FULL_PAGE_SECONDS} : 45;
setTimeout(() => fail("timed out after " + limit + " s"), limit * 1000).unref();
const flags = ["--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check", "--mute-audio", "--remote-debugging-port=0", "--user-data-dir=" + dir + "/profile", "about:blank"];
const portFile = dir + "/profile/DevToolsActivePort";
rmSync(portFile, { force: true });
const chrome = spawn(browser, flags, { stdio: ["ignore", "ignore", "pipe"] });
let why = "";
chrome.stderr.on("data", (chunk) => (why = (why + chunk).slice(-800)));
chrome.on("error", (error) => fail("could not start the browser: " + error.message, unusable));
// A browser that fails as it starts (the sandbox refusing its libraries, say) fails the shot now, not after the whole
// wait. A clean exit doesn't: a launcher may hand off to a browser that keeps running.
let exited;
chrome.on("exit", (code, signal) => { if (signal || code !== 0) exited = signal ?? "exit code " + code; });
// A cold start on a small machine (GitHub's runners) can take 15 s or more before the port opens: most of the 45 s is
// left for it, and the rest for the page.
const PORT_WAIT_MS = 35_000;
for (let waited = 0; waited < PORT_WAIT_MS && !existsSync(portFile) && exited === undefined; waited += 100) await new Promise((r) => setTimeout(r, 100));
if (exited !== undefined && !existsSync(portFile)) {
	// Its last words can arrive just after it exits.
	await Promise.race([new Promise((r) => chrome.stderr.once("close", r)), new Promise((r) => setTimeout(r, 500))]);
	fail("the browser quit as it started (" + exited + ")" + (why.trim() ? ": " + why.trim() : ""), unusable);
}
if (!existsSync(portFile)) fail("the browser did not open its DevTools port in " + PORT_WAIT_MS / 1000 + " s" + (why.trim() ? ": " + why.trim() : ""));
const [port, path] = readFileSync(portFile, "utf8").trim().split("\\n");
const socket = new WebSocket("ws://127.0.0.1:" + port + path);
await new Promise((resolve) => { socket.onopen = resolve; socket.onerror = () => fail("no DevTools connection"); });
let next = 0;
const waiting = new Map();
let loaded;
const load = new Promise((resolve) => (loaded = resolve));
socket.onmessage = (event) => {
	const message = JSON.parse(event.data);
	if (message.id !== undefined) waiting.get(message.id)?.(message);
	else if (message.method === "Page.loadEventFired") loaded();
};
// soft: an error is no failure (a page that reloads under a scroll loses the call, not the screenshot).
const send = (method, params = {}, sessionId, soft = false) => new Promise((resolve) => {
	const id = ++next;
	waiting.set(id, (message) => (message.error ? (soft ? resolve(undefined) : fail(method + ": " + message.error.message)) : resolve(message.result)));
	socket.send(JSON.stringify({ id, method, params, sessionId }));
});
const { targetId } = await send("Target.createTarget", { url: "about:blank" });
const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
await send("Emulation.setDeviceMetricsOverride", { width: Number(width), height: Number(height), deviceScaleFactor: 1, mobile: Number(width) < 600 }, sessionId);
await send("Page.enable", {}, sessionId);
const navigated = await send("Page.navigate", { url }, sessionId);
if (navigated.errorText) fail("could not open " + url + ": " + navigated.errorText);
await Promise.race([load, new Promise((r) => setTimeout(r, 20_000))]);
await new Promise((r) => setTimeout(r, 1_500));
if (expected) {
	const title = (await send("Runtime.evaluate", { expression: "document.title", returnByValue: true }, sessionId)).result?.value;
	if (title !== expected) fail(String(title || "the page did not finish loading"), ${PAGE_NOT_AS_EXPECTED});
}
if (full === "full") {
	const pause = (ms) => new Promise((r) => setTimeout(r, ms));
	// The page as laid out, in CSS pixels. A phone-width page with no viewport tag is laid out wider than the screen
	// (980 px) and shown scaled down: its strips take the whole laid-out width at that scale, as the plain screenshot shows it.
	let last = { width: Number(width), screen: Number(height), height: Number(height) };
	const layout = async () => {
		const m = await send("Page.getLayoutMetrics", {}, sessionId, true);
		if (m?.cssLayoutViewport?.clientWidth > 0) last = { width: m.cssLayoutViewport.clientWidth, screen: m.cssLayoutViewport.clientHeight || Number(height), height: Math.ceil(m.cssContentSize.height) };
		return last;
	};
	const first = await layout();
	const scale = Math.min(1, Number(width) / first.width);
	// A part's height in the page's own pixels, so each picture is FULL_PAGE_PART tall at most.
	const part = Math.floor(${FULL_PAGE_PART} / scale);
	const most = part * ${FULL_PAGE_PARTS};
	// Down the page a screen at a time, so what loads or is revealed on scroll is there. At the bottom it waits a
	// second for the page to grow (a section added as the end comes into view) and goes on down it if it did.
	let y = 0;
	for (let grown = 0; ; ) {
		const height = Math.min((await layout()).height, most);
		if (y < height) {
			await send("Runtime.evaluate", { expression: "window.scrollTo(0, " + y + ")" }, sessionId, true);
			await pause(150);
			y += first.screen;
			continue;
		}
		let grew = false;
		for (let i = 0; i < 4 && !grew; i++) {
			await pause(250);
			grew = Math.min((await layout()).height, most) > height;
		}
		if (!grew || height >= most || ++grown > 20) break;
	}
	await send("Runtime.evaluate", { expression: "window.scrollTo(0, 0)" }, sessionId, true);
	await pause(600);
	const whole = (await layout()).height;
	const total = Math.min(whole, most);
	const parts = Math.max(1, Math.ceil(total / part));
	for (let i = 0; i < parts; i++) {
		const clip = { x: 0, y: i * part, width: first.width, height: Math.min(part, total - i * part), scale };
		if (wantJpeg) {
			const { data } = await send("Page.captureScreenshot", { format: "jpeg", quality: ${SCREENSHOT_JPEG_QUALITY}, clip, captureBeyondViewport: true }, sessionId);
			writeFileSync(dir + "/shot-" + (i + 1) + ".jpg", Buffer.from(data, "base64"));
		}
		if (wantPng) {
			const { data } = await send("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: true }, sessionId);
			writeFileSync(dir + "/shot-" + (i + 1) + ".png", Buffer.from(data, "base64"));
		}
	}
	// A page that doesn't scroll itself but has a pane that does (an app's shell): only what shows of the pane is here.
	const pane = await send("Runtime.evaluate", { returnByValue: true, expression: "[...document.querySelectorAll('*')].some((el) => { if (el === document.documentElement || el === document.body) return false; const flow = getComputedStyle(el).overflowY; return (flow === 'auto' || flow === 'scroll') && el.scrollHeight > el.clientHeight + 100 && el.clientHeight > innerHeight / 2; })" }, sessionId, true);
	writeFileSync(dir + "/parts.json", JSON.stringify({ parts, height: whole, cut: whole > most, pane: whole <= first.screen + 1 && pane?.result?.value === true }));
} else {
	if (wantJpeg) {
		const { data } = await send("Page.captureScreenshot", { format: "jpeg", quality: ${SCREENSHOT_JPEG_QUALITY} }, sessionId);
		writeFileSync(dir + "/shot.jpg", Buffer.from(data, "base64"));
	}
	if (wantPng) {
		const { data } = await send("Page.captureScreenshot", { format: "png" }, sessionId);
		writeFileSync(dir + "/shot.png", Buffer.from(data, "base64"));
	}
}
chrome.kill("SIGKILL");
process.exit(0);
`;

export function notSetUpOnMac(details: string): string {
	return `Screenshots aren't set up on this Mac: there is no browser the runner's sandbox can start. Don't retry, don't install or download a browser, don't start a server for it, and don't describe the page as if you had seen it. Tell the user that screenshots are off on their Mac, and that they can turn them on by running \`./runner/install.sh --browser\` in their PiTerm checkout (the pi-term folder) on the Mac (it downloads a headless browser that only the runner uses). Details: ${details || "no output"}`;
}

/** The shell command: a throwaway profile and output folder, so a Chrome the user has open is never touched. */
export function screenshotCommand(url: string, width: number, height: number, dir: string, fullPage = false, keepPng = false): string {
	return [
		`if [ "$(uname -s)" = Darwin ]; then`,
		`	browser=${RUNNER_BROWSER}`,
		`	[ -x "$browser" ] || { echo "no browser on this Mac (the runner's isn't installed)" >&2; exit ${NOT_SET_UP_ON_MAC}; }`,
		`else`,
		`	browser=$(${BROWSERS.map((b) => `command -v ${b}`).join(" || ")}) || { echo "no Chromium or Chrome on this machine" >&2; exit 3; }`,
		`fi`,
		`mkdir -p ${quote(dir)}`,
		`node --input-type=module -e ${quote(SHOT_SCRIPT)} "$browser" ${quote(url)} ${width} ${height} ${quote(dir)} '' ${fullPage ? "full" : "''"} ${keepPng ? "both" : "jpeg"}`,
	].join("\n");
}

/**
 * Where a screenshot kept with `save_to` goes: the path itself, or for a whole page in parts, one file each with the
 * part's number before `.png` (page.png: page-1.png, page-2.png…).
 */
export function savedPaths(saveTo: string, parts: number | undefined): string[] {
	if (parts === undefined) return [saveTo];
	return Array.from({ length: parts }, (_, i) => `${saveTo.replace(/\.png$/i, "")}-${i + 1}.png`);
}

/** The longer side of the picture view_image draws an SVG as. */
export const SVG_SIZE = 1024;
/** The page's title once its SVG has loaded as an image, and what it is when the SVG didn't (svgImageCommand). */
const SVG_LOADED = "svg-loaded";
const SVG_BROKEN = "the SVG doesn't parse as an image";

/**
 * The shell command view_image draws an SVG with, since models take only bitmaps: on white (black lines on a
 * transparent background would show as nothing), its longer side at SVG_SIZE (a 24 px icon would otherwise be a
 * speck), written to `<dir>/image`. It draws `<dir>/source.svg`, the copy view_image wrote there of the bytes it read
 * through the machine's file access (so what is drawn is what the agent may read, whatever the path is a link to, and
 * the file changing meanwhile changes nothing). On a Mac with sips, which every Mac has and which runs in the runner's
 * sandbox, as a JPEG; elsewhere (the cloud machine) with the Chromium the screenshot tool uses, on a page of its own
 * that fits the SVG into a square, as a PNG. That page says in its title whether the SVG loaded, so one that doesn't
 * parse fails (as sips fails it) instead of coming back as a picture of a broken image.
 */
export function svgImageCommand(dir: string): string {
	const page = `<!doctype html><title>loading</title><body style="margin:0;background:#fff"><img src="source.svg" onload="document.title='${SVG_LOADED}'" onerror="document.title=&quot;${SVG_BROKEN}&quot;" style="display:block;width:100vw;height:100vh;object-fit:contain"></body>`;
	return [
		`if [ "$(uname -s)" = Darwin ]; then`,
		`	sips -Z ${SVG_SIZE} -s format jpeg ${quote(`${dir}/source.svg`)} --out ${quote(`${dir}/image`)} > /dev/null`,
		`else`,
		`	browser=$(${BROWSERS.map((b) => `command -v ${b}`).join(" || ")}) || { echo "no Chromium or Chrome on this machine to draw it with" >&2; exit 3; }`,
		`	printf '%s' ${quote(page)} > ${quote(`${dir}/page.html`)}`,
		`	node --input-type=module -e ${quote(SHOT_SCRIPT)} "$browser" ${quote(`file://${dir}/page.html`)} ${SVG_SIZE} ${SVG_SIZE} ${quote(dir)} ${SVG_LOADED} && mv ${quote(`${dir}/shot.png`)} ${quote(`${dir}/image`)}`,
		`fi`,
	].join("\n");
}

/** A machine path as a Markdown image's destination: in angle brackets when it has what would end a bare one. */
export const markdownPath = (path: string): string => (/[\s()]/.test(path) && !/[<>\n]/.test(path) ? `<${path}>` : path);

/**
 * A path on one machine of several as a Markdown image's destination (the app's `/file?runner=`). Brackets are escaped
 * too: `encodeURIComponent` leaves them, and a `)` would end the image.
 */
export const machineFilePath = (runnerId: string, path: string): string =>
	`/file?runner=${encodeURIComponent(runnerId)}&path=${encodeURIComponent(path).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;

export function svgNotShown(path: string, details: string): string {
	const name = path.slice(path.lastIndexOf("/") + 1).replace(/\.svg$/i, "") || "image";
	return `${path} could not be drawn as a picture for you to look at. Don't try screenshot, a converter or another way to render it. If the details say the SVG doesn't parse, fix the file; otherwise check the drawing by reading its source. To show it to the user, embed it in your reply (![${name}](${markdownPath(path)})): the chat draws SVG itself. Details: ${details || "no output"}`;
}

/** Remove a tool's scratch folder. Not with the call's own context: a call the user stopped must still clean up. */
const removeScratch = (env: { exec: (command: string, options: { timeout: number }, context: typeof BACKGROUND_CONTEXT) => Promise<unknown> }, dir: string) => env.exec(`rm -rf ${quote(dir)}`, { timeout: 10 }, BACKGROUND_CONTEXT).catch(() => undefined);

const Parameters = Type.Object({
	url: Type.String({ description: "The page, usually your dev server: http://localhost:5173/" }),
	width: Type.Optional(Type.Integer({ minimum: 320, maximum: 1920, description: "Viewport width in CSS pixels (default 1280; 390 for a phone)" })),
	height: Type.Optional(Type.Integer({ minimum: 320, maximum: 2400, description: "Viewport height (default 800; 844 for a phone)" })),
	full_page: Type.Optional(Type.Boolean({ description: `The whole page, top to bottom, not only the viewport: it is scrolled through first, then comes as parts ${FULL_PAGE_PART} px tall at most (${FULL_PAGE_PARTS} at most)` })),
	save_to: Type.Optional(Type.String({ description: "Also keep the picture at this .png path under /tmp, ~/workspace or ~/cloud, to show the user (embed it in your reply by that path); a file already there is replaced. On the cloud machine keep it under ~/cloud, which the chat reads from that machine. A whole page in parts is kept as <name>-1.png, <name>-2.png…" })),
});

/**
 * `embed`: how a kept screenshot is embedded to show the user, given the machine it was kept on (src/agent-do.ts): by
 * its path, which the app reads from the chat's machine, or, with several machines paired, by `/file?runner=` with the
 * machine's id as the path's prefix, so the picture loads from the machine that has it, whichever the chat moves to.
 * `watch`: the tool that watches a video there (src/video.ts), which comes with these wherever they do.
 * `cloud`: takes it for a chat in the cloud workspace, where there is one.
 */
export function screenshotExtension(embed: (runnerId: string | undefined, path: string) => string = (_runnerId, path) => markdownPath(path), watch: readonly ToolRegistration[] = [], cloud?: CloudShot) {
	const screenshot = defineTool({
		name: "screenshot",
		description:
			"Take a screenshot of a web page (HTML) as headless Chromium on the machine shows it, and look at it: your own dev server on localhost, any http(s) page, or a local .html page under file:///tmp/…, ~/workspace or ~/cloud. Never an image file: for a png, jpg, gif, webp or svg file use view_image, which draws an svg for you, and show the user such a file by embedding it; a screenshot of it adds nothing. Only what's in the viewport, after the page loads and settles for 1.5 s, unless full_page asks for the whole page; no clicking. Use it to check UI work before saying it's done, at a phone width (390×844) too. A screenshot is shown to you, not to the user: to show them one, give save_to and embed the kept file in your reply. In the cloud workspace it opens web pages only, no localhost or file:// page: publish the page with app and use its preview link. On a Mac it needs the headless browser the runner's install offers; if it says screenshots aren't set up, tell the user rather than working around it.",
		parameters: Parameters,
		async execute(args, api, context) {
			const out = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], ...(isError && { isError: true }) });
			if (api.env === undefined) return out("No machine is available to take the screenshot on.", true);
			if (!isAllowedPageUrl(args.url)) {
				// A file:// URL has no ~: say how to spell the page's path in full, with this machine's home.
				const home = await api.env.absolutePath("~", context);
				return out(`only http(s) URLs, or file:// pages under /tmp, ~/workspace or ~/cloud, with the path in full${home.ok ? ` (file://${home.value}/workspace/…)` : ""}`, true);
			}
			// A file:// page opens as the path that was checked, not as it was spelled.
			const url = args.url.startsWith("file:") ? new URL(args.url).href : args.url;
			const width = args.width ?? 1280;
			const height = args.height ?? 800;
			const full = args.full_page === true;
			let saveTo: string | undefined;
			if (args.save_to !== undefined) {
				const resolved = await api.env.absolutePath(args.save_to, context);
				saveTo = resolved.ok ? resolved.value : args.save_to;
				// No character that would break the embed the result gives (a line break, angle brackets).
				if (!/\.png$/i.test(saveTo) || !isAllowedImagePath(saveTo) || /[\u0000-\u001f<>]/.test(saveTo)) return out(`save_to must be a .png path under /tmp, ~/workspace or ~/cloud, with no line breaks or angle brackets in it; ${JSON.stringify(saveTo)} is not`, true);
			}
			const dir = `/tmp/pi-term-screenshot-${crypto.randomUUID()}`;
			let errors = "";
			let drawnBy = "";
			try {
				const inCloud = cloud !== undefined && (await (api.env as { machine?: (context: unknown) => Promise<string | undefined> }).machine?.(context)) === WORKSPACE;
				if (inCloud) {
					if (/^file:/i.test(url) || /^https?:\/\/(?:localhost|127\.[\d.]+|\[::1\]|0\.0\.0\.0)(?:[:/?#]|$)/i.test(url)) return out("The cloud workspace's screenshots open web pages only: publish the page with app, then take the screenshot of its preview link.", true);
					const late = AbortSignal.timeout((full ? FULL_PAGE_SECONDS + 10 : 60) * 1000);
					const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, late]) : late;
					try {
						const { engine } = await cloud({ url, width, height, full, png: saveTo !== undefined }, async (name, bytes) => {
							const wrote = await api.env!.writeFile(`${dir}/${name}`, bytes, context);
							if (!wrote.ok) throw new Error(wrote.error.message);
						}, signal);
						if (engine === "kitesurf") drawnBy = "\nDrawn by Kitesurf, a light browser: small differences in fonts and spacing are its own, not the page's, and it draws no video or WebGL.";
					} catch (error) {
						const why = late.aborted ? `it took too long${full ? "; try without full_page" : ""}` : error instanceof Error ? error.message : String(error);
						return out(`Could not take the screenshot: ${why}`, true);
					}
				}
				const ran = inCloud ? undefined : await api.env.exec(screenshotCommand(url, width, height, dir, full, saveTo !== undefined), { timeout: full ? FULL_PAGE_SECONDS + 10 : 60, onOutput: (text) => (errors = (errors + text).slice(-2000)) }, context);
				if (ran !== undefined && !ran.ok) return out(`Could not take the screenshot: ${ran.error.message}`, true);
				const exitCode = ran?.value.exitCode ?? 0;
				if (exitCode === NOT_SET_UP_ON_MAC) return out(notSetUpOnMac(errors.trim()), true);
				const said = `Could not take the screenshot (exit ${exitCode}): ${errors.trim() || "no output"}`;
				// The runner's sandbox keeps the browser from loading (Chrome in /Applications on the Mac): nothing the agent tries changes that.
				if (exitCode !== 0 && /blocked by sandbox/.test(errors)) {
					return out(
						`Screenshots can't be taken on this machine: its sandbox keeps the browser from starting. Retrying won't help, nor will installing a browser or starting a server, and the browser tool can't reach this machine's localhost or files. Tell the user, and don't describe the page as if you saw it.\n\n${said}`,
						true,
					);
				}
				if (exitCode !== 0) return out(said, true);
				let page: FullPage | undefined;
				if (full) {
					const manifest = await api.env.readBinaryFile(`${dir}/parts.json`, context);
					page = manifest.ok ? fullPageOf(manifest.value) : undefined;
					if (page === undefined) return out(`Could not take the screenshot: the page's parts were not written (${errors.trim() || "no output"})`, true);
				}
				const files = page === undefined ? [`${dir}/shot.jpg`] : Array.from({ length: page.parts }, (_, i) => `${dir}/shot-${i + 1}.jpg`);
				const pngFiles = page === undefined ? [`${dir}/shot.png`] : Array.from({ length: page.parts }, (_, i) => `${dir}/shot-${i + 1}.png`);
				const targets = saveTo === undefined ? [] : savedPaths(saveTo, page?.parts);
				// Kept through the machine's file access (which follows a link to what it names and checks that, as for any
				// file the agent writes), a part at a time, so what the result says was kept is what was.
				const kept: string[] = [];
				const replaced: string[] = [];
				let notKept: string | undefined;
				if (saveTo !== undefined) {
					const folder = saveTo.slice(0, saveTo.lastIndexOf("/")) || "/";
					const made = await api.env.exec(`mkdir -p ${quote(folder)}`, { timeout: 10 }, context);
					if (!made.ok || made.value.exitCode !== 0) notKept = `${folder} could not be made${made.ok ? "; is it a folder you may write?" : `: ${made.error.message}`}`;
				}
				// Which machine kept it: the env names it once chosen (DeferredExecutionEnv's `machine`).
				const machine = await (api.env as { machine?: (context: unknown) => Promise<string | undefined> }).machine?.(context);
				const keptText = () => {
					const lines: string[] = [];
					if (kept.length > 0) lines.push(`Kept at ${kept.join(", ")}${replaced.length > 0 ? ` (replacing what was at ${replaced.join(", ")})` : ""}: embed ${kept.length === 1 ? "it" : "them"} in your reply to show the user (${kept.map((target, i) => `![${page === undefined ? "screenshot" : `part ${i + 1}`}](${embed(machine, target)})`).join(" ")}).`);
					if (notKept !== undefined) lines.push(`${kept.length > 0 ? "The rest was not kept" : "Not kept"}: ${notKept}. Don't embed what wasn't kept.`);
					return lines.map((line) => `\n${line}`).join("");
				};
				const images: { type: "image"; data: string; mimeType: string }[] = [];
				let imageChars = 0;
				let left = 0;
				let droppedPartOverSingle: number | undefined;
				for (const [i, file] of files.entries()) {
					// When save_to is used, keep the lossless .png file even if later parts exceed the model's image cap.
					if (saveTo !== undefined && notKept === undefined) {
						const target = targets[i]!;
						const there = await api.env.fileInfo(target, context);
						if (there.ok && there.value.kind !== "file") notKept = `${target} is not a file (a folder is there)`;
						else {
							const png = await api.env.readBinaryFile(pngFiles[i]!, context);
							if (!png.ok) return out(`Could not read the screenshot: ${png.error.message}${keptText()}`, true);
							const wrote = await api.env.writeFile(target, png.value, context);
							if (!wrote.ok) notKept = `${target}: ${wrote.error.message}`;
							else {
								kept.push(target);
								if (there.ok) replaced.push(target);
							}
						}
					}
					if (left > 0) {
						left++;
						continue;
					}
					const read = await api.env.readBinaryFile(file, context);
					if (!read.ok) return out(`Could not read the screenshot: ${read.error.message}${keptText()}`, true);
					// Each image is stored in its own `pt_tool_images` row (capped at MAX_RESULT_IMAGE_CHARS, ~1.4 MB, under
					// DO SQLite's 2 MB row limit), while all parts together fit within MAX_REQUEST_IMAGE_CHARS (~4.3 MB).
					const encodedChars = Math.ceil(read.value.byteLength / 3) * 4;
					if (encodedChars > MAX_RESULT_IMAGE_CHARS) {
						if (images.length > 0) droppedPartOverSingle = i + 1;
						left++;
						continue;
					}
					if (imageChars + encodedChars > MAX_REQUEST_IMAGE_CHARS) {
						left++;
						continue;
					}
					const data = base64(read.value);
					imageChars += data.length;
					images.push({ type: "image" as const, data, mimeType: "image/jpeg" });
				}
				if (images.length === 0) return out(`${page === undefined ? `The screenshot is over ${SINGLE_IMAGE_LIMIT}; try a smaller viewport.` : `The page's first part alone is over ${SINGLE_IMAGE_LIMIT}; try a smaller width.`}${keptText()}`, true);
				const leftNote =
					left === 0
						? ""
						: droppedPartOverSingle !== undefined
							? `; the last ${left} ${left === 1 ? "is" : "are"} left out here, as part ${droppedPartOverSingle} alone is over ${SINGLE_IMAGE_LIMIT}`
							: `; the last ${left} ${left === 1 ? "is" : "are"} left out here, being over ${FULL_PAGE_IMAGE_LIMIT} together`;
				const head =
					page === undefined
						? `Screenshot of ${args.url} at ${width}×${height}:`
						: page.pane
							? `${args.url} at ${width}×${height}: the page itself doesn't scroll, so this is its viewport only. A pane inside it scrolls, and what is below the fold of that pane is not shown:`
							: `The whole page ${args.url} at ${width} px wide, ${page.height} px tall, top to bottom in ${page.parts} part${page.parts === 1 ? "" : "s"} of up to ${FULL_PAGE_PART} px${page.cut ? " (it is longer: cut after the last part)" : ""}${leftNote}:`;
				return { output: [{ type: "text" as const, text: `${head}${inCloud && page !== undefined && page.height <= height ? "\nThe page is no taller than the window: if a pane inside it scrolls, only what shows of that pane is here." : ""}${drawnBy}${keptText()}` }, ...images] };
			} finally {
				await removeScratch(api.env, dir);
			}
		},
	});
	const viewImage = defineTool({
		name: "view_image",
		description:
			"Look at an image file on the machine (png, jpg, gif or webp, up to 5 MB; or svg, which it draws as a picture first), such as a screenshot, chart or drawing you saved. `read` refuses images; this shows the picture to you. Only under /tmp, ~/workspace or ~/cloud.",
		parameters: Type.Object({ path: Type.String({ description: "Path of the image, e.g. /tmp/shot.png or ~/workspace/chart.png" }) }),
		// The image is usually what a command in the same reply makes: its round runs in call order, so it exists by then.
		executionMode: "sequential",
		async execute(args, api, context) {
			const out = (text: string) => ({ output: [{ type: "text" as const, text }], isError: true });
			if (api.env === undefined) return out("No machine is available to read the image on.");
			const extension = args.path.slice(args.path.lastIndexOf(".") + 1).toLowerCase();
			if (!IMAGE_EXTENSIONS.has(extension) && extension !== "svg") return out("only .png, .jpg, .jpeg, .gif, .webp or .svg files");
			// As the machine resolves it (~ is its home, a relative path is from the tools' folder, .. is resolved), and checked so.
			const resolved = await api.env.absolutePath(args.path, context);
			const path = resolved.ok ? resolved.value : args.path;
			if (!isAllowedImagePath(path)) return out(`only images under /tmp, ~/workspace or ~/cloud; ${path} is not`);
			if (extension === "svg") {
				// Read as any file is (the machine's file access: a link is followed to what it names, and that is what must be
				// allowed), then drawn from a copy of those bytes in a scratch folder.
				const source = await api.env.readBinaryFile(path, context);
				if (!source.ok) return out(`Could not read ${path}: ${source.error.message}`);
				if (source.value.byteLength > MAX_SCREENSHOT_BYTES) return out(`${path} is over ${MAX_SCREENSHOT_BYTES / 1024 / 1024} MB.`);
				const dir = `/tmp/pi-term-view-${crypto.randomUUID()}`;
				let said = "";
				try {
					const made = await api.env.exec(`mkdir -p ${quote(dir)}`, { timeout: 10 }, context);
					if (!made.ok || made.value.exitCode !== 0) return out(svgNotShown(path, made.ok ? "no scratch folder to draw it in" : made.error.message));
					const copied = await api.env.writeFile(`${dir}/source.svg`, source.value, context);
					if (!copied.ok) return out(svgNotShown(path, copied.error.message));
					const ran = await api.env.exec(svgImageCommand(dir), { timeout: 60, onOutput: (text) => (said = (said + text).slice(-2000)) }, context);
					if (!ran.ok) return out(svgNotShown(path, ran.error.message));
					if (ran.value.exitCode !== 0) return out(svgNotShown(path, said.trim()));
					const read = await api.env.readBinaryFile(`${dir}/image`, context);
					if (!read.ok) return out(svgNotShown(path, read.error.message));
					if (read.value.byteLength > MAX_SCREENSHOT_BYTES) return out(svgNotShown(path, `the drawing is over ${MAX_SCREENSHOT_BYTES / 1024 / 1024} MB`));
					const mimeType = imageType(read.value);
					if (mimeType === undefined) return out(svgNotShown(path, "the drawing came out empty"));
					return { output: [{ type: "text" as const, text: `${path} (an SVG, drawn on white at up to ${SVG_SIZE} px):` }, { type: "image" as const, data: base64(read.value), mimeType }] };
				} finally {
					await removeScratch(api.env, dir);
				}
			}
			const read = await api.env.readBinaryFile(path, context);
			if (!read.ok) return out(`Could not read ${path}: ${read.error.message}`);
			if (read.value.byteLength > MAX_SCREENSHOT_BYTES) return out(`${path} is over ${MAX_SCREENSHOT_BYTES / 1024 / 1024} MB.`);
			// The type the bytes say, not the name: a provider refuses an image labelled wrongly, and the refusal would stay in the chat.
			const mimeType = imageType(read.value);
			if (mimeType === undefined) return out(`${path} is not a png, jpg, gif or webp image.`);
			return { output: [{ type: "text" as const, text: `${path}:` }, { type: "image" as const, data: base64(read.value), mimeType }] };
		},
	});
	return defineExtension({ name: "screenshot", tools: [screenshot, viewImage, ...watch] });
}

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
/** Like a file:// page: keeps the tool to its folders, not a boundary (a symlink there can point anywhere). */
export const isAllowedImagePath = (path: string): boolean => SAFE_FILE_PATH.test(path) && !/[\\\0]/.test(path) && !path.split("/").includes("..");

export function imageType(bytes: Uint8Array): string | undefined {
	const starts = (offset: number, ...expected: number[]) => expected.every((byte, i) => bytes[offset + i] === byte);
	if (starts(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
	if (starts(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
	if (starts(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
	if (starts(0, 0x52, 0x49, 0x46, 0x46) && starts(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
	return undefined;
}

function base64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}
