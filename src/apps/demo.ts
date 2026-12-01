import type { Context } from "@earendil-works/chord";
import type { FileError, FileInfo, Result } from "@earendil-works/pi-durable/env";
import { contentTypeFor, type FileShares, type Uploader } from "../files/shares.ts";
import { APP_NAME, type AppManifest, appContentType, currentApp, fileKey, manifestKey, PREVIEW_PREFIX, PUBLIC_PREFIX, publicApp } from "./store.ts";

/*
 * Demos: a site the agent built (a static build's output folder on the machine: build/, dist/, out/) hosted as an app
 * at <apps>/<name>/, private behind the user's sign-in, public only as an app is (the user's toggle, or the agent's
 * share once approved), and gone when deleted. Unlike an app sent as text, its files come from the machine as they are,
 * binaries too, each uploaded straight into R2 (FileShares.store: the runner's upload, nothing new on the machine). The
 * host serves it with its root-absolute links pointed at wherever it is opened (host.ts), so a site built for "/" works
 * under /<name>/, /p/<name>/ and a preview.
 */

export const MAX_DEMO_FILES = 3000;
export const MAX_DEMO_BYTES = 100 * 1024 * 1024;
export const MAX_DEMO_FILE_BYTES = 25 * 1024 * 1024;
/** Files uploaded at once. */
const PARALLEL = 6;

/** What a demo's files are read from: the run's machine. */
export type DemoMachine = Uploader & { listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> };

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

export type DemoFile = { readonly path: string; readonly absolute: string; readonly size: number };

/**
 * The files of a folder on the machine, by path relative to it: dotfiles, node_modules and symlinks left out (a
 * symlink could reach outside the folder, and what is published may go public). Throws past the limits.
 */
export async function demoFiles(machine: DemoMachine, root: string, context: Context): Promise<DemoFile[]> {
	const files: DemoFile[] = [];
	let bytes = 0;
	const walk = async (folder: string, prefix: string): Promise<void> => {
		const listed = await machine.listDir(folder, context);
		if (!listed.ok) throw new Error(listed.error.message);
		const names = new Set(listed.value.map((entry) => entry.name));
		for (const entry of listed.value.toSorted((a, b) => a.name.localeCompare(b.name))) {
			if (skipped(entry.name) || entry.kind === "symlink") continue;
			// A build's precompressed copies (index.html.br beside index.html): the host compresses what it sends itself.
			if (/\.(br|gz)$/.test(entry.name) && names.has(entry.name.replace(/\.(br|gz)$/, ""))) continue;
			if (!DEMO_PATH.test(entry.name)) throw new Error(`${prefix}${entry.name}: rename it to plain letters, digits, dots, dashes and underscores`);
			if (entry.kind === "directory") {
				await walk(entry.path, `${prefix}${entry.name}/`);
				continue;
			}
			if (entry.size > MAX_DEMO_FILE_BYTES) throw new Error(`${prefix}${entry.name} is over ${MAX_DEMO_FILE_BYTES / 1024 / 1024} MB`);
			files.push({ path: `${prefix}${entry.name}`, absolute: entry.path, size: entry.size });
			bytes += entry.size;
			if (files.length > MAX_DEMO_FILES) throw new Error(`more than ${MAX_DEMO_FILES} files: is this the build's output folder?`);
			if (bytes > MAX_DEMO_BYTES) throw new Error(`more than ${MAX_DEMO_BYTES / 1024 / 1024} MB: is this the build's output folder?`);
		}
	};
	await walk(root, "");
	return files;
}

/**
 * Publish the folder `folder` on the machine as demo `name`: a new version, live once every file is in (the manifest
 * goes last; a failure removes what this version had uploaded). Versions before it go, but the one its public link
 * serves. Throws with a message for the agent.
 */
export async function publishDemo(bucket: R2Bucket, shares: Pick<FileShares, "store">, machine: DemoMachine, name: string, folder: string, context: Context, now = Date.now()): Promise<AppManifest & { bytes: number }> {
	if (!APP_NAME.test(name)) throw new Error("a demo's name is lower-case letters, digits, and dashes, starting with a letter");
	if (name === PUBLIC_PREFIX || name === PREVIEW_PREFIX) throw new Error(`"${name}" is reserved`);
	const current = await currentApp(bucket, name);
	if (current !== undefined && !current.demo) throw new Error(`there is an app called ${name} already: pick another name for the demo`);
	const absolute = await machine.absolutePath(folder, context);
	if (!absolute.ok) throw new Error(absolute.error.message);
	const info = await machine.fileInfo(absolute.value, context);
	if (!info.ok) throw new Error(info.error.message);
	if (info.value.kind !== "directory") throw new Error(`${absolute.value} is not a folder: give the build's output folder`);
	const files = await demoFiles(machine, absolute.value, context);
	// Its links into a folder of the same name would look already under its base, and be left as they are.
	if (files.some((file) => file.path.split("/")[0] === name)) throw new Error(`the site has its own ${name}/ or ${name} at its top: name the demo something else`);
	if (!files.some((file) => file.path === "index.html")) throw new Error(`${absolute.value} has no index.html: give the folder the build wrote (build/, dist/, out/), after a static build`);
	const version = (current?.version ?? 0) + 1;
	const uploaded: string[] = [];
	const queue = [...files];
	let failure: unknown;
	// Each worker takes the next file until none are left or one failed; all have stopped before anything is cleaned up.
	const next = async (): Promise<void> => {
		for (let file = queue.shift(); file !== undefined && failure === undefined; file = queue.shift()) {
			const key = fileKey(name, version, file.path);
			const contentType = demoContentType(file.path);
			try {
				if (file.size === 0) await bucket.put(key, new Uint8Array(), { httpMetadata: { contentType } });
				else await shares.store(machine, file.absolute, file.size, key, context, contentType);
				uploaded.push(key);
			} catch (error) {
				failure ??= error;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(PARALLEL, files.length) }, next));
	if (failure !== undefined) {
		await bucket.delete(uploaded).catch(() => {});
		throw new Error(`the upload failed, so nothing changed: ${failure instanceof Error ? failure.message : String(failure)}`);
	}
	const manifest: AppManifest = { name, version, files: files.map((file) => file.path), updatedAt: now, hasWorker: false, demo: true };
	await bucket.put(manifestKey(name), JSON.stringify(manifest), { httpMetadata: { contentType: "application/json" } });
	await pruneVersions(bucket, name, version);
	return { ...manifest, bytes: files.reduce((sum, file) => sum + file.size, 0) };
}

/** Delete a demo's versions before `version`, keeping the one its public link serves. */
async function pruneVersions(bucket: R2Bucket, name: string, version: number): Promise<void> {
	const kept = (await publicApp(bucket, name))?.version;
	for (let old = 1; old < version; old++) {
		if (old === kept) continue;
		let cursor: string | undefined;
		do {
			const page = await bucket.list({ prefix: `apps/${name}/v${old}/`, cursor });
			if (page.objects.length > 0) await bucket.delete(page.objects.map((object) => object.key));
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
	}
}
