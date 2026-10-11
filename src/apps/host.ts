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
	if (name === "") {
		const apps = await listApps(env.FILES);
		const items = apps.map((a) => `<li><a href="/${a.name}/">${escape(a.name)}</a> <small>v${a.version} · ${new Date(a.updatedAt).toISOString().slice(0, 16).replace("T", " ")} UTC</small></li>`).join("");
		return page(`<!doctype html><meta name="viewport" content="width=device-width"><title>pi-term apps</title><h1>Apps</h1><ul>${items || "<li>No apps yet: ask your agent to build one.</li>"}</ul>`);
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
