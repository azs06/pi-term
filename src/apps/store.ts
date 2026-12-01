/**
 * Small apps the agent builds and hosts (tracker rank 21): static files, plus an optional `worker.js` that runs as a
 * Dynamic Worker with no bindings and no network. Stored in R2 as `apps/<name>/v<version>/<path>`, with
 * `apps/<name>/current.json` naming the live version. A separate Worker (apps/) serves them on its own origin behind
 * Access, so an app's scripts can never reach pi-term's app or its token. An app the user makes public is also served,
 * without sign-in, at `/p/<name>/`: `apps/<name>/public.json` pins the version they approved, so a later publish by the
 * agent stays private until they update the public link (their button, or approving the agent's `share`).
 *
 * A preview (tracker rank 23) is how the agent looks at what it built: `/preview/<name>/<token>/`, also without
 * sign-in, so the browser tool (Browser Run, which can't pass Access) can open and screenshot it. It serves the version
 * current when it was made and stops after 30 minutes; `apps/<name>/previews/<token>.json` holds both.
 */

/**
 * `demo`: a built static site the agent uploaded from a machine (src/apps/demo.ts), served by the demos host with its
 * links fixed up (host.ts). `dir`: the folder its files are under (a demo's is its upload's own, never reused, so two
 * publishes at once can't write over each other's files); else `v<version>`. `createdAt`: when the app under this name
 * was first published (kept across versions; a name deleted and used again starts anew).
 */
export type AppManifest = { readonly name: string; readonly version: number; readonly files: readonly string[]; readonly updatedAt: number; readonly hasWorker: boolean; readonly demo?: true; readonly dir?: string; readonly createdAt?: number };

export const APP_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const FILE_PATH = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
export const MAX_APP_FILES = 40;
export const MAX_APP_BYTES = 2 * 1024 * 1024;
const TEXT_TYPES: Record<string, string> = {
	html: "text/html; charset=utf-8",
	css: "text/css; charset=utf-8",
	js: "text/javascript; charset=utf-8",
	mjs: "text/javascript; charset=utf-8",
	json: "application/json",
	svg: "image/svg+xml",
	txt: "text/plain; charset=utf-8",
	md: "text/plain; charset=utf-8",
	csv: "text/plain; charset=utf-8",
	webmanifest: "application/manifest+json",
};

export function appContentType(path: string): string | undefined {
	return TEXT_TYPES[path.split(".").at(-1)?.toLowerCase() ?? ""];
}

export const manifestKey = (name: string) => `apps/${name}/current.json`;
const publicKey = (name: string) => `apps/${name}/public.json`;
/** Public links are `/p/<name>/` and previews `/preview/<name>/<token>/`; no app may take either name. */
export const PUBLIC_PREFIX = "p";
export const PREVIEW_PREFIX = "preview";
export const PREVIEW_MS = 30 * 60_000;
const PREVIEW_TOKEN = /^[0-9a-f]{32}$/;
const previewKey = (name: string, token: string) => `apps/${name}/previews/${token}.json`;
type Preview = { readonly app: AppManifest; readonly expiresAt: number };
export const fileKey = (name: string, version: number, path: string) => `apps/${name}/v${version}/${path}`;
/** The folder of an app's files, under apps/<name>/. */
export const dirOf = (app: Pick<AppManifest, "version" | "dir">) => app.dir ?? `v${app.version}`;
/** Where one of an app's files is. */
export const fileKeyOf = (app: Pick<AppManifest, "name" | "version" | "dir">, path: string) => `apps/${app.name}/${dirOf(app)}/${path}`;

export async function currentApp(bucket: R2Bucket, name: string): Promise<AppManifest | undefined> {
	const object = await bucket.get(manifestKey(name));
	return object === null ? undefined : ((await object.json()) as AppManifest);
}

