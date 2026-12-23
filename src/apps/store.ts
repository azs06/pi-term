import { contentTypeFor, sharedFileId } from "../files/meta.ts";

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
 * was first published (kept across versions; a name deleted and used again starts anew). `pdf`: whether the Artifacts
 * page offers it as a PDF, as the agent chose (kept across versions until it says otherwise); none, see `offersPdf`.
 */
export type AppManifest = { readonly name: string; readonly version: number; readonly files: readonly string[]; readonly updatedAt: number; readonly hasWorker: boolean; readonly demo?: true; readonly dir?: string; readonly createdAt?: number; readonly pdf?: boolean };

/** Files with nothing that runs: an app made only of these is a page. */
const STATIC = /\.(html?|css|md|txt|json|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|mp4|m4v|mov|webm|mp3|m4a|wav|ogg|pdf)$/i;
export const isPage = (app: AppManifest): boolean => !app.demo && !app.hasWorker && app.files.every((file) => STATIC.test(file));
/** Whether to offer it as a PDF: the agent's choice, else only a page (an app is for using, and prints as one frozen state). Never a demo. */
export const offersPdf = (app: AppManifest): boolean => !app.demo && (app.pdf ?? isPage(app));

export const APP_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const FILE_PATH = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
export const MAX_APP_FILES = 40;
export const MAX_APP_BYTES = 2 * 1024 * 1024;
export const MAX_APP_ASSET_BYTES = 25 * 1024 * 1024;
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

const ALLOWED_ASSET_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
	"image/avif",
	"image/x-icon",
	"video/mp4",
	"video/quicktime",
	"video/webm",
	"audio/mpeg",
	"audio/mp4",
	"audio/wav",
	"audio/ogg",
	"font/woff",
	"font/woff2",
	"font/ttf",
	"font/otf",
	"application/pdf",
	"text/plain",
	"application/json",
	"application/zip",
]);
const EXTRA_ASSET_TYPES: Record<string, string> = {
	ico: "image/x-icon",
	woff: "font/woff",
	woff2: "font/woff2",
	ttf: "font/ttf",
	otf: "font/otf",
};
const REWRITABLE_TEXT = /\.(?:html|css|svg|m?js|json)$/i;
/** Types `files` takes that are plain data too: from a folder they are bundled as assets (src/apps/folder.ts). */
const PLAIN_DATA = /\.(?:txt|md|csv)$/i;

export type PublishAppOptions = {
	/** Timestamp for this version (defaults to Date.now()). */
	readonly now?: number;
	/** Shared files (id or link from generate_image, share_file, shared_files) to bundle into the app by relative path. */
	readonly assets?: Readonly<Record<string, string>>;
	/** Own PiTerm origins (PUBLIC_URL, FORMER_PUBLIC_URLS) whose `/files/<id>/…` and `/s/<id>/…` links are auto-bundled into the app. */
	readonly sharedOrigins?: readonly string[];
	/** Whether to offer it as a PDF; left out, the app's last choice stays. */
	readonly pdf?: boolean;
	/** Assets already uploaded from a folder (src/apps/folder.ts): their path in the app, the key holding them now, and size. */
	readonly staged?: readonly StagedAsset[];
};

export type StagedAsset = { readonly path: string; readonly key: string; readonly size: number };

const plainPath = (path: string) => FILE_PATH.test(path) && !path.split("/").some((part) => part === "." || part === "..");
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const baseMime = (type: string) => type.split(";")[0]!.trim().toLowerCase();

function assetExtType(path: string): string | undefined {
	const extension = path.includes(".") ? path.split(".").at(-1)!.toLowerCase() : "";
	if (extension === "") return undefined;
	if (EXTRA_ASSET_TYPES[extension] !== undefined) return EXTRA_ASSET_TYPES[extension];
	const fromShared = contentTypeFor(path);
	return fromShared === "application/octet-stream" ? undefined : fromShared;
}

function assetContentType(path: string, sourceName: string, storedType?: string): string {
	if (storedType && baseMime(storedType) !== "application/octet-stream") return storedType;
	return assetExtType(path) ?? assetExtType(sourceName) ?? "application/octet-stream";
}

