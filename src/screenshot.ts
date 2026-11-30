import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { RUNNER_BROWSER_DIR } from "./runner/protocol.ts";

/**
 * Screenshots on the run's machine (tracker rank 24): headless Chromium opens a page, usually the agent's own dev
 * server on localhost, and the picture comes back to the model. The cloud image ships Chromium (cloud/Dockerfile); on
 * the Mac it uses only the headless browser the runner's install offers (runner/install.sh --browser), and says
 * screenshots aren't set up when it isn't there. This complements the `browser` tool (Browser Run), which can't reach
 * a machine's localhost.
 */

export const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
/** A whole page (`full_page`) comes as parts this tall at most, top to bottom: a model reads a tall strip badly. */
export const FULL_PAGE_PART = 1600;
/** The most of them: a page longer than this many is cut there, and the result says so. */
export const FULL_PAGE_PARTS = 8;

/**
 * Which pages the tool opens: http(s), and file:// pages inside the folders a machine lets the agent use (the
 * workspace, ~/cloud, /tmp). The URL is parsed as the browser will parse it (`\` is a separator and `..`, `%2e%2e`
 * resolve), and the resolved path is what's checked, so no spelling of a path climbs out of those folders. This keeps
 * the tool to its purpose; it is not the boundary: a page there can still embed other file:// URLs, and what the
 * browser can read is decided by the machine's sandbox, as for any command.
 */
