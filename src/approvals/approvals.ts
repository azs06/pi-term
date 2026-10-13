import { awaitWithContext } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord";
import type { ToolCall } from "@earendil-works/pi-ai";
import { type ConversationId, defineExtension, hook, section, ToolTask } from "@earendil-works/pi-durable";
import { type CiRequest, type CiReview, covers } from "../github/git-proxy.ts";
import { gitPushes } from "./shell.ts";

/**
 * Approvals for outward actions: a tool call that acts outside the user's machine and chat (pushing code, opening a PR,
 * sending a request that changes something, deploying, publishing, logging in elsewhere) waits for the user to approve
 * it in the app (with a push notification) before it runs. Denied, unanswered in time, or in a scheduled job (nobody is
 * there to ask), the call is blocked and the agent is told why. The check runs in a `beforeTool` hook, so it covers
 * every conversation that selects the extension: the main chat and its helpers. Pending approvals live in storage, so
 * a restart waits on the same one again.
 */

export const APPROVAL_TIMEOUT_MS = 30 * 60_000;
/**
 * How long after the user approves a push a write to the agent's Artifacts repos may go through (src/artifacts/): the
 * Worker mints a write token only in this window, so a push that slipped past the command check (inside a script, say)
 * is refused rather than run unasked.
 */
export const PUSH_WINDOW_MS = 5 * 60_000;
/** An approved push command still running keeps the window open, up to this long (a run that never ended, say). */
export const PUSH_RUNNING_MAX_MS = 60 * 60_000;
const PUSH_APPROVED_KEY = "push-approved-until";
const PUSH_RUNNING_PREFIX = "push-running:";

/**
 * git's options before the subcommand, each read exactly one way (a valued option is never also a bare flag, so a long
 * run of them can't backtrack exponentially): -C <dir>, -c <key=value>, --git-dir <dir> and friends, or a bare flag.
 * This pattern asks wherever a push might be (even inside quotes); `gitPushes` (shell.ts) decides what really pushes.
 */
const GIT_OPTIONS = String.raw`(?:\s+(?:-[Cc]\s+\S+|--(?:git-dir|work-tree|namespace|exec-path)\s+\S+|-(?![Cc]\s)(?!-(?:git-dir|work-tree|namespace|exec-path)\s)\S+))*`;
const PREFIX = "approval:";
const CI_PREFIX = "github-ci-approved:";

/** A repository approval: agent pushes may go to `repo` while its workflows match a version the user reviewed. */
export type CiRepository = { readonly repo: string; readonly workflows: string; readonly trees: readonly string[]; readonly at: number };

export type Approval = {
	readonly id: string;
	readonly what: string;
	readonly detail: string;
	readonly conversationId: string;
	readonly at: number;
	/** Server-owned scope: approving display text alone never grants repository access. */
	readonly ci?: Pick<CiReview, "workflows" | "trees" | "active" | "versions" | "links"> & { readonly repo: string };
	/** When a repository approval stops taking an answer (the agent's push asks again after). */
	readonly expiresAt?: number;
	readonly decision?: "approved" | "denied";
	readonly decidedAt?: number;
};

/** Shell commands that reach out: pushes, GitHub writes, mutating HTTP, publishing, deploying, remote shells. */
const OUTWARD_COMMANDS: readonly [RegExp, string][] = [
	[new RegExp(String.raw`\bgit${GIT_OPTIONS}\s+push\b`), "Push code"],
	[/\bgh\s+(?:pr|issue|release|repo|api|workflow|secret|gist)\s+(?:create|merge|close|edit|delete|comment|review|run|set|-X)\b|\bgh\s+api\b.*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--method\s+(?:POST|PUT|PATCH|DELETE)|-f\s|--field)/, "Change something on GitHub"],
	[/\bcurl\b.*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--request\s+(?:POST|PUT|PATCH|DELETE)|\s-d\s|--data|\s-F\s|--form|-T\s|--upload-file)/, "Send a request that changes something"],
	[/\b(?:wget)\b.*--post/, "Send a request that changes something"],
	[/\b(?:npm|pnpm|yarn|bun)\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b/, "Publish a package"],
	[/\b(?:wrangler|vercel|netlify|fly|flyctl|firebase)\s+(?:deploy|publish|secret|login)\b/, "Deploy or change a hosted service"],
	[/(?:^|[\s;&|(])(?:ssh|scp|rsync|sftp)\s/, "Connect to another machine"],
	[/\b(?:sendmail|mail|mutt)\s/, "Send email"],
];

