import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { isInside } from "../workspace/paths.ts";
import { join } from "./posix-path.ts";
import type { RemoteExecutionEnv } from "./remote-env.ts";

/**
 * Copies files the agent names from one place its tools run to another: the cloud workspace and a machine it borrows
 * (src/agent-do.ts borrowMachine). They go in pieces: a machine's file comes in one message
 * of its socket, and this object has 128 MB for every chat. The names and sizes are all checked before any is written.
 */

export const CARRY_FILES = 500;
export const CARRY_BYTES = 40 * 1024 * 1024;
export const CARRY_PIECE = 2 * 1024 * 1024;
const AT_ONCE = 3;

type Files = Pick<ExecutionEnv, "absolutePath" | "fileInfo" | "listDir" | "writeFile" | "appendFile"> & Pick<RemoteExecutionEnv, "readRange">;
type Found = { readonly from: string; readonly to: string; readonly size: number };

/** Each path (a file or folder) lands in `folder` under its own name. Returns where they went, or why nothing did. */
export async function carry(source: Files, target: Files, paths: readonly string[], folder: string, context: Context): Promise<{ readonly placed: readonly string[]; readonly skipped: readonly string[] } | { readonly error: string }> {
	const found: Found[] = [];
	const placed: string[] = [];
	const skipped: string[] = [];
	let bytes = 0;
	const add = async (path: string, to: string, known?: { readonly kind: string; readonly size: number }): Promise<string | undefined> => {
		const info = known === undefined ? await source.fileInfo(path, context) : { ok: true as const, value: known };
		if (!info.ok) return `${path}: ${info.error.message}`;
		if (info.value.kind === "directory") {
			const listed = await source.listDir(path, context);
			if (!listed.ok) return `${path}: ${listed.error.message}`;
			for (const each of listed.value) {
				const failed = await add(join(path, each.name), join(to, each.name), each);
				if (failed !== undefined) return failed;
			}
			return undefined;
		}
		// A link could name anything on that machine, and its target may not be there on the other.
		if (info.value.kind !== "file") return void skipped.push(path);
		bytes += info.value.size;
		found.push({ from: path, to, size: info.value.size });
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
		const failed = await add(at.value, to);
		if (failed !== undefined) return { error: failed };
		if (!skipped.includes(at.value)) placed.push(to);
	}
	const rest = [...found];
	let failed: string | undefined;
	const copy = async ({ from, to, size }: Found): Promise<string | undefined> => {
		if (!isInside(to, folder)) return `${to} is outside ${folder}`;
		for (let at = 0; at === 0 || at < size; ) {
			if (context.abortSignal?.aborted) return "stopped";
			const piece = await source.readRange(from, at, Math.min(CARRY_PIECE, size - at), context);
			if (!piece.ok) return `${from}: ${piece.error.message}`;
			if (piece.value.byteLength === 0 && size > 0) return `${from} changed while it was copied`;
			const wrote = at === 0 ? await target.writeFile(to, piece.value, context) : await target.appendFile(to, piece.value, context);
			if (!wrote.ok) return `${to}: ${wrote.error.message}`;
			at += piece.value.byteLength;
			if (size === 0) break;
		}
		return undefined;
	};
	await Promise.all(
		Array.from({ length: AT_ONCE }, async () => {
			for (let file = rest.shift(); file !== undefined && failed === undefined; file = rest.shift()) {
				const said = await copy(file);
				failed ??= said;
			}
		}),
	);
	return failed === undefined ? { placed, skipped } : { error: failed };
}