const SAFE_FILE_PATH = /^(?:\/tmp\/|\/Users\/[^/]+\/(?:workspace|cloud)\/)/;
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

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Runs on the machine (`node -e`, as Node is on both): start the browser with a DevTools port, set the viewport through
 * DevTools (the window size flag can't go narrower than 500px, so phone widths would lay out wrong), load the page,
 * let it settle, and write a PNG. Node's own WebSocket, so nothing to install. Arguments: browser, url, width,
 * height, folder, optionally the title the page must have by then ("" for none), and optionally "full" for the whole
 * page: it is scrolled through first (what loads or appears on scroll does), then written as shot-1.png, shot-2.png…,
 * each FULL_PAGE_PART tall at most, FULL_PAGE_PARTS at most, with a last line on stdout saying how many
 * ("parts <n> height <css px> cut <0|1>"). The title (a page that says so whether what it shows
 * loaded: it fails with PAGE_NOT_AS_EXPECTED when the page has another, with that title as the reason). `--no-sandbox`: Chromium's own sandbox needs user namespaces, which containers usually lack; the
 * machine is the sandbox.
 */
export const SHOT_SCRIPT = `
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const [browser, url, width, height, dir, expected, full] = process.argv.slice(1);
// On a Mac, a browser that can't run at all means screenshots aren't set up there.
const unusable = process.platform === "darwin" ? ${NOT_SET_UP_ON_MAC} : 5;
const fail = (message, code = 5) => { console.error(message); chrome?.kill("SIGKILL"); process.exit(code); };
setTimeout(() => fail("timed out after 45 s"), 45_000).unref();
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
	const contentHeight = async () => Math.ceil((await send("Page.getLayoutMetrics", {}, sessionId)).cssContentSize.height);
	const most = ${FULL_PAGE_PART} * ${FULL_PAGE_PARTS};
	// Down the page a screen at a time, so what loads or is revealed on scroll is there, then back to the top.
	for (let y = 0; y < Math.min(await contentHeight(), most); y += Number(height)) {
		await send("Runtime.evaluate", { expression: "window.scrollTo(0, " + y + ")" }, sessionId, true);
		await pause(150);
	}
	await send("Runtime.evaluate", { expression: "window.scrollTo(0, 0)" }, sessionId, true);
	await pause(600);
	const whole = await contentHeight();
	const total = Math.min(whole, most);
	const parts = Math.max(1, Math.ceil(total / ${FULL_PAGE_PART}));
	for (let i = 0; i < parts; i++) {
		const clip = { x: 0, y: i * ${FULL_PAGE_PART}, width: Number(width), height: Math.min(${FULL_PAGE_PART}, total - i * ${FULL_PAGE_PART}), scale: 1 };
		const { data } = await send("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: true }, sessionId);
		writeFileSync(dir + "/shot-" + (i + 1) + ".png", Buffer.from(data, "base64"));
	}
	console.log("parts " + parts + " height " + whole + " cut " + (whole > most ? 1 : 0));
} else {
	const { data } = await send("Page.captureScreenshot", { format: "png" }, sessionId);
	writeFileSync(dir + "/shot.png", Buffer.from(data, "base64"));
}
chrome.kill("SIGKILL");
process.exit(0);
`;

/** What the model is told then: what's true, what to tell the user, and what not to try; the browser's own words last. */
export function notSetUpOnMac(details: string): string {
	return `Screenshots aren't set up on this Mac: there is no browser the runner's sandbox can start. Don't retry, don't install or download a browser, don't start a server for it, and don't describe the page as if you had seen it. Tell the user that screenshots are off on their Mac, and that they can turn them on by running \`./runner/install.sh --browser\` in their pi-term checkout on the Mac (it downloads a headless browser that only the runner uses). Details: ${details || "no output"}`;
}

/** The shell command: a throwaway profile and output folder, so a Chrome the user has open is never touched. */
export function screenshotCommand(url: string, width: number, height: number, dir: string, fullPage = false): string {
	return [
		`if [ "$(uname -s)" = Darwin ]; then`,
		`	browser=${RUNNER_BROWSER}`,
		`	[ -x "$browser" ] || { echo "no browser on this Mac (the runner's isn't installed)" >&2; exit ${NOT_SET_UP_ON_MAC}; }`,
		`else`,
		`	browser=$(${BROWSERS.map((b) => `command -v ${b}`).join(" || ")}) || { echo "no Chromium or Chrome on this machine" >&2; exit 3; }`,
		`fi`,
		`mkdir -p ${quote(dir)}`,
		`node --input-type=module -e ${quote(SHOT_SCRIPT)} "$browser" ${quote(url)} ${width} ${height} ${quote(dir)}${fullPage ? " '' full" : ""}`,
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

/** What the model is told when an SVG can't be drawn: final, with what works instead, and never another tool to try. */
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
	save_to: Type.Optional(Type.String({ description: "Also keep the picture at this .png path under /tmp, ~/workspace or ~/cloud, to show the user (embed it in your reply by that path). A whole page in parts is kept as <name>-1.png, <name>-2.png…" })),
});

export function screenshotExtension() {
	const screenshot = defineTool({
		name: "screenshot",
		description:
			"Take a screenshot of a page as headless Chromium on the machine shows it, and look at it: your own dev server on localhost, any http(s) page, or a local file:///tmp/…, ~/workspace or ~/cloud page. Only what's in the viewport, after the page loads and settles for 1.5 s, unless full_page asks for the whole page; no clicking. Use it to check UI work before saying it's done, at a phone width (390×844) too. The picture is shown to you, not to the user: to show them, give save_to and embed the saved file in your reply. To look at an image file on the machine, svg included, use view_image instead. On a Mac it needs the headless browser the runner's install offers; if it says screenshots aren't set up, tell the user rather than working around it.",
		parameters: Parameters,
		async execute(args, api, context) {
			const out = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], ...(isError && { isError: true }) });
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
			// Where it is kept, as the machine resolves the path, and checked as view_image's is.
			let saveTo: string | undefined;
			if (args.save_to !== undefined) {
				const resolved = await api.env.absolutePath(args.save_to, context);
				saveTo = resolved.ok ? resolved.value : args.save_to;
				if (!/\.png$/i.test(saveTo) || !isAllowedImagePath(saveTo)) return out(`save_to must be a .png path under /tmp, ~/workspace or ~/cloud; ${saveTo} is not`, true);
			}
			const dir = `/tmp/pi-term-screenshot-${crypto.randomUUID()}`;
			let errors = "";
			try {
				const ran = await api.env.exec(screenshotCommand(url, width, height, dir, full), { timeout: full ? 90 : 60, onOutput: (text) => (errors = (errors + text).slice(-2000)) }, context);
				if (!ran.ok) return out(`Could not take the screenshot: ${ran.error.message}`, true);
				if (ran.value.exitCode === NOT_SET_UP_ON_MAC) return out(notSetUpOnMac(errors.trim()), true);
				const said = `Could not take the screenshot (exit ${ran.value.exitCode}): ${errors.trim() || "no output"}`;
				// The runner's sandbox keeps the browser from loading (Chrome in /Applications on the Mac): nothing the agent tries changes that.
				if (ran.value.exitCode !== 0 && /blocked by sandbox/.test(errors)) {
					return out(
						`Screenshots can't be taken on this machine: its sandbox keeps the browser from starting. Retrying won't help, nor will installing a browser or starting a server, and the browser tool can't reach this machine's localhost or files. Tell the user, and don't describe the page as if you saw it.\n\n${said}`,
						true,
					);
				}
				if (ran.value.exitCode !== 0) return out(said, true);
				// A whole page: what the script said it wrote (its last line), else one picture.
				const told = full ? /parts (\d+) height (\d+) cut ([01])\s*$/.exec(errors) : null;
				if (full && told === null) return out(`Could not take the screenshot: the page's parts were not reported (${errors.trim() || "no output"})`, true);
				const parts = told === null ? undefined : Math.min(Number(told[1]), FULL_PAGE_PARTS);
				const files = parts === undefined ? [`${dir}/shot.png`] : Array.from({ length: parts }, (_, i) => `${dir}/shot-${i + 1}.png`);
				// Kept first, so the files are there for the user even when a picture is too big to show the model.
				let kept = "";
				if (saveTo !== undefined) {
					const targets = savedPaths(saveTo, parts);
					const folder = saveTo.slice(0, saveTo.lastIndexOf("/")) || "/";
					const copied = await api.env.exec([`mkdir -p ${quote(folder)}`, ...files.map((file, i) => `cp ${quote(file)} ${quote(targets[i])}`)].join(" && "), { timeout: 20 }, context);
					kept = copied.ok && copied.value.exitCode === 0 ? `\nKept at ${targets.join(", ")}: embed ${targets.length === 1 ? "it" : "them"} in your reply to show the user (${targets.map((target, i) => `![${targets.length === 1 ? "screenshot" : `part ${i + 1}`}](${markdownPath(target)})`).join(" ")}).` : `\nNot kept at ${saveTo}: ${copied.ok ? "the copy failed; is its folder one you may write?" : copied.error.message}`;
				}
				const images: { type: "image"; data: string; mimeType: string }[] = [];
				let bytes = 0;
				let left = 0;
				for (const file of files) {
					const read = await api.env.readBinaryFile(file, context);
					if (!read.ok) return out(`Could not read the screenshot: ${read.error.message}`, true);
					if (bytes + read.value.byteLength > MAX_SCREENSHOT_BYTES) {
						if (parts === undefined) return out(`The screenshot is over ${MAX_SCREENSHOT_BYTES / 1024 / 1024} MB; try a smaller viewport.${kept}`, true);
						left = files.length - images.length;
						break;
					}
					bytes += read.value.byteLength;
					images.push({ type: "image" as const, data: base64(read.value), mimeType: "image/png" });
				}
				if (images.length === 0) return out(`The page's first part alone is over ${MAX_SCREENSHOT_BYTES / 1024 / 1024} MB; try a smaller width.${kept}`, true);
				const head =
					parts === undefined || told === null
						? `Screenshot of ${args.url} at ${width}×${height}:`
						: `The whole page ${args.url} at ${width} px wide, ${told[2]} px tall, top to bottom in ${parts} part${parts === 1 ? "" : "s"} of up to ${FULL_PAGE_PART} px${told[3] === "1" ? ` (it is longer: cut at ${FULL_PAGE_PART * FULL_PAGE_PARTS} px)` : ""}${left > 0 ? `; the last ${left} are left out here, being over ${MAX_SCREENSHOT_BYTES / 1024 / 1024} MB together` : ""}:`;
				return { content: [{ type: "text" as const, text: `${head}${kept}` }, ...images] };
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
			const out = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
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
					return { content: [{ type: "text" as const, text: `${path} (an SVG, drawn on white at up to ${SVG_SIZE} px):` }, { type: "image" as const, data: base64(read.value), mimeType }] };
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
			return { content: [{ type: "text" as const, text: `${path}:` }, { type: "image" as const, data: base64(read.value), mimeType }] };
		},
	});
	return defineExtension({ name: "screenshot", tools: [screenshot, viewImage] });
}

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
/** Like a file:// page: keeps the tool to its folders, not a boundary (a symlink there can point anywhere). */
export const isAllowedImagePath = (path: string): boolean => SAFE_FILE_PATH.test(path) && !/[\\\0]/.test(path) && !path.split("/").includes("..");

/** An image's type from its first bytes; undefined when they are none of png, jpeg, gif or webp. */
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
