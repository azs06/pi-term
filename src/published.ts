import { WORKERS_BUILDS_APP } from "./deploy/status.ts";

/*
 * What a chat put online, for the strip above its composer (the app's PublishedChip): the hosted apps (src/apps/) and
 * shared files (src/files/) the agent published in it, and a coding session's branch preview (a Cloudflare Workers
 * Build's preview URL). Apps and files are recorded by name as their tools run; GET /published answers from what is
 * live now (R2), so one deleted elsewhere (the Artifacts page, another chat, the agent) drops out. A branch preview is
 * read from the session's branch's check runs on GitHub: Cloudflare's, so the user can open it but not take it down
 * from here (Cloudflare keeps a branch's alias until its own limit drops it; its dashboard manages it).
 */

export type PublishedRecord = { readonly kind: "app" | "file"; readonly key: string; readonly at: number };

/** The most records a chat keeps (newest first). */
export const MAX_PUBLISHED = 50;

const recordKey = (conversationId: number) => `published:${conversationId}`;

/** What a chat published, newest first. */
export function publishedRecords(kv: SyncKvStorage, conversationId: number): PublishedRecord[] {
	return kv.get<PublishedRecord[]>(recordKey(conversationId)) ?? [];
}

/** Keep that a chat published an app (by name) or a file (by id): newest first, once each. */
export function recordPublished(kv: SyncKvStorage, conversationId: number, kind: PublishedRecord["kind"], key: string, now = Date.now()): void {
	const rest = publishedRecords(kv, conversationId).filter((record) => !(record.kind === kind && record.key === key));
	kv.put(recordKey(conversationId), [{ kind, key, at: now }, ...rest].slice(0, MAX_PUBLISHED));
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
 * A branch's preview among its head's check runs: a Workers Build's "Preview Alias URL" (stable for the branch), else
 * its "Preview URL" (this version's). A build still running says the alias of the last one only once it is done, so
 * a building run without a URL in its summary is none.
 */
export function branchPreview(runs: readonly CheckRun[]): BranchPreview | undefined {
	for (const run of runs) {
		if (run.app?.slug !== WORKERS_BUILDS_APP) continue;
		const text = `${run.output?.summary ?? ""}\n${run.output?.text ?? ""}`;
		const url = /Preview Alias URL:\s*(https:\/\/\S+)/i.exec(text)?.[1] ?? /Preview URL:\s*(https:\/\/\S+)/i.exec(text)?.[1];
		if (url === undefined) continue;
		const state = run.status !== "completed" ? "building" : run.conclusion === "success" ? "ready" : "failed";
		const buildUrl = run.details_url || run.html_url || undefined;
		return { url: url.replace(/[).,]+$/, ""), name: run.name ?? "Workers Builds", state, ...(buildUrl ? { buildUrl } : {}) };
	}
	return undefined;
}
