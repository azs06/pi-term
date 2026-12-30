import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ExecutionEnv, FileError, Result } from "@earendil-works/pi-durable/env";
import { isInside } from "../workspace/paths.ts";
import { join } from "./posix-path.ts";
import type { RemoteExecutionEnv } from "./remote-env.ts";

/**
 * Copies files the agent names from one place its tools run to another: the cloud workspace and a machine it borrows
 * (src/agent-do.ts borrowMachine). They go in pieces: a machine's file comes in one message
 * of its socket, and this object has 128 MB for every chat. The names and sizes are all checked before any is written,
 * and a file replaces what was there only once it is whole.
 */

export const CARRY_FILES = 500;
export const CARRY_BYTES = 40 * 1024 * 1024;
export const CARRY_PIECE = 2 * 1024 * 1024;
const AT_ONCE = 3;

type Files = Pick<ExecutionEnv, "absolutePath" | "fileInfo" | "listDir" | "writeFile" | "appendFile" | "renameFile" | "remove" | "createDir"> & Pick<RemoteExecutionEnv, "readRange"> & { writeStream?(path: string, content: ReadableStream<Uint8Array>, context: Context): Promise<Result<void, FileError>> };
type Found = { readonly from: string; readonly to: string; readonly size: number; readonly mtimeMs: number };