/** Why a call needs the user's approval, or undefined when it doesn't. `skipsApproval` says which connector tools may run unasked. */
export function outwardCall(
	call: Pick<ToolCall, "name" | "arguments">,
	skipsApproval: (server: string, tool: string) => boolean = () => false,
	/** The browser element the agent saw as number n (src/browser/): a link click needs no approval. */
	browserElement: (n: number) => { link: boolean; label: string; url?: string } | undefined = () => undefined,
): { what: string; detail: string } | undefined {
	const args = (call.arguments ?? {}) as Record<string, unknown>;
	if (call.name === "browser" && (args.action === "click" || args.action === "type")) {
		const element = browserElement(Number(args.n));
		if (args.action === "click" && element?.link === true) return undefined;
		const where = `${element ? JSON.stringify(element.label) : `element ${args.n}`}${element?.url ? ` on ${element.url}` : ""}`;
		return args.action === "click"
			? { what: "Click on a web page", detail: `Click ${where}` }
			: { what: "Type into a web page", detail: `Type ${JSON.stringify(String(args.text ?? "").slice(0, 300))} into ${where}${args.submit ? ", then submit" : ""}` };
	}
	if (call.name === "mcp" && args.action === "call") {
		const server = String(args.server ?? "");
		const tool = String(args.tool ?? "");
		if (skipsApproval(server, tool)) return undefined;
		return { what: `Use ${server}: ${tool}`, detail: JSON.stringify(args.arguments ?? {}).slice(0, 600) };
	}
	if (call.name === "deploy" && args.action === "request") return { what: "Deploy pi-term", detail: `main at ${String(args.sha ?? "?").slice(0, 12)}` };
	if (call.name === "artifact" && (args.action === "create" || args.action === "delete")) {
		// A repo lives in the user's Cloudflare account, outside the chat, so making or removing one waits like a push.
		const what = args.action === "create" ? "Create an artifact repo" : "Delete an artifact repo";
		return { what, detail: `${String(args.name ?? "?")}${args.action === "create" && args.description ? `: ${String(args.description).slice(0, 200)}` : ""}` };
	}
	if (call.name === "app" && args.action === "share") {
		return { what: "Make an app public", detail: `${String(args.name ?? "?")} v${String(args.version ?? "?")}: anyone with the link can open it, no sign-in` };
	}
	if (call.name === "github_comment") {
		// The whole text, not a prefix: approving it publishes all of it, so all of it is what the user approves.
		return { what: "Comment on GitHub", detail: `${String(args.repo ?? "?")}#${String(args.number ?? "?")}:\n\n${String(args.body ?? "")}` };
	}
	if (call.name === "github_pr") return { what: "Open a pull request", detail: [args.repo, args.title].filter(Boolean).join(": ") || JSON.stringify(args).slice(0, 300) };
	if (call.name === "bash" && typeof args.command === "string") {
		for (const [pattern, what] of OUTWARD_COMMANDS) if (pattern.test(args.command)) return { what, detail: args.command.slice(0, 600) };
		// A push the pattern can't read (a quoted value with a space: git -C "my project" push) still asks.
		if (gitPushes(args.command).length > 0) return { what: "Push code", detail: args.command.slice(0, 600) };
	}
	return undefined;
}

export type ApprovalDeps = {
	readonly kv: SyncKvStorage;
	/** Whether the conversation is a scheduled job's run (nobody to ask). */
	readonly unattended: (conversationId: ConversationId) => boolean;
	/** Tell the user: the app's pending list changed, and (for a new one) a notification. */
	readonly announce: (pending: readonly Approval[], added?: Approval) => void;
	/** Connector tools that need no approval (src/mcp/): read-only by their server, or so chosen in Settings. */
	readonly skipsApproval?: (server: string, tool: string) => boolean;
	/** The browser element the agent saw as number n, for its click and type approvals. */
	readonly browserElement?: (n: number) => { link: boolean; label: string; url?: string } | undefined;
	/**
	 * Whether a tool call is still running, so an approved push keeps its write window only while it really runs: a
	 * cancelled or interrupted call never reaches `afterTool`, which would otherwise close it.
	 */
	readonly toolRunning?: (conversationId: string, taskId: string) => Promise<boolean>;
	readonly now?: () => number;
};

/** An approved push command that started and hasn't been seen to end. */
type RunningPush = { readonly at: number; readonly conversationId: string };

