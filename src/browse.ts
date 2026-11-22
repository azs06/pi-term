import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FileInfo } from "@earendil-works/pi-durable/env";
import { machinePath } from "./file-route.ts";
import type { RemoteExecutionEnv } from "./runner/remote-env.ts";
import { type RunnerHello, workspacePath } from "./runner/protocol.ts";

/**
 * The app's read-only file browser: the agent's folders on the connected machine (the workspace first), a folder's entries,
 * and a text file's contents. Everything goes through the runner, whose access rules decide what may be read; nothing
 * is written. Text only: media opens through /file, anything else is just listed.
 */

const context = BACKGROUND_CONTEXT;

/** The largest text file shown; bigger ones are listed but not opened. */
export const MAX_TEXT_BYTES = 512 * 1024;
const MAX_ENTRIES = 500;

export type BrowseSource = Pick<RemoteExecutionEnv, "listDir" | "readTextFile" | "fileInfo">;

export type BrowseResult =
	| { readonly roots: readonly { path: string; resolvedPath?: string; access: string; note?: string }[]; readonly machine: string }
	| { readonly path: string; readonly entries: readonly Pick<FileInfo, "name" | "path" | "kind" | "size" | "mtimeMs">[]; readonly more: boolean }
	| { readonly path: string; readonly text: string; readonly size: number };

export class BrowseError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

/** The folders the agent may use there, the workspace first (with no path), a folder's entries, or a text file (`read`). */
export async function browse(env: BrowseSource | undefined, hello: RunnerHello | undefined, machine: string, rawPath: string | null, read: boolean): Promise<BrowseResult> {
	if (env === undefined || hello === undefined) throw new BrowseError("no machine is connected (the Mac is asleep and the cloud machine isn't running)", 503);
	if (rawPath === null || rawPath === "") {
		const folders = hello.access?.folders ?? [];
		// The folder the runner syncs comes first, however the config names it (`~/workspace` or its absolute path).
		const synced = workspacePath(hello);
		const workspace = (path: string) => Number((path.startsWith("~/") ? `${hello.home}/${path.slice(2)}` : path).replace(/\/$/, "") === synced);
		const roots = [...folders].sort((a, b) => workspace(b.path) - workspace(a.path) || a.path.localeCompare(b.path));
		return {
			machine,
			roots: roots.map((f) => {
				const resolved = machinePath(f.path, hello.home)?.replace(/\/+$/, "");
				return {
					path: f.path,
					...(resolved && resolved !== f.path.replace(/\/+$/, "") && { resolvedPath: resolved }),
					access: f.access,
					...(f.note && { note: f.note }),
				};
			}),
		};
	}
	const path = machinePath(rawPath, hello.home);
	if (path === undefined) throw new BrowseError("give an absolute path or one starting with ~/", 400);
	if (!read) {
		const listed = await env.listDir(path, context);
		if (!listed.ok) throw new BrowseError(listed.error.message, listed.error.code === "not_found" ? 404 : 403);
		const visible = listed.value.filter((e) => !e.name.startsWith("."));
		const sorted = visible.sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || a.name.localeCompare(b.name));
		return { path, entries: sorted.slice(0, MAX_ENTRIES).map(({ name, path, kind, size, mtimeMs }) => ({ name, path, kind, size, mtimeMs })), more: sorted.length > MAX_ENTRIES };
	}
	const info = await env.fileInfo(path, context);
	if (!info.ok) throw new BrowseError(info.error.message, info.error.code === "not_found" ? 404 : 403);
	if (info.value.kind !== "file") throw new BrowseError("not a file", 400);
	if (info.value.size > MAX_TEXT_BYTES) throw new BrowseError(`too large to show here (${Math.round(info.value.size / 1024)} KB)`, 413);
	const text = await env.readTextFile(path, context);
	if (!text.ok) throw new BrowseError(text.error.message, 403);
	if (text.value.includes("\u0000")) throw new BrowseError("not a text file", 415);
	return { path, text: text.value, size: info.value.size };
}
