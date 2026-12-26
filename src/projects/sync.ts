import { PROJECTS_FOLDER, quote } from "../cloud/workspace.ts";
import { projectPath } from "./projects.ts";

/**
 * A folder project's copy on the cloud machine, at ~/cloud/projects/<slug> (README "Projects"). R2 holds the master
 * copy (files.ts); the AgentDO puts the folder on the machine before a run's first command (sync-down), and copies
 * what the run changed back, file by file, when it ends and before the machine stops (write-back). Each side is
 * compared with the base, the MD5s the machine was last given or wrote back, so a change on either side is seen as
 * one. Every script here runs from ~/cloud (the cloud runner's grant), and moves files through one-time URLs
 * (`/runner/project/<token>`); the machine never holds a credential. Pure: the AgentDO runs the scripts.
 */

/** What a file at a path is on one side: its MD5, or absent. */
export type Side = ReadonlyMap<string, string>;
export type Base = Readonly<Record<string, string>>;

/** Files past this stay on the machine (one Worker request carries a file). The same as MAX_PROJECT_FILE_BYTES. */
const MACHINE_FILE_BYTES = 95 * 1024 * 1024;
/** Files per script, so a big folder's sync is several calls. */
export const SYNC_BATCH = 100;
export const SCAN_TIMEOUT_S = 120;
export const UPLOAD_TIMEOUT_S = 10 * 60;
export const DOWNLOAD_TIMEOUT_S = 6 * 60;
export const CLONE_TIMEOUT_S = 15 * 60;

const folder = (slug: string) => `${PROJECTS_FOLDER}/${slug}`;

/** A folder's half-finished download (downloadScript): a file, never a folder of that name. */
const PART = ".pi-term-part";
/** For `find`: folders (or links to them) that are installed again. A plain file of that name is not one. */
const INSTALLED = "\\( -name node_modules -o -name __pycache__ \\) ! -type f";
/** For `find`: names with a line break or a carriage return, which a list of lines can't carry. */
const BREAKS = `\\( -name "$(printf '*\\n*')" -o -name "$(printf '*\\r*')" \\)`;
/** For `find`: print `<word> <path>` for each, its breaks as `?`. */
const say = (word: string) => `-exec sh -c 'for f; do printf "${word} %s\\n" "$(printf %s "\${f#./}" | tr "\\n\\r" "??")"; done' sh {} +`;

/**
 * List the folder's files on the machine: `<md5> <size> <path>` per line, `-` for the MD5 of a file too big to copy
 * back, `skip <path>` for a file or folder whose name has a line break; then `done`. Or only `absent`, when the folder
 * isn't there. Dotfiles, node_modules, __pycache__ and half-finished downloads stay out. A file missing from the list
 * is taken for one the agent deleted, so whatever can't be read (the folder, one in it, one file) fails the script; a
 * folder it may list but not enter is checked for, as `find` can pass over its files without a word.
 */
export function scanScript(slug: string): string {
	const there = (path: string) => `[ -e ${path} ] || [ -L ${path} ]`;
	return [
		`cd ${quote(folder(slug))} 2>/dev/null || { if ${there(PROJECTS_FOLDER)}; then cd ${PROJECTS_FOLDER} || exit 2; if ${there(quote(`./${slug}`))}; then echo "the folder can't be opened"; exit 2; fi; fi; echo absent; exit 0; };`,
		"export LC_ALL=C;",
		`find . -mindepth 1 \\( -name '.*' -o ${INSTALLED} \\) -prune -o ${BREAKS} -prune ${say("skip")} -o -type f ! -name '*${PART}' -exec sh -c 'bad=0; for f; do if s=$(wc -c < "$f") && s=$((s)); then if [ "$s" -gt ${MACHINE_FILE_BYTES} ]; then printf -- "- %s %s\\n" "$s" "\${f#./}"; elif m=$(md5sum < "$f"); then printf "%s %s %s\\n" "\${m%% *}" "$s" "\${f#./}"; else bad=1; fi; else bad=1; fi; done; exit $bad' sh {} + -o -type d -exec sh -c 'bad=0; for d; do [ -r "$d" ] && [ -x "$d" ] || { echo "$d: this folder can not be opened"; bad=1; }; done; exit $bad' sh {} + &&`,
		"echo done",
	].join("\n");
}

/**
 * What scans of ~/cloud/projects leave out, before the machine is replaced: `dir <name>` per folder there, `skip <path>`
 * per hidden file or folder, link, special file, name with a line break, or file in no folder; then `done`. node_modules
 * and __pycache__ are left unsaid (they are installed again), and so are half-finished downloads.
 */
export function unsyncedScript(): string {
	return [
		`[ -e ${PROJECTS_FOLDER} ] || [ -L ${PROJECTS_FOLDER} ] || { echo done; exit 0; };`,
		`cd ${PROJECTS_FOLDER} || exit 2;`,
		"export LC_ALL=C;",
		`find . -mindepth 1 -maxdepth 1 -type d ! -name '.*' ! ${BREAKS} ${say("dir")} &&`,
		`find . -mindepth 1 -maxdepth 1 -type f ! -name '.*' ! ${BREAKS} ${say("skip")} &&`,
		`find . -mindepth 1 ${INSTALLED} -prune -o \\( -name '.*' -o ${BREAKS} -o ! -type d ! -type f \\) -prune ${say("skip")} &&`,
		"echo done",
	].join("\n");
}

