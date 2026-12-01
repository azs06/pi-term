import { type AppManifest, appContentType, currentApp, fileKey, listApps, PREVIEW_PREFIX, previewApp, PUBLIC_PREFIX, publicApp } from "./store.ts";

/**
 * The apps host (a separate Worker, apps/worker.ts, on its own origin behind Access): serves each app's files, and
 * passes requests an app's `worker.js` answers to it, run as a Dynamic Worker with no bindings, no network, and a small
 * CPU budget. Apps the user made public are also served at `/p/<name>/` without sign-in, and so are the agent's
 * 30-minute previews at `/preview/<name>/<token>/` (both asked not to be indexed). Every response forbids framing and limits
 * scripts and requests to the app's own origin. An app's worker sees `/<name>/…` whichever of these it was opened at.
 */

export type AppsEnv = { readonly FILES: R2Bucket; readonly LOADER?: WorkerLoader };

const HEADERS = {
	"content-security-policy": "default-src 'self' 'unsafe-inline' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
	"cache-control": "no-store",
};

// Public links and previews are for whoever has the link, not for search engines.
const UNLISTED = { "x-robots-tag": "noindex, nofollow, noarchive" };

const page = (body: string, status = 200) => new Response(body, { status, headers: { ...HEADERS, "content-type": "text/html; charset=utf-8" } });
const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function handleApps(request: Request, env: AppsEnv): Promise<Response> {
	const url = new URL(request.url);
	const [, name = "", ...rest] = url.pathname.split("/");
	// A path no app has, asked from a demo's page (a URL its script made, which the host's rewriting couldn't see): the demo's.
	const viewing = viewingDemo(request);
	if (name !== "" && viewing !== undefined && viewing !== name) {
		const app = await currentApp(env.FILES, name);
		if (app === undefined) {
			const demo = await currentApp(env.FILES, viewing);
			if (demo?.demo) return serveDemoFile(request, env, demo, `/${viewing}/`, [name, ...rest]);
		}
		return serveApp(request, env, app, `/${name}/`, rest);
	}
	if (name === "") {
		const apps = await listApps(env.FILES);
		const items = apps.map((a) => `<li><a href="/${a.name}/">${escape(a.name)}</a> <small>v${a.version} · ${new Date(a.updatedAt).toISOString().slice(0, 16).replace("T", " ")} UTC</small></li>`).join("");
		return page(`<!doctype html><meta name="viewport" content="width=device-width"><title>PiTerm apps</title><h1>Apps</h1><ul>${items || "<li>No apps yet: ask your agent to build one.</li>"}</ul>`);
	}
	return serveApp(request, env, await currentApp(env.FILES, name), `/${name}/`, rest);
}

/** `/p/<name>/…`, open to anyone: the version the user made public, or 404 (the apps Worker calls this before sign-in). */
export async function handlePublicApps(request: Request, env: AppsEnv): Promise<Response> {
	const [, , name = "", ...rest] = new URL(request.url).pathname.split("/");
	return serveApp(request, env, await publicApp(env.FILES, name), `/${PUBLIC_PREFIX}/${name}/`, rest, UNLISTED);
}

export const isPublicAppPath = (pathname: string) => pathname.startsWith(`/${PUBLIC_PREFIX}/`);

