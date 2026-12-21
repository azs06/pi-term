import type { Context } from "@earendil-works/chord/context";
import type { FileError, FileInfo, Result } from "@earendil-works/pi-durable/env";
import { contentTypeFor, type FileShares, type Uploader } from "../files/shares.ts";
import { APP_NAME, type AppManifest, appContentType, currentApp, dirOf, manifestKey, PREVIEW_PREFIX, PUBLIC_PREFIX, publicApp } from "./store.ts";

/*
 * Demos: a site the agent built (a static build's output folder on the machine: build/, dist/, out/) hosted as an app
 * at <apps>/<name>/, private behind the user's sign-in, public only as an app is (the user's toggle, or the agent's
 * share once approved), and gone when deleted. Unlike an app sent as text, its files come from the machine as they are,
 * binaries too, each uploaded straight into R2 (FileShares.store: the runner's upload, nothing new on the machine). The
 * host serves it with its root-absolute links pointed at wherever it is opened (host.ts), so a site built for "/" works
 * under /<name>/, /p/<name>/ and a preview.
 *
 * The folder reading here (folderRoot, folderFiles, uploadFiles) is also an app's publish from a folder (folder.ts).
 */

export const MAX_DEMO_FILES = 3000;
export const MAX_DEMO_BYTES = 100 * 1024 * 1024;
export const MAX_DEMO_FILE_BYTES = 25 * 1024 * 1024;
const PARALLEL = 6;

export type DemoMachine = Uploader & {
	listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>>;
	canonicalPath(path: string, context: Context): Promise<Result<string, FileError>>;
};

const MORE_TYPES: Record<string, string> = {
	ico: "image/x-icon",
	woff: "font/woff",
	woff2: "font/woff2",
	ttf: "font/ttf",
	otf: "font/otf",
	xml: "application/xml",
	map: "application/json",
	wasm: "application/wasm",
};

/** A demo file's type: an app's text types, a shared file's media types, then fonts and the like. */
export function demoContentType(path: string): string {
	const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
	return appContentType(path) ?? MORE_TYPES[extension] ?? contentTypeFor(path);
}

/** A part of a path a demo never takes: dotfiles (.env, .git), and node_modules. Precompressed copies are left too (demoFiles). */
const skipped = (name: string) => name.startsWith(".") || name === "node_modules";

/** A demo's path as stored and served: plain characters only (anything else would need escaping in its URL). */
const DEMO_PATH = /^[A-Za-z0-9_@~+-][A-Za-z0-9._@~+-]*$/;

export type FolderFile = { readonly path: string; readonly absolute: string; readonly size: number };

/** A folder on the machine to publish from: its absolute path, and `inside`, the real path every file's must start with. */
export async function folderRoot(machine: DemoMachine, folder: string, context: Context): Promise<{ absolute: string; inside: string }> {
	const absolute = await machine.absolutePath(folder, context);
	if (!absolute.ok) throw new Error(absolute.error.message);
	const info = await machine.fileInfo(absolute.value, context);
	if (!info.ok) throw new Error(info.error.message);
	if (info.value.kind !== "directory") throw new Error(`${absolute.value} is not a folder: give the build's output folder`);
	const root = await machine.canonicalPath(absolute.value, context);
	if (!root.ok) throw new Error(root.error.message);
	return { absolute: absolute.value, inside: `${root.value.replace(/\/$/, "")}/` };
}

export type FolderWalk = {
	/** Throws when the folder is over a limit with this file: `count` files and `bytes` in all so far, it included. */
	readonly admit: (file: FolderFile, count: number, bytes: number) => void;
	/** Told of each entry left out, by its path in the folder. */
	readonly leftOut?: (path: string) => void;
};

const DEMO_WALK: FolderWalk = {
	admit: (file, count, bytes) => {
		if (file.size > MAX_DEMO_FILE_BYTES) throw new Error(`${file.path} is over ${MAX_DEMO_FILE_BYTES / 1024 / 1024} MB`);
		if (count > MAX_DEMO_FILES) throw new Error(`more than ${MAX_DEMO_FILES} files: is this the build's output folder?`);
		if (bytes > MAX_DEMO_BYTES) throw new Error(`more than ${MAX_DEMO_BYTES / 1024 / 1024} MB: is this the build's output folder?`);
	},
};

/**
 * The files of a folder on the machine, by path relative to it: dotfiles, node_modules and symlinks left out (a
 * symlink could reach outside the folder, and what is published may go public). Throws past the limits (`walking`'s;
 * a demo's when not given).
 */
