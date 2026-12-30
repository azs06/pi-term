/**
 * Safely adds, updates, or removes folder grants in `~/.config/pi-term/access.jsonc` (used by `runner/install.sh
 * --grant` / `--grant-read`, `pt grant`, or directly via `node runner/grant-cli.ts <access.jsonc> <read|read-write>
 * <path> ...`), and by the runner when the authenticated user takes one away in the web UI, which can open none.
 *
 * Preserves user comments in JSONC, skips writes on no-op, guards against protected paths and the runner's own checkout
 * (automatically keeping the runner's checkout read-only under most-specific-grant-wins when a parent working folder is
 * granted read-write), validates the resulting policy with `policyFrom`, creates new directories, and writes
 * atomically (mode 0600), one writer at a time.
 */
import { accessSync, chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { COPIES } from "./git-guard.ts";
import { canonical, type FolderAccess, parseJsonc, policyFrom, within } from "./access.ts";
import { CHECKOUT } from "./root.ts";

export type GrantSpec = { readonly path: string; readonly access: FolderAccess; readonly note?: string };
export type GrantResult = { readonly added: GrantSpec[]; readonly updated: GrantSpec[]; readonly warnings: string[] };
export type RemoveGrantResult = { readonly removed: string | undefined; readonly warnings: string[] };

type FolderEntry = { path: string; access: FolderAccess; note?: string };
/** What changes in an entry that is there. */
type FolderUpdate = { readonly access: FolderAccess; readonly note?: string };
type AccessFile = { folders?: FolderEntry[]; [key: string]: unknown };

export function expandWithHome(path: string, home: string): string {
	if (path === "~") return home;
	if (path.startsWith("~/")) return join(home, path.slice(2));
	return path;
}

/** `absPath` as access.jsonc spells it: `~/...` inside the home folder. */
export function tildePath(absPath: string, home: string): string {
	const cleanHome = canonical(home).replace(/\/+$/, "");
	const cleanPath = canonical(absPath).replace(/\/+$/, "");
	if (cleanPath === cleanHome) return "~";
	if (cleanPath.startsWith(`${cleanHome}/`)) return `~/${cleanPath.slice(cleanHome.length + 1)}`;
	return absPath;
}

/** Normalize and validate one grant path: must be absolute, `~`, or `~/...`, with no `..` traversal or null bytes. */
export function normalizeGrantPath(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed === "" || trimmed.includes("\0") || !(trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("/"))) {
		throw new Error(`grant path "${raw}" must be absolute or start with ~/`);
	}
	if (trimmed.split("/").includes("..")) {
		throw new Error(`grant path "${raw}" must not contain ".."`);
	}
	return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

/** Nearest enclosing git worktree root (directory or `.git` file) for `target`, or `undefined`. */
function enclosingGitRepo(target: string): string | undefined {
	let dir = target;
	for (;;) {
		if (existsSync(join(dir, ".git"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

type Token = { readonly kind: "string" | "punct" | "other"; readonly start: number; readonly end: number; readonly text: string };

/** Minimal JSONC tokenizer skipping whitespace, `//` line comments, and `/* ... *\/` block comments. */
function tokenizeJsonc(source: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < source.length) {
		const ch = source[i]!;
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (ch === "/" && source[i + 1] === "/") {
			i += 2;
			while (i < source.length && source[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && source[i + 1] === "*") {
			i += 2;
			while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
			i += 2;
			continue;
		}
		if (ch === '"') {
			const start = i++;
			while (i < source.length) {
				if (source[i] === "\\") i += 2;
				else if (source[i] === '"') {
					i++;
					break;
				} else i++;
			}
			tokens.push({ kind: "string", start, end: i, text: source.slice(start, i) });
			continue;
		}
		if ("{}[]:,".includes(ch)) {
			tokens.push({ kind: "punct", start: i, end: i + 1, text: ch });
			i++;
			continue;
		}
		const start = i;
		while (i < source.length && !/[\s{}[\]:,"/]/.test(source[i]!)) i++;
		tokens.push({ kind: "other", start, end: i, text: source.slice(start, i) });
	}
	return tokens;
}

function formatEntry(grant: GrantSpec): string {
	const parts = [`"path": ${JSON.stringify(grant.path)}`, `"access": ${JSON.stringify(grant.access)}`];
	if (grant.note) parts.push(`"note": ${JSON.stringify(grant.note)}`);
	return `{ ${parts.join(", ")} }`;
}

/**
 * Surgically update existing `"folders"` entries' `"access"` and `"note"` strings, remove named entries, and/or append new entries
 * inside the top-level `"folders"` array while preserving all surrounding JSONC comments, formatting, and keys.
 */
function patchFoldersJsonc(
	source: string,
	updates: ReadonlyMap<string, FolderUpdate>,
	additions: readonly GrantSpec[],
	removals: ReadonlySet<string> = new Set(),
): string | undefined {
	const tokens = tokenizeJsonc(source);
	if (tokens[0]?.text !== "{") return undefined;
	let depth = 0;
	let openBracket = -1;
	let closeBracket = -1;
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i]!;
		if (tok.text === "{" || tok.text === "[") {
			depth++;
			continue;
		}
		if (tok.text === "}" || tok.text === "]") {
			depth--;
			continue;
		}
		if (depth === 1 && tok.kind === "string" && JSON.parse(tok.text) === "folders" && tokens[i + 1]?.text === ":" && tokens[i + 2]?.text === "[") {
			openBracket = i + 2;
			let arrDepth = 0;
			for (let j = openBracket; j < tokens.length; j++) {
				if (tokens[j]!.text === "[" || tokens[j]!.text === "{") arrDepth++;
				else if (tokens[j]!.text === "]" || tokens[j]!.text === "}") {
					arrDepth--;
					if (arrDepth === 0) {
						closeBracket = j;
						break;
					}
				}
			}
			break;
		}
	}
	if (openBracket < 0 || closeBracket < 0) return undefined;

	type ElementSpan = {
		readonly objStart: number;
		readonly objEnd: number;
		readonly commaAfter?: Token;
		readonly pathValue?: string;
		readonly accessToken?: Token;
		readonly noteToken?: Token;
	};
	const elements: ElementSpan[] = [];
	let idx = openBracket + 1;
	while (idx < closeBracket) {
		if (tokens[idx]!.text === ",") {
			idx++;
			continue;
		}
		if (tokens[idx]!.text !== "{") return undefined;
		const objStart = idx;
		let objDepth = 0;
		let objEnd = -1;
		for (let j = objStart; j < closeBracket; j++) {
			if (tokens[j]!.text === "{" || tokens[j]!.text === "[") objDepth++;
			else if (tokens[j]!.text === "}" || tokens[j]!.text === "]") {
				objDepth--;
				if (objDepth === 0) {
					objEnd = j;
					break;
				}
			}
		}
		if (objEnd < 0) return undefined;

		let pathValue: string | undefined;
		let accessToken: Token | undefined;
		let noteToken: Token | undefined;
		let propDepth = 0;
		for (let j = objStart + 1; j < objEnd; j++) {
			const t = tokens[j]!;
			if (t.text === "{" || t.text === "[") {
				propDepth++;
				continue;
			}
			if (t.text === "}" || t.text === "]") {
				propDepth--;
				continue;
			}
			if (propDepth === 0 && t.kind === "string" && tokens[j + 1]?.text === ":" && tokens[j + 2]?.kind === "string") {
				const key = JSON.parse(t.text) as string;
				if (key === "path") pathValue = JSON.parse(tokens[j + 2]!.text) as string;
				else if (key === "access") accessToken = tokens[j + 2];
				else if (key === "note") noteToken = tokens[j + 2];
			}
		}
		const commaAfter = tokens[objEnd + 1]?.text === "," && objEnd + 1 < closeBracket ? tokens[objEnd + 1] : undefined;
		elements.push({ objStart, objEnd, commaAfter, pathValue, accessToken, noteToken });
		idx = commaAfter ? objEnd + 2 : objEnd + 1;
	}

	const edits: { start: number; end: number; replacement: string }[] = [];
	for (let i = 0; i < elements.length; i++) {
		const el = elements[i]!;
		if (el.pathValue !== undefined && removals.has(el.pathValue)) {
			const startTok = tokens[el.objStart]!;
			const endPos = el.commaAfter ? el.commaAfter.end : tokens[el.objEnd]!.end;
			// Remove the whole line if this element sits on its own line (preserving any unrelated comments on other lines).
			const lineStart = source.lastIndexOf("\n", startTok.start - 1) + 1;
			const nextNewline = source.indexOf("\n", endPos);
			const lineEnd = nextNewline < 0 ? source.length : nextNewline + 1;
			const onlyOnLine = /^[ \t]*$/.test(source.slice(lineStart, startTok.start)) && /^[ \t]*(\/\/[^\n]*)?\r?\n?$/.test(source.slice(endPos, lineEnd));
			if (onlyOnLine) edits.push({ start: lineStart, end: lineEnd, replacement: "" });
			else edits.push({ start: startTok.start, end: endPos, replacement: "" });
			continue;
		}
		if (el.pathValue !== undefined && el.accessToken !== undefined) {
			const next = updates.get(el.pathValue);
			if (next !== undefined) {
				const added = next.note !== undefined && el.noteToken === undefined ? `, "note": ${JSON.stringify(next.note)}` : "";
				edits.push({ start: el.accessToken.start, end: el.accessToken.end, replacement: JSON.stringify(next.access) + added });
				if (next.note !== undefined && el.noteToken !== undefined) edits.push({ start: el.noteToken.start, end: el.noteToken.end, replacement: JSON.stringify(next.note) });
			}
		}
	}

	if (additions.length > 0) {
		const kept = elements.filter((el) => el.pathValue === undefined || !removals.has(el.pathValue));
		const closeTok = tokens[closeBracket]!;
		const lastKept = kept.at(-1);
		const firstKept = kept[0];
		const lineIndent = (pos: number): string => {
			const lineStart = source.lastIndexOf("\n", pos - 1) + 1;
			const prefix = source.slice(lineStart, pos);
			return /^[ \t]*$/.test(prefix) ? prefix : "";
		};
		const closeIndent = lineIndent(closeTok.start);
		const elemIndent = firstKept !== undefined ? lineIndent(tokens[firstKept.objStart]!.start) || `${closeIndent}  ` : `${closeIndent || "  "}  `;
		const formatted = additions.map((g) => `${elemIndent}${formatEntry(g)}`).join(",\n");

		if (lastKept === undefined) {
			const inner = source.slice(tokens[openBracket]!.end, closeTok.start);
			if (/^[ \t\r\n]*$/.test(inner)) {
				edits.push({ start: tokens[openBracket]!.end, end: closeTok.start, replacement: `\n${formatted}\n${closeIndent}` });
			} else {
				const closeLineStart = source.lastIndexOf("\n", closeTok.start - 1) + 1;
				const insertAt = /^[ \t]*$/.test(source.slice(closeLineStart, closeTok.start)) ? closeLineStart : closeTok.start;
				const lead = insertAt > 0 && source[insertAt - 1] !== "\n" ? "\n" : "";
				const trail = insertAt === closeTok.start ? `\n${closeIndent}` : "\n";
				edits.push({ start: insertAt, end: insertAt, replacement: `${lead}${formatted}${trail}` });
			}
		} else {
			const endPos = tokens[lastKept.objEnd]!.end;
			const closeLineStart = source.lastIndexOf("\n", closeTok.start - 1) + 1;
			const insertAt = /^[ \t]*$/.test(source.slice(closeLineStart, closeTok.start)) ? closeLineStart : closeTok.start;
			const lead = insertAt > 0 && source[insertAt - 1] !== "\n" ? "\n" : "";
			const trail = insertAt === closeTok.start ? `\n${closeIndent}` : "\n";
			if (!lastKept.commaAfter && endPos === insertAt) {
				edits.push({ start: insertAt, end: insertAt, replacement: `,${lead}${formatted}${trail}` });
			} else {
				if (!lastKept.commaAfter) edits.push({ start: endPos, end: endPos, replacement: "," });
				edits.push({ start: insertAt, end: insertAt, replacement: `${lead}${formatted}${trail}` });
			}
		}
	}

	edits.sort((a, b) => b.start - a.start || b.end - a.end);
	let result = source;
	for (const edit of edits) {
		result = result.slice(0, edit.start) + edit.replacement + result.slice(edit.end);
	}
	return result;
}

/** The config as it is, or an error that names the file. */
function readAccess(accessFile: string, text: string): AccessFile & { folders: FolderEntry[] } {
	let parsed: unknown;
	try {
		parsed = parseJsonc(text);
	} catch (error) {
		throw new Error(`${accessFile} is not valid JSON: ${(error as Error).message}`, { cause: error });
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${accessFile} must be a JSON object`);
	const { folders } = parsed as AccessFile;
	if (!Array.isArray(folders)) throw new Error(`${accessFile}: "folders" must be a list`);
	return { ...parsed, folders };
}

/** A change takes milliseconds: a lock this old is a crash's. */
const LOCK_STALE_MS = 5_000;

function stale(lock: string): boolean {
	const since = statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
	return since !== undefined && Date.now() - since > LOCK_STALE_MS;
}

/** One at a time, and looking again: another that found it stale too may have replaced it with its own by now. */
function clearStale(lock: string): void {
	const clearing = `${lock}.stale`;
	try {
		closeSync(openSync(clearing, "wx", 0o600));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		// Left by a crash in turn, it goes the same way; two at that at once is as unlikely as it gets.
		if (stale(clearing)) rmSync(clearing, { force: true });
		return;
	}
	try {
		if (stale(lock)) rmSync(lock, { force: true });
	} finally {
		rmSync(clearing, { force: true });
	}
}

/** Runs `change` with no other writer between its reading the file and its writing it: `pt grant`, the runner, install.sh. */
function alone<T>(accessFile: string, change: () => T): T {
	const file = canonical(accessFile);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const lock = `${file}.lock`;
	const giveUp = Date.now() + 3 * LOCK_STALE_MS;
	for (;;) {
		try {
			closeSync(openSync(lock, "wx", 0o600));
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (Date.now() > giveUp) throw new Error(`${accessFile} is being changed by another program. If not, delete ${lock}`, { cause: error });
		}
		if (stale(lock)) clearStale(lock);
		else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
	}
	try {
		return change();
	} finally {
		rmSync(lock, { force: true });
	}
}

/** Why `folder` could not be made, or written in where it is there; undefined when it could. */
export function unmakeable(folder: string): string | undefined {
	for (let at = folder; ; at = dirname(at)) {
		try {
			if (!statSync(at).isDirectory()) return `${at} is not a folder`;
			accessSync(at, constants.W_OK | constants.X_OK);
			return undefined;
		} catch (error) {
			const { code } = error as NodeJS.ErrnoException;
			// In macOS's sandbox (`pt grant` run by a command) this asks of the folder itself, where making one inside is allowed.
			if (code === "EPERM") return undefined;
			if (code !== "ENOENT" && code !== "ENOTDIR") return `${at}: ${code}`;
			if (code === "ENOENT" && lstatSync(at, { throwIfNoEntry: false })) return `${at} is a symlink to nothing`;
		}
	}
}

/** `make`: folders to create once the config is known to be right, and before it grants them. */
function writeValidatedConfig(accessFile: string, stateDir: string, existingText: string | undefined, doc: AccessFile, rawUpdates: ReadonlyMap<string, FolderUpdate>, added: readonly GrantSpec[], removals: ReadonlySet<string>, warnings: string[], make: readonly string[] = [], { dryRun = false, keepText = false }: ApplyGrantOptions = {}): void {
	let nextText: string;
	if (existingText !== undefined) {
		const patched = patchFoldersJsonc(existingText, rawUpdates, added, removals);
		if (patched !== undefined && policyFrom(patched, accessFile, stateDir).summary.error === undefined) {
			nextText = patched;
		} else if (keepText) throw new Error(`could not patch ${accessFile} in place`);
		else {
			const header = [
				'// Folders the agent may use: "read" or "read-write". Everything else is denied. Edits apply to the next tool call.',
				'// "note" (optional) tells the agent what a folder is, e.g. "note": "your own source code".',
			].join("\n");
			nextText = `${header}\n${JSON.stringify(doc, null, 2)}\n`;
			if (!dryRun) writeFileSync(`${accessFile}.bak`, existingText, { mode: 0o600 });
			warnings.push(`warning: could not patch ${accessFile} in place; saved a backup at ${accessFile}.bak`);
		}
	} else {
		const header = [
			'// Folders the agent may use: "read" or "read-write". Everything else is denied. Edits apply to the next tool call.',
			'// "note" (optional) tells the agent what a folder is, e.g. "note": "your own source code".',
		].join("\n");
		nextText = `${header}\n${JSON.stringify(doc, null, 2)}\n`;
	}

	const checked = policyFrom(nextText, accessFile, stateDir);
	if (checked.summary.error !== undefined) throw new Error(checked.summary.error);
	if (dryRun) {
		for (const folder of make) {
			const why = unmakeable(folder);
			if (why !== undefined) throw new Error(`not granted: could not make ${folder} (${why})`);
		}
		return;
	}

	for (const folder of make) {
		try {
			mkdirSync(folder, { recursive: true });
		} catch (error) {
			throw new Error(`not granted: could not make ${folder} (${(error as NodeJS.ErrnoException).code})`, { cause: error });
		}
	}
	// A symlink (to a dotfiles folder, say) stays one.
	const file = canonical(accessFile);
	const temp = join(dirname(file), `.access.${process.pid}.tmp`);
	writeFileSync(temp, nextText, { mode: 0o600 });
	renameSync(temp, file);
	chmodSync(file, 0o600);
}

export type ApplyGrantOptions = {
	/** Only throw what would be wrong with them; change nothing. */
	readonly dryRun?: boolean;
	/** Throw where the file can't be changed in place, with its comments kept, rather than write it anew. */
	readonly keepText?: boolean;
};

/**
 * Apply `grants` to `accessFile` (creating it with `~/workspace` read-write if absent), validate via `policyFrom`, and
 * write atomically (mode 0600). Returns the paths added/updated and any safety warnings.
 */
export function applyGrants(accessFile: string, ...rest: ApplyArguments): GrantResult {
	return alone(accessFile, () => applyGrantsNow(accessFile, ...rest));
}

type ApplyArguments = [grants: readonly GrantSpec[], stateDir?: string, home?: string, runnerDir?: string, options?: ApplyGrantOptions];

function applyGrantsNow(
	accessFile: string,
	grants: readonly GrantSpec[],
	stateDir = dirname(accessFile),
	home = homedir(),
	runnerDir: string | undefined = CHECKOUT,
	options?: ApplyGrantOptions,
): GrantResult {
	if (grants.length === 0) return { added: [], updated: [], warnings: [] };
	const normalized: GrantSpec[] = grants.map((grant) => ({
		path: normalizeGrantPath(grant.path),
		access: grant.access,
		...(grant.note ? { note: grant.note.trim().slice(0, 200) } : {}),
	}));
	const existingText = existsSync(accessFile) ? readFileSync(accessFile, "utf8") : undefined;
	let doc: AccessFile;
	if (existingText !== undefined) {
		doc = readAccess(accessFile, existingText);
		doc.folders = doc.folders!.map((entry) => ({ ...entry }));
	} else {
		doc = { folders: [{ path: "~/workspace", access: "read-write" }] };
	}

	const baseline = policyFrom(existingText ?? JSON.stringify(doc), accessFile, stateDir);
	const runnerCanon = runnerDir ? canonical(runnerDir) : undefined;
	const workspaceCanon = canonical(expandWithHome("~/workspace", home));
	const warnings: string[] = [];
	const effectiveQueue: GrantSpec[] = [...normalized];

	for (const grant of normalized) {
		const target = canonical(expandWithHome(grant.path, home));
		const denied = baseline.deny.find((root) => within(target, root));
		if (denied !== undefined) {
			throw new Error(`refusing to grant ${grant.path}: inside protected path ${denied}`);
		}
		const kept = grant.access === "read-write" ? baseline.readOnly.find((root) => within(target, root)) : undefined;
		if (kept !== undefined) throw new Error(`refusing read-write grant on ${grant.path}: ${kept} is always read-only for the agent`);
		if (grant.access === "read-write" && runnerCanon !== undefined) {
			// Direct read-write on the runner's own checkout (or inside it) is always refused.
			if (within(target, runnerCanon)) {
				throw new Error(
					`refusing read-write grant on ${grant.path}: it is inside the runner's own checkout (${runnerCanon}), which runs unsandboxed. Grant ~/pi-term-sessions for coding sessions.`,
				);
			}
			// Granting a parent working folder (e.g. ~/code) that contains the runner's checkout is safe under
			// most-specific-grant-wins as long as the runner's checkout is explicitly kept read-only.
			if (within(runnerCanon, target)) {
				const alreadyReadOnly = doc.folders!.some((e) => typeof e?.path === "string" && canonical(expandWithHome(e.path, home)) === runnerCanon && e.access === "read");
				const alreadyQueued = effectiveQueue.some((g) => canonical(expandWithHome(g.path, home)) === runnerCanon && g.access === "read");
				if (!alreadyReadOnly && !alreadyQueued) {
					const runnerDisplay = tildePath(runnerCanon, home);
					effectiveQueue.push({ path: runnerDisplay, access: "read", note: "Read-only: the runner runs from it" });
					warnings.push(`kept ${runnerDisplay} read-only because the runner runs from it`);
				}
			}
		}
	}

	const added: GrantSpec[] = [];
	const updated: GrantSpec[] = [];
	const rawUpdates = new Map<string, FolderUpdate>();
	for (const grant of effectiveQueue) {
		const target = canonical(expandWithHome(grant.path, home));
		const matching = doc.folders!.filter((entry) => typeof entry?.path === "string" && canonical(expandWithHome(entry.path, home)) === target);
		if (matching.length > 0) {
			let changed = false;
			for (const existing of matching) {
				if (existing.access !== grant.access || (grant.note !== undefined && existing.note !== grant.note)) {
					if (!changed && existing.access !== grant.access && target === workspaceCanon && grant.access === "read") {
						warnings.push("warning: downgrading ~/workspace to read-only will stop workspace sync on this machine");
					}
					if (existing.access === "read" && grant.access === "read-write" && grant.note === undefined && typeof existing.note === "string" && /read-?only/i.test(existing.note)) {
						warnings.push(`warning: ${existing.path} was upgraded to read-write, but its note still says "${existing.note}"`);
					}
					existing.access = grant.access;
					if (grant.note !== undefined) existing.note = grant.note;
					rawUpdates.set(existing.path, grant);
					changed = true;
				}
			}
			if (changed) updated.push(grant);
		} else {
			doc.folders!.push({ path: grant.path, access: grant.access, ...(grant.note ? { note: grant.note } : {}) });
			added.push(grant);
		}
		if (grant.access === "read-write") {
			const gitRoot = enclosingGitRepo(target);
			if (gitRoot !== undefined) {
				warnings.push(
					`note: ${grant.path} is inside git repository ${gitRoot} (for isolated session clones instead of editing this checkout directly, also grant ~/pi-term-sessions)`,
				);
			}
		}
	}

	// No-op: leave the existing file and its comments completely untouched.
	if (existingText !== undefined && added.length === 0 && updated.length === 0) {
		return { added, updated, warnings };
	}

	const make = [...added, ...updated].filter((grant) => grant.access === "read-write").map((grant) => expandWithHome(grant.path, home));
	writeValidatedConfig(accessFile, stateDir, existingText, doc, rawUpdates, added, new Set(), warnings, make.filter((folder) => !existsSync(folder)), options);
	return { added, updated, warnings };
}

/**
 * Remove a granted folder from `accessFile` (preserving comments and other entries). Refuses removing `~/workspace`
 * or removing a read-only entry that protects the runner's own checkout inside a writable parent.
 */
export function removeGrant(accessFile: string, ...rest: RemoveArguments): RemoveGrantResult {
	if (!existsSync(accessFile)) return { removed: undefined, warnings: [] };
	return alone(accessFile, () => removeGrantNow(accessFile, ...rest));
}

export type RemoveGrantOptions = {
	/** Refuse taking a read-only rule out of a read-write folder, which would let the agent change what is there: for the web. */
	readonly narrowOnly?: boolean;
};

type RemoveArguments = [rawPath: string, stateDir?: string, home?: string, runnerDir?: string, options?: RemoveGrantOptions];

function removeGrantNow(
	accessFile: string,
	rawPath: string,
	stateDir = dirname(accessFile),
	home = homedir(),
	runnerDir: string | undefined = CHECKOUT,
	options: RemoveGrantOptions = {},
): RemoveGrantResult {
	const path = normalizeGrantPath(rawPath);
	const target = canonical(expandWithHome(path, home));
	const workspaceCanon = canonical(expandWithHome("~/workspace", home));
	if (target === workspaceCanon) {
		throw new Error("cannot remove ~/workspace: it is required for workspace sync");
	}
	const existingText = readFileSync(accessFile, "utf8");
	const doc = readAccess(accessFile, existingText);
	const matches = doc.folders.filter((entry) => typeof entry?.path === "string" && canonical(expandWithHome(entry.path, home)) === target);
	if (matches.length === 0) return { removed: undefined, warnings: [] };

	const matchSet = new Set(matches);
	const remaining = doc.folders.filter((entry) => !matchSet.has(entry));
	const hadReadOnly = matches.some((entry) => entry.access === "read");
	const parents = remaining.filter((entry) => typeof entry?.path === "string" && within(target, canonical(expandWithHome(entry.path, home))));
	const writableParent = parents.find((entry) => entry.access === "read-write");
	const runnerCanon = runnerDir ? canonical(runnerDir) : undefined;
	if (runnerCanon !== undefined && target === runnerCanon && hadReadOnly && writableParent !== undefined) {
		throw new Error(`cannot remove read-only grant on ${matches[0]!.path} while a parent folder is read-write (the runner runs from it)`);
	}

	// The nearest folder around it decides what the agent may do there then; one named twice is writable if either says so.
	const depth = (entry: FolderEntry) => canonical(expandWithHome(entry.path, home)).length;
	const nearest = Math.max(...parents.map(depth));
	const next = parents.find((entry) => entry.access === "read-write" && depth(entry) === nearest);
	if (options.narrowOnly && next !== undefined && matches.every((entry) => entry.access === "read")) {
		throw new Error(`${matches[0]!.path} is kept read-only inside ${next.path}. Without that the agent could change it, so do it on the device: pt grant remove ${matches[0]!.path}`);
	}

	const warnings: string[] = [];
	if (hadReadOnly && writableParent !== undefined) {
		warnings.push(`warning: removing read-only grant on ${matches[0]!.path} makes it writable via ${writableParent.path}`);
	} else if (parents.length > 0) {
		const parent = writableParent ?? parents[0]!;
		warnings.push(`warning: the agent can still ${parent === writableParent ? "read and write" : "read"} ${matches[0]!.path}, through ${parent.path}`);
	}
	doc.folders = remaining;
	writeValidatedConfig(accessFile, stateDir, existingText, doc, new Map(), [], new Set(matches.map((m) => m.path)), warnings);
	return { removed: matches[0]!.path, warnings };
}

/** Where PiTerm puts the copies that tasks work in. */
export const COPIES_FOLDER = `~/${COPIES}`;
/** In the state folder, once `openCopiesFolder` has opened it: a user who then removes it isn't given it again. */
const COPIES_OPENED = "copies-folder";

/**
 * Makes and opens `~/pi-term-sessions`, once on a machine, where no opened folder can hold copies (or `always`). For pt
 * and the runner as it starts, never for the web or the agent. Leaves alone an access.jsonc that isn't there, is invalid,
 * or can't be changed with its comments kept. Returns whether it opened it.
 */
export function openCopiesFolder(accessFile: string, stateDir = dirname(accessFile), home = homedir(), runnerDir: string | undefined = CHECKOUT, always = false): boolean {
	const marker = join(stateDir, COPIES_OPENED);
	if (existsSync(marker) || !existsSync(accessFile)) return false;
	const text = readFileSync(accessFile, "utf8");
	const policy = policyFrom(text, accessFile, stateDir);
	if (policy.summary.error !== undefined || policy.shell === "container") return false;
	const target = canonical(expandWithHome(COPIES_FOLDER, home));
	const workspace = canonical(expandWithHome("~/workspace", home));
	const holds = (path: string) => !within(path, workspace) && enclosingGitRepo(path) === undefined;
	if (policy.grants.some((grant) => grant.path === target || (!always && grant.write && holds(grant.path)))) return false;
	if (statSync(target, { throwIfNoEntry: false })?.isDirectory() === false) return false;
	const grant: GrantSpec[] = [{ path: COPIES_FOLDER, access: "read-write" }];
	try {
		applyGrants(accessFile, grant, stateDir, home, runnerDir, { dryRun: true, keepText: true });
	} catch {
		return false;
	}
	writeFileSync(marker, "", { mode: 0o600 });
	applyGrants(accessFile, grant, stateDir, home, runnerDir, { keepText: true });
	return true;
}