/** `done`: the whole list came, and nothing else did. */
export function parseUnsynced(text: string): { readonly done: boolean; readonly folders: string[]; readonly skipped: string[] } {
	const lines = text.split("\n");
	const whole = lines.pop() === "" && lines.pop() === "done" && lines.every((line) => /^(?:dir|skip) [^]/.test(line));
	const of = (word: string) => lines.filter((line) => line.startsWith(`${word} `)).map((line) => line.slice(word.length + 1));
	return { done: whole, folders: of("dir"), skipped: of("skip") };
}

export type Scan = {
	readonly absent: boolean;
	readonly files: Map<string, string>;
	/** Files over 95 MB: they stay on the machine. */
	readonly big: string[];
	/** Paths a folder project can't hold (projectPath): they stay on the machine. */
	readonly bad: string[];
};

/** scanScript's list. Throws unless all of it came and every line reads: a file it lost would be deleted in R2. */
export function parseScan(text: string): Scan {
	const scan: Scan = { absent: false, files: new Map(), big: [], bad: [] };
	if (text === "absent\n") return { ...scan, absent: true };
	const lines = text.split("\n");
	if (lines.pop() !== "" || lines.pop() !== "done") throw new Error("the list of its files is incomplete");
	for (const line of lines) {
		if (/^skip [^]/.test(line)) {
			scan.bad.push(line.slice("skip ".length));
			continue;
		}
		// [^], not `.`: a name may hold a character that `.` takes for a line's end.
		const match = line.match(/^([0-9a-f]{32}|-) (\d+) ([^]+)$/);
		if (match === null) throw new Error(`the list of its files has a line that can't be read (${JSON.stringify(line.slice(0, 200))})`);
		const [, md5, , path] = match;
		if (projectPath(path) === undefined) scan.bad.push(path);
		else if (md5 === "-") scan.big.push(path);
		else scan.files.set(path, md5);
	}
	return scan;
}

/**
 * Where the machine's version of `path` goes when the user changed it too: beside it, as "<stem> (cloud machine)<ext>",
 * then "(cloud machine 2)", and so on, never a name in `taken`.
 */
export function conflictName(path: string, taken: ReadonlySet<string>): string {
	const slash = path.lastIndexOf("/");
	const dir = path.slice(0, slash + 1);
	const base = path.slice(slash + 1);
	const dot = base.lastIndexOf(".");
	const [stem, ext] = dot > 0 ? [base.slice(0, dot), base.slice(dot)] : [base, ""];
	for (let n = 1; ; n++) {
		const name = `${dir}${stem} (cloud machine${n === 1 ? "" : ` ${n}`})${ext}`;
		if (!taken.has(name)) return name;
	}
}

/** One upload of a write-back: the machine's file at `path` to R2's `target` (`conflictName(path)` for a conflict). */
export type Upload = { readonly path: string; readonly target: string; readonly conflict: boolean };
export type WriteBackPlan = {
	readonly uploads: readonly Upload[];
	/** Deleted on the machine and unchanged in R2: deleted in R2 too (to its trash). */
	readonly deletes: readonly string[];
	/** The base once every upload and delete is done; a failed upload keeps its old entry instead. */
	readonly base: Base;
};

/**
 * What to copy back (README "Projects"): a file the machine changed and the user didn't is uploaded; one both changed
 * (or the user deleted while the agent edited it) keeps the user's version under its name, and the machine's is saved
 * beside it; a file deleted on the machine and unchanged in R2 is deleted there. `held`: paths left as they are (files
 * too big to copy back). The base keeps a conflict's machine MD5 at `path`, so the sync-down after it puts the user's
 * version (or its deletion) on the machine, and nothing for the conflict copy, which the machine lacks: no later
 * write-back may take it for a file the machine deleted.
 */
export function planWriteBack(base: Base, machine: Side, r2: Side, held: ReadonlySet<string> = new Set()): WriteBackPlan {
	const uploads: Upload[] = [];
	const deletes: string[] = [];
	const next: Record<string, string> = { ...base };
	const taken = new Set([...machine.keys(), ...r2.keys()]);
	for (const [path, m] of machine) {
		if (held.has(path)) continue;
		const b = base[path];
		const r = r2.get(path);
		if (m === b) continue;
		if (r === b) {
			uploads.push({ path, target: path, conflict: false });
			next[path] = m;
		} else if (r === m) {
			next[path] = m;
		} else {
			const target = conflictName(path, taken);
			taken.add(target);
			uploads.push({ path, target, conflict: true });
			next[path] = m;
		}
	}
	for (const [path, b] of Object.entries(base)) {
		if (machine.has(path) || held.has(path)) continue;
		const r = r2.get(path);
		if (r === b) {
			deletes.push(path);
			delete next[path];
		} else if (r === undefined) {
			// Deleted on both sides.
			delete next[path];
		}
	}
	return { uploads, deletes, base: next };
}

