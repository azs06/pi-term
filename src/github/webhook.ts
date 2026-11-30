/**
 * GitHub's webhook deliveries for the App (docs/github-app.md, "Webhooks"). The route is public, since GitHub can't log
 * in through Access, so every delivery must carry an HMAC signature made with the webhook secret. Only news about the
 * agent's own work gets through: CI that failed (or passes again) on one of its branches, a review on its pull request,
 * and the pull request being merged or closed. Its branches are not told by name: one is the agent's when it is an old
 * `pi/` one, one GitHub took from its push through pi-term, or the head of a pull request it opened (the AgentDO knows
 * which). Each is recorded for Today (src/activity/activity.ts), and is a card in its coding session's chat when it is a session's; Main's chat gets none (Main reads them with its `activity` tool). Nothing starts a turn, so the user decides what happens next. New commits on the pull request, or its reopening, only update the sidebar's list of the agent's PRs (prs.ts).
 * Names and quoted text in a card come from GitHub, not the user.
 */

import type { Account } from "./app.ts";

/** The entry kind of a GitHub card (a coding session's chat; the main chat's older ones); memory reads it as a notice (src/memory/log.ts). */
export const GITHUB_EVENT_KIND = "pt.github-event";
export type GitHubEventData = {
	readonly repo: string;
	readonly title: string;
	readonly text: string;
	readonly url: string;
	readonly at: number;
	/** What happened (src/activity/activity.ts ActivityOutcome): merged, closed, failed, passed, or a review's verdict. */
	readonly event?: string;
};

/** What a delivery says, once it passed the filter. */
export type GitHubNotice = {
	readonly repo: string;
	readonly branch: string;
	readonly title: string;
	readonly text: string;
	readonly url: string;
	/** A CI result: failures always post; a pass posts only when the same check failed last on this branch. */
	readonly ci?: { readonly key: string; readonly failed: boolean };
	/** The branch's pull request was merged or closed: its CI history can go. */
	readonly closed?: boolean;
	/** The pull request this is about, when the delivery names it: for the sidebar's list of the agent's PRs. */
	readonly pr?: { readonly number: number; readonly title?: string; readonly url?: string };
	/** With `closed`: merged rather than closed. */
	readonly merged?: boolean;
	/** A review's verdict. */
	readonly review?: "approved" | "changes_requested" | "commented";
	/** New commits on the branch: earlier CI results no longer apply. Not news: no card. */
	readonly pushed?: boolean;
	/** The pull request was opened again after being closed. Not news: no card. */
	readonly reopened?: boolean;
};

/** GitHub caps deliveries at 25 MB; the events read here are tens of KB. */
const MAX_BODY = 4 * 1024 * 1024;
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
const REVIEW_STATES: Record<string, string> = { approved: "approved", changes_requested: "requested changes on", commented: "commented on" };

type Json = Record<string, unknown>;

function object(value: unknown): Json {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
}