/** `/preview/<name>/<token>/…`, open to anyone with the link until it expires: the version current when it was made. */
export async function handlePreviewApps(request: Request, env: AppsEnv, now = Date.now()): Promise<Response> {
	const [, , name = "", token = "", ...rest] = new URL(request.url).pathname.split("/");
	return serveApp(request, env, await previewApp(env.FILES, name, token, now), `/${PREVIEW_PREFIX}/${name}/${token}/`, rest, UNLISTED);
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
	if (app === undefined) return page("<h1>No such app</h1>", 404);
	const { name } = app;
	if (rest.length === 0) return Response.redirect(`${new URL(request.url).origin}${base}`, 302);
	if (app.demo) return serveDemoFile(request, env, app, base, rest);
	const path = rest.join("/") || "index.html";
	if (app.files.includes(path) && path !== "worker.js" && request.method === "GET") {
		const object = await env.FILES.get(fileKey(name, app.version, path));
		if (object === null) return page("<h1>Missing file</h1>", 404);
		return new Response(object.body, { headers: { ...HEADERS, "content-type": appContentType(path) ?? "application/octet-stream" } });
	}
	if (!app.hasWorker) return page("<h1>Not found</h1>", 404);
	if (env.LOADER === undefined) return page("<h1>This app's worker can't run here (no Worker Loader binding)</h1>", 501);
	const worker = env.LOADER.get(`${name}@v${app.version}`, async () => {
		const modules: Record<string, string> = {};
		for (const file of app.files.filter((f) => /\.(m?js|json)$/.test(f))) {
			const object = await env.FILES.get(fileKey(name, app.version, file));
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
 * work without a rebuild; a URL its scripts make is caught on the private host by a cookie naming the demo last opened
 * there (handleApps). Its policy lets it load from any https origin (fonts, analytics, a form service), as the real site
 * does; it still can't be framed.
 */

const DEMO_HEADERS = {
	...HEADERS,
	"content-security-policy": "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: https:; connect-src 'self' https:; frame-ancestors 'none'; form-action 'self' https:",
};
const DEMO_COOKIE = "pt-demo";

/** The demo this browser last opened on the private host, from its cookie. */
function viewingDemo(request: Request): string | undefined {
	const name = new RegExp(`(?:^|;\\s*)${DEMO_COOKIE}=([a-z][a-z0-9-]{0,39})(?:;|$)`).exec(request.headers.get("cookie") ?? "")?.[1];
	return name;
}

/**
 * The file a path names in a demo: itself; a folder's index.html (with or without its slash); a page's .html. A
 * percent-encoded path is decoded first; none found is undefined.
 */
export function demoPath(files: ReadonlySet<string>, rest: readonly string[]): string | undefined {
	let parts: string[];
	try {
		parts = rest.map((part) => decodeURIComponent(part));
	} catch {
		return undefined;
	}
	const path = parts.join("/");
	if (path === "" || path.endsWith("/")) return files.has(`${path}index.html`) ? `${path}index.html` : undefined;
	return [path, `${path}.html`, `${path}/index.html`].find((candidate) => files.has(candidate));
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

/** A root-absolute URL (not protocol-relative) under `base`; anything else as it is. */
export function underBase(value: string, base: string): string {
	return value.startsWith("/") && !value.startsWith("//") && !value.startsWith(base) ? `${base}${value.slice(1)}` : value;
}

/** A srcset's URLs under `base`. */
export function srcsetUnderBase(value: string, base: string): string {
	return value
		.split(",")
		.map((candidate) => {
			const [url = "", ...descriptor] = candidate.trim().split(/\s+/);
			return [underBase(url, base), ...descriptor].join(" ");
		})
		.join(", ");
}

/** A stylesheet's root-absolute url(…) and @import under `base`. */
export function cssUnderBase(css: string, base: string): string {
	return css.replace(/url\(\s*(['"]?)(\/(?!\/)[^'")]*)\1\s*\)/g, (_match, quote: string, url: string) => `url(${quote}${underBase(url, base)}${quote})`).replace(/@import\s+(['"])(\/(?!\/)[^'"]*)\1/g, (_match, quote: string, url: string) => `@import ${quote}${underBase(url, base)}${quote}`);
}

/** SvelteKit's start script with its `base: ""` as the demo's base (without its last slash); any other script as it is. */
export function svelteKitBase(script: string, base: string): string {
	return script.replace(/(__sveltekit_\w+\s*=\s*\{\s*base:\s*)""/, `$1${JSON.stringify(base.replace(/\/$/, ""))}`);
}

/** A demo's service worker, at <base>DEMO_WORKER: reserved, no demo file has the name (it starts with "__pt"). */
export const DEMO_WORKER = "__pt-demo-worker.js";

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
	if (request.method !== "GET" && request.method !== "HEAD") return page("<h1>A demo only answers GET</h1>", 405);
	if (rest.length === 1 && rest[0] === DEMO_WORKER) return new Response(demoWorker(), { headers: { ...DEMO_HEADERS, "content-type": "text/javascript; charset=utf-8" } });
	const files = new Set(app.files);
	const found = demoPath(files, rest);
	// A folder asked without its slash: the slash, so its page's relative links resolve as on the real site.
	const path = rest.join("/");
	if (found !== undefined && path !== "" && !path.endsWith("/") && found.endsWith("/index.html") && !path.endsWith(".html")) {
		const url = new URL(request.url);
		return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 301);
	}
	// A path the site moves elsewhere (its _redirects file, as Cloudflare and Netlify read it).
	if (found === undefined && files.has("_redirects")) {
		const rules = (await env.FILES.get(fileKey(app.name, app.version, "_redirects")))?.text();
		const target = redirectFor(rules === undefined ? "" : await rules, `/${path}`);
		if (target !== undefined) {
			const url = new URL(request.url);
			return Response.redirect(`${url.origin}${underBase(target.to, base)}`, target.status);
		}
	}
	const file = found ?? (files.has("404.html") ? "404.html" : undefined);
	if (file === undefined) return page("<h1>Not found</h1>", 404);
	const object = await env.FILES.get(fileKey(app.name, app.version, file));
	if (object === null) return page("<h1>Missing file</h1>", 404);
	const type = object.httpMetadata?.contentType ?? appContentType(file) ?? "application/octet-stream";
	const status = found === undefined ? 404 : 200;
	const headers: Record<string, string> = { ...DEMO_HEADERS, "content-type": type };
	// Opened on the private host: the URLs its scripts make come back to it (handleApps).
	if (type.startsWith("text/html") && base === `/${app.name}/`) headers["set-cookie"] = `${DEMO_COOKIE}=${app.name}; Path=/; Secure; HttpOnly; SameSite=Lax`;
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
	let booted = false;
	const boot = {
		element(head: Element) {
			if (booted) return;
			booted = true;
			head.prepend(demoBoot(base), { html: true });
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
	return new HTMLRewriter().on("head", boot).on("*", rewrite).on("script:not([src])", sveltekit).transform(response);
}