/** Each path (a file or folder) lands in `folder` under its own name. Returns where they went (`skipped`: links and empty folders), or why nothing did. `aside`: a folder of the target to make them in, where none of it is kept as a version. */
export async function carry(source: Files, target: Files, paths: readonly string[], folder: string, context: Context, aside?: string): Promise<{ readonly placed: readonly string[]; readonly skipped: readonly string[] } | { readonly error: string }> {
	const found: Found[] = [];
	const placed: string[] = [];
	const skipped: string[] = [];
	let bytes = 0;
	const add = async (path: string, to: string, known?: { readonly kind: string; readonly size: number; readonly mtimeMs: number }): Promise<string | undefined> => {
		const info = known === undefined ? await source.fileInfo(path, context) : { ok: true as const, value: known };
		if (!info.ok) return `${path}: ${info.error.message}`;
		if (info.value.kind === "directory") {
			const listed = await source.listDir(path, context);
			if (!listed.ok) return `${path}: ${listed.error.message}`;
			if (listed.value.length === 0) return void skipped.push(path);
			for (const each of listed.value) {
				const failed = await add(join(path, each.name), join(to, each.name), each);
				if (failed !== undefined) return failed;
			}
			return undefined;
		}
		// A link could name anything on that machine, and its target may not be there on the other.
		if (info.value.kind !== "file") return void skipped.push(path);
		if (!isInside(to, folder)) return `${to} is outside ${folder}`;
		bytes += info.value.size;
		found.push({ from: path, to, size: info.value.size, mtimeMs: info.value.mtimeMs });
		if (found.length > CARRY_FILES) return `more than ${CARRY_FILES} files: pack them into one with tar first, or leave out what can be fetched again (node_modules)`;
		if (bytes > CARRY_BYTES) return `more than ${CARRY_BYTES / 1024 / 1024} MB: too much to copy this way`;
		return undefined;
	};
	for (const path of paths) {
		const at = await source.absolutePath(path, context);
		if (!at.ok) return { error: `${path}: ${at.error.message}` };
		const name = at.value.replace(/\/+$/, "").split("/").at(-1) ?? "";
		if (name === "") return { error: `${path}: name a file or folder` };
		const to = join(folder, name);
		if (placed.includes(to)) return { error: `two of the files are called ${name}: copy them one at a time` };
		const before = found.length;
		const failed = await add(at.value, to);
		if (failed !== undefined) return { error: failed };
		if (found.length > before) placed.push(to);
	}
	// Nothing goes through a link in the target, nor over a folder.
	const kinds = new Map<string, string | undefined>();
	for (const { to } of found) {
		const parts = to.slice(folder.length + 1).split("/");
		for (let i = 1; i <= parts.length; i++) {
			const at = join(folder, parts.slice(0, i).join("/"));
			if (!kinds.has(at)) {
				const there = await target.fileInfo(at, context);
				if (!there.ok && there.error.code !== "not_found") return { error: `${at}: ${there.error.message}` };
				kinds.set(at, there.ok ? there.value.kind : undefined);
			}
			const kind = kinds.get(at);
			if (kind === undefined) break;
			if (kind !== (i === parts.length ? "file" : "directory")) return { error: `${at} is a ${kind === "symlink" ? "link" : kind} there: move it first, or copy to another folder` };
		}
	}
	// Every file is whole beside its place before any takes it, so one that fails midway leaves what was there.
	const mark = `.carry-${crypto.randomUUID().slice(0, 8)}`;
	const partOf = (file: Found) => (aside === undefined ? `${file.to}${mark}` : `${aside}/${mark}-${found.indexOf(file)}`);
	const copy = async (file: Found): Promise<string | undefined> => {
		const { from, size, mtimeMs } = file;
		let at = 0;
		let failure: string | undefined;
		const next = async (): Promise<Uint8Array | undefined> => {
			if (context.abortSignal?.aborted) failure = "stopped";
			else {
				const piece = await source.readRange(from, at, Math.min(CARRY_PIECE, size - at), context);
				if (!piece.ok) failure = `${from}: ${piece.error.message}`;
				else if (piece.value.byteLength === 0 && size > 0) failure = `${from} changed while it was copied`;
				else {
					at += piece.value.byteLength;
					return piece.value;
				}
			}
			return undefined;
		};
		if (target.writeStream !== undefined && size > CARRY_PIECE) {
			const wrote = await target.writeStream(
				partOf(file),
				new ReadableStream<Uint8Array>({
					async pull(to) {
						const piece = at < size ? await next() : undefined;
						if (piece !== undefined) to.enqueue(piece);
						else if (failure !== undefined) to.error(new Error(failure));
						else to.close();
					},
				}),
				context,
			);
			if (failure === undefined && !wrote.ok) failure = `${file.to}: ${wrote.error.message}`;
		} else
			do {
				const first = at === 0;
				const piece = await next();
				if (piece === undefined) break;
				const wrote = await (first ? target.writeFile(partOf(file), piece, context) : target.appendFile(partOf(file), piece, context));
				if (!wrote.ok) failure = `${file.to}: ${wrote.error.message}`;
			} while (failure === undefined && at < size);
		if (failure !== undefined) return failure;
		const now = await source.fileInfo(from, context);
		return now.ok && now.value.kind === "file" && now.value.size === size && now.value.mtimeMs === mtimeMs ? undefined : `${from} changed while it was copied`;
	};
	const rest = [...found];
	const tried: Found[] = [];
	let failed: string | undefined;
	await Promise.all(
		Array.from({ length: AT_ONCE }, async () => {
			for (let file = rest.shift(); file !== undefined && failed === undefined; file = rest.shift()) {
				tried.push(file);
				const said = await copy(file);
				failed ??= said;
			}
		}),
	);
	let moved = 0;
	for (const file of failed === undefined ? found : []) {
		const room = await target.createDir(file.to.slice(0, file.to.lastIndexOf("/")), { recursive: true }, context);
		const renamed = room.ok ? await target.renameFile(partOf(file), file.to, context) : room;
		if (!renamed.ok) {
			failed = `${file.to}: ${renamed.error.message}${moved > 0 ? ` (the first ${moved} files did get there)` : ""}`;
			break;
		}
		moved++;
	}
	if (failed === undefined) return { placed, skipped };
	for (const file of tried) if (!found.slice(0, moved).includes(file)) await target.remove(partOf(file), { force: true }, BACKGROUND_CONTEXT);
	return { error: failed };
}