export async function folderFiles(machine: DemoMachine, root: string, context: Context, walking: FolderWalk = DEMO_WALK): Promise<FolderFile[]> {
	const files: FolderFile[] = [];
	let bytes = 0;
	const walk = async (folder: string, prefix: string): Promise<void> => {
		const listed = await machine.listDir(folder, context);
		if (!listed.ok) throw new Error(listed.error.message);
		const names = new Set(listed.value.map((entry) => entry.name));
		for (const entry of listed.value.toSorted((a, b) => a.name.localeCompare(b.name))) {
			// A build's precompressed copies (index.html.br beside index.html) too: the host compresses what it sends itself.
			if (skipped(entry.name) || entry.kind === "symlink" || (/\.(br|gz)$/.test(entry.name) && names.has(entry.name.replace(/\.(br|gz)$/, "")))) {
				walking.leftOut?.(`${prefix}${entry.name}${entry.kind === "directory" ? "/" : ""}`);
				continue;
			}
			if (!DEMO_PATH.test(entry.name)) throw new Error(`${prefix}${entry.name}: rename it to plain letters, digits, dots, dashes and underscores`);
			if (entry.kind === "directory") {
				await walk(entry.path, `${prefix}${entry.name}/`);
				continue;
			}
			const file = { path: `${prefix}${entry.name}`, absolute: entry.path, size: entry.size };
			files.push(file);
			bytes += entry.size;
			walking.admit(file, files.length, bytes);
		}
	};
	await walk(root, "");
	return files;
}

/** R2 deletes at most this many keys at once. */
const DELETE_BATCH = 1000;

async function deleteKeys(bucket: R2Bucket, keys: readonly string[]): Promise<void> {
	for (let at = 0; at < keys.length; at += DELETE_BATCH) await bucket.delete(keys.slice(at, at + DELETE_BATCH));
}