/** Whether a bundled asset's target path and resolved MIME type are safe non-scriptable media/data (never HTML, JS, XML or SVG). */
function allowedAsset(path: string, contentType: string): boolean {
	const pathType = assetExtType(path);
	if (pathType !== undefined && !ALLOWED_ASSET_TYPES.has(baseMime(pathType))) return false;
	if (/\.(?:html?|xhtml|xml|svg|m?js|css|webmanifest)$/i.test(path)) return false;
	return ALLOWED_ASSET_TYPES.has(baseMime(contentType));
}

/** A folder's file that goes into an app as `files` would (text), rather than as an asset. */
export const isTextFile = (path: string) => appContentType(path) !== undefined && !PLAIN_DATA.test(path);

/** A folder asset's type, by its name; throws when an app can't take it. */
export function folderAssetType(path: string): string {
	const contentType = assetContentType(path, path);
	if (!allowedAsset(path, contentType)) throw new Error(`${path}: an app can't take this type of file (only HTML, CSS, JS, JSON and SVG text, raster images, audio, video, fonts, PDF, and plain data)`);
	return contentType;
}

export function checkPath(path: string): void {
	if (!plainPath(path)) throw new Error(`${path} is not a plain relative path (letters, digits, dots, dashes and underscores)`);
}

type Sized = { readonly path: string; readonly size: number };

/** Throws when the text files or the assets total more than an app may hold, naming the largest. */
export function checkSizes(text: readonly Sized[], assets: readonly Sized[]): void {
	const check = (files: readonly Sized[], limit: number, what: string) => {
		if (files.reduce((sum, file) => sum + file.size, 0) <= limit) return;
		const largest = files.reduce((a, b) => (b.size > a.size ? b : a));
		throw new Error(`the ${what} total more than ${limit / 1024 / 1024} MB: the largest is ${largest.path} (${(largest.size / 1024 / 1024).toFixed(1)} MB)`);
	};
	check(text, MAX_APP_BYTES, "files");
	check(assets, MAX_APP_ASSET_BYTES, "assets");
}

function safeAssetName(name: string): string {
	const cleaned = name.replace(/[^A-Za-z0-9._-]/g, "_");
	if (cleaned === "" || cleaned === "." || cleaned === "..") return "file";
	return /^[A-Za-z0-9_-]/.test(cleaned) ? cleaned : `file${cleaned}`;
}

/**
 * Relative URL from `fromFile` to `toFile`. JS and JSON paths are kept relative to the app root (matching root pages
 * that load scripts/data from `/<name>/`); HTML, CSS and SVG paths resolve relative to `fromFile`'s directory.
 */
function relativeAssetUrl(fromFile: string, toFile: string): string {
	if (/\.(?:m?js|json)$/i.test(fromFile)) return toFile;
	const fromDir = fromFile.split("/").slice(0, -1);
	const toParts = toFile.split("/");
	let shared = 0;
	while (shared < fromDir.length && shared < toParts.length - 1 && fromDir[shared] === toParts[shared]) shared++;
	return [...Array.from({ length: fromDir.length - shared }, () => ".."), ...toParts.slice(shared)].join("/");
}

function matchFileTail(rawTail: string, sourceName: string): string {
	const encoded = encodeURIComponent(sourceName);
	if (rawTail.startsWith(encoded)) return encoded;
	if (rawTail.startsWith(sourceName)) return sourceName;
	let tail = rawTail;
	while (tail.length > 0) {
		const last = tail[tail.length - 1]!;
		if (last === "," || last === ";") {
			tail = tail.slice(0, -1);
			continue;
		}
		if (last === ")") {
			const opens = (tail.match(/\(/g) ?? []).length;
			const closes = (tail.match(/\)/g) ?? []).length;
			if (closes > opens) {
				tail = tail.slice(0, -1);
				continue;
			}
		}
		break;
	}
	return tail;
}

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
export const dirOf = (app: Pick<AppManifest, "version" | "dir">) => app.dir ?? `v${app.version}`;
export const fileKeyOf = (app: Pick<AppManifest, "name" | "version" | "dir">, path: string) => `apps/${app.name}/${dirOf(app)}/${path}`;

export async function currentApp(bucket: R2Bucket, name: string): Promise<AppManifest | undefined> {
	const object = await bucket.get(manifestKey(name));
	return object === null ? undefined : ((await object.json()) as AppManifest);
}

