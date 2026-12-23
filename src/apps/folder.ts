import type { Context } from "@earendil-works/chord/context";
import type { FileShares } from "../files/shares.ts";
import { type DemoMachine, demoContentType, type FolderFile, folderFiles, folderRoot, uploadFiles } from "./demo.ts";
import { type AppManifest, checkAppName, checkPath, checkSizes, currentApp, folderAssetType, isTextFile, MAX_APP_FILES, type PublishAppOptions, publishApp } from "./store.ts";

/*
 * An app published from a folder on the machine (the `app` tool's `publish` with `folder`): what a built site is too
 * big to type as `files`. The folder is read as a demo's is (demo.ts: the same walk, what it leaves out, and the same
 * path checks), then published as any app (store.ts publishApp): the same limits, types, link bundling and versions.
 * Its files go up through the runner's uploads to a folder of this publish's own, `apps/<name>/uploads/<id>/`, which is
 * removed once they are copied into the version (or the publish failed).
 */

/** Names of what was left out, as many as a message needs. */
export function listed(paths: readonly string[], most = 10): string {
	return paths.length > most ? `${paths.slice(0, most).join(", ")} and ${paths.length - most} more` : paths.join(", ");
}

/** A root link in a page's `src` or `href`, or a stylesheet's `url()`: its path. `//host/…` is another site's. */
const ROOT_LINK = /(?:\s(?:src|href)\s*=\s*["']?|url\(\s*["']?)(\/(?!\/)[^"'\s>)]*)/gi;
/** PiTerm's own file links: publishApp bundles those it finds. */
const FILE_LINK = /^\/(?:files|s)\/[A-Za-z0-9_-]{22}\//;

/**
 * The links in an app's pages and stylesheets that start at the host's root (`/assets/app.js`, what Vite writes unless
 * its `base` is "./"): an app is served under /<name>/, so they lead out of it. Each once, as `file: link`.
 */
export function rootLinks(sources: Readonly<Record<string, string>>): string[] {
	const found = new Set<string>();
	for (const [path, source] of Object.entries(sources)) {
		if (!/\.(?:html|css)$/i.test(path)) continue;
		for (const [, link] of source.matchAll(ROOT_LINK)) if (!FILE_LINK.test(link!)) found.add(`${path}: ${link}`);
	}
	return [...found];
}

/**
 * Publish the folder `folder` on the machine as app `name`. Every file's name, type and size is checked before any is
 * uploaded. Returns the new version and `leftOut`: what of the folder is never published (dotfiles, node_modules,
 * symlinks, precompressed copies), and `rootLinks`, links that won't work where an app is served. Throws with a message for the agent, and then nothing changed.
 */
export async function publishAppFolder(
	bucket: R2Bucket,
	shares: Pick<FileShares, "store">,
	machine: DemoMachine,
	name: string,
	folder: string,
	context: Context,
	options: Pick<PublishAppOptions, "now" | "sharedOrigins" | "pdf"> = {},
): Promise<AppManifest & { leftOut: string[]; rootLinks: string[] }> {
	checkAppName(name);
	if ((await currentApp(bucket, name))?.demo) throw new Error(`there is a demo called ${name}: pick another name for the app`);
	const { absolute, inside } = await folderRoot(machine, folder, context);
	const leftOut: string[] = [];
	const files = await folderFiles(machine, absolute, context, {
		admit: (file, count) => {
			if (count > MAX_APP_FILES) throw new Error(`more than ${MAX_APP_FILES} files, an app's limit (${file.path} is number ${count}): give the folder the build wrote`);
		},
		leftOut: (path) => leftOut.push(path),
	});
	if (!files.some((file) => file.path === "index.html" || file.path === "worker.js")) {
		const without = leftOut.length > 0 ? ` (left out: ${listed(leftOut)})` : "";
		throw new Error(`${absolute} has no index.html (or a worker.js that answers its pages)${without}: give the folder the build wrote`);
	}
	const text = files.filter((file) => isTextFile(file.path));
	const assets = files.filter((file) => !isTextFile(file.path));
	for (const file of files) checkPath(file.path);
	for (const file of assets) folderAssetType(file.path);
	checkSizes(text, assets);

	const upload = `apps/${name}/uploads/${crypto.randomUUID()}/`;
	const keyOf = (file: FolderFile) => `${upload}${file.path}`;
	try {
		const { failure } = await uploadFiles(bucket, shares, machine, files, inside, (file) => ({ key: keyOf(file), contentType: demoContentType(file.path) }), context);
		if (failure !== undefined) throw new Error(`the upload failed, so nothing changed: ${failure instanceof Error ? failure.message : String(failure)}`);
		// Byte for byte (a BOM stays): what isn't UTF-8 would be changed by reading it as text, so it is refused.
		const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
		const sources: Record<string, string> = {};
		for (const file of text) {
			const object = await bucket.get(keyOf(file));
			if (object === null) throw new Error(`${file.path}: its upload is gone`);
			const bytes = await object.arrayBuffer();
			try {
				sources[file.path] = decoder.decode(bytes);
			} catch {
				throw new Error(`${file.path} is not UTF-8 text`);
			}
		}
		const staged = assets.map((file) => ({ path: file.path, key: keyOf(file), size: file.size }));
		const manifest = await publishApp(bucket, name, sources, { ...options, staged });
		return { ...manifest, leftOut, rootLinks: rootLinks(sources) };
	} finally {
		await bucket.delete(files.map(keyOf)).catch((error: unknown) => console.warn(`app ${name}: removing its upload failed: ${String(error)}`));
	}
}