export class Approvals {
	private readonly waiters = new Map<string, Set<(decision: "approved" | "denied") => void>>();

	constructor(private readonly deps: ApprovalDeps) {}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	/** A repository approval nobody answered in time. (Other approvals time out in `ask`.) */
	private expired(approval: Approval): boolean {
		return approval.ci !== undefined && approval.decision === undefined && this.now() >= approval.at + APPROVAL_TIMEOUT_MS;
	}

	pending(): Approval[] {
		return Array.from(this.deps.kv.list<Approval>({ prefix: PREFIX }), ([, a]) => a)
			.filter((a) => a.decision === undefined && !this.expired(a))
			.sort((a, b) => a.at - b.at);
	}

	/** Refuse this push and ask once; the user can approve in the existing UI, then the agent retries. */
	requestCiRepository(repo: string, review: Pick<CiReview, "workflows" | "trees" | "detail" | "active" | "versions" | "links">): CiRequest {
		repo = repo.toLowerCase();
		if (covers(this.deps.kv.get<CiRepository>(CI_PREFIX + repo), review)) return "granted";
		this.prune();
		for (const [key, approval] of this.deps.kv.list<Approval>({ prefix: PREFIX })) {
			if (approval.ci?.repo !== repo) continue;
			const same = approval.ci.workflows === review.workflows && JSON.stringify(approval.ci.trees) === JSON.stringify(review.trees);
			if (same && approval.decision === "denied") return "denied";
			if (same && approval.decision === undefined && !this.expired(approval)) return "pending";
			// A newer workflow review replaces an old pending card; its stale button cannot grant access.
			if (approval.decision === undefined) this.deps.kv.delete(key);
		}
		const at = this.now();
		const record: Approval = {
			id: `ci-repo:${crypto.randomUUID()}`, what: `Allow agent pushes to ${repo}`, detail: review.detail,
			conversationId: "root", at, expiresAt: at + APPROVAL_TIMEOUT_MS,
			ci: { repo, workflows: review.workflows, trees: review.trees, active: review.active, versions: review.versions, links: review.links },
		};
		this.deps.kv.put(PREFIX + record.id, record);
		this.deps.announce(this.pending(), record);
		return "requested";
	}

	/**
	 * Whether an approved push is running, or ended (or was approved) in the last few minutes (`PUSH_WINDOW_MS`). A
	 * running push counts only while its call still runs (and for at most `PUSH_RUNNING_MAX_MS`); one cancelled or cut
	 * short is forgotten here.
	 */
	async pushRecentlyApproved(): Promise<boolean> {
		if ((this.deps.kv.get<number>(PUSH_APPROVED_KEY) ?? 0) > this.now()) return true;
		for (const [key, running] of this.deps.kv.list<RunningPush>({ prefix: PUSH_RUNNING_PREFIX })) {
			const taskId = key.slice(PUSH_RUNNING_PREFIX.length);
			const live = this.now() - running.at < PUSH_RUNNING_MAX_MS && (await (this.deps.toolRunning?.(running.conversationId, taskId) ?? Promise.resolve(true)));
			if (live) return true;
			this.deps.kv.delete(key);
		}
		return false;
	}

	/** An approved call ran: if it really pushes (not a mention, not a dry run), its window opens, and stays open while it runs. */
	private pushStarted(call: Pick<ToolCall, "name" | "arguments">, taskId: string, conversationId: string): void {
		const command = (call.arguments as { command?: unknown } | undefined)?.command;
		if (call.name !== "bash" || typeof command !== "string" || !gitPushes(command).some((push) => !push.dryRun)) return;
		this.deps.kv.put(PUSH_RUNNING_PREFIX + taskId, { at: this.now(), conversationId } satisfies RunningPush);
		this.deps.kv.put(PUSH_APPROVED_KEY, this.now() + PUSH_WINDOW_MS);
	}

	private pushEnded(taskId: string): void {
		if (this.deps.kv.get(PUSH_RUNNING_PREFIX + taskId) === undefined) return;
		this.deps.kv.delete(PUSH_RUNNING_PREFIX + taskId);
		this.deps.kv.put(PUSH_APPROVED_KEY, this.now() + PUSH_WINDOW_MS);
	}

	ciRepositories(): CiRepository[] {
		return Array.from(this.deps.kv.list<CiRepository>({ prefix: CI_PREFIX }), ([, grant]) => grant);
	}