type SharedFileEntry = { readonly key: string; readonly name: string; readonly size: number; readonly contentType?: string };
/** `id`: the shared file it is copied from; none for a folder's staged upload. */
type BundledAsset = { readonly path: string; readonly id?: string; readonly sourceKey: string; readonly contentType: string; readonly size: number };

export function checkAppName(name: string): void {
	if (!APP_NAME.test(name)) throw new Error("an app name is lower-case letters, digits, and dashes, starting with a letter");
	if (name === PUBLIC_PREFIX || name === PREVIEW_PREFIX) throw new Error(`"${name}" is reserved (public links and previews live under /${PUBLIC_PREFIX}/ and /${PREVIEW_PREFIX}/)`);
}

/**
 * Publish a new version of `name`. Each version keeps its own copy of its files and bundled assets in
 * `apps/<name>/v<version>/` so pinned public links and previews remain immutable and independent of later edits or
 * shared-file deletions; `deleteApp` removes every version. Throws with a message for the agent.
 */
export async function publishApp(
	bucket: R2Bucket,
	name: string,
	files: Record<string, string>,
	nowOrOptions?: number | PublishAppOptions,
	extraOptions?: PublishAppOptions,
): Promise<AppManifest> {
	const options: PublishAppOptions | undefined = typeof nowOrOptions === "number" ? extraOptions : (nowOrOptions ?? extraOptions);
	const now = typeof nowOrOptions === "number" ? nowOrOptions : (options?.now ?? Date.now());
	checkAppName(name);
	const paths = Object.keys(files);
	if (paths.length === 0) throw new Error("an app needs at least one file (index.html)");
	if (paths.length > MAX_APP_FILES) throw new Error(`at most ${MAX_APP_FILES} files`);
	for (const path of paths) {
		if (!plainPath(path)) throw new Error(`${path} is not a plain relative path`);
		if (appContentType(path) === undefined) throw new Error(`${path}: only text files (html, css, js, json, svg, txt, md, csv)`);
	}
	if (!paths.includes("index.html") && !paths.includes("worker.js")) throw new Error("an app needs index.html (or a worker.js that answers its pages)");

	const lookupCache = new Map<string, SharedFileEntry | undefined>();
	const lookupSharedFile = async (id: string): Promise<SharedFileEntry | undefined> => {
		if (lookupCache.has(id)) return lookupCache.get(id);
		const listed = await bucket.list({ prefix: `files/${id}/`, limit: 1, include: ["httpMetadata"] });
		const object = listed.objects[0];
		const entry = object === undefined ? undefined : { key: object.key, name: object.key.slice(`files/${id}/`.length), size: object.size, contentType: object.httpMetadata?.contentType };
		lookupCache.set(id, entry);
		return entry;
	};

	const occupied = new Set(paths);
	const bundledAssets: BundledAsset[] = [];
	const bundledPathById = new Map<string, string>();
	for (const { path, key, size } of options?.staged ?? []) {
		checkPath(path);
		if (occupied.has(path)) throw new Error(`${path} is in both files and assets`);
		occupied.add(path);
		bundledAssets.push({ path, sourceKey: key, contentType: folderAssetType(path), size });
	}
	for (const [path, ref] of Object.entries(options?.assets ?? {})) {
		if (!plainPath(path)) throw new Error(`${path} is not a plain relative path`);
		if (path === "worker.js") throw new Error("worker.js must be in files, not assets");
		if (occupied.has(path)) throw new Error(`${path} is in both files and assets`);
		const id = sharedFileId(ref);
		if (id === undefined) throw new Error(`${path}: ${ref} is not a shared file id or link (see shared_files)`);
		const found = await lookupSharedFile(id);
		if (found === undefined) throw new Error(`${path}: there is no shared file ${id}`);
		const contentType = assetContentType(path, found.name, found.contentType);
		if (!allowedAsset(path, contentType)) throw new Error(`${path}: assets must be raster images, audio, video, fonts, PDF, or plain data (put HTML, CSS, JS, and SVG in files)`);
		occupied.add(path);
		bundledAssets.push({ path, id, sourceKey: found.key, contentType, size: found.size });
		if (!bundledPathById.has(id)) bundledPathById.set(id, path);
		if (paths.length + bundledAssets.length > MAX_APP_FILES) throw new Error(`at most ${MAX_APP_FILES} files`);
	}

	const finalFiles: Record<string, string> = { ...files };
	const hosts = [...new Set((options?.sharedOrigins ?? []).map((u) => URL.parse(u)?.host.toLowerCase()).filter((h): h is string => Boolean(h)))];
	if (hosts.length > 0) {
		const escapedHosts = hosts.map(escapeRegExp).join("|");
		// Match own-origin http(s)://, protocol-relative //, and root-relative /files/<id>/ or /s/<id>/ links without matching mid-URL paths.
		const urlPattern = new RegExp(`(?:(?<![A-Za-z0-9_./:-])(?:https?:)?\\/\\/(?:${escapedHosts})|(?<![A-Za-z0-9_./:-]))\\/(?:files|s)\\/([A-Za-z0-9_-]{22})\\/([^"'\`\\s<>?#\\\\;{}[\\]&]+)`, "gi");
		let autoLookups = 0;
		for (const filePath of paths) {
			if (!REWRITABLE_TEXT.test(filePath)) continue;
			const sourceText = finalFiles[filePath]!;
			const matches = [...sourceText.matchAll(urlPattern)];
			if (matches.length === 0) continue;
			let rebuilt = "";
			let cursor = 0;
			for (const match of matches) {
				const start = match.index;
				// Don't rewrite a URL embedded as a query parameter value inside another URL (e.g. https://x.com/?u=https://...).
				if (start > 0 && sourceText[start - 1] === "=" && /[?&][A-Za-z0-9_.-]+=$/.test(sourceText.slice(Math.max(0, start - 64), start))) continue;
				const full = match[0];
				const id = match[1]!;
				const rawTail = match[2]!;
				let targetPath = bundledPathById.get(id);
				let found: SharedFileEntry | undefined;
				if (targetPath !== undefined) {
					found = lookupCache.get(id);
				} else {
					if (!lookupCache.has(id)) {
						if (autoLookups >= MAX_APP_FILES) continue;
						autoLookups++;
					}
					found = await lookupSharedFile(id);
				}
				if (found === undefined) continue;
				const tail = matchFileTail(rawTail, found.name);
				if (tail === "") continue;
				if (targetPath === undefined) {
					const safeName = safeAssetName(found.name);
					const contentType = assetContentType(safeName, found.name, found.contentType);
					if (!allowedAsset(safeName, contentType)) continue;
					targetPath = `_files/${id}/${safeName}`;
					let suffix = 1;
					while (occupied.has(targetPath)) targetPath = `_files/${id}/asset-${suffix++}-${safeName}`;
					occupied.add(targetPath);
					bundledAssets.push({ path: targetPath, id, sourceKey: found.key, contentType, size: found.size });
					bundledPathById.set(id, targetPath);
					if (paths.length + bundledAssets.length > MAX_APP_FILES) throw new Error(`at most ${MAX_APP_FILES} files`);
				}
				const urlLength = full.length - rawTail.length + tail.length;
				rebuilt += sourceText.slice(cursor, start) + relativeAssetUrl(filePath, targetPath);
				cursor = start + urlLength;
			}
			if (cursor > 0) finalFiles[filePath] = rebuilt + sourceText.slice(cursor);
		}
	}

	const allPaths = [...paths, ...bundledAssets.map((asset) => asset.path)];
	if (allPaths.length > MAX_APP_FILES) throw new Error(`at most ${MAX_APP_FILES} files`);
	checkSizes(
		paths.map((path) => ({ path, size: new TextEncoder().encode(finalFiles[path]).byteLength })),
		bundledAssets,
	);

	const current = await currentApp(bucket, name);
	if (current?.demo) throw new Error(`there is a demo called ${name}: pick another name for the app`);
	const version = (current?.version ?? 0) + 1;
	const pdf = options?.pdf ?? current?.pdf;
	// An app from before createdAt was kept has none: its first publish is unknown, so this one doesn't say it was then.
	const createdAt = current === undefined ? now : current.createdAt;
	const written: string[] = [];
	try {
		for (const path of paths) {
			const key = fileKey(name, version, path);
			await bucket.put(key, finalFiles[path]!, { httpMetadata: { contentType: appContentType(path) } });
			written.push(key);
		}
		let writtenAssetBytes = 0;
		for (const asset of bundledAssets) {
			const source = await bucket.get(asset.sourceKey);
			if (source === null) throw new Error(`${asset.path}: ${asset.id === undefined ? "its upload" : `the shared file ${asset.id}`} is gone`);
			writtenAssetBytes += source.size;
			if (writtenAssetBytes > MAX_APP_ASSET_BYTES) throw new Error(`the assets total more than ${MAX_APP_ASSET_BYTES / 1024 / 1024} MB`);
			const key = fileKey(name, version, asset.path);
			const body = source.size === 0 ? new Uint8Array() : source.body.pipeThrough(new FixedLengthStream(source.size));
			await bucket.put(key, body, { httpMetadata: { contentType: asset.contentType } });
			written.push(key);
		}
		const manifest: AppManifest = { name, version, files: allPaths.sort(), updatedAt: now, hasWorker: paths.includes("worker.js"), ...(createdAt === undefined ? {} : { createdAt }), ...(pdf === undefined ? {} : { pdf }) };
		await bucket.put(manifestKey(name), JSON.stringify(manifest), { httpMetadata: { contentType: "application/json" } });
		return manifest;
	} catch (error) {
		if (written.length > 0) await bucket.delete(written).catch(() => {});
		throw error;
	}
}