async function deletePrefix(bucket: R2Bucket, prefix: string): Promise<void> {
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix, cursor });
		if (page.objects.length > 0) await deleteKeys(bucket, page.objects.map((object) => object.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
}

/** The folder a demo's upload goes in: its own, never reused (two publishes at once never share one). */
const uploadDir = (version: number) => `v${version}-${crypto.randomUUID().slice(0, 8)}`;

/**
 * Upload a folder's files from the machine to R2, each to `to`'s key and type, a few at once. Each file's real path
 * must be inside the folder (a symlink swapped in after the walk is refused) and arrive at the size the walk saw. All
 * have stopped when this returns: `uploaded`, the keys stored, and `failure`, the first thing that went wrong.
 */
export async function uploadFiles(
	bucket: R2Bucket,
	shares: Pick<FileShares, "store">,
	machine: DemoMachine,
	files: readonly FolderFile[],
	inside: string,
	to: (file: FolderFile) => { key: string; contentType: string },
	context: Context,
): Promise<{ uploaded: string[]; failure: unknown }> {
	const uploaded: string[] = [];
	const queue = [...files];
	let failure: unknown;
	// Each worker takes the next file until none are left or one failed.
	const next = async (): Promise<void> => {
		for (let file = queue.shift(); file !== undefined && failure === undefined; file = queue.shift()) {
			try {
				const { key, contentType } = to(file);
				const real = await machine.canonicalPath(file.absolute, context);
				if (!real.ok) throw new Error(real.error.message);
				if (!real.value.startsWith(inside)) throw new Error(`${file.path} leads outside the folder`);
				let size = 0;
				if (file.size === 0) await bucket.put(key, new Uint8Array(), { httpMetadata: { contentType } });
				else size = await shares.store(machine, file.absolute, file.size, key, context, contentType);
				uploaded.push(key);
				if (size !== file.size) throw new Error(`${file.path} changed while it was uploaded`);
			} catch (error) {
				failure ??= error;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(PARALLEL, files.length) }, next));
	return { uploaded, failure };
}

/**
 * Publish the folder `folder` on the machine as demo `name`: a new version in a folder of its own, live once every file
 * is in and only if no other publish of it went live meanwhile (the manifest is replaced only if it is still the one
 * read at the start). Each file is checked as it goes up (uploadFiles). A failure removes what this upload stored.
 * Versions no longer needed go after (pruneDemo); a failure there doesn't undo the publish. Throws with a message for
 * the agent.
 */
export async function publishDemo(bucket: R2Bucket, shares: Pick<FileShares, "store">, machine: DemoMachine, name: string, folder: string, context: Context, now = Date.now()): Promise<AppManifest & { bytes: number }> {
	if (!APP_NAME.test(name)) throw new Error("a demo's name is lower-case letters, digits, and dashes, starting with a letter");
	if (name === PUBLIC_PREFIX || name === PREVIEW_PREFIX) throw new Error(`"${name}" is reserved`);
	const before = await bucket.head(manifestKey(name));
	const current = before === null ? undefined : await currentApp(bucket, name);
	if (current !== undefined && !current.demo) throw new Error(`there is an app called ${name} already: pick another name for the demo`);
	const { absolute, inside } = await folderRoot(machine, folder, context);
	const files = await folderFiles(machine, absolute, context);
	// Its links into a folder of the same name would look already under its base, and be left as they are.
	if (files.some((file) => file.path.split("/")[0] === name)) throw new Error(`the site has its own ${name}/ or ${name} at its top: name the demo something else`);
	if (!files.some((file) => file.path === "index.html")) throw new Error(`${absolute} has no index.html: give the folder the build wrote (build/, dist/, out/), after a static build`);
	const version = (current?.version ?? 0) + 1;
	const dir = uploadDir(version);
	const result = await uploadFiles(bucket, shares, machine, files, inside, (file) => ({ key: `apps/${name}/${dir}/${file.path}`, contentType: demoContentType(file.path) }), context);
	const { uploaded } = result;
	let { failure } = result;
	// When the demo under this name was first published, kept across versions (src/published.ts tells a name used again apart).
	const createdAt = current === undefined ? now : current.createdAt;
	const manifest: AppManifest = { name, version, files: files.map((file) => file.path), updatedAt: now, hasWorker: false, demo: true, dir, ...(createdAt === undefined ? {} : { createdAt }) };
	if (failure === undefined) {
		try {
			// Only over the manifest read at the start: another publish that went live meanwhile wins, and this one is undone.
			const body = JSON.stringify(manifest);
			const options = { httpMetadata: { contentType: "application/json" } };
			const put = before === null ? ((await bucket.head(manifestKey(name))) === null ? await bucket.put(manifestKey(name), body, options) : null) : await bucket.put(manifestKey(name), body, { ...options, onlyIf: { etagMatches: before.etag } });
			if (put === null) failure = new Error(`another publish of ${name} went live while this one uploaded: publish again`);
		} catch (error) {
			failure = error;
		}
	}
	if (failure !== undefined) {
		await deleteKeys(bucket, uploaded).catch(() => {});
		throw new Error(`the upload failed, so nothing changed: ${failure instanceof Error ? failure.message : String(failure)}`);
	}
	await pruneDemo(bucket, name, now).catch((error: unknown) => console.warn(`demo ${name}: pruning old versions failed: ${String(error)}`));
	return { ...manifest, bytes: files.reduce((sum, file) => sum + file.size, 0) };
}

/**
 * Delete a demo's folders nothing needs: kept are the current version's and the one before it (a share or a preview
 * made of it moments ago may still be landing), the one its public link serves, and any a live preview serves.
 */
export async function pruneDemo(bucket: R2Bucket, name: string, now = Date.now()): Promise<void> {
	const current = await currentApp(bucket, name);
	if (current === undefined) return;
	const keep = new Set<string>([dirOf(current)]);
	const shared = await publicApp(bucket, name);
	if (shared !== undefined) keep.add(dirOf(shared));
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix: `apps/${name}/previews/`, cursor });
		for (const object of page.objects) {
			const preview = (await (await bucket.get(object.key))?.json().catch(() => undefined)) as { app?: AppManifest; expiresAt?: number } | undefined;
			if (preview?.app !== undefined && (preview.expiresAt ?? 0) > now) keep.add(dirOf(preview.app));
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	const dirs: { dir: string; version: number }[] = [];
	cursor = undefined;
	do {
		const page = await bucket.list({ prefix: `apps/${name}/v`, delimiter: "/", cursor });
		for (const prefix of page.delimitedPrefixes) {
			const dir = prefix.slice(`apps/${name}/`.length, -1);
			const version = Number(/^v(\d+)/.exec(dir)?.[1]);
			if (Number.isSafeInteger(version)) dirs.push({ dir, version });
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	const previous = dirs.filter((each) => each.version < current.version).sort((a, b) => b.version - a.version)[0];
	if (previous !== undefined) keep.add(previous.dir);
	for (const { dir, version } of dirs) if (!keep.has(dir) && version <= current.version) await deletePrefix(bucket, `apps/${name}/${dir}/`);
}
