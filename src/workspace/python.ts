import { absolute, isInside, parentOf, ROOT, TMP } from "./paths.ts";
import { type Entry, type FileStore, StoreError, streamOf, type Writer } from "./store.ts";

/**
 * `python3` in the cloud workspace: a Python isolate beside the shell's, with the standard library and no network. It is
 * handed copies of the files a script is likely to open (`filesFor`): its folder, if that is small, and any it names.
 * What the script changed comes back as one set of changes, kept all together (`save`).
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
	readonly links: readonly { path: string; target: string }[];
	/** Files of its folders it goes without: opening one is an error, and a listing says it is short. */
	readonly left: readonly string[];
	/** There were more entries than were looked at. */
	readonly cut: boolean;
}

/** What the isolate answers (python-runner.ts). Pieces are the files it sent meanwhile, by number. */
export interface PythonResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly gone: readonly string[];
	readonly made: readonly string[];
	readonly files: readonly { path: string; pieces: readonly number[] }[];
	readonly links: readonly { path: string; target: string }[];
}

/** What a script gets without naming it: its folder's smaller files, up to these. */
const FOLDER_FILES = 1000;
const FOLDER_BYTES = 12 * 1024 * 1024;
const FOLDER_ENTRIES = 5000;
/** With what it names: the isolate has 128 MB for these copies and Python itself. */
const ALL_BYTES = 32 * 1024 * 1024;
const MOST_NAMED = 200;

/** Words in a script or its arguments that could be paths. */
function named(text: string): string[] {
	return [...new Set([...text.matchAll(/["'`]([^"'`\n]{1,400})["'`]|(?:^|[\s=])([~./\w-][^\s"'`]*)/g)].map((match) => match[1] ?? match[2]!))].slice(0, 5000);
}

/** The files and folders a run starts with. */
export async function filesFor(store: FileStore, input: PythonInput): Promise<PythonTask> {
	const folders = new Set<string>([ROOT, TMP]);
	const files = new Map<string, PythonTask["files"][number]>();
	const links = new Map<string, string>();
	const left = new Set<string>();
	let cut = false;
	let bytes = 0;
	const add = (entry: Entry, mostBytes: number, mostFiles = Number.POSITIVE_INFINITY): void => {
		if (files.has(entry.path)) return;
		if (bytes + entry.size > mostBytes || files.size >= mostFiles) return void left.add(entry.path);
		left.delete(entry.path);
		files.set(entry.path, { path: entry.path, size: entry.size, mtimeMs: entry.mtimeMs, blob: store.open(entry.path).blob });
		folders.add(parentOf(entry.path));
		bytes += entry.size;
	};
	const link = (entry: Entry): void => {
		links.set(entry.path, entry.target!);
		folders.add(parentOf(entry.path));
	};
	const find = (path: string): Entry | undefined => {
		try {
			// The links on the way go along: the script opens the name it knows.
			const at = store.at(store.resolve(absolute(path, input.cwd), true, link));
			return at?.entry;
		} catch {
			return undefined;
		}
	};
	const [first, ...rest] = input.args;
	const script = first !== undefined && !first.startsWith("-") ? find(first) : undefined;
	let text = [...(first === "-c" ? input.args.slice(1) : rest), first === "-" ? input.stdin : ""].join("\n");
	if (script?.kind === "file" && script.size < 1024 * 1024) text += `\n${new TextDecoder().decode(await store.readBlob(store.open(script.path).blob, 0, script.size))}`;
	const wanted = [...(script === undefined ? [] : [script]), ...named(text).flatMap((word) => find(word) ?? [])].slice(0, MOST_NAMED);
	for (const entry of wanted) if (entry.kind === "file") add(entry, ALL_BYTES);
	// Through a link, the folder itself: the link is made beside it.
	const cwd = find(input.cwd)?.path ?? input.cwd;
	folders.add(cwd);
	const around = [cwd, ...(script === undefined ? [] : [parentOf(script.path)]), ...wanted.filter(({ kind }) => kind === "directory").map(({ path }) => path)];
	const trees = [...new Set(around)]
		// All of the workspace's parents would be everything.
		.filter((folder) => (isInside(folder, ROOT) || isInside(folder, TMP)) && store.at(folder)?.entry.kind === "directory")
		.map((folder) => ({ folder, entries: store.tree(folder, FOLDER_ENTRIES) }));
	// The smallest first: a full workspace the command runs in leaves room for the folder the script is about.
	for (const { folder, entries } of trees.sort((a, b) => a.entries.length - b.entries.length)) {
		cut ||= entries.length === FOLDER_ENTRIES;
		folders.add(folder);
		for (const entry of entries) {
			if (entry.kind === "directory") folders.add(entry.path);
			if (entry.kind === "symlink") link(entry);
		}
		for (const entry of entries.filter(({ kind }) => kind === "file").sort((a, b) => a.size - b.size)) add(entry, FOLDER_BYTES, FOLDER_FILES);
	}
	return { ...input, folders: [...folders].sort(), files: [...files.values()], links: [...links].map(([path, target]) => ({ path, target })), left: [...left], cut };
}

