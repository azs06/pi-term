import { contentTypeFor } from "../files/meta.ts";
import { type AppManifest, appContentType, currentApp, fileKeyOf, listApps, PREVIEW_PREFIX, previewApp, PUBLIC_PREFIX, publicApp } from "./store.ts";

/**
 * The apps host (a separate Worker, apps/worker.ts, on its own origin behind Access): serves each app's files, and
 * passes requests an app's `worker.js` answers to it, run as a Dynamic Worker with no bindings, no network, and a small
 * CPU budget. Apps the user made public are also served at `/p/<name>/` without sign-in, and so are the agent's
 * 30-minute previews at `/preview/<name>/<token>/` (both asked not to be indexed). Every response forbids framing and limits
 * scripts and requests to the app's own origin. An app's worker sees `/<name>/…` whichever of these it was opened at.
 */

/**
 * `ROLE`: "demos" on the demos host (apps/demos.wrangler.jsonc), which serves only demos (src/apps/demo.ts): a demo is
 * a site the agent built from code it may not have written, so its scripts run on an origin of their own, never beside
 * the private apps, which the apps host (no ROLE) serves and a demo never is.
 */
export type AppsEnv = { readonly FILES: R2Bucket; readonly LOADER?: WorkerLoader; readonly ROLE?: string };

/** Whether this host serves `app`: a demo only on the demos host, any other app only on the apps host. */
const servedHere = (env: AppsEnv, app: AppManifest | undefined): AppManifest | undefined => (app !== undefined && Boolean(app.demo) === (env.ROLE === "demos") ? app : undefined);

const HEADERS = {
	"content-security-policy": "default-src 'self' 'unsafe-inline' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
	"cache-control": "no-store",
};

/** Sandboxed headers for binary/media app assets: safe when opened directly in a tab, while still embeddable via <img>/<video>/<audio>. */
const ASSET_HEADERS = {
	...HEADERS,
	"content-security-policy": "default-src 'none'; img-src 'self' data:; media-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox",
};

// Public links and previews are for whoever has the link, not for search engines.
const UNLISTED = { "x-robots-tag": "noindex, nofollow, noarchive" };

const page = (body: string, status = 200) => new Response(body, { status, headers: { ...HEADERS, "content-type": "text/html; charset=utf-8" } });
const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * A page of this host's own (its list of apps, or a reason it can't serve an app's file): PiTerm's mark and name over
 * the content, in a card, in the reader's light or dark. Self-contained (an inline style and SVG), as HEADERS allows.
 */