function string(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/** Someone else's text on one line, cut to `max` characters. */
function line(value: unknown, max: number): string {
	const text = string(value)
		.replace(/[\u0000-\u001f\u007f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Only links to github.com go on a card. */
function githubUrl(value: unknown): string {
	const text = string(value);
	return text.startsWith("https://github.com/") ? text : "";
}

/** A CI conclusion as failed, passed, or neither (cancelled, skipped, neutral…: nothing to report). */
function outcome(conclusion: unknown): boolean | undefined {
	if (FAILED.has(string(conclusion))) return true;
	if (conclusion === "success") return false;
	return undefined;
}

/** Whether a payload's repository object is `repo` (owner/name). */
function sameRepo(value: unknown, repo: string): boolean {
	return string(object(value).full_name).toLowerCase() === repo.toLowerCase();
}

function ciNotice(repo: string, branch: string, key: string, failed: boolean, name: string, url: string, pr: unknown, commit: string): GitHubNotice {
	const number = object(pr).number;
	const where = `${branch} in ${repo}${typeof number === "number" ? ` (PR #${number})` : ""}`;
	const about = typeof number === "number" ? { pr: { number } } : {};
	return failed
		? { repo, branch, title: `CI failed: ${name}`, text: `${name} failed on ${where}.${commit ? ` Commit: ${commit}` : ""}`, url, ci: { key, failed }, ...about }
		: { repo, branch, title: `CI passes again: ${name}`, text: `${name} passes again on ${where}.`, url, ci: { key, failed }, ...about };
}

/** The notice for one delivery, whatever its branch, or undefined when it isn't news (`handleWebhook` asks whose it is). */
export function describe(event: string, payload: unknown): GitHubNotice | undefined {
	const body = object(payload);
	const repo = string(object(body.repository).full_name);
	if (!repo) return undefined;

	if (event === "workflow_run" && body.action === "completed") {
		const run = object(body.workflow_run);
		const branch = string(run.head_branch);
		const failed = outcome(run.conclusion);
		if (!branch || failed === undefined) return undefined;
		// A run for a fork's pull request: its branch is the fork's, whatever it is called.
		if ("head_repository" in run && !sameRepo(run.head_repository, repo)) return undefined;
		const name = line(run.name, 80) || "A workflow";
		const commit = line(string(object(run.head_commit).message).split("\n")[0], 100);
		const pr = Array.isArray(run.pull_requests) ? run.pull_requests[0] : undefined;
		return ciNotice(repo, branch, `${repo}|${branch}|workflow:${run.workflow_id}`, failed, name, githubUrl(run.html_url), pr, commit);
	}

	if (event === "check_run" && body.action === "completed") {
		const check = object(body.check_run);
		const app = object(check.app);
		// GitHub Actions jobs arrive as workflow_run too, once per workflow rather than once per job.
		if (app.slug === "github-actions") return undefined;
		const branch = string(object(check.check_suite).head_branch);
		const failed = outcome(check.conclusion);
		if (!branch || failed === undefined) return undefined;
		const name = [line(app.name, 40), line(check.name, 80)].filter(Boolean).join(": ") || "A check";
		const pr = Array.isArray(check.pull_requests) ? check.pull_requests[0] : undefined;
		return ciNotice(repo, branch, `${repo}|${branch}|check:${app.id}:${line(check.name, 80)}`, failed, name, githubUrl(check.html_url), pr, "");
	}

	const pr = object(body.pull_request);
	const head = object(pr.head);
	const branch = string(head.ref);
	if (!branch) return undefined;
	// A pull request from a fork is delivered here too (the base repo's): a branch of the fork with the same name as
	// one of the agent's is not the agent's. (A deleted fork leaves `repo` null.)
	if ("repo" in head && !sameRepo(head.repo, repo)) return undefined;
	const about = `#${pr.number} "${line(pr.title, 100)}" (${branch} in ${repo})`;
	const which = typeof pr.number === "number" ? { pr: { number: pr.number, title: line(pr.title, 200), url: githubUrl(pr.html_url) } } : {};

	if (event === "pull_request" && body.action === "synchronize") {
		return { repo, branch, title: "", text: "", url: githubUrl(pr.html_url), pushed: true, ...which };
	}
	if (event === "pull_request" && body.action === "reopened") {
		return { repo, branch, title: "", text: "", url: githubUrl(pr.html_url), reopened: true, ...which };
	}

	if (event === "pull_request_review" && body.action === "submitted") {
		const review = object(body.review);
		const verb = REVIEW_STATES[string(review.state)];
		// The App's own reviews, if it ever writes one, are not news.
		if (verb === undefined || object(body.sender).type === "Bot") return undefined;
		const who = line(object(review.user).login, 40) || "Someone";
		const said = line(review.body, 300);
		return {
			repo,
			branch,
			title: `Review on PR #${pr.number}: ${who} ${verb.replace(/ on$/, "")}`,
			text: `${who} ${verb} ${about}.${said ? ` They wrote: "${said}"` : ""}`,
			url: githubUrl(review.html_url) || githubUrl(pr.html_url),
			review: string(review.state) as "approved" | "changes_requested" | "commented",
			...which,
		};
	}

	if (event === "pull_request" && body.action === "closed") {
		const merged = pr.merged === true;
		return {
			repo,
			branch,
			title: merged ? `PR #${pr.number} merged` : `PR #${pr.number} closed`,
			text: merged ? `${about} was merged.` : `${about} was closed without merging.`,
			url: githubUrl(pr.html_url),
			closed: true,
			merged,
			...which,
		};
	}
	return undefined;
}

function hexBytes(hex: string): Uint8Array | undefined {
	if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) return undefined;
	return Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}

/** Whether `header` (`sha256=<hex>`) is the HMAC-SHA256 of `body` under `secret`; the comparison takes constant time. */
export async function signatureValid(secret: string, body: Uint8Array, header: string | null): Promise<boolean> {
	const given = hexBytes(header?.match(/^sha256=(.+)$/)?.[1] ?? "");
	if (given === undefined || given.byteLength !== 32) return false;
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
	return crypto.subtle.verify("HMAC", key, given, body);
}

async function readBody(request: Request): Promise<Uint8Array | undefined> {
	if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return undefined;
	const reader = request.body?.getReader();
	if (reader === undefined) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > MAX_BODY) {
			await reader.cancel().catch(() => {});
			return undefined;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.byteLength;
	}
	return bytes;
}

const text = (body: string, status: number) => new Response(`${body}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

/**
 * Answer one delivery: check its signature, and hand news about a branch `ours` says is the agent's to `deliver` with
 * the delivery's id (the same on a redelivery, so a card is never posted twice). Anything else gets a 2xx too, since
 * GitHub marks other answers failed. `named` (src/github/app.ts appAccounts): the only accounts whose repos are news,
 * told by the id of the repo's owner (a login can pass to someone else). An App that organizations can install is one
 * anybody can, and GitHub signs a stranger's deliveries with the same secret.
 */
export async function handleWebhook(
	request: Request,
	secret: string | undefined,
	deliver: (notice: GitHubNotice, deliveryId: string) => Promise<void>,
	ours: (repo: string, branch: string) => Promise<boolean>,
	named: { readonly accounts?: readonly Account[]; readonly error?: string } = {},
): Promise<Response> {
	if (request.method !== "POST") return text("PiTerm: GitHub webhooks are POSTed", 405);
	if (!secret) return text("PiTerm: the webhook secret is not set (docs/github-app.md)", 503);
	// Named but unreadable is not "none named": every account's deliveries would count.
	if (named.error !== undefined) return text("PiTerm: GITHUB_APP_ACCOUNTS can't be read (docs/github-app.md)", 503);
	const body = await readBody(request);
	if (body === undefined) return text("PiTerm: delivery too large", 413);
	if (!(await signatureValid(secret, body, request.headers.get("x-hub-signature-256")))) return text("PiTerm: bad signature", 401);

	const event = request.headers.get("x-github-event") ?? "";
	const deliveryId = request.headers.get("x-github-delivery") ?? "";
	if (event === "ping") return text("pong", 200);
	let raw = new TextDecoder().decode(body);
	// A webhook set to "application/x-www-form-urlencoded" sends the JSON as the `payload` field.
	if ((request.headers.get("content-type") ?? "").includes("form-urlencoded")) raw = new URLSearchParams(raw).get("payload") ?? "";
	let payload: unknown;
	try {
		payload = JSON.parse(raw);
	} catch {
		return text("PiTerm: the delivery is not JSON", 400);
	}
	// Every branch first, so only news is checked against the agent's branches (which the AgentDO holds).
	const notice = describe(event, payload);
	if (notice === undefined || !deliveryId) return text("ignored", 202);
	const owner = object(object(object(payload).repository).owner).id;
	if (named.accounts !== undefined && !named.accounts.some((account) => account.id === owner)) return text("ignored", 202);
	if (!(await ours(notice.repo, notice.branch))) return text("ignored", 202);
	await deliver(notice, deliveryId);
	return text("posted", 200);
}
