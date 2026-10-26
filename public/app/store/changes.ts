/*
 * A coding session's changes (GET /git?session=<id>): its changed files against where its branch left the base, or
 * against HEAD, read from its checkout on a machine, else from GitHub. On a wide screen the Changes panel docks beside
 * the session's chat (prefs.changesOpen); on a phone it is a page over it (#changes?session=<id>).
 */
import { MEDIA, mediaQuery } from "../lib/media.ts";
import { patch } from "./app.ts";
import { authHeaders, qk, queryClient } from "./queries.ts";
import { goTo } from "./route.ts";

export type ChangeScope = "branch" | "uncommitted";
/** A changed file: git's status letter ("?" untracked), and its line counts when known (none for a binary file). */
export type ChangedFile = { code: string; path: string; added?: number; removed?: number };
export type SessionChanges = {
	branch: string;
	/** The branch it left: the repo's default branch when "HEAD". */
	base: string;
	scope: ChangeScope;
	/** Where they were read: the session's checkout on a machine, or the pushed branch on GitHub. */
	source: "mac" | "cloud" | "github";
	machine?: string;
	files: ChangedFile[];
	more: boolean;
};
export type FilePatch = { diff: string; cut: boolean };

/**
 * GET /git?session: an answer of the shape asked for, else an error. A 200 of another shape is one too: a server that
 * doesn't know `session` yet (the agent still on the version before it, just after a deploy) answers with the repos.
 */
async function ask<T>(session: number, scope: ChangeScope, path: string | undefined, shaped: (value: Record<string, unknown>) => boolean): Promise<T> {
	const query = new URLSearchParams({ session: String(session), scope, ...(path === undefined ? {} : { path }) });
	const response = await fetch(`/git?${query}`, { headers: authHeaders() });
	const result = (await response.json().catch(() => ({}))) as Record<string, unknown> & { error?: string };
	if (!response.ok) throw new Error(result.error ?? `The changes couldn't be read (${response.status}).`);
	if (!shaped(result)) throw new Error("The changes couldn't be read: the server answered something else. Reload to try again.");
	return result as T;
}

const isChanges = (value: Record<string, unknown>) => Array.isArray(value.files);
const isPatch = (value: Record<string, unknown>) => typeof value.diff === "string";

/**
 * The session's changed files in `scope`, asked again every 15 seconds while shown, and when its run ends. Not while
 * they can't be read (a branch not pushed, both machines off): the run's end asks again.
 */
export const changesQuery = (session: number, scope: ChangeScope) => ({
	queryKey: [...qk.changes(session), scope] as const,
	queryFn: () => ask<SessionChanges>(session, scope, undefined, isChanges),
	staleTime: 5_000,
	refetchInterval: (query: { state: { status: string } }) => (query.state.status === "error" ? false : 15_000),
	retry: false,
});

/**
 * One file's diff; keyed by its counts too, so a file that changed again is asked afresh. A change that keeps the
 * counts (a line replaced, an untracked file, which has none) is caught by refreshPatches after each listing.
 */
export const patchQuery = (session: number, scope: ChangeScope, file: ChangedFile) => ({
	queryKey: [...qk.changes(session), scope, file.path, file.added ?? -1, file.removed ?? -1] as const,
	queryFn: () => ask<FilePatch>(session, scope, file.path, isPatch),
	staleTime: 30_000,
	retry: false,
});

/** The diffs open in a session's list, asked again (the list was just read afresh: a file may have changed with the same counts). */
export function refreshPatches(session: number, scope: ChangeScope): void {
	void queryClient.invalidateQueries({ queryKey: [...qk.changes(session), scope], predicate: (query) => query.queryKey.length > 3 });
}

/** A session's run ended: its changes are asked for at once (the chip's too, which stops asking after a failure). */
export function refreshChanges(session: number): void {
	void queryClient.invalidateQueries({ queryKey: qk.changes(session) });
}

/** The changes page of a session (on a phone). */
export const changesHash = (session: number) => `#changes?${new URLSearchParams({ session: String(session) })}`;

/** Show a session's changes: the panel beside its chat on a wide screen, else the page over it. */
export function openChanges(session: number): void {
	if (mediaQuery(MEDIA.wide).matches) patch("prefs", { changesOpen: true });
	else goTo(changesHash(session));
}

export function closeChangesPanel(): void {
	patch("prefs", { changesOpen: false });
}

/** The branch a session left, for its line ("HEAD": the repo's default branch, its name not kept). */
export const baseName = (base: string) => (base === "HEAD" ? "the default branch" : base);

/** The totals of a list of changed files. */
export function totals(files: readonly ChangedFile[]): { added: number; removed: number } {
	return files.reduce((sum, file) => ({ added: sum.added + (file.added ?? 0), removed: sum.removed + (file.removed ?? 0) }), { added: 0, removed: 0 });
}