function brandedPage(title: string, content: string, status = 200): Response {
	const body = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${escape(title)} · PiTerm</title>
<style>
:root{color-scheme:light dark;--bg:#f6f6f4;--card:#fff;--text:#101214;--muted:#5d6166;--line:#e3e3df;--fill:#f0f0ed;--tile:#111113;--glyph:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#121214;--card:#1b1b1e;--text:#ececee;--muted:#a0a3a8;--line:#2c2c31;--fill:#232327;--tile:#fff;--glyph:#111113}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--text);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,system-ui,sans-serif}
main{width:100%;max-width:440px;padding:28px;background:var(--card);border:1px solid var(--line);border-radius:16px;box-shadow:0 1px 2px rgb(0 0 0/.06)}
.brand{display:flex;align-items:center;gap:10px;font-weight:600;font-size:17px;letter-spacing:-.01em;margin-bottom:20px}.brand svg{width:28px;height:28px}
h1{margin:0 0 6px;font-size:20px;line-height:1.3;letter-spacing:-.01em}p{margin:0;color:var(--muted)}
ul{margin:12px 0 0;padding:0;list-style:none}li{padding:8px 0;border-top:1px solid var(--line)}li:first-child{border-top:0}a{color:inherit;font-weight:500}small{color:var(--muted);margin-left:6px}
.status{display:inline-block;margin-top:18px;padding:2px 8px;border-radius:6px;background:var(--fill);color:var(--muted);font:12px/18px ui-monospace,SFMono-Regular,Menlo,monospace}
</style>
<main><div class="brand"><svg viewBox="0 0 512 512" aria-hidden="true"><rect width="512" height="512" rx="112" fill="var(--tile)"/><path d="M110.3 157.4L114.6 137.5L175.5 109.9L456.7 109.9L446.6 157.4L376.3 157.4L354.1 261.9C350.3 279.9 357 288.5 375.1 288.5L399.8 288.5L400 332.2L350.6 332.2C308.8 332.2 289.5 311.3 297.3 274.2L322.2 157.4L246.2 157.4L214.7 305.6C201.4 368.3 159.1 401.6 98.3 401.6C82.2 401.6 68.3 399.6 56 394.9L56.4 348.3C68.7 353.1 81.6 355 94.9 355C132 355 153.9 336.9 161.5 300.9L192 157.4Z" fill="var(--glyph)"/></svg>PiTerm</div>
${content}</main></html>`;
	return page(body, status);
}

/** Why this host answers instead of an app's file (no such app, a missing file, a method it won't serve), with its status. */
export function errorPage(title: string, status: number, hint?: string): Response {
	return brandedPage(title, `<h1>${escape(title)}</h1>${hint ? `<p>${escape(hint)}</p>` : ""}<span class="status">${status}</span>`, status);
}

export async function handleApps(request: Request, env: AppsEnv): Promise<Response> {
	const url = new URL(request.url);
	const [, name = "", ...rest] = url.pathname.split("/");
	if (name === "") {
		const apps = (await listApps(env.FILES)).filter((app) => servedHere(env, app) !== undefined);
		const items = apps.map((a) => `<li><a href="/${escape(a.name)}/">${escape(a.name)}</a> <small>v${a.version} · ${new Date(a.updatedAt).toISOString().slice(0, 16).replace("T", " ")} UTC</small></li>`).join("");
		return brandedPage("Apps", `<h1>Apps</h1><ul>${items || "<li>No apps yet: ask your agent to build one.</li>"}</ul>`);
	}
	return serveApp(request, env, servedHere(env, await currentApp(env.FILES, name)), `/${name}/`, rest);
}

/** `/p/<name>/…`, open to anyone: the version the user made public, or 404 (the apps Worker calls this before sign-in). */
export async function handlePublicApps(request: Request, env: AppsEnv): Promise<Response> {
	const [, , name = "", ...rest] = new URL(request.url).pathname.split("/");
	return serveApp(request, env, servedHere(env, await publicApp(env.FILES, name)), `/${PUBLIC_PREFIX}/${name}/`, rest, UNLISTED);
}

export const isPublicAppPath = (pathname: string) => pathname.startsWith(`/${PUBLIC_PREFIX}/`);

/** `/preview/<name>/<token>/…`, open to anyone with the link until it expires: the version current when it was made. */
export async function handlePreviewApps(request: Request, env: AppsEnv, now = Date.now()): Promise<Response> {
	const [, , name = "", token = "", ...rest] = new URL(request.url).pathname.split("/");
	return serveApp(request, env, servedHere(env, await previewApp(env.FILES, name, token, now)), `/${PREVIEW_PREFIX}/${name}/${token}/`, rest, UNLISTED);
}

export const isPreviewAppPath = (pathname: string) => pathname.startsWith(`/${PREVIEW_PREFIX}/`);

async function serveApp(request: Request, env: AppsEnv, app: AppManifest | undefined, base: string, rest: string[], extra: Record<string, string> = {}): Promise<Response> {
	const response = await serveAppFile(request, env, app, base, rest);
	if (Object.keys(extra).length === 0) return response;
	const headers = new Headers(response.headers);
	for (const [key, value] of Object.entries(extra)) headers.set(key, value);
	return new Response(response.body, { status: response.status, headers });
}

async function serveAppFile(request: Request, env: AppsEnv, app: AppManifest | undefined, base: string, rest: string[]): Promise<Response> {
	// A demo's worker asked for where no demo is now (deleted, unshared, its preview expired, or an app took the name):
	// one that unregisters itself, so the browser's copy stops sending this base's requests anywhere.
	if (rest.length === 1 && rest[0] === DEMO_WORKER && !app?.demo) return new Response(RETIRED_WORKER, { headers: { ...HEADERS, "content-type": "text/javascript; charset=utf-8" } });
	if (app === undefined) return errorPage("No such app", 404, "It may have been deleted, or its link has expired.");
	const { name } = app;
	if (rest.length === 0) return Response.redirect(`${new URL(request.url).origin}${base}`, 302);
	if (app.demo) return serveDemoFile(request, env, app, base, rest);
	const path = rest.join("/") || "index.html";
	if (app.files.includes(path) && path !== "worker.js" && (request.method === "GET" || request.method === "HEAD")) {
		const object = await env.FILES.get(fileKeyOf(app, path));
		if (object === null) return errorPage("Missing file", 404, "The app lists this file, but it isn't in storage.");
		const stored = object.httpMetadata?.contentType;
		const contentType = stored && stored !== "application/octet-stream" ? stored : (appContentType(path) ?? contentTypeFor(path));
		const baseHeaders = appContentType(path) === undefined ? ASSET_HEADERS : HEADERS;
		return new Response(request.method === "HEAD" ? null : object.body, { headers: { ...baseHeaders, "content-type": contentType } });
	}
	if (!app.hasWorker) return errorPage("Not found", 404, "This app has no page at this address.");
	if (env.LOADER === undefined) return errorPage("This app's worker can't run here", 501, "The host has no Worker Loader binding.");
	const worker = env.LOADER.get(`${name}@v${app.version}`, async () => {
		const modules: Record<string, string> = {};
		for (const file of app.files.filter((f) => /\.(m?js|json)$/.test(f))) {
			const object = await env.FILES.get(fileKeyOf(app, file));
			if (object !== null) modules[file] = await object.text();
		}
		// No bindings, no network: an app's code can only answer its own requests.
		return { compatibilityDate: "2026-08-15", mainModule: "worker.js", modules, env: {}, globalOutbound: null, limits: { cpuMs: 50, subRequests: 0 } };
	});
	// The same path the private app gets, so a worker routing on it works at /p/ and /preview/ too.
	const url = new URL(request.url);
	const response = await worker.getEntrypoint().fetch(new Request(`${url.origin}/${name}/${rest.join("/")}${url.search}`, request));
	const headers = new Headers(response.headers);
	for (const [key, value] of Object.entries(HEADERS)) headers.set(key, value);
	return new Response(response.body, { status: response.status, headers });
}

/*
 * Demos (src/apps/demo.ts): a site built for "/", served under a base (/<name>/, /p/<name>/, a preview's). Its pages'
 * and stylesheets' root-absolute links and asset URLs are pointed at the base as they go out, so its links and assets
 * work without a rebuild; a URL its scripts make at run time goes through the demo's own service worker (demoWorker). It
 * has an app's strict policy: it loads only from its own origin, and can't be framed.
 */

const DEMO_HEADERS = HEADERS;
/** A demo path's segments decoded and joined; undefined when one doesn't decode, or decodes to a slash (an alias). */
export function decodedPath(rest: readonly string[]): string | undefined {
	try {
		const parts = rest.map((part) => decodeURIComponent(part));
		return parts.some((part) => part.includes("/") || part.includes("\\")) ? undefined : parts.join("/");
	} catch {
		return undefined;
	}
}

/**
 * The file a path names in a demo: itself; a folder's index.html (with or without its slash); a page's .html. A
 * percent-encoded path is decoded first; none found is undefined.
 */
export function demoPath(files: ReadonlySet<string>, rest: readonly string[]): string | undefined {
	const path = decodedPath(rest);
	if (path === undefined) return undefined;
	if (path === "" || path.endsWith("/")) return files.has(`${path}index.html`) ? `${path}index.html` : undefined;
	return [path, `${path}.html`, `${path}/index.html`].find((candidate) => files.has(candidate));
}

/**
 * Where a _redirects rule's target goes, as a full URL: only a path inside the demo, resolved against its base and
 * checked once parsed (same origin, still under the base); anything else (another host, a sibling app by dot
 * segments, a scheme) is undefined, and the rule is ignored.
 */
export function demoRedirect(origin: string, base: string, to: string): string | undefined {
	if (!to.startsWith("/") || to.startsWith("//") || to.includes("\\")) return undefined;
	const url = URL.parse(`${base}${to.slice(1)}`, origin);
	if (url === null || url.origin !== origin || !url.pathname.startsWith(base)) return undefined;
	return url.href;
}

/**
 * Where a _redirects file sends `path`: its first rule for that path exactly (a trailing slash either way), with the
 * rule's status (301 unless it says 302, 303, 307 or 308). Rules with splats, placeholders or conditions are skipped,
 * and so is a rewrite (200).
 */
export function redirectFor(rules: string, path: string): { to: string; status: 301 | 302 | 303 | 307 | 308 } | undefined {
	const bare = (value: string) => (value.length > 1 ? value.replace(/\/$/, "") : value);
	for (const line of rules.split("\n")) {
		const [from, to, code, ...more] = line.replace(/#.*/, "").trim().split(/\s+/);
		if (!from || !to || more.length > 0 || from.includes("*") || from.includes(":") || !from.startsWith("/")) continue;
		const status = code === undefined ? 301 : Number(code);
		if (status !== 301 && status !== 302 && status !== 303 && status !== 307 && status !== 308) continue;
		if (bare(from) === bare(path)) return { to, status };
	}
	return undefined;
}

/** A root-absolute URL (not protocol-relative) under `base`; one already under it (the base itself too) and anything else as it is. */
export function underBase(value: string, base: string): string {
	const bare = base.replace(/\/$/, "");
	const already = value.startsWith(base) || value === bare || value.startsWith(`${bare}?`) || value.startsWith(`${bare}#`);
	return value.startsWith("/") && !value.startsWith("//") && !already ? `${base}${value.slice(1)}` : value;
}

/**
 * A srcset's URLs under `base`. Its candidates are read as the HTML standard reads them: a URL is a run without spaces
 * (a data: URL may hold commas), its trailing commas end the candidate, else its descriptors run to the next comma.
 */
export function srcsetUnderBase(value: string, base: string): string {
	const candidates: string[] = [];
	let at = 0;
	while (at < value.length) {
		while (at < value.length && /[\s,]/.test(value[at]!)) at++;
		if (at >= value.length) break;
		let end = at;
		while (end < value.length && !/\s/.test(value[end]!)) end++;
		let url = value.slice(at, end);
		at = end;
		let descriptors = "";
		if (url.endsWith(",")) url = url.replace(/,+$/, "");
		else {
			const comma = value.indexOf(",", at);
			descriptors = value.slice(at, comma < 0 ? value.length : comma).trim();
			at = comma < 0 ? value.length : comma + 1;
		}
		candidates.push(descriptors ? `${underBase(url, base)} ${descriptors}` : underBase(url, base));
	}
	return candidates.join(", ");
}

/** A stylesheet's root-absolute url(…) and @import under `base`. */
export function cssUnderBase(css: string, base: string): string {
	return css.replace(/url\(\s*(['"]?)(\/(?!\/)[^'")]*)\1\s*\)/gi, (_match, quote: string, url: string) => `url(${quote}${underBase(url, base)}${quote})`).replace(/@import\s+(['"])(\/(?!\/)[^'"]*)\1/gi, (_match, quote: string, url: string) => `@import ${quote}${underBase(url, base)}${quote}`);
}

/** SvelteKit's start script with its `base: ""` as the demo's base (without its last slash); any other script as it is. */
export function svelteKitBase(script: string, base: string): string {
	return script.replace(/(__sveltekit_\w+\s*=\s*\{\s*base:\s*)""/, `$1${JSON.stringify(base.replace(/\/$/, ""))}`);
}

/** A demo's service worker, at <base>DEMO_WORKER: reserved, no demo file has the name (it starts with "__pt"). */
export const DEMO_WORKER = "__pt-demo-worker.js";

/** A demo's worker where there is no demo now: it takes over, drops its registration, and leaves the pages to the network. */
const RETIRED_WORKER = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.registration.unregister()));
`;

/**
 * The service worker a demo's pages install (demoBoot), scoped to its base: a request its pages make for a root path
 * ("/_app/…", a dynamic import, a bundler's preload, a fetch) goes to the same path under the base, so URLs the page's
 * scripts build at run time, which no rewriting of the files can see, still reach the demo. Navigations aren't its:
 * those are the links, rewritten in the page and on click.
 */
export function demoWorker(): string {
	return `const BASE = new URL("./", self.registration.scope).pathname;
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
	const request = event.request;
	const url = new URL(request.url);
	if (url.origin !== location.origin || url.pathname.startsWith(BASE) || request.mode === "navigate" || (request.method !== "GET" && request.method !== "HEAD")) return;
	url.pathname = BASE + url.pathname.slice(1);
	event.respondWith(fetch(url, { method: request.method, headers: request.headers, credentials: "include", cache: request.cache, redirect: "follow" }));
});
`;
}

/**
 * First in a demo page's head: install its service worker, and once it controls the page, load it again (once) so
 * every request goes through it; and as a link is pressed, clicked, opened in a new tab or keyed, a root link (one its
 * framework drew after load) points under the base.
 */
export function demoBoot(base: string): string {
	const b = JSON.stringify(base);
	return `<script>(function(){var b=${b};var fix=function(e){var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a)return;var h=a.getAttribute("href");if(h&&h.charAt(0)==="/"&&h.charAt(1)!=="/"&&h.indexOf(b)!==0)a.setAttribute("href",b+h.slice(1));};["mousedown","touchstart","keydown","click","auxclick","contextmenu"].forEach(function(t){document.addEventListener(t,fix,true);});if(!("serviceWorker" in navigator)||navigator.serviceWorker.controller)return;navigator.serviceWorker.register(b+${JSON.stringify(DEMO_WORKER)},{scope:b}).then(function(){navigator.serviceWorker.addEventListener("controllerchange",function(){var k="pt-demo-reloaded:"+b;if(sessionStorage.getItem(k))return;sessionStorage.setItem(k,"1");location.reload();});}).catch(function(){});})();</script>`;
}

const URL_ATTRIBUTES = ["href", "src", "action", "poster", "formaction", "data", "xlink:href"];

async function serveDemoFile(request: Request, env: AppsEnv, app: AppManifest, base: string, rest: string[]): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") return errorPage("A demo only answers GET", 405);
	if (rest.length === 1 && rest[0] === DEMO_WORKER) return new Response(demoWorker(), { headers: { ...DEMO_HEADERS, "content-type": "text/javascript; charset=utf-8" } });
	// No service worker of the demo's own: it would take the demo's worker's place, or, registered higher, other apps'.
	if (request.headers.get("service-worker") === "script") return errorPage("A demo can't install a service worker", 403);
	const files = new Set(app.files);
	const found = demoPath(files, rest);
	// A folder asked without its slash: the slash, so its page's relative links resolve as on the real site.
	const decoded = decodedPath(rest);
	if (found !== undefined && decoded !== undefined && decoded !== "" && !decoded.endsWith("/") && found === `${decoded}/index.html`) {
		const url = new URL(request.url);
		return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 301);
	}
	// A path the site moves elsewhere (its _redirects file, as Cloudflare and Netlify read it).
	if (found === undefined && files.has("_redirects")) {
		const rules = (await env.FILES.get(fileKeyOf(app, "_redirects")))?.text();
		const target = decoded === undefined ? undefined : redirectFor(rules === undefined ? "" : await rules, `/${decoded}`);
		const url = new URL(request.url);
		const to = target === undefined ? undefined : demoRedirect(url.origin, base, target.to);
		if (target !== undefined && to !== undefined) return Response.redirect(to, target.status);
	}
	const file = found ?? (files.has("404.html") ? "404.html" : undefined);
	if (file === undefined) return errorPage("Not found", 404, "This app has no page at this address.");
	const object = await env.FILES.get(fileKeyOf(app, file));
	if (object === null) return errorPage("Missing file", 404, "The app lists this file, but it isn't in storage.");
	const type = object.httpMetadata?.contentType ?? appContentType(file) ?? "application/octet-stream";
	const status = found === undefined ? 404 : 200;
	const headers: Record<string, string> = { ...DEMO_HEADERS, "content-type": type };
	if (type.startsWith("text/css")) return new Response(cssUnderBase(await object.text(), base), { status, headers });
	const response = new Response(object.body, { status, headers });
	if (!type.startsWith("text/html")) return response;
	const rewrite = {
		element(element: Element) {
			for (const name of URL_ATTRIBUTES) {
				const value = element.getAttribute(name);
				if (value !== null) element.setAttribute(name, underBase(value, base));
			}
			const srcset = element.getAttribute("srcset");
			if (srcset !== null) element.setAttribute("srcset", srcsetUnderBase(srcset, base));
		},
	};
	// The boot script first in the head; a page without one gets it first in its body, else at its end.
	let booted = false;
	const boot = (where: "prepend" | "append") => ({
		element(element: Element) {
			if (booted) return;
			booted = true;
			element[where](demoBoot(base), { html: true });
		},
	});
	const end = {
		end(end: DocumentEnd) {
			if (!booted) end.append(demoBoot(base), { html: true });
		},
	};
	// SvelteKit's own base, in its inline start script (its text may come in pieces): the demo's, so its router takes the
	// pages' links as its own and the links its components draw from it are under the base.
	let script = "";
	const sveltekit = {
		text(text: Text) {
			script += text.text;
			if (!text.lastInTextNode) return void text.remove();
			text.replace(svelteKitBase(script, base), { html: true });
			script = "";
		},
	};
	return new HTMLRewriter().on("head", boot("prepend")).on("body", boot("prepend")).on("*", rewrite).on("script:not([src])", sveltekit).onDocument(end).transform(response);
}