/** Offer the app as a PDF, or stop, without a new version. Undefined if no such app; throws if it is a demo or was published meanwhile. */
export async function setAppPdf(bucket: R2Bucket, name: string, pdf: boolean): Promise<AppManifest | undefined> {
	const object = APP_NAME.test(name) ? await bucket.get(manifestKey(name)) : null;
	if (object === null) return undefined;
	const app = (await object.json()) as AppManifest;
	if (app.demo) throw new Error(`${name} is a demo: a demo can't be downloaded as a PDF`);
	const next = { ...app, pdf };
	const put = await bucket.put(manifestKey(name), JSON.stringify(next), { httpMetadata: { contentType: "application/json" }, onlyIf: { etagMatches: object.etag } });
	if (put === null) throw new Error(`${name} was published again just now: try once more`);
	return next;
}

export async function listApps(bucket: R2Bucket): Promise<AppManifest[]> {
	const listed = await bucket.list({ prefix: "apps/", delimiter: "/" });
	const names = listed.delimitedPrefixes.map((prefix) => prefix.slice("apps/".length, -1)).filter((name) => APP_NAME.test(name));
	const manifests = await Promise.all(names.map((name) => currentApp(bucket, name)));
	return manifests.filter((m): m is AppManifest => m !== undefined).sort((a, b) => b.updatedAt - a.updatedAt);
}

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