/** Store a new version of an app and make it live; returns its manifest. Throws with a message for the agent. */
export async function publishApp(bucket: R2Bucket, name: string, files: Record<string, string>, now = Date.now()): Promise<AppManifest> {
	if (!APP_NAME.test(name)) throw new Error("an app name is lower-case letters, digits, and dashes, starting with a letter");
	if (name === PUBLIC_PREFIX || name === PREVIEW_PREFIX) throw new Error(`"${name}" is reserved (public links and previews live under /${PUBLIC_PREFIX}/ and /${PREVIEW_PREFIX}/)`);
	const paths = Object.keys(files);
	if (paths.length === 0) throw new Error("an app needs at least one file (index.html)");
	if (paths.length > MAX_APP_FILES) throw new Error(`at most ${MAX_APP_FILES} files`);
	let total = 0;
	for (const path of paths) {
		if (!FILE_PATH.test(path) || path.split("/").some((part) => part === "." || part === "..")) throw new Error(`${path} is not a plain relative path`);
		if (appContentType(path) === undefined) throw new Error(`${path}: only text files (html, css, js, json, svg, txt, md, csv)`);
		total += new TextEncoder().encode(files[path]).byteLength;
	}
	if (total > MAX_APP_BYTES) throw new Error(`the files total more than ${MAX_APP_BYTES / 1024 / 1024} MB`);
	if (!paths.includes("index.html") && !paths.includes("worker.js")) throw new Error("an app needs index.html (or a worker.js that answers its pages)");
	const current = await currentApp(bucket, name);
	if (current?.demo) throw new Error(`there is a demo called ${name}: pick another name for the app`);
	const version = (current?.version ?? 0) + 1;
	// An app from before createdAt was kept has none: its first publish is unknown, so this one doesn't say it was then.
	const createdAt = current === undefined ? now : current.createdAt;
	for (const path of paths) await bucket.put(fileKey(name, version, path), files[path], { httpMetadata: { contentType: appContentType(path) } });
	const manifest: AppManifest = { name, version, files: paths.sort(), updatedAt: now, hasWorker: paths.includes("worker.js"), ...(createdAt === undefined ? {} : { createdAt }) };
	await bucket.put(manifestKey(name), JSON.stringify(manifest), { httpMetadata: { contentType: "application/json" } });
	return manifest;
}

export async function listApps(bucket: R2Bucket): Promise<AppManifest[]> {
	const listed = await bucket.list({ prefix: "apps/", delimiter: "/" });
	const names = listed.delimitedPrefixes.map((prefix) => prefix.slice("apps/".length, -1)).filter((name) => APP_NAME.test(name));
	const manifests = await Promise.all(names.map((name) => currentApp(bucket, name)));
	return manifests.filter((m): m is AppManifest => m !== undefined).sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Remove an app and every version of it. */
export async function deleteApp(bucket: R2Bucket, name: string): Promise<boolean> {
	if (!APP_NAME.test(name)) return false;
	let cursor: string | undefined;
	let found = false;
	do {
		const page = await bucket.list({ prefix: `apps/${name}/`, cursor });
		if (page.objects.length > 0) found = true;
		await bucket.delete(page.objects.map((o) => o.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return found;
}

/** The version of an app the user made public, or undefined if it is private. */
export async function publicApp(bucket: R2Bucket, name: string): Promise<AppManifest | undefined> {
	if (!APP_NAME.test(name)) return undefined;
	const object = await bucket.get(publicKey(name));
	return object === null ? undefined : ((await object.json()) as AppManifest);
}

/**
 * Make the app's current version public (the user's call: their button, or the agent's `share` once they approve it);
 * returns it, or undefined if no such app. With `version`, only that version: the one the user saw in the approval.
 */
export async function makeAppPublic(bucket: R2Bucket, name: string, version?: number): Promise<AppManifest | undefined> {
	const app = APP_NAME.test(name) ? await currentApp(bucket, name) : undefined;
	if (app !== undefined && version !== undefined && app.version !== version) throw new Error(`${name} is at v${app.version} now, not v${version}; share v${app.version} if the user wants it public`);
	if (app !== undefined) await bucket.put(publicKey(name), JSON.stringify(app), { httpMetadata: { contentType: "application/json" } });
	return app;
}

export async function makeAppPrivate(bucket: R2Bucket, name: string): Promise<void> {
	if (APP_NAME.test(name)) await bucket.delete(publicKey(name));
}

/**
 * A preview of the app's current version for the next 30 minutes; returns its token, or undefined if no such app.
 * Expired previews of the app are swept here.
 */
export async function createPreview(bucket: R2Bucket, name: string, now = Date.now()): Promise<{ app: AppManifest; token: string; expiresAt: number } | undefined> {
	const app = APP_NAME.test(name) ? await currentApp(bucket, name) : undefined;
	if (app === undefined) return undefined;
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix: `apps/${name}/previews/`, include: ["customMetadata"], cursor });
		const expired = page.objects.filter((o) => Number(o.customMetadata?.expiresAt ?? 0) <= now).map((o) => o.key);
		if (expired.length > 0) await bucket.delete(expired);
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	const token = crypto.randomUUID().replaceAll("-", "");
	const expiresAt = now + PREVIEW_MS;
	await bucket.put(previewKey(name, token), JSON.stringify({ app, expiresAt } satisfies Preview), {
		httpMetadata: { contentType: "application/json" },
		customMetadata: { expiresAt: String(expiresAt) },
	});
	return { app, token, expiresAt };
}

/** The version a preview shows, or undefined if there is no such preview or it has expired. */
export async function previewApp(bucket: R2Bucket, name: string, token: string, now = Date.now()): Promise<AppManifest | undefined> {
	if (!APP_NAME.test(name) || !PREVIEW_TOKEN.test(token)) return undefined;
	const object = await bucket.get(previewKey(name, token));
	if (object === null) return undefined;
	const preview = (await object.json()) as Preview;
	return now < preview.expiresAt ? preview.app : undefined;
}