	revokeCiRepository(repo: string): void {
		repo = repo.toLowerCase();
		this.deps.kv.delete(CI_PREFIX + repo);
		for (const [key, approval] of this.deps.kv.list<Approval>({ prefix: PREFIX })) {
			if (approval.ci?.repo === repo) this.deps.kv.delete(key);
		}
		this.deps.announce(this.pending());
	}

	/** The user's answer; false when there is no such pending approval. */
	decide(id: string, approve: boolean): boolean {
		const found = this.deps.kv.get<Approval>(PREFIX + id);
		if (found === undefined || found.decision !== undefined) return false;
		if (this.expired(found)) return false;
		const decision = approve ? "approved" : "denied";
		this.deps.kv.put(PREFIX + id, { ...found, decision, decidedAt: this.now() } satisfies Approval);
		if (approve && found.ci !== undefined) {
			const { repo, workflows, trees } = found.ci;
			this.deps.kv.put(CI_PREFIX + repo, { repo, workflows, trees, at: this.now() } satisfies CiRepository);
		}
		for (const wake of this.waiters.get(id) ?? []) wake(decision);
		this.waiters.delete(id);
		this.deps.announce(this.pending());
		return true;
	}

	/** Wait for the user's answer on this call (one record per tool task, so a rerun after a restart finds it). */
	async ask(id: string, conversationId: string, what: string, detail: string, context: Context): Promise<"approved" | "denied" | "timed-out"> {
		let record = this.deps.kv.get<Approval>(PREFIX + id);
		if (record === undefined) {
			record = { id, what, detail, conversationId, at: this.now() };
			this.deps.kv.put(PREFIX + id, record);
			this.deps.announce(this.pending(), record);
		}
		if (record.decision !== undefined) return record.decision;
		const left = record.at + APPROVAL_TIMEOUT_MS - this.now();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let wake!: (decision: "approved" | "denied") => void;
		const answered = new Promise<"approved" | "denied" | "timed-out">((resolve) => {
			wake = resolve;
			timer = setTimeout(() => resolve("timed-out"), Math.max(0, left));
		});
		const set = this.waiters.get(id) ?? new Set();
		set.add(wake);
		this.waiters.set(id, set);
		try {
			const result = await awaitWithContext(answered, context);
			if (result === "timed-out") {
				this.deps.kv.put(PREFIX + id, { ...record, decision: "denied", decidedAt: this.now() } satisfies Approval);
				this.deps.announce(this.pending());
			}
			return result;
		} finally {
			clearTimeout(timer);
			set.delete(wake);
		}
	}

	/** Drop decided records older than a day, and repository approvals nobody answered. */
	prune(): void {
		for (const [key, a] of this.deps.kv.list<Approval>({ prefix: PREFIX })) {
			if ((a.decidedAt !== undefined && this.now() - a.decidedAt > 86_400_000) || this.expired(a)) this.deps.kv.delete(key);
		}
	}

	extension() {
		return defineExtension({
			name: "approvals",
			sections: [
				section(
					"approvals",
					() =>
						"Outward actions wait for the user's approval in the app before they run: pushing code, opening or changing pull requests and issues, requests that change something (POST, PUT, DELETE), publishing, deploying, and connecting to other machines. Call the tool as usual; it runs once they approve. Batch such steps so they approve once, say beforehand what you are about to do, and if they deny one, ask instead of finding another way.",
				),
			],
			hooks: [
				hook(ToolTask, {
					beforeTool: async (call, api, context) => {
						const outward = outwardCall(call, this.deps.skipsApproval, this.deps.browserElement);
						if (outward === undefined) return undefined;
						if (this.deps.unattended(api.conversationId)) {
							return { block: `${outward.what} needs the user's approval, and a scheduled job can't ask for it. Say in your report what you would do instead.` };
						}
						const answer = await this.ask(String(api.taskId), String(api.conversationId), outward.what, outward.detail, context);
						if (answer === "approved") {
							this.pushStarted(call, String(api.taskId), String(api.conversationId));
							return undefined;
						}
						return {
							block:
								answer === "denied"
									? `The user denied this (${outward.what.toLowerCase()}). Don't try it another way; ask them what they want instead.`
									: `No answer from the user within ${APPROVAL_TIMEOUT_MS / 60_000} min, so this didn't run (${outward.what.toLowerCase()}). Tell them it's waiting for their OK.`,
						};
					},
					afterTool: (_call, _result, api) => {
						this.pushEnded(String(api.taskId));
						return undefined;
					},
				}),
			],
		});
	}
}