/** Lasts 30 minutes, or `ttlMs`. Sweeps the app's expired previews too. */
export async function createPreview(bucket: R2Bucket, name: string, now = Date.now(), ttlMs = PREVIEW_MS): Promise<{ app: AppManifest; token: string; expiresAt: number } | undefined> {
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
	const expiresAt = now + ttlMs;
	await bucket.put(previewKey(name, token), JSON.stringify({ app, expiresAt } satisfies Preview), {
		httpMetadata: { contentType: "application/json" },
		customMetadata: { expiresAt: String(expiresAt) },
	});
	return { app, token, expiresAt };
}

export async function previewApp(bucket: R2Bucket, name: string, token: string, now = Date.now()): Promise<AppManifest | undefined> {
	if (!APP_NAME.test(name) || !PREVIEW_TOKEN.test(token)) return undefined;
	const object = await bucket.get(previewKey(name, token));
	if (object === null) return undefined;
	const preview = (await object.json()) as Preview;
	return now < preview.expiresAt ? preview.app : undefined;
}

/** Ends one preview before its time: a PDF's render (pdf.ts) is done with its link. Others, the agent's too, stay. */
export async function deletePreview(bucket: R2Bucket, name: string, token: string): Promise<void> {
	if (APP_NAME.test(name) && PREVIEW_TOKEN.test(token)) await bucket.delete(previewKey(name, token));
}