export type SyncDownPlan = {
	readonly downloads: readonly string[];
	/** Deleted in R2 and unchanged on the machine: deleted there too. */
	readonly deletes: readonly string[];
};

/**
 * What to put on the machine, after a write-back (or, on a machine that has no base yet, with `base` {}): every R2 file
 * the machine lacks or has otherwise, and the deletion of files the user deleted that the machine still has as it was
 * given them. `held`: paths left as they are (a write-back that could not upload them, files too big to copy back).
 */
export function planSyncDown(base: Base, machine: Side, r2: Side, held: ReadonlySet<string> = new Set()): SyncDownPlan {
	const downloads = [...r2].filter(([path, r]) => !held.has(path) && machine.get(path) !== r).map(([path]) => path);
	const deletes = Object.entries(base)
		.filter(([path, b]) => !r2.has(path) && !held.has(path) && machine.get(path) === b)
		.map(([path]) => path);
	return { downloads, deletes };
}

/**
 * The base once a sync-down ran: R2's MD5 for each file the machine now has as R2 does, the old entry for a path held
 * or that failed (a download, or a deletion the machine didn't confirm), and nothing for a file deleted on the machine
 * (or never given to it).
 */
export function baseAfterSyncDown(base: Base, machine: Side, r2: Side, got: ReadonlySet<string>, failed: ReadonlySet<string>, held: ReadonlySet<string> = new Set()): Record<string, string> {
	const next: Record<string, string> = {};
	for (const [path, r] of r2) {
		if (held.has(path) || failed.has(path)) {
			if (base[path] !== undefined) next[path] = base[path];
		} else if (got.has(path) || machine.get(path) === r) next[path] = r;
	}
	for (const path of [...held, ...failed]) if (!r2.has(path) && base[path] !== undefined) next[path] = base[path];
	return next;
}

export function batches<T>(items: readonly T[], size = SYNC_BATCH): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

/**
 * Upload each file to its URL; prints `put <n>` or `failed <n>` per file, numbered as given. `-g`: curl would otherwise
 * read [ ] { } in the file's name as a glob.
 */
export function uploadScript(slug: string, files: readonly { path: string; url: string }[]): string {
	return [
		`cd ${quote(folder(slug))} || exit 2;`,
		...files.map(({ path, url }, n) => `curl -fsS -g -T ${quote(`./${path}`)} ${quote(url)} -o /dev/null && printf 'put %s\\n' ${n} || printf 'failed %s\\n' ${n};`),
	].join("\n");
}

/**
 * Download each file from its URL into place (through a `.pi-term-part` file, so a cut-off download never leaves half a
 * file), then delete `deletes`; prints `got <n>` or `failed <n>` per download, and `rm <n>` per file deleted (or not
 * there), numbered as given.
 */
export function downloadScript(slug: string, files: readonly { path: string; url: string }[], deletes: readonly string[] = []): string {
	return [
		`mkdir -p ${quote(folder(slug))} && cd ${quote(folder(slug))} || exit 2;`,
		...files.map(({ path, url }, n) => {
			const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
			const part = quote(`./${path}${PART}`);
			return `mkdir -p ${quote(`./${dir}`)} && curl -fsS -g ${quote(url)} -o ${part} && mv -f ${part} ${quote(`./${path}`)} && printf 'got %s\\n' ${n} || printf 'failed %s\\n' ${n};`;
		}),
		...deletes.map((path, n) => `rm -f -- ${quote(`./${path}`)} && printf 'rm %s\\n' ${n};`),
	].join("\n");
}

export function doneLines(text: string, verb: "put" | "got" | "rm"): Set<number> {
	return new Set([...text.matchAll(new RegExp(`^${verb} (\\d+)$`, "gm"))].map((match) => Number(match[1])));
}

/**
 * Clone a GitHub project into ~/cloud/<owner>/<repo> unless it is there: into a hidden folder first, moved into place
 * whole, so the agent cloning it at the same moment finds either nothing or a whole clone. Prints `present` or
 * `cloned`; exits 3 when git failed. git reaches GitHub through pi-term's proxy (the runner sets it up), so no token.
 */
export function cloneScript(repo: string): string {
	const [owner, name] = repo.split("/");
	return [
		`[ -d ${quote(`${owner}/${name}/.git`)} ] && { echo present; exit 0; };`,
		`mkdir -p ${quote(owner)} && tmp=${quote(`${owner}/.${name}.pi-term-clone`)} && rm -rf "$tmp" && git clone --quiet ${quote(`https://github.com/${owner}/${name}.git`)} "$tmp" || exit 3;`,
		`mv -T "$tmp" ${quote(`${owner}/${name}`)} 2>/dev/null && echo cloned || { rm -rf "$tmp"; echo present; }`,
	].join("\n");
}
