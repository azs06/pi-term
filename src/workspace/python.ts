import { absolute, isInside, ROOT, TMP } from "./paths.ts";
import type { Entry, FileStore } from "./store.ts";

/**
 * `python3` in the cloud workspace: a Python isolate beside the shell's, with the standard library and no network. It is
 * handed copies of the files a script is likely to open (`filesFor`): its folder, if that is small, and any it names.
 */

export interface PythonInput {
	readonly args: readonly string[];
	readonly stdin: string;
	readonly cwd: string;
	readonly env: Readonly<Record<string, string>>;
}

export interface PythonTask extends PythonInput {
	readonly folders: readonly string[];
	readonly files: readonly { path: string; size: number; mtimeMs: number; blob: number }[];
}

/** What a script gets without naming it: its folder's smaller files, up to these. */
const FOLDER_FILES = 1000;
const FOLDER_BYTES = 12 * 1024 * 1024;
/** With what it names: the isolate has 128 MB for these copies and Python itself. */
const ALL_BYTES = 32 * 1024 * 1024;
const MOST_NAMED = 200;

/** Words in a script or its arguments that could be paths. */
function named(text: string): string[] {
	return [...new Set([...text.matchAll(/["'`]([^"'`\n]{1,400})["'`]|(?:^|[\s=])([~./\w-][^\s"'`]*)/g)].map((match) => match[1] ?? match[2]!))].slice(0, 5000);
}

/** The files and folders a run starts with, and the ones of its folder it goes without. */
export async function filesFor(store: FileStore, input: PythonInput): Promise<{ task: PythonTask; left: string[] }> {
	const folders = new Set<string>([ROOT, TMP, input.cwd]);
	const files = new Map<string, PythonTask["files"][number]>();
	const left: string[] = [];
	let bytes = 0;
	const add = (entry: Entry, most: number): boolean => {
		if (files.has(entry.path)) return true;
		if (bytes + entry.size > most) return false;
		const { blob } = store.open(entry.path);
		files.set(entry.path, { path: entry.path, size: entry.size, mtimeMs: entry.mtimeMs, blob });
		folders.add(entry.path.slice(0, entry.path.lastIndexOf("/")) || "/");
		bytes += entry.size;
		return true;
	};
	const find = (path: string): Entry | undefined => {
		try {
			return store.stat(absolute(path, input.cwd));
		} catch {
			return undefined;
		}
	};
	const [first, ...rest] = input.args;
	const script = first !== undefined && !first.startsWith("-") ? find(first) : undefined;
	let text = [...(first === "-c" ? input.args.slice(1) : rest), first === "-" ? input.stdin : ""].join("\n");
	if (script?.kind === "file" && script.size < 1024 * 1024) text += `\n${new TextDecoder().decode(await store.readBlob(store.open(script.path).blob, 0, script.size))}`;
	const wanted = [...(script === undefined ? [] : [script]), ...named(text).flatMap((word) => find(word) ?? [])].slice(0, MOST_NAMED);
	for (const entry of wanted.filter(({ kind }) => kind === "file")) if (!add(entry, ALL_BYTES)) left.push(entry.path);
	const around = [input.cwd, ...(script === undefined ? [] : [script.path.slice(0, script.path.lastIndexOf("/"))]), ...wanted.filter(({ kind }) => kind === "directory").map(({ path }) => path)];
	for (const folder of new Set(around)) {
		// All of the workspace's parents would be everything.
		if (!isInside(folder, ROOT) && !isInside(folder, TMP)) continue;
		const entries = find(folder)?.kind === "directory" ? store.tree(folder, FOLDER_FILES) : [];
		for (const entry of entries) if (entry.kind === "directory") folders.add(entry.path);
		for (const entry of entries.filter(({ kind }) => kind === "file").sort((a, b) => a.size - b.size)) if (!add(entry, FOLDER_BYTES)) left.push(entry.path);
	}
	return { task: { ...input, folders: [...folders].sort(), files: [...files.values()] }, left };
}