/**
 * Keep what a script changed: all of it or, if that fails, none. What the script was never given it can't have meant to
 * replace or delete, so that stays; answered is what it was. `piece` is where a piece it sent lies.
 */
export async function save(store: FileStore, task: PythonTask, result: PythonResult, piece: (n: number) => string, joinedAt: (n: number) => string, writer: Writer): Promise<string[]> {
	const sent: { path: string; from: string }[] = [];
	for (const [n, { path, pieces }] of result.files.entries()) {
		if (pieces.length === 1) {
			sent.push({ path, from: piece(pieces[0]!) });
			continue;
		}
		const whole = (async function* () {
			for (const each of pieces) {
				const { entry, blob } = store.open(piece(each));
				yield* store.pieces(blob, entry.size);
			}
		})();
		await store.write(joinedAt(n), pieces.length === 0 ? new Uint8Array(0) : streamOf(whole), writer, { parents: true });
		sent.push({ path, from: joinedAt(n) });
	}
	if (writer.ended?.() === true) throw new StoreError("aborted", "The command was stopped");
	const given = new Map(task.files.map(({ path, blob }) => [path, blob]));
	const linked = new Set(task.links.map(({ path }) => path));
	return store.together(() => {
		const kept: string[] = [];
		// What was inside a folder goes before it.
		for (const path of [...result.gone].sort().reverse()) {
			const now = store.at(path);
			if (now === undefined) continue;
			if (now.entry.kind === "directory" && store.list(path).length > 0) kept.push(`${path} was not deleted: it holds files this script was not given`);
			else if (now.entry.kind === "file" && given.get(path) !== now.blob) kept.push(`${path} was not deleted: it changed meanwhile`);
			else store.remove(path, writer);
		}
		// Another command may have changed the folders meanwhile: what can't be put where it was meant is said, not fatal.
		const reachable = (path: string): boolean => {
			const folder = parentOf(path);
			const now = store.at(folder);
			if (now !== undefined) return now.entry.kind === "directory";
			if (!reachable(folder)) return false;
			store.mkdir(folder);
			return true;
		};
		for (const path of [...result.made].sort()) {
			const now = store.at(path);
			if (now === undefined && reachable(path)) store.mkdir(path);
			else if (now?.entry.kind !== "directory") kept.push(`${path} was not made a folder: something else is there`);
		}
		for (const { path, from } of sent) {
			const now = store.at(path);
			if (now !== undefined && !given.has(path)) kept.push(`${path} was not replaced: it is there already, and this script was not given it`);
			else if (now?.entry.kind === "directory" || !reachable(path)) kept.push(`${path} was not saved: another command put something else there meanwhile`);
			else {
				store.rename(from, path, writer);
				if (now?.entry.kind === "file") store.setMode(path, now.entry.mode);
			}
		}
		for (const { path, target } of result.links) {
			const now = store.at(path);
			if (now === undefined && reachable(path)) store.symlink(target, path);
			else if (!linked.has(path) || now === undefined) kept.push(`${path} was not linked: something else is there`);
		}
		return kept;
	});
}
