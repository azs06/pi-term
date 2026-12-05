import { WORKERS_BUILDS_APP } from "./deploy/status.ts";

/*
 * What a chat put online, for the strip above its composer (the app's PublishedChip): the hosted apps (src/apps/) and
 * shared files (src/files/) the agent published in it, and a coding session's branch preview (a Cloudflare Workers
 * Build's preview URL). Apps and files are recorded by name as their tools run; GET /published answers from what is
 * live now (R2), so one deleted elsewhere (the Artifacts page, another chat, the agent) drops out. A branch preview is
 * read from the session's branch's check runs on GitHub: Cloudflare's, so the user can open it but not take it down
 * from here (Cloudflare keeps a branch's alias until its own limit drops it; its dashboard manages it). The strip shows
 * an artifact for 24 hours after its publish (the app decides, by `at`) unless the user hid it (`dismissedAt`, PATCH
 * /published); published again, it shows again.
 */

export type PublishedRecord = { readonly kind: "app" | "file"; readonly key: string; readonly at: number; readonly dismissedAt?: number };

/** The most records a chat keeps (newest first). */
export const MAX_PUBLISHED = 50;
/** The most a chat's strip shows (newest first): each costs R2 reads on every refresh. */
export const MAX_SHOWN = 20;

const recordKey = (conversationId: number) => `published:${conversationId}`;

/** What a chat published, newest first. */
export function publishedRecords(kv: SyncKvStorage, conversationId: number): PublishedRecord[] {
	return kv.get<PublishedRecord[]>(recordKey(conversationId)) ?? [];
}

/** Keep that a chat published an app (by name) or a file (by id): newest first, once each (republishing clears dismissal). */
export function recordPublished(kv: SyncKvStorage, conversationId: number, kind: PublishedRecord["kind"], key: string, now = Date.now()): void {
	const rest = publishedRecords(kv, conversationId).filter((record) => !(record.kind === kind && record.key === key));
	kv.put(recordKey(conversationId), [{ kind, key, at: now }, ...rest].slice(0, MAX_PUBLISHED));
}

/**
 * Mark a chat's published record hidden from its composer strip (`dismissed = true`), or bring it back (`dismissed = false`),
 * without touching the hosted artifact in R2. When `expectedAt` is given, only that exact publish timestamp is changed so a
 * stale hide can't dismiss a newer republish; bringing back preserves the original `at` so `sameIncarnation` stays intact.
 */
export function setPublishedDismissed(
	kv: SyncKvStorage,
	conversationId: number,
	kind: PublishedRecord["kind"],
	key: string,
	dismissed: boolean,
	expectedAt?: number,
	now = Date.now(),
): boolean {
	const records = publishedRecords(kv, conversationId);
	let changed = false;
	const next = records.map((record) => {
		if (record.kind !== kind || record.key !== key) return record;
		if (expectedAt !== undefined && record.at !== expectedAt) return record;
		changed = true;
		if (dismissed) return { kind: record.kind, key: record.key, at: record.at, dismissedAt: now };
		return { kind: record.kind, key: record.key, at: record.at };
	});
	if (changed) kv.put(recordKey(conversationId), next);
	return changed;
}

/** Drop records found gone (deleted elsewhere, or a name now another app's), so later refreshes don't read them again. */
export function dropPublished(kv: SyncKvStorage, conversationId: number, gone: readonly PublishedRecord[]): void {
	if (gone.length === 0) return;
	const kept = publishedRecords(kv, conversationId).filter((record) => !gone.some((dropped) => dropped.kind === record.kind && dropped.key === record.key && dropped.at === record.at));
	if (kept.length === 0) kv.delete(recordKey(conversationId));
	else kv.put(recordKey(conversationId), kept);
}

/**
 * Whether a record is of the app now under its name: one deleted and made again since (`createdAt`, its first publish,
 * after the record) is another app, which the chat's buttons must not act on. An app from before `createdAt` was kept
 * is taken as the same.
 */
export function sameIncarnation(record: PublishedRecord, app: { readonly createdAt?: number }): boolean {
	return app.createdAt === undefined || record.at >= app.createdAt;
}

/** Forget a chat's records (it was deleted). */
export function forgetPublished(kv: SyncKvStorage, conversationId: number): void {
	kv.delete(recordKey(conversationId));
}

type CheckRun = { name?: string; status?: string; conclusion?: string | null; details_url?: string | null; html_url?: string | null; app?: { slug?: string } | null; output?: { summary?: string | null; text?: string | null } | null };

/** A branch's preview, as the strip shows it. */
export type BranchPreview = {
	readonly url: string;
	/** "Workers Builds: <worker>": whose preview it is. */
	readonly name: string;
	readonly state: "building" | "ready" | "failed";
	/** The build on Cloudflare's dashboard (its log), else its check on GitHub. */
	readonly buildUrl?: string;
};

/**
 * The first label of a branch's Workers Builds alias host, as Cloudflare makes it: the branch lower-cased, every run of
 * other characters a dash, then "-<worker>" (pi/session on worker site: pi-session-site). Cloudflare may shorten the
 * branch's part to fit a host label, so a label is taken as the branch's when its part before "-<worker>" begins it.
 */
export function aliasLabel(branch: string, worker: string): string {
	return `${branch.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}-${worker}`;
}

function aliasIsBranch(url: string, branch: string, worker: string): boolean {
	let label: string;
	try {
		label = new URL(url).hostname.split(".")[0] ?? "";
	} catch {
		return false;
	}
	const wanted = aliasLabel(branch, worker);
	if (label === wanted) return true;
	const suffix = `-${worker}`;
	if (!label.endsWith(suffix)) return false;
	const part = label.slice(0, -suffix.length);
	return part.length > 0 && wanted.slice(0, -suffix.length).startsWith(part);
}

/**
 * A branch's preview among its head's check runs: a Workers Build's "Preview Alias URL" when it is this branch's (two
 * branches on one commit share its check runs, and an alias names the branch it was built for), else its "Preview URL",
 * the version built from this very commit, whichever branch built it. A build still running says no URL until it is
 * done: none then (previewPending says one is coming). Without `branch`, the alias is taken as it is.
 */
export function branchPreview(runs: readonly CheckRun[], branch?: string): BranchPreview | undefined {
	for (const run of runs) {
		if (run.app?.slug !== WORKERS_BUILDS_APP) continue;
		const text = `${run.output?.summary ?? ""}\n${run.output?.text ?? ""}`;
		const worker = (run.name ?? "").replace(/^Workers Builds:\s*/, "").trim();
		const alias = /Preview Alias URL:\s*(https:\/\/\S+)/i.exec(text)?.[1]?.replace(/[).,]+$/, "");
		const version = /Preview URL:\s*(https:\/\/\S+)/i.exec(text)?.[1]?.replace(/[).,]+$/, "");
		const url = alias !== undefined && (branch === undefined || worker === "" || aliasIsBranch(alias, branch, worker)) ? alias : version;
		if (url === undefined) continue;
		const state = run.status !== "completed" ? "building" : run.conclusion === "success" ? "ready" : "failed";
		const buildUrl = run.details_url || run.html_url || undefined;
		return { url, name: run.name ?? "Workers Builds", state, ...(buildUrl ? { buildUrl } : {}) };
	}
	return undefined;
}

/** Whether a Workers Build on the commit is still running: its preview's URL comes once it is done. */
export function previewPending(runs: readonly CheckRun[]): boolean {
	return runs.some((run) => run.app?.slug === WORKERS_BUILDS_APP && run.status !== "completed");
}
