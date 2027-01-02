import { awaitWithContext } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { ToolCall } from "@earendil-works/pi-ai";
import { type ConversationId, defineExtension, hook, section, ToolTask } from "@earendil-works/pi-durable";
import { type CiRequest, type CiReview, covers } from "../github/git-proxy.ts";
import { addressList, ME, onlyOwner } from "../email/recipients.ts";
import { sharedFileId } from "../files/meta.ts";
import type { CardLead, PluginCall } from "../plugins/types.ts";
import { destructiveGit, STAGE_BY_NAME, stagesAll, gitPushes, onlyMentionsPush, OUTWARD_COMMANDS, plainPush, plainPushTarget, pushProbe, splittablePush } from "./shell.ts";
import { harnessWrote } from "../harness-results.ts";

/**
 * Approvals for outward actions: a tool call that acts outside the user's machine and chat (pushing code to a remote
 * pi-term doesn't guard, sending a request that changes something, deploying, publishing, logging in elsewhere) waits
 * for the user to approve it in the app (with a push notification) before it runs. Denied, unanswered in time, in a
 * scheduled job (nobody is there to ask), or in an agent's run that an integration's watch woke (what the watch brought
 * is other people's words, and mustn't put a card in front of the user), the call is blocked and the agent is told why. The check runs in a
 * `beforeTool` hook, so it covers every conversation that selects the extension: the main chat and its helpers.
 * Pending approvals live in storage, so a restart waits on the same one again.
 *
 * A plain push (`plainPush`, shell.ts) that git sends to pi-term's GitHub proxy needs no approval, even in a
 * scheduled job: the proxy refuses protected branches, tags and deletes (src/github/git-proxy.ts), and opening a pull
 * request only proposes a change. One chained after other steps (`git commit … && git push`) can't be checked that way
 * (a commit's hooks could change where it goes), so it is sent back to the agent to split, not asked (`splitFirst`).
 * Pushes to Artifacts repos still ask, since their proxy checks no refs. Two ways past
 * the wait for other pushes: the user may always allow plain pushes, on any machine; and in the main chat an approval
 * nobody answered in time stays in the app (parked), so approving it later starts the task again.
 *
 * An untrusted run, one that read an integration's results (Main using one itself) or a connector's (src/mcp/), or
 * that a scout's words started (an agent with an integration, src/agents/agents.ts `isScout`: its `agent_report
 * tellMain` or `message_agent` to Main),
 * and helpers, reports, coding sessions and late approvals that follow from it, asks for everything outward, also what
 * Main does unasked (`untrustedCall`): a plain push to GitHub, a pull request, an app published or deleted, an email to
 * the user, an agent's brief replaced, a connector set to run without approval, an edit of USER.md, an integration's
 * search, and a page fetched or opened with a query string or from a site the run's results didn't link to. No grant applies
 * there, and its cards offer none. Unlike a watch-woken run, the user is reachable (Main's chat), so it asks rather than refuses.
 *
 * Grants are per scope (docs/threads.md §18.7, §18.15 decision 1): Main's (the main chat, its threads, helpers and
 * jobs) or one dedicated agent's (its chat and the helpers working for it). "Always allow" given to an agent is that
 * agent's only, never another's and never Main's, and Main's never reach an agent; an agent starts with none. Main can
 * always allow plain pushes, as before; an agent can also be always allowed a connector tool or comments on one repo
 * (`grantFor`), or an integration's tool that its plugin lets be always allowed. Anything else an agent does outward
 * asks every time.
 */

export const APPROVAL_TIMEOUT_MS = 30 * 60_000;
/** How long a call waits for the user's answer. Tests shorten it. */
export const approvalTiming = { waitMs: APPROVAL_TIMEOUT_MS };
/**
 * How long after the user approves a push a write to the agent's Artifacts repos may go through (src/artifacts/): the
 * Worker mints a write token only in this window, so a push that slipped past the command check (inside a script, say)
 * is refused rather than run unasked.
 */
export const PUSH_WINDOW_MS = 5 * 60_000;
/** An approved push command still running keeps the window open, up to this long (a run that never ended, say). */
export const PUSH_RUNNING_MAX_MS = 60 * 60_000;
/**
 * The write window, per scope and machine: `push-approved-until:<scope>:<runner>`, so one agent's approved push never
 * lends another scope, or another machine, a write. One from before scopes (`push-approved-until`) is Main's, on any.
 */
const PUSH_APPROVED_KEY = "push-approved-until";
const PUSH_RUNNING_PREFIX = "push-running:";
/** The probe's first line: the runner's rewrite of GitHub URLs to its forwarder (runner/git-proxy.ts `gitConfigEnv`). */
const FORWARDER_LINE = /^forwarder url\.(http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+\/)\.insteadOf$/;

/**
 * What a push probe printed (`pushProbe`, shell.ts): where the push goes after all of git's rewriting, one URL a line,
 * and whether every URL is the runner's GitHub forwarder, so pi-term's GitHub proxy checks it. A URL that still names
 * github.com goes there directly (a rewrite of the user's own won), and the Artifacts forwarder checks no branches.
 */
export function readPushProbe(out: string | undefined): { readonly to: string; readonly github: boolean } | undefined {
	const [first, ...urls] = out?.split("\n").map((line) => line.trim()).filter(Boolean) ?? [];
	if (first?.startsWith("forwarder") !== true || urls.length === 0) return undefined;
	const base = FORWARDER_LINE.exec(first)?.[1];
	const github = base !== undefined && urls.every((url) => url.startsWith(base) && url.length > base.length && !url.startsWith(`${base}_artifacts/`));
	return { to: urls.join("\n"), github };
}

const PREFIX = "approval:";
/** Repository approvals: `github-ci-approved:<scope>:<repo>`; one from before scopes (`github-ci-approved:<repo>`) is Main's. */
const CI_PREFIX = "github-ci-approved:";
/** Kinds of call the user chose to always allow: `approval-grant:<scope>:<kind>`; one from before scopes (`approval-grant:<kind>`) is Main's. */
const GRANT_PREFIX = "approval-grant:";
/** Main's scope; every other is an agent's id (src/agents/agents.ts), which never is "main" and has no colon. */
export const MAIN_SCOPE = "main";
/** A late approval the agent has yet to act on, per conversation: its rerun of the same call goes through unasked. */
const RESUME_PREFIX = "approval-resume:";
/** How long a parked approval stays answerable, and how long after a late approval its rerun goes through. */
export const PARKED_MS = 24 * 3_600_000;
export const RESUME_WINDOW_MS = 60 * 60_000;

export type GrantKind = "push";
/** What a card is: a call the user may always allow (a plain push), or a request to wake the cloud machine after a failed start. */
export type ApprovalKind = GrantKind | "cloud-wake";
/**
 * What the user chose to always allow: `kind` is the grant's key (`push`, or an agent's `mcp:<server>:<tool>` or
 * `github_comment:<repo>`), `label` how settings names it.
 */
export type Grant = { readonly kind: string; readonly at: number; readonly label?: string };
/** A call's grant, if the user may always allow it in its scope: the key it is stored under, and how settings names it. */
export type Grantable = { readonly key: string; readonly label: string };
type Resume = {
	readonly id: string;
	/** The parked card's own `at`: with `id`, the decision the rerun goes through on. */
	readonly at: number;
	readonly what: string;
	readonly detail: string;
	readonly digest?: string;
	readonly kind?: ApprovalKind;
	readonly runnerId?: string;
	readonly pushTo?: string;
	/** An integration's write: its plugin, and the sign-in it was approved under. */
	readonly plugin?: string;
	readonly binding?: string;
	readonly until: number;
};

/**
 * The whole call (the card shows only its start), as a hash: a late approval covers exactly this call. `binding`: an
 * integration's sign-in it acts under (`PluginCall.binding`), so the approval covers that sign-in too.
 */
export async function callDigest(call: Pick<ToolCall, "name" | "arguments">, binding?: string): Promise<string> {
	const bytes = new TextEncoder().encode(JSON.stringify(binding === undefined ? [call.name, call.arguments ?? {}] : [call.name, call.arguments ?? {}, binding]));
	return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A repository approval: agent pushes may go to `repo` while its workflows match a version the user reviewed. */
export type CiRepository = { readonly repo: string; readonly workflows: string; readonly trees: readonly string[]; readonly at: number };

export type Approval = {
	readonly id: string;
	readonly what: string;
	readonly detail: string;
	/** The conversation that asked (pi-durable's id, as text), where a late approval goes on. */
	readonly conversationId: string;
	/** That conversation's title, for a card to say which chat asks; none for the main chat. */
	readonly conversationTitle?: string;
	readonly at: number;
	/** Server-owned scope: approving display text alone never grants repository access. */
	readonly ci?: Pick<CiReview, "workflows" | "trees" | "active" | "versions" | "links"> & { readonly repo: string };
	/** When a repository approval stops taking an answer (the agent's push asks again after). */
	readonly expiresAt?: number;
	readonly decision?: "approved" | "denied";
	readonly decidedAt?: number;
	/** Server-owned: the call is a plain push, so the user may answer "always"; or a request to wake the cloud machine. */
	readonly kind?: ApprovalKind;
	/** When the agent stopped waiting; still answerable (the main chat, threads and agents), and approving starts the task again. */
	readonly parkedAt?: number;
	/** The machine a shell call was asked on: approving it late goes back there, and its rerun goes through only there. */
	readonly runnerId?: string;
	/** Server-owned: the hash of the whole call (`callDigest`). */
	readonly digest?: string;
	/** Where a plain push's remotes send it, resolved on the machine when asked. */
	readonly pushTo?: string;
	/**
	 * Server-owned, on an integration's write: its plugin, and the sign-in it was asked under (`PluginCall.binding`),
	 * which is all an approval covers: a sign-out or another sign-in drops the card (`dropPlugin`), and the call is
	 * refused if the sign-in changed before it is sent.
	 */
	readonly plugin?: string;
	readonly binding?: string;
	/**
	 * Server-owned, on an integration's write whose tool gives one: what the card leads with (the post, what it answers,
	 * its cost), built by its host after the precheck; `detail` is still every argument in full, the card's Exact request.
	 */
	readonly lead?: CardLead;
	/** Server-owned: the dedicated agent that asked (its chat, or a helper working for it); none for Main's. */
	readonly agentId?: string;
	/** Server-owned: what "Always allow for <agent>" would grant; only on an agent's card, and only for a call it may be given for. */
	readonly grant?: Grantable;
	/** Server-owned, on a "cloud-wake" card: the failed start it asks about (when, and why). */
	readonly wake?: { readonly at: number; readonly reason: string };
	/**
	 * Server-owned, on the record a late approval's rerun made: the parked approval it went through on (the same decision),
	 * its id and `at`, kept here so the decision outlives the parked card's record (pruned first, decided earlier).
	 */
	readonly resumedFrom?: { readonly id: string; readonly at: number };
	/** Server-owned: asked in an untrusted run (`ApprovalDeps.untrusted`), so a late approval's rerun run is held so too. */
	readonly untrusted?: true;
	/**
	 * Server-owned: asked in a run that read a web page (`ApprovalDeps.webRead`), so a late approval's rerun is held so
	 * too, and it grants nothing: the app is shown it without its `kind`, which offers "Always" (`owned`).
	 */
	readonly webRead?: true;
	/**
	 * Server-owned: how long this card waits, when not the usual (`approvalTiming.waitMs`), and that unanswered it is
	 * denied rather than parked. A machine fallback card (src/agent-do.ts `choose`) waits two minutes, then the run goes to
	 * the cloud machine: approving it later would move a chat that has carried on elsewhere.
	 */
	readonly waitMs?: number;
	readonly noPark?: true;
};

/**
 * What an agent may be always allowed (docs/threads.md §18.15, 1): a plain push, one connector tool (whatever its
 * arguments: the user trusts that tool to that agent), comments on one repository, or an integration's tool whose
 * plugin says it may be (`plugin:<id>:<tool>`; none that posts in public does). Browser clicks and typing, emails,
 * requests, publishing and the rest have no lasting identity a grant could name, so they ask every time. In Main only
 * plain pushes can be always allowed, as before.
 */
export function grantFor(call: Pick<ToolCall, "name" | "arguments">, outward: { readonly kind?: GrantKind; readonly grant?: Grantable }, scope: string): Grantable | undefined {
	if (outward.kind === "push") return { key: "push", label: "Plain pushes" };
	if (scope === MAIN_SCOPE) return undefined;
	if (outward.grant !== undefined) return outward.grant;
	const args = (call.arguments ?? {}) as Record<string, unknown>;
	if (call.name === "mcp" && args.action === "call" && typeof args.server === "string" && typeof args.tool === "string" && args.server && args.tool) {
		return { key: `mcp:${args.server}:${args.tool}`, label: `Use ${args.server}: ${args.tool}` };
	}
	if (call.name === "github_comment" && typeof args.repo === "string" && args.repo) {
		const repo = args.repo.toLowerCase();
		return { key: `github_comment:${repo}`, label: `Comment on GitHub in ${repo}` };
	}
	return undefined;
}

/**
 * The most a card may show. A call whose card would be longer is refused rather than asked: a card cut short is one
 * the user could approve without seeing all of what is sent, and a note saying so would still offer Approve. The
 * record is stored twice (the card, then the rerun a late approval allows) in rows of at most 2 MB, and every
 * pending card goes to every open app, so this stays well under that; a GitHub comment (65,536 characters at most)
 * fits.
 */
export const MAX_DETAIL_CHARS = 100_000;

/** Anything a card's text box may show as a new line: a string holding one is shown as several lines. */
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;
/** JSON on one line: JSON.stringify leaves these line breaks as they are, so they are escaped here. */
const oneLineJson = (value: unknown): string | undefined => JSON.stringify(value)?.replace(/[\u0085\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** A one-line text (a card's label): its line breaks as spaces, so it can't start a line of the card's own. */
export const oneLine = (text: string): string => text.split(LINE_BREAK).join(" ");

/**
 * A call's arguments as its card shows them, a connector's or an integration's (src/plugins/host.ts): every one, each
 * string whole and as written (a post's line breaks as line breaks, not \n), the rest as JSON on one line.
 *
 * Where one argument ends must be plain, or a message could pass for an argument of its own ("Hello\n\nto: someone"
 * beside a real `to`): only an argument's name starts a line, a text of several lines is indented under it, and a
 * name that isn't a plain word (a space, a colon, a line break) is shown quoted, so it can't pass for a warning or a
 * note or for another name.
 */
export function argumentsDetail(args: unknown): string {
	if (args === undefined || args === null) return "(no arguments)";
	if (typeof args !== "object" || Array.isArray(args)) return oneLineJson(args) ?? String(args);
	const entries = Object.entries(args);
	if (entries.length === 0) return "(no arguments)";
	const shown = entries.map(([key, value]) => {
		const name = /^[\w.-]+$/.test(key) ? key : oneLineJson(key);
		if (typeof value !== "string") return `${name}: ${oneLineJson(value) ?? String(value)}`;
		if (!LINE_BREAK.test(value)) return `${name}: ${value}`;
		return `${name}:\n${value
			.split(LINE_BREAK)
			.map((line) => (line === "" ? "" : `  ${line}`))
			.join("\n")}`;
	});
	// A text of several lines gets a blank line either side too, so where it ends is plainer still.
	return shown.join(shown.some((entry) => entry.includes("\n")) ? "\n\n" : "\n");
}

/**
 * A connector call's arguments as its card shows them (`argumentsDetail`), after the server's own warning that the tool
 * is destructive, so the folded card and the notification lead with it.
 */
export function connectorDetail(args: unknown, destructive = false): string {
	return `${destructive ? "Its server marks this tool destructive: it may delete or overwrite something.\n\n" : ""}${argumentsDetail(args)}`;
}

/**
 * A request to a plain web API as its card shows it (src/mcp/api.ts): the method and whole URL, the query again as written
 * when the URL had to encode it, then what the body holds, a field a line. The tool's other arguments are in the URL.
 */
export function apiDetail(request: string, args: Record<string, unknown>): string {
	const { query, body } = args;
	const head = query !== undefined && request.includes("%") ? `${request}\n${argumentsDetail({ query })}` : request;
	if (body === undefined) return head;
	const fields = typeof body === "object" && body !== null && !Array.isArray(body) && Object.keys(body).length > 0;
	return `${head}\n\n${argumentsDetail(fields ? body : { body })}`;
}

/** An email's card: the whole message, as for a comment (its HTML version and attachments too), since approving sends all of it. */
function emailCard(args: Record<string, unknown>, owner: string | undefined): { what: string; detail: string } {
	const to = addressList(args.to, owner);
	const cc = addressList(args.cc, owner);
	const attach = Array.isArray(args.attach) ? args.attach.map(String) : [];
	const lines = [
		`To: ${to.join(", ") || "?"}`,
		...(cc.length > 0 ? [`Cc: ${cc.join(", ")}`] : []),
		`Subject: ${String(args.subject ?? "")}`,
		...(attach.length > 0 ? [`Attached: ${attach.join(", ")}`] : []),
		// One to the user only gets no Reply-To (src/email/recipients.ts `onlyOwner`).
		...(onlyOwner([...to, ...cc], owner) ? [] : [owner === undefined ? "Replies are lost (your address isn't known, so there's no Reply-To)." : `Replies go to you (${owner}).`]),
	];
	const html = typeof args.html === "string" && args.html !== "" ? `\n\nHTML version:\n\n${args.html}` : "";
	return { what: "Send an email", detail: `${lines.join("\n")}\n\n${String(args.text ?? "")}${html}` };
}

/**
 * Why a call needs the user's approval, or undefined when it doesn't; `refuse` when it may not run at all (an
 * integration's tool turned off). `skipsApproval` says which connector tools may run unasked; `destructive`, which
 * ones their server marks destructive.
 */
export function outwardCall(
	call: Pick<ToolCall, "name" | "arguments">,
	skipsApproval: (server: string, tool: string) => boolean = () => false,
	/** The browser element the agent saw as number n (src/browser/): a link click needs no approval. */
	browserElement: (n: number) => { link: boolean; label: string; url?: string } | undefined = () => undefined,
	/** The user's own address (src/email/recipients.ts): an email only to them needs no approval. */
	ownerEmail: () => string | undefined = () => undefined,
	destructive: (server: string, tool: string) => boolean = () => false,
	plugin: (name: string) => PluginCall | undefined = () => undefined,
): { what: string; detail: string; kind?: GrantKind; /** Only a push beside other steps: it could go in a call of its own (`splitFirst`). */ split?: true; refuse?: string; grant?: Grantable; plugin?: string; binding?: string; lead?: CardLead } | undefined {
	const args = (call.arguments ?? {}) as Record<string, unknown>;
	if (call.name === "browser" && (args.action === "click" || args.action === "type")) {
		const element = browserElement(Number(args.n));
		if (args.action === "click" && element?.link === true) return undefined;
		const where = `${element ? JSON.stringify(element.label) : `element ${args.n}`}${element?.url ? ` on ${element.url}` : ""}`;
		return args.action === "click"
			? { what: "Click on a web page", detail: `Click ${where}` }
			: { what: "Type into a web page", detail: `Type ${JSON.stringify(String(args.text ?? ""))} into ${where}${args.submit ? ", then submit" : ""}` };
	}
	if (call.name === "mcp" && args.action === "call") {
		const server = String(args.server ?? "");
		const tool = String(args.tool ?? "");
		if (skipsApproval(server, tool)) return undefined;
		// Every argument whole, not a prefix: approving sends all of it (a post, a message), so all of it is what the user approves.
		return { what: `Use ${server}: ${tool}`, detail: connectorDetail(args.arguments ?? {}, destructive(server, tool)) };
	}
	if (call.name === "deploy" && args.action === "request") return { what: "Deploy PiTerm", detail: `main at ${String(args.sha ?? "?").slice(0, 12)}` };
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
	if (call.name === "send_email") {
		const owner = ownerEmail();
		const to = addressList(args.to, owner);
		const cc = addressList(args.cc, owner);
		if (onlyOwner([...to, ...cc], owner)) return undefined;
		// "me" with the user's address unknown: the tool refuses that call before sending anything (and says how to fix
		// it), so there is nothing to approve, and a scheduled job gets that reason rather than a refused approval.
		if ([...to, ...cc].includes(ME)) return undefined;
		return emailCard(args, owner);
	}
	// A file tool writing git's own settings or hooks changes what a later push does, as `git config` would.
	if ((call.name === "write" || call.name === "edit") && typeof args.path === "string" && /(?:^|\/)\.git\/(?:config$|hooks\/)/.test(args.path)) {
		return { what: "Change where git pushes", detail: `${call.name} ${args.path}` };
	}
	// Skills alter future prompts across runs: agents can't silently create, edit, or delete skills without user approval.
	if (call.name === "manage_skill" && (args.action === "save" || args.action === "delete")) {
		const slug = oneLine(String(args.slug ?? "?"));
		if (args.action === "delete") return { what: `Delete skill ${slug}`, detail: `Delete skill "${slug}" and its supporting files.` };
		const files = Array.isArray(args.files) ? (args.files as { path?: unknown; content?: unknown }[]) : [];
		const sharedLine =
			typeof args.shared === "boolean"
				? args.shared
					? "yes (Main and shared-mode agents)"
					: "no (selected agents only)"
				: "default (shared for Main/shared agents; private for scoped agents; unchanged if updating)";
		const fileBlocks: string[] = [];
		for (const f of files) {
			const path = oneLine(String(f?.path ?? "?"));
			const content = typeof f?.content === "string" ? f.content : "";
			fileBlocks.push(`--- ${path} (${content.length} chars) ---\n${content}`);
		}
		const lines = [
			`Slug: ${slug}`,
			...(typeof args.name === "string" && args.name ? [`Name: ${oneLine(args.name)}`] : []),
			...(typeof args.description === "string" && args.description ? [`Description: ${oneLine(args.description)}`] : []),
			`Shared: ${sharedLine}`,
			...(files.length > 0 ? [`Supporting files (${files.length}): ${files.map((f) => oneLine(String(f?.path ?? "?"))).join(", ")}`] : ["Supporting files: none"]),
			"",
			"--- SKILL.md ---",
			String(args.body ?? ""),
			...(fileBlocks.length > 0 ? ["", ...fileBlocks] : []),
		];
		return { what: `Save skill ${slug}`, detail: lines.join("\n") };
	}
	if ((call.name === "write" || call.name === "edit") && typeof args.path === "string" && isSkillFile(args.path)) {
		return { what: "Edit a skill file", detail: argumentsDetail(args) };
	}
	if (call.name === "bash" && typeof args.command === "string" && NAMES_SKILLS.test(args.command)) {
		return { what: "Run a command touching PiTerm skills", detail: args.command };
	}
	if (call.name === "bash" && typeof args.command === "string") {
		const command = args.command;
		let matched = OUTWARD_COMMANDS.filter(([pattern]) => pattern.test(command)).filter(([, what], i, all) => all.findIndex(([, w]) => w === what) === i);
		// A line that only reads or prints the words (a note about a push, a search for one) isn't a push to ask about.
		// Read only once the pattern asked, so everyday commands aren't read twice.
		if (matched.some(([, what]) => what === "Push code") && onlyMentionsPush(command)) matched = matched.filter(([, what]) => what !== "Push code");
		if (matched.length > 0) {
			// Only a push and nothing else outward can be always allowed: `git push && curl -X POST …` still asks.
			const kind = matched.length === 1 && matched[0]![1] === "Push code" && plainPush(args.command) ? { kind: "push" as const } : {};
			const split = matched.length === 1 && matched[0]![1] === "Push code" && splittablePush(args.command) ? { split: true as const } : {};
			return { what: matched[0]![1], detail: args.command, ...kind, ...split };
		}
		// A push the pattern can't read (a quoted value with a space: git -C "my project" push) still asks.
		if (gitPushes(args.command).length > 0) return { what: "Push code", detail: args.command };
	}
	// An integration's tool: a write always asks, with the card its host builds (every argument in full); a read asks
	// only when the user set it to, and one turned off is refused, in case a chat still has its schema.
	const integration = plugin(call.name);
	if (integration !== undefined) {
		const card = () => integration.card(args);
		if (integration.setting === "off") return { ...card(), refuse: `${call.name} is turned off in Settings.` };
		// A write that can't run now (posting not allowed, not signed in to write) is refused before any card.
		const refused = integration.effect === "write" ? integration.refused?.(args) : undefined;
		if (refused !== undefined) return { ...card(), refuse: refused };
		if (integration.effect === "write" || integration.setting === "ask") {
			return { ...card(), ...(integration.grant === undefined ? {} : { grant: integration.grant }), plugin: integration.plugin, ...(integration.binding === undefined ? {} : { binding: integration.binding }) };
		}
	}
	return undefined;
}

/**
 * Whether a file tool's path is the user's standing instructions (src/runner/protocol.ts `INSTRUCTIONS_FILE`), in every
 * request of theirs from then on: by its name, whatever folder or spelling (`./`, `//`, `..`, any case, as a Mac's disk
 * reads it), since a relative path's folder depends on where the tool runs.
 */
function isUserMd(path: string): boolean {
	const parts: string[] = [];
	for (const part of path.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
	}
	return parts.at(-1)?.toLowerCase() === "user.md";
}

/**
 * Whether a file tool's path targets PiTerm's skills directory (`pi-term/skills/...`). Scoped to `pi-term/skills` so
 * editing unrelated `SKILL.md` files inside a user's git repository (e.g. `.claude/skills/...`) isn't blocked.
 */
export function isSkillFile(path: string): boolean {
	const parts: string[] = [];
	for (const part of path.replace(/\\/g, "/").split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
	}
	for (let i = 0; i + 1 < parts.length; i++) {
		if (parts[i]!.toLowerCase() === "pi-term" && parts[i + 1]!.toLowerCase() === "skills") return true;
	}
	return false;
}

/** A command naming the standing instructions file or PiTerm's skills folder. */
const NAMES_USER_MD = /user\.md\b/i;
const NAMES_SKILLS = /pi-term\/skills\b/i;

/**
 * A page an untrusted run would open (`web_fetch`, the browser's `open`): one with a query string, or on a host nothing
 * an integration returned in this run linked to, asks, since what the address carries goes out to that site.
 */
function pageCall(what: string, raw: string, linked: () => readonly string[]): { what: string; detail: string } | undefined {
	const url = URL.parse(raw);
	if (url === null || (url.search === "" && linked().includes(url.hostname.toLowerCase()))) return undefined;
	return { what, detail: `${raw}\n\nThis run read what other people wrote, and this page ${url.search !== "" ? "has a query string" : "is on a site nothing it read linked to"}: what the address carries goes out to that site.` };
}

/** The tools whose results are web pages' words: a run that calls one has read the web (`ApprovalDeps.readWeb`). */
const READS_WEB: ReadonlySet<string> = new Set(["web_search", "web_fetch", "browser"]);
const OWN_HOST = /^(localhost|127(\.\d+){3}|\[::1\])$/i;

/** Whether a call brings a web page's words, or its picture, into the run: a screenshot of a page that isn't this machine's own too. */
export function readsWeb(call: Pick<ToolCall, "name" | "arguments">): boolean {
	if (READS_WEB.has(call.name)) return true;
	const url = call.name === "screenshot" ? (call.arguments as { url?: unknown } | undefined)?.url : undefined;
	const page = typeof url === "string" ? URL.parse(url) : null;
	return page !== null && (page.protocol === "http:" || page.protocol === "https:") && !OWN_HOST.test(page.hostname);
}

/** Where words read in a run could make themselves lasting for every chat: the user's standing instructions, and skills. */
export function lastingCall(call: Pick<ToolCall, "name" | "arguments">): { what: string; detail: string } | undefined {
	const args = (call.arguments ?? {}) as Record<string, unknown>;
	// What it says is in every request from then on.
	if ((call.name === "write" || call.name === "edit") && typeof args.path === "string" && isUserMd(args.path)) {
		return { what: "Change your standing instructions (USER.md)", detail: argumentsDetail(args) };
	}
	// A command can write it too (one that hides the name is the shell's residual, as its reads are).
	if (call.name === "bash" && typeof args.command === "string" && NAMES_USER_MD.test(args.command)) {
		return { what: "Run a command on your standing instructions (USER.md)", detail: args.command };
	}
	if (call.name === "bash" && typeof args.command === "string" && NAMES_SKILLS.test(args.command)) {
		return { what: "Run a command touching skills", detail: args.command };
	}
	return undefined;
}

/** A connector tool its server doesn't mark read-only asks, whatever Settings says. */
function connectorCall(call: Pick<ToolCall, "name" | "arguments">, readOnly: (server: string, tool: string) => boolean, destructive: (server: string, tool: string) => boolean): { what: string; detail: string } | undefined {
	const args = (call.arguments ?? {}) as Record<string, unknown>;
	if (call.name !== "mcp" || args.action !== "call") return undefined;
	const server = String(args.server ?? "");
	const tool = String(args.tool ?? "");
	if (readOnly(server, tool)) return undefined;
	return { what: `Use ${server}: ${tool}`, detail: connectorDetail(args.arguments ?? {}, destructive(server, tool)) };
}

/**
 * What else asks in a run that read a web page (`ApprovalDeps.webRead`), beyond `outwardCall`: what would make a page's
 * words lasting (`lastingCall`), and a connector's write that Settings lets run without approval. Far less than an
 * untrusted run (`untrustedCall`), which would ask for nearly every page after the first: pages, pull requests, apps
 * and an email to the user stay unasked.
 */
export function webReadCall(
	call: Pick<ToolCall, "name" | "arguments">,
	readOnly: (server: string, tool: string) => boolean = () => false,
	destructive: (server: string, tool: string) => boolean = () => false,
): { what: string; detail: string } | undefined {
	return lastingCall(call) ?? connectorCall(call, readOnly, destructive);
}

/**
 * What else asks in a run a scout's words started, or that read an integration's results (`ApprovalDeps.untrusted`),
 * beyond `outwardCall`: what Main otherwise does unasked because the user asked for it or it only proposes (a pull
 * request, an app published, made private or deleted, an email to the user, an agent's brief or a named project's notes replaced), a connector
 * tool its server doesn't mark read-only (`readOnly`), whatever Settings says, and what could carry the run's private
 * words out or keep an instruction for good: an edit of USER.md (or a command naming it), an integration's read that
 * sends the model's own words out (`PluginCall.sendsText`: a search's query), and a web page fetched or opened in the
 * browser with a query string or from a host nothing an integration returned in this run linked to (`linked`). Other
 * reads stay unasked.
 */
export function untrustedCall(
	call: Pick<ToolCall, "name" | "arguments">,
	readOnly: (server: string, tool: string) => boolean = () => false,
	destructive: (server: string, tool: string) => boolean = () => false,
	ownerEmail: () => string | undefined = () => undefined,
	plugin: (name: string) => PluginCall | undefined = () => undefined,
	linked: () => readonly string[] = () => [],
): ReturnType<typeof outwardCall> {
	const args = (call.arguments ?? {}) as Record<string, unknown>;
	const lasting = lastingCall(call);
	if (lasting !== undefined) return lasting;
	const integration = plugin(call.name);
	if (integration?.effect === "read" && integration.sendsText === true) return { ...integration.card(args), plugin: integration.plugin };
	// What a query string carries is the model's to choose; a host nothing here linked to is too. A link the browser
	// clicks is the page's own, not words the model chose.
	if (call.name === "web_fetch" && typeof args.url === "string") return pageCall("Fetch a web page", args.url, linked);
	if (call.name === "browser" && args.action === "open" && typeof args.url === "string") return pageCall("Open a web page in the browser", args.url, linked);
	if (call.name === "github_pr") {
		const base = typeof args.base === "string" && args.base ? args.base : "its default branch";
		return { what: "Open a pull request", detail: `${String(args.repo ?? "?")}: ${String(args.head ?? "?")} into ${base}${args.draft === true ? " (draft)" : ""}\n\n${String(args.title ?? "")}\n\n${String(args.body ?? "")}` };
	}
	if (call.name === "app" && (args.action === "publish" || args.action === "demo" || args.action === "preview" || args.action === "delete" || args.action === "unshare")) {
		const name = String(args.name ?? "?");
		if (args.action === "delete") return { what: "Delete an app", detail: `${name}: every version, and its public link if it has one` };
		if (args.action === "unshare") return { what: "Make an app private", detail: `${name}: its public link stops working` };
		if (args.action === "preview") return { what: "Preview an app", detail: `${name}: creates a 30-minute link anyone with it can open without signing in` };
		if (args.action === "demo") return { what: "Publish a demo", detail: `${name}: uploads ${String(args.folder ?? "?")} as a new version` };
		if (typeof args.folder === "string" && args.folder !== "") return { what: "Publish an app", detail: `${name}: uploads ${args.folder} from the machine as a new version; own-origin file links in its files are bundled too` };
		const fileNames = args.files !== null && typeof args.files === "object" ? Object.keys(args.files) : [];
		const assetEntries =
			args.assets !== null && typeof args.assets === "object"
				? Object.entries(args.assets as Record<string, unknown>).map(([path, ref]) => `${path} ← ${typeof ref === "string" ? (sharedFileId(ref) ?? ref) : String(ref)}`)
				: [];
		const total = fileNames.length + assetEntries.length;
		const listed = [...fileNames, ...assetEntries].join(", ");
		const note = fileNames.length > 0 ? "; own-origin file links in these files are bundled too" : "";
		return { what: "Publish an app", detail: `${name}: a new version replaces the current one (${total} files: ${listed}${note})` };
	}
	if (call.name === "send_email") return emailCard(args, ownerEmail());
	// An agent's brief is in its prompt from then on, its own scheduled checks' too, which nothing here binds.
	if (call.name === "agents" && args.action === "set_brief") {
		return { what: "Replace an agent's brief", detail: `${String(args.agentId ?? "?")}:\n\n${String(args.brief ?? "")}` };
	}
	// Another project's notes (Main answering the user's Ask Main to update): in its prompt and its coding sessions' from then on.
	if (call.name === "project_notes" && typeof args.project === "string") {
		return { what: "Replace a project's notes", detail: `${args.project}:\n\n${String(args.notes ?? "")}` };
	}
	return connectorCall(call, readOnly, destructive);
}

export type ApprovalDeps = {
	readonly kv: SyncKvStorage;
	/** Whether the conversation is a folder project's chat, which has nothing to push or open a pull request with, and isn't told of it. */
	readonly inFolder?: (conversationId: string) => boolean;
	/** Whether the conversation is a scheduled job's run (nobody to ask). */
	readonly unattended: (conversationId: ConversationId) => boolean;
	/** Tell the user: the app's pending list changed, and (for a new one) a notification. */
	readonly announce: (pending: readonly Approval[], added?: Approval) => void;
	/**
	 * Connector tools that need no approval in this scope (src/mcp/): read-only by their server, or (Main's only) so
	 * chosen in Settings. An agent never inherits Settings' "run without approval" (§18.15, 1): its own grant does that.
	 */
	readonly skipsApproval?: (server: string, tool: string, scope: string) => boolean;
	/** Another call this conversation asks the user before (a project's chat's coding_session, src/projects/chats.ts): its card's words. */
	readonly proposal?: (call: Pick<ToolCall, "name" | "arguments">, conversationId: string) => Promise<{ readonly what: string; readonly detail: string } | undefined>;
	/**
	 * For a conversation working in the user's own folder (docs/folder-access.md), the branches `git checkout` may name
	 * there: git that throws work away always asks (`destructiveGit`), as it could be the user's and in no commit, and
	 * staging all that is changed is refused (`stagesAll`).
	 */
	readonly ownFolder?: (conversationId: string) => Promise<readonly string[] | undefined>;
	/** Connector tools their server marks destructive, which their card says. */
	readonly destructive?: (server: string, tool: string) => boolean;
	/**
	 * For a connector that is a plain web API (src/mcp/api.ts): the request a call makes ("POST https://…"), which its card
	 * leads with, and whether an agent may be always allowed it (never one that changes things); or why it can't be made.
	 */
	readonly apiCall?: (server: string, tool: string, args: Record<string, unknown>) => { readonly request: string; readonly grantable: boolean } | { readonly refused: string } | undefined;
	readonly browserElement?: (n: number) => { link: boolean; label: string; url?: string } | undefined;
	/** The user's own address, if known: an email only to them goes unasked. */
	readonly ownerEmail?: () => string | undefined;
	/**
	 * Whether a tool call is still running, so an approved push keeps its write window only while it really runs: a
	 * call cut short by a restart may never reach `afterTool`, which would otherwise close it.
	 */
	readonly toolRunning?: (conversationId: string, taskId: string) => Promise<boolean>;
	/** Whether an unanswered approval in this conversation parks (stays answerable) instead of being denied: the user's lasting chats. */
	readonly parks?: (conversationId: string) => boolean;
	/** Whether the conversation was deleted (a temporary chat ended): its approvals are never shown, and none is asked. */
	readonly gone?: (conversationId: string) => boolean;
	/** A parked approval was approved: start the task again (on `approval.runnerId`), so the agent reruns the call. */
	readonly resume?: (approval: Approval) => void;
	/** The machine a shell call of this conversation runs on (chosen now if the run has not chosen yet). */
	readonly machine?: (conversationId: string) => Promise<string | undefined>;
	/**
	 * The machine an approved shell call will run on: the run's pin, chosen (and the cloud machine started) now if the run
	 * has none yet. Asked only once the call may go, so a denied one costs nothing; its write window opens there. The
	 * call's stop signal goes with it: a fallback card the choice asks is withdrawn when the run is stopped.
	 */
	readonly pin?: (conversationId: string, signal?: AbortSignal) => Promise<string | undefined>;
	/**
	 * An approved shell call of this run goes ahead on `runnerId` (where it was asked, and where the pin now is): its
	 * run's tools stay there until the call ends (`released`, from `afterTool`), so it can't run on the other machine.
	 */
	readonly approvedOn?: (conversationId: string, taskId: string, runnerId: string) => Promise<void>;
	readonly released?: (conversationId: string, taskId: string) => void;
	/** A machine as the agent is told it: "the user's computer", "the cloud machine". */
	readonly machineName?: (runnerId: string) => string;
	/** What to add when a call on this machine parks: how to keep its work until the user answers. */
	readonly parkedNote?: (runnerId: string | undefined) => string;
	/** What `pushProbe` printed for a plain push, run on its machine without starting one (undefined if it can't tell). */
	readonly pushDestination?: (conversationId: string, command: string) => Promise<string | undefined>;
	/** Whether plain pushes to non-protected GitHub branches run without asking (default: true). */
	readonly autoGithubPush?: () => boolean;
	/** The dedicated agent a conversation works for (its own chat, or a helper's for it); none for Main's (threads, jobs too). */
	readonly agentOf?: (conversationId: string) => string | undefined;
	/** An integration's tool of this name (src/plugins/host.ts), if one: its writes always ask. */
	readonly plugin?: (name: string) => PluginCall | undefined;
	/**
	 * Whether the run going in a conversation answers an agent's scheduled check that an integration's watch woke, or is
	 * a helper of one (decision 14): it asks nothing, so text the watch brought can't put a card in front of the user.
	 */
	readonly watchWoken?: (conversationId: string) => Promise<boolean>;
	/**
	 * Whether the run going in a conversation is untrusted: it read an integration's results, or was started by a scout's
	 * words (its message or report to Main), or follows from either (a helper, a helper's report, a late approval's
	 * rerun): everything outward asks there (`untrustedCall`), and no grant applies.
	 */
	readonly untrusted?: (conversationId: string) => Promise<boolean>;
	/**
	 * Whether the run going in a conversation read a web page (a search's results, a page fetched or opened), or is a
	 * helper of one: what would make a page's words lasting asks there (`webReadCall`), and no grant applies.
	 */
	readonly webRead?: (conversationId: string) => Promise<boolean>;
	/** The run going in a conversation calls a tool whose results are web pages' words (`READS_WEB`): marked from here on. */
	readonly readWeb?: (conversationId: string) => Promise<void>;
	/** The hosts what an integration returned in the run going in a conversation linked to: a page there may be fetched unasked. */
	readonly linkedHosts?: (conversationId: string) => Promise<readonly string[]>;
	/** Connector tools their server marks read-only (and not set to ask): all that runs unasked in such a run. */
	readonly readOnly?: (server: string, tool: string) => boolean;
	readonly now?: () => number;
};

/**
 * An erase for cards (`forgetInPluginApprovals`): each forgotten string replaced by `forgotten` as written, and as a card
 * shows it, since `argumentsDetail` indents a text of several lines under its argument's name and a label is one line.
 */
export function eraseOnCards(strings: readonly string[], forgotten: string): (text: string) => string {
	const indented = (text: string) =>
		text
			.split(LINE_BREAK)
			.map((line, i) => (i === 0 || line === "" ? line : `  ${line}`))
			.join("\n");
	const forms = [...new Set(strings.flatMap((each) => [indented(each), oneLine(each), each]))].filter((form) => form !== "");
	return (text) => forms.reduce((out, form) => out.split(form).join(forgotten), text);
}

/**
 * Forget (src/memory/erase.ts) reaching integrations' cards, which show what a write would send in full: a decided card
 * keeps its record (a late approval's rerun is checked against it, `holds`) with `erase` applied to what it says; a
 * card still answerable (parked too) and a late approval not yet acted on go, if they show forgotten text, so no
 * approval can send it after all. Run at startup, so nobody waits on a card. The cards of the user's threads (`thread`,
 * by conversation id) are left alone, as forget leaves threads; other cards (emails, comments) are not reached. How
 * many changed.
 */
export function forgetInPluginApprovals(kv: SyncKvStorage, erase: (text: string) => string, thread: (conversationId: string) => boolean): number {
	let changed = 0;
	for (const [key, approval] of kv.list<Approval>({ prefix: PREFIX })) {
		if (approval?.plugin === undefined || thread(approval.conversationId)) continue;
		const what = erase(approval.what);
		const detail = erase(approval.detail);
		const lead = approval.lead === undefined ? undefined : eraseLead(approval.lead, erase);
		if (what === approval.what && detail === approval.detail && JSON.stringify(lead) === JSON.stringify(approval.lead)) continue;
		if (approval.decision === undefined) kv.delete(key);
		else kv.put(key, { ...approval, what, detail, ...(lead === undefined ? {} : { lead }) } satisfies Approval);
		changed++;
	}
	for (const [key, resume] of kv.list<Resume>({ prefix: RESUME_PREFIX })) {
		// `approval-resume:<conversationId>:<id>`.
		if (resume?.plugin === undefined || thread(key.slice(RESUME_PREFIX.length).split(":")[0]!)) continue;
		if (erase(resume.what) === resume.what && erase(resume.detail) === resume.detail) continue;
		kv.delete(key);
		changed++;
	}
	return changed;
}

/**
 * An approval's notification: what is asked, by which agent when one asked (§18.7), then the start of what it is
 * about, which the app shows whole. A card that leads with the words going out (an integration's post) says what the
 * agent wants in its own words ("Scout wants to reply to @alice") and shows those words, not its arguments. A wake is a
 * question already ("Start the sandbox again?"), whoever asked: one machine serves them all; so is a move off it
 * ("Move this chat to your Mac?").
 */
export function approvalNotice(added: Pick<Approval, "what" | "detail" | "kind" | "lead">, agentName: string | undefined): { readonly title: string; readonly body: string } {
	const wake = added.kind === "cloud-wake";
	// A notification has room for a few lines only; the app shows all of it (a comment's whole text, say).
	const told = added.lead?.text ?? added.detail;
	const shown = told.length > 500 ? `${told.slice(0, 500)}… (the app shows all of it)` : told;
	// A card that asks a question already ("Move this chat to your Mac?") is its own title.
	const asks = added.what.endsWith("?");
	const title = wake
		? `☁ ${added.what}`
		: asks
			? agentName === undefined
				? added.what
				: `${agentName}: ${added.what}`
			: agentName === undefined
				? `Approve? ${added.what}`
				: added.lead !== undefined
					? `${agentName} wants to ${added.lead.short}`
					: `${agentName} wants to: ${added.what}`;
	return { title, body: `${shown}\n\n${wake ? "Approve or deny it in the app." : "Approve or deny it in the app."}` };
}

/** A card's lead with `erase` applied to every word of it: the post, what it quotes (other people's words), its lines. */
function eraseLead(lead: CardLead, erase: (text: string) => string): CardLead {
	const { quote, notes, cost, change } = lead;
	return {
		...lead,
		text: erase(lead.text),
		short: erase(lead.short),
		// Its link names its author too (x.com/alice/status/…): one a forgotten word was in goes, rather than be left broken.
		...(quote === undefined ? {} : { quote: { author: erase(quote.author), text: erase(quote.text), ...(quote.url === undefined || erase(quote.url) !== quote.url ? {} : { url: quote.url }) } }),
		...(cost === undefined ? {} : { cost: erase(cost) }),
		...(notes === undefined ? {} : { notes: notes.map(erase) }),
		...(change === undefined ? {} : { change: erase(change) }),
	};
}

type Asked = { readonly detail: string; readonly kind?: ApprovalKind; readonly runnerId?: string; readonly digest?: string; readonly pushTo?: string; readonly plugin?: string; readonly binding?: string };

/** An approved push still running: its scope and machine (none from before scopes: Main's, on any machine). */
type RunningPush = { readonly at: number; readonly conversationId: string; readonly scope?: string; readonly runnerId?: string };

export class Approvals {
	private readonly waiters = new Map<string, Set<(decision: "approved" | "denied") => void>>();
	/** The last call sent back to be split, per conversation (`splitFirst`): the same call made again asks instead. */
	private readonly sentBack = new Map<string, { readonly digest: string; readonly taskId: string }>();

	constructor(private readonly deps: ApprovalDeps) {}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	scopeOf(conversationId: string): string {
		return this.deps.agentOf?.(conversationId) ?? MAIN_SCOPE;
	}

	/**
	 * Whose record this is: its stored agent, else its conversation's server-owned attribution, so a card asked before
	 * scopes (no `agentId`) in an agent's chat stays that agent's and never answers, or grants, as Main's.
	 */
	private ownerOf(approval: Pick<Approval, "agentId" | "conversationId">): string {
		return approval.agentId ?? this.scopeOf(approval.conversationId);
	}

	/** A record as the app and the matching see it: its owner filled in when it was stored without one. */
	private owned(approval: Approval): Approval {
		const owner = this.ownerOf(approval);
		const { kind, ...rest } = approval;
		// A push asked in a run that read a web page keeps its kind for a late approval's rerun, and shows none.
		const shown = approval.webRead === true && kind === "push" ? rest : approval;
		return owner === MAIN_SCOPE || approval.agentId !== undefined ? shown : { ...shown, agentId: owner };
	}

	private ciGrant(scope: string, repo: string): CiRepository | undefined {
		return this.deps.kv.get<CiRepository>(`${CI_PREFIX}${scope}:${repo}`) ?? (scope === MAIN_SCOPE ? this.deps.kv.get<CiRepository>(CI_PREFIX + repo) : undefined);
	}

	/**
	 * A repository approval nobody answered in time, or a card that is never parked (`noPark`) past its wait: the call that
	 * waited on it was stopped, or the object restarted away from it, so no answer can reach it any more. (Other
	 * approvals time out in `ask`.)
	 */
	private expired(approval: Approval): boolean {
		if (approval.decision !== undefined) return false;
		if (approval.noPark === true) return this.now() >= approval.at + (approval.waitMs ?? approvalTiming.waitMs);
		return approval.ci !== undefined && this.now() >= approval.at + APPROVAL_TIMEOUT_MS;
	}

	private stale(approval: Approval): boolean {
		return approval.parkedAt !== undefined && approval.decision === undefined && this.now() - approval.parkedAt > PARKED_MS;
	}

	/** A parked approval whose conversation can't go on any more (a deleted thread): its card goes; an answer denies it. */
	private orphaned(approval: Approval): boolean {
		return approval.parkedAt !== undefined && approval.decision === undefined && this.deps.parks !== undefined && !this.deps.parks(approval.conversationId);
	}

	pending(): Approval[] {
		return Array.from(this.deps.kv.list<Approval>({ prefix: PREFIX }), ([, a]) => this.owned(a))
			.filter((a) => a.decision === undefined && !this.expired(a) && !this.stale(a) && !this.orphaned(a) && this.deps.gone?.(a.conversationId) !== true)
			.sort((a, b) => a.at - b.at);
	}

	/**
	 * These conversations were deleted (a chat and those under it): their approvals still unanswered go at once, with
	 * what they would have done, and a call still waiting on one is denied. Decided ones are left to `prune`, and to the
	 * purge, which removes every record of a purged conversation.
	 */
	cancel(conversationIds: readonly string[]): void {
		const ids = new Set(conversationIds);
		this.cancelWhere((approval) => ids.has(approval.conversationId));
	}

	/**
	 * An agent's permissions narrowed: its cards for what it may no longer do (`obsolete`, given the card with its owner)
	 * go at once, and a call still waiting on one is denied. (The call is checked again as it runs, too.)
	 */
	cancelFor(scope: string, obsolete: (approval: Approval) => boolean): void {
		this.cancelWhere((approval) => this.ownerOf(approval) === scope && obsolete(this.owned(approval)));
	}

	/**
	 * An integration was signed out, or into a new sign-in (another account, maybe): its cards still unanswered, parked
	 * ones too, go at once, as do late approvals not yet acted on and what agents were always allowed of it. Each covered
	 * only the sign-in it was asked under.
	 */
	dropPlugin(id: string): void {
		for (const [key, resume] of this.deps.kv.list<Resume>({ prefix: RESUME_PREFIX })) if (resume.plugin === id) this.deps.kv.delete(key);
		for (const [key, grant] of this.deps.kv.list<Grant>({ prefix: GRANT_PREFIX })) if (grant?.kind?.startsWith(`plugin:${id}:`) === true) this.deps.kv.delete(key);
		this.cancelWhere((approval) => approval.plugin === id);
	}

	private cancelWhere(cancels: (approval: Approval) => boolean): void {
		let cancelled = false;
		for (const [key, approval] of this.deps.kv.list<Approval>({ prefix: PREFIX })) {
			if (approval.decision !== undefined || !cancels(approval)) continue;
			this.deps.kv.delete(key);
			for (const wake of this.waiters.get(approval.id) ?? []) wake("denied");
			this.waiters.delete(approval.id);
			cancelled = true;
		}
		if (cancelled) this.deps.announce(this.pending());
	}

	/**
	 * Refuse this push and ask once; the user can approve in the existing UI, then the agent retries. `conversationId`:
	 * the conversation whose push it is.
	 */
	requestCiRepository(repo: string, review: Pick<CiReview, "workflows" | "trees" | "detail" | "active" | "versions" | "links">, conversationId: string): CiRequest {
		// A request of a chat deleted while it ran (its abort is on its way): nobody is asked, and nothing is kept.
		if (this.deps.gone?.(conversationId) === true) return "denied";
		repo = repo.toLowerCase();
		const scope = this.scopeOf(conversationId);
		if (covers(this.ciGrant(scope, repo), review)) return "granted";
		this.prune();
		for (const [key, approval] of this.deps.kv.list<Approval>({ prefix: PREFIX })) {
			// Each scope is asked on its own: Main's card can't answer an agent's push, nor one agent's another's.
			if (approval.ci?.repo !== repo || this.ownerOf(approval) !== scope) continue;
			const same = approval.ci.workflows === review.workflows && JSON.stringify(approval.ci.trees) === JSON.stringify(review.trees);
			if (same && approval.decision === "denied") return "denied";
			if (same && approval.decision === undefined && !this.expired(approval)) return "pending";
			// A newer workflow review replaces an old pending card; its stale button cannot grant access.
			if (approval.decision === undefined) this.deps.kv.delete(key);
		}
		const at = this.now();
		const record: Approval = {
			id: `ci-repo:${crypto.randomUUID()}`, what: `Allow agent pushes to ${repo}`, detail: review.detail,
			conversationId, at, expiresAt: at + APPROVAL_TIMEOUT_MS,
			...(scope === MAIN_SCOPE ? {} : { agentId: scope }),
			ci: { repo, workflows: review.workflows, trees: review.trees, active: review.active, versions: review.versions, links: review.links },
		};
		this.deps.kv.put(PREFIX + record.id, record);
		this.deps.announce(this.pending(), record);
		return "requested";
	}

	/**
	 * Whether a push this scope's user approved, on this machine, is running, or ended (or was approved) in the last few
	 * minutes (`PUSH_WINDOW_MS`). Another scope's approval, or one on another machine, never counts. A running push counts
	 * only while its call still runs (and for at most `PUSH_RUNNING_MAX_MS`); one cancelled or cut short is forgotten here.
	 */
	async pushRecentlyApproved(scope = MAIN_SCOPE, runnerId = ""): Promise<boolean> {
		if ((this.deps.kv.get<number>(`${PUSH_APPROVED_KEY}:${scope}:${runnerId}`) ?? 0) > this.now()) return true;
		if (scope === MAIN_SCOPE && (this.deps.kv.get<number>(PUSH_APPROVED_KEY) ?? 0) > this.now()) return true;
		for (const [key, running] of this.deps.kv.list<RunningPush>({ prefix: PUSH_RUNNING_PREFIX })) {
			const taskId = key.slice(PUSH_RUNNING_PREFIX.length);
			const live = this.now() - running.at < PUSH_RUNNING_MAX_MS && (await (this.deps.toolRunning?.(running.conversationId, taskId) ?? Promise.resolve(true)));
			if (!live) this.deps.kv.delete(key);
			else if ((running.scope ?? this.scopeOf(running.conversationId)) === scope && (running.runnerId === undefined || running.runnerId === runnerId)) return true;
		}
		return false;
	}

	private openPushWindow(scope: string, runnerId: string | undefined): void {
		this.deps.kv.put(`${PUSH_APPROVED_KEY}:${scope}:${runnerId ?? ""}`, this.now() + PUSH_WINDOW_MS);
	}

	/** An approved call ran: if it really pushes (not a mention, not a dry run), its window opens, and stays open while it runs. */
	private pushStarted(call: Pick<ToolCall, "name" | "arguments">, taskId: string, conversationId: string, scope: string, runnerId: string | undefined): void {
		const command = (call.arguments as { command?: unknown } | undefined)?.command;
		if (call.name !== "bash" || typeof command !== "string" || !gitPushes(command).some((push) => !push.dryRun)) return;
		this.deps.kv.put(PUSH_RUNNING_PREFIX + taskId, { at: this.now(), conversationId, scope, runnerId: runnerId ?? "" } satisfies RunningPush);
		this.openPushWindow(scope, runnerId);
	}

	/**
	 * An approved push's call ended. One that ran to its end keeps the window open from now (`completed`); one the
	 * harness ended itself (refused before it started, cancelled, cut off) is only forgotten, as when it stops without
	 * saying so (`pushRecentlyApproved`): the window it opened at its start runs out by itself.
	 */
	private pushEnded(taskId: string, completed: boolean): void {
		const running = this.deps.kv.get<RunningPush>(PUSH_RUNNING_PREFIX + taskId);
		if (running === undefined) return;
		this.deps.kv.delete(PUSH_RUNNING_PREFIX + taskId);
		if (!completed) return;
		// One from before scopes is its conversation's owner's: Main's on any machine, as before; an agent's on none it can name.
		const scope = running.scope ?? this.scopeOf(running.conversationId);
		if (running.scope === undefined && scope === MAIN_SCOPE) this.deps.kv.put(PUSH_APPROVED_KEY, this.now() + PUSH_WINDOW_MS);
		else this.openPushWindow(scope, running.runnerId);
	}

	/** A scope's records under `prefix`: its own (`<prefix><scope>:<name>`), and for Main those from before scopes (no colon). */
	private scoped<T>(prefix: string, scope: string): T[] {
		const found = new Map<string, T>();
		if (scope === MAIN_SCOPE) {
			for (const [key, value] of this.deps.kv.list<T>({ prefix })) if (!key.slice(prefix.length).includes(":")) found.set(key.slice(prefix.length), value);
		}
		for (const [key, value] of this.deps.kv.list<T>({ prefix: `${prefix}${scope}:` })) found.set(key.slice(prefix.length + scope.length + 1), value);
		return [...found.values()];
	}

	ciRepositories(scope = MAIN_SCOPE): CiRepository[] {
		return this.scoped<CiRepository>(CI_PREFIX, scope);
	}

	revokeCiRepository(repo: string, scope = MAIN_SCOPE): void {
		repo = repo.toLowerCase();
		this.deps.kv.delete(`${CI_PREFIX}${scope}:${repo}`);
		if (scope === MAIN_SCOPE) this.deps.kv.delete(CI_PREFIX + repo);
		for (const [key, approval] of this.deps.kv.list<Approval>({ prefix: PREFIX })) {
			if (approval.ci?.repo === repo && this.ownerOf(approval) === scope) this.deps.kv.delete(key);
		}
		this.deps.announce(this.pending());
	}

	grants(scope = MAIN_SCOPE): Grant[] {
		return this.scoped<Grant>(GRANT_PREFIX, scope);
	}

	/** Pre-approve a standing grant kind from Settings (e.g. plain pushes to non-GitHub remotes). */
	allowGrant(kind: string, label: string, scope = MAIN_SCOPE): Grant {
		const grant: Grant = { kind, label, at: this.now() };
		this.deps.kv.put(`${GRANT_PREFIX}${scope}:${kind}`, grant);
		return grant;
	}

	revokeGrant(kind: string, scope = MAIN_SCOPE): void {
		this.deps.kv.delete(`${GRANT_PREFIX}${scope}:${kind}`);
		if (scope === MAIN_SCOPE) this.deps.kv.delete(GRANT_PREFIX + kind);
	}

	/** An agent was deleted: its grants and repository approvals go with it (Main's are never an agent's). */
	revokeScope(scope: string): void {
		if (scope === MAIN_SCOPE || scope.includes(":")) return;
		for (const prefix of [GRANT_PREFIX, CI_PREFIX]) for (const [key] of this.deps.kv.list({ prefix: `${prefix}${scope}:` })) this.deps.kv.delete(key);
	}

	private granted(scope: string, kind: string | undefined): boolean {
		if (kind === undefined) return false;
		return this.deps.kv.get<Grant>(`${GRANT_PREFIX}${scope}:${kind}`) !== undefined || (scope === MAIN_SCOPE && this.deps.kv.get<Grant>(GRANT_PREFIX + kind) !== undefined);
	}

	/** What "always" on this record grants: its stored grant, or a plain push's from before agents (a wake grants nothing). */
	private grantOf(approval: Approval): Grantable | undefined {
		if (approval.webRead === true) return undefined;
		return approval.grant ?? (approval.kind === "push" ? { key: approval.kind, label: "Plain pushes" } : undefined);
	}

	/**
	 * The user's answer; false when there is no such pending approval. `always` (a plain push in Main; for an agent, what
	 * `grantFor` allows) also allows every later one in the same scope, and approves the others like it waiting there now.
	 * The grant and its scope come from the stored record, never from what the app sent.
	 */
	decide(id: string, approve: boolean, always = false): boolean {
		if (!this.answer(id, approve)) return false;
		const found = this.deps.kv.get<Approval>(PREFIX + id)!;
		const grant = this.grantOf(found);
		// What was recorded, not what was asked: an approval that can't go on any more is denied, and grants nothing.
		if (found.decision === "approved" && always && grant !== undefined) {
			const scope = this.ownerOf(found);
			this.deps.kv.put(`${GRANT_PREFIX}${scope}:${grant.key}`, { kind: grant.key, label: grant.label, at: this.now() } satisfies Grant);
			// Calls like it still being waited on in that scope go now; a parked one (nobody waiting) keeps its card, so one
			// answer starts one task. Another scope's are never answered by this one (`pending` names each card's owner).
			for (const other of this.pending()) {
				if ((other.agentId ?? MAIN_SCOPE) === scope && this.grantOf(other)?.key === grant.key && other.ci === undefined && other.parkedAt === undefined) this.answer(other.id, true);
			}
		}
		this.deps.announce(this.pending());
		return true;
	}

	private answer(id: string, approve: boolean): boolean {
		const found = this.deps.kv.get<Approval>(PREFIX + id);
		if (found === undefined || found.decision !== undefined) return false;
		if (this.expired(found) || this.stale(found)) return false;
		// A late approval goes on in the conversation that asked; one that no longer parks (deleted since) can't, so it is denied.
		if (found.parkedAt !== undefined && approve && this.deps.parks?.(found.conversationId) !== true) approve = false;
		const decision = approve ? "approved" : "denied";
		this.deps.kv.put(PREFIX + id, { ...found, decision, decidedAt: this.now() } satisfies Approval);
		if (approve && found.ci !== undefined) {
			const { repo, workflows, trees } = found.ci;
			this.deps.kv.put(`${CI_PREFIX}${this.ownerOf(found)}:${repo}`, { repo, workflows, trees, at: this.now() } satisfies CiRepository);
		}
		const waiting = this.waiters.get(id);
		for (const wake of waiting ?? []) wake(decision);
		this.waiters.delete(id);
		// Nobody waits on a parked approval any more: approving it starts the task again, and its rerun goes through.
		if (found.parkedAt !== undefined && !waiting?.size && approve) {
			const { what, detail, conversationId, kind, runnerId, digest, pushTo, plugin, binding } = found;
			const resume: Resume = {
				id,
				at: found.at,
				what,
				detail,
				...(digest ? { digest } : {}),
				...(kind ? { kind } : {}),
				...(runnerId ? { runnerId } : {}),
				...(pushTo ? { pushTo } : {}),
				...(plugin ? { plugin } : {}),
				...(binding ? { binding } : {}),
				until: this.now() + RESUME_WINDOW_MS,
			};
			this.deps.kv.put(`${RESUME_PREFIX}${conversationId}:${id}`, resume);
			this.deps.resume?.({ ...found, decision, decidedAt: this.now() });
		}
		return true;
	}

	/**
	 * The call matches a late approval the agent was told to act on: it goes through, once, on the machine it was asked
	 * on. The same whole call (its hash); or a plain push of the same branches to the same destination, resolved on the
	 * machine both times, from another folder (the agent may have moved the work somewhere that survives a stop).
	 */
	private resumed(conversationId: string, call: Asked): Resume | undefined {
		const found = this.resumeOf(conversationId, call);
		if (found === undefined) return undefined;
		this.deps.kv.delete(found[0]);
		return found[1];
	}

	/** Forget a late approval's rerun: its call may not go through unasked any more (src/agent-do.ts `resumeApproved`). */
	dropResume(conversationId: string, id: string): void {
		this.deps.kv.delete(`${RESUME_PREFIX}${conversationId}:${id}`);
	}

	/** The late approval `resumed` would take for this call, and its key, left in place. */
	private resumeOf(conversationId: string, call: Asked): [string, Resume] | undefined {
		for (const [key, resume] of this.deps.kv.list<Resume>({ prefix: `${RESUME_PREFIX}${conversationId}:` })) {
			if (resume.until <= this.now() || resume.runnerId !== call.runnerId) continue;
			const same = resume.digest !== undefined && resume.digest === call.digest;
			const samePush =
				call.kind !== undefined &&
				resume.kind === call.kind &&
				resume.pushTo !== undefined &&
				resume.pushTo === call.pushTo &&
				plainPushTarget(resume.detail) === plainPushTarget(call.detail);
			if (!same && !samePush) continue;
			return [key, resume];
		}
		return undefined;
	}

	/** Wait for the user's answer on this call (one record per tool task, so a rerun after a restart finds it). */
	async ask(
		id: string,
		conversationId: string,
		what: string,
		detail: string,
		context: Context,
		call: Omit<Asked, "detail"> & { readonly agentId?: string; readonly grant?: Grantable; readonly wake?: Approval["wake"]; readonly untrusted?: true; readonly webRead?: true; readonly lead?: CardLead; readonly waitMs?: number; readonly noPark?: true } = {},
	): Promise<"approved" | "denied" | "timed-out"> {
		let record = this.deps.kv.get<Approval>(PREFIX + id);
		if (record === undefined) {
			// A call of a chat deleted while it ran (its abort is on its way): nobody is asked, and nothing is kept.
			if (this.deps.gone?.(conversationId) === true) return "denied";
			this.prune();
			const { kind, runnerId, digest, pushTo, agentId, grant, wake, plugin, binding, untrusted, webRead, lead, waitMs, noPark } = call;
			const bound = { ...(plugin ? { plugin } : {}), ...(binding ? { binding } : {}) };
			const resume = this.resumed(conversationId, { ...call, detail });
			if (resume !== undefined) {
				this.deps.kv.put(PREFIX + id, { id, what, detail, conversationId, at: this.now(), decision: "approved", decidedAt: this.now(), resumedFrom: { id: resume.id, at: resume.at }, ...(digest ? { digest } : {}), ...bound } satisfies Approval);
				return "approved";
			}
			record = {
				id,
				what,
				detail,
				conversationId,
				at: this.now(),
				...(kind ? { kind } : {}),
				...(runnerId ? { runnerId } : {}),
				...(digest ? { digest } : {}),
				...(pushTo ? { pushTo } : {}),
				...(agentId ? { agentId } : {}),
				...(grant ? { grant } : {}),
				...(wake ? { wake } : {}),
				...bound,
				...(untrusted ? { untrusted } : {}),
				...(webRead ? { webRead } : {}),
				...(lead ? { lead } : {}),
				...(waitMs !== undefined ? { waitMs } : {}),
				...(noPark ? { noPark } : {}),
			};
			this.deps.kv.put(PREFIX + id, record);
			this.deps.announce(this.pending(), record);
		}
		if (record.decision !== undefined) return record.decision;
		if (record.parkedAt !== undefined) return "timed-out";
		const left = record.at + (record.waitMs ?? approvalTiming.waitMs) - this.now();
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
			if (result !== "timed-out") return result;
			// An answer may have landed after the timer fired but before this ran: it stands.
			const current = this.deps.kv.get<Approval>(PREFIX + id) ?? record;
			if (current.decision !== undefined) return current.decision;
			const parks = current.noPark !== true && this.deps.parks?.(conversationId) === true;
			this.deps.kv.put(PREFIX + id, (parks ? { ...current, parkedAt: this.now() } : { ...current, decision: "denied", decidedAt: this.now() }) satisfies Approval);
			this.deps.announce(this.pending());
			return result;
		} finally {
			clearTimeout(timer);
			set.delete(wake);
		}
	}

	/**
	 * A call of this conversation asked on `runnerId` that may still run there: unanswered (parked too), or approved late
	 * and not yet run again. Moving the chat off that machine would strand it (src/agent-do.ts `releaseCloud`).
	 */
	waitingOn(conversationId: string, runnerId: string): { readonly what: string } | undefined {
		const asked = this.pending().find((approval) => approval.conversationId === conversationId && approval.runnerId === runnerId);
		if (asked !== undefined) return asked;
		for (const [, resume] of this.deps.kv.list<Resume>({ prefix: `${RESUME_PREFIX}${conversationId}:` })) if (resume.until > this.now() && resume.runnerId === runnerId) return resume;
		return undefined;
	}

	find(id: string): Approval | undefined {
		return this.deps.kv.get<Approval>(PREFIX + id);
	}

	/**
	 * The decision `id` (its record's `at`) still has a record: its own, or a late approval's rerun that went through on
	 * it (which outlives the parked card's).
	 */
	holds(id: string, at: number): boolean {
		if (this.find(id)?.at === at) return true;
		for (const [, a] of this.deps.kv.list<Approval>({ prefix: PREFIX })) if (a.resumedFrom?.id === id && a.resumedFrom.at === at) return true;
		return false;
	}

	/** Drop decided records older than a day, repository approvals nobody answered, stale or orphaned parked ones, and a deleted chat's. */
	prune(): void {
		for (const [key, a] of this.deps.kv.list<Approval>({ prefix: PREFIX })) {
			if ((a.decidedAt !== undefined && this.now() - a.decidedAt > 86_400_000) || this.expired(a) || this.stale(a) || this.orphaned(a) || this.deps.gone?.(a.conversationId) === true) this.deps.kv.delete(key);
		}
		for (const [key, resume] of this.deps.kv.list<Resume>({ prefix: RESUME_PREFIX })) if (resume.until <= this.now()) this.deps.kv.delete(key);
	}

	/** What else asks in an untrusted run (`untrustedCall`), with this deployment's connectors, integrations and the run's links. */
	private async strictCall(call: Pick<ToolCall, "name" | "arguments">, conversationId: string): Promise<ReturnType<typeof outwardCall>> {
		// Looked up for a page fetch only, so everyday work doesn't read the run.
		const linked = call.name === "web_fetch" || call.name === "browser" ? ((await this.deps.linkedHosts?.(conversationId)) ?? []) : [];
		return untrustedCall(call, this.deps.readOnly, this.deps.destructive, this.deps.ownerEmail, this.deps.plugin, () => linked);
	}

	/**
	 * What a codemode script's call would ask for in this conversation's run beyond `outwardCall` (src/codemode/): in an
	 * untrusted run, what `untrustedCall` adds, so a script is refused it rather than left waiting on a card. Its label.
	 */
	async strictWhat(call: Pick<ToolCall, "name" | "arguments">, conversationId: string): Promise<string | undefined> {
		if (readsWeb(call)) await this.deps.readWeb?.(conversationId);
		const strict = await this.strictCall(call, conversationId);
		if (strict !== undefined && (await this.deps.untrusted?.(conversationId)) === true) return strict.what;
		const held = webReadCall(call, this.deps.readOnly, this.deps.destructive);
		return held !== undefined && (await this.deps.webRead?.(conversationId)) === true ? held.what : undefined;
	}

	/**
	 * A push that asks only for how it is written: other steps beside it (`splittablePush`), or no remote named, so where
	 * it goes can't be read. Sent back to the agent with how to write it, while a plain push may run unasked here. Not a
	 * call already asked (a restart) or approved late, which runs as it was approved; and the same call made again asks.
	 */
	private async splitFirst(call: Pick<ToolCall, "name" | "arguments">, outward: NonNullable<ReturnType<typeof outwardCall>>, conversationId: string, taskId: string, scope: string, noGrant = false): Promise<string | undefined> {
		const unnamed = outward.kind === "push" && pushProbe(outward.detail) === undefined;
		if (outward.split !== true && !unnamed) return undefined;
		// No grant applies in a run that read a web page: as if there were none.
		const granted = !noGrant && this.granted(scope, "push");
		if (unnamed ? granted || !this.autoPush() : !granted && !this.autoPush()) return undefined;
		if (this.find(taskId) !== undefined) return undefined;
		const digest = await callDigest(call, outward.binding);
		const runnerId = await this.deps.machine?.(conversationId);
		if (this.resumeOf(conversationId, { detail: outward.detail, digest, ...(outward.kind ? { kind: outward.kind } : {}), ...(runnerId ? { runnerId } : {}) }) !== undefined) return undefined;
		const before = this.sentBack.get(conversationId);
		if (before !== undefined && before.digest === digest && before.taskId !== taskId) return undefined;
		this.sentBack.set(conversationId, { digest, taskId });
		const how = "`git push origin <branch>` (the remote and branch written out; only cd joined by &&, git reads, grep, head and tail may be in the command). A plain push like that to GitHub runs without asking the user.";
		return unnamed
			? `This push names no remote, so where it goes can't be checked, and it didn't run. Write it as ${how}`
			: `Nothing in this call ran, not even the steps before the push: a push has to be a call of its own. Run the other steps first, without the push, then push in a separate call: ${how}`;
	}

	/** Whether plain pushes to GitHub run unasked (Settings, on by default). */
	private autoPush(): boolean {
		return this.deps.autoGithubPush?.() ?? true;
	}

	private apiCall(call: Pick<ToolCall, "name" | "arguments">) {
		const args = (call.arguments ?? {}) as Record<string, unknown>;
		return call.name === "mcp" && args.action === "call" ? this.deps.apiCall?.(String(args.server ?? ""), String(args.tool ?? ""), (args.arguments ?? {}) as Record<string, unknown>) : undefined;
	}

	/** Before what the command does outward, so no grant or plain push beside it lets it run unasked. */
	private async losesFiles(call: Pick<ToolCall, "name" | "arguments">, conversationId: string): Promise<{ what: string; detail: string } | undefined> {
		const command = (call.arguments as { command?: unknown } | undefined)?.command;
		// The folder is looked up only for a command that may, so everyday work doesn't pay for it.
		if (call.name !== "bash" || typeof command !== "string" || !destructiveGit(command)) return undefined;
		const branches = await this.deps.ownFolder?.(conversationId);
		return branches !== undefined && destructiveGit(command, branches) ? { what: "Discard work in your folder", detail: command } : undefined;
	}

	/** Whether the call would stage or commit the user's own changes with the agent's, in the user's folder. */
	private async takesTheirs(call: Pick<ToolCall, "name" | "arguments">, conversationId: string): Promise<boolean> {
		const command = (call.arguments as { command?: unknown } | undefined)?.command;
		return call.name === "bash" && typeof command === "string" && stagesAll(command) && (await this.deps.ownFolder?.(conversationId)) !== undefined;
	}

	/** What the `beforeTool` hook decides for a call: undefined lets it run, `block` tells the agent why it didn't. */
	async check(call: Pick<ToolCall, "name" | "arguments">, api: { readonly conversationId: ConversationId; readonly taskId: unknown }, context: Context): Promise<{ block: string } | undefined> {
		const conversationId = String(api.conversationId);
		// Main's grants for Main's chats; an agent's own for it and its helpers (never another's, never Main's).
		const scope = this.scopeOf(conversationId);
		const skips = this.deps.skipsApproval;
		// Before the tool runs: what the page says is in the run's context by its next call.
		if (readsWeb(call)) await this.deps.readWeb?.(conversationId);
		if (await this.takesTheirs(call, conversationId)) return { block: `Nothing in this call ran. ${STAGE_BY_NAME}` };
		const asked: ReturnType<typeof outwardCall> =
			(await this.losesFiles(call, conversationId)) ??
			outwardCall(call, skips && ((server, tool) => skips(server, tool, scope)), this.deps.browserElement, this.deps.ownerEmail, this.deps.destructive, this.deps.plugin) ?? (await this.deps.proposal?.(call, conversationId));
		// In an untrusted run, what would otherwise run unasked asks too. Only a call that would is looked
		// up, so everyday work doesn't read the run's inputs.
		const strict = asked ?? (await this.strictCall(call, conversationId));
		const told = (asked !== undefined || strict !== undefined) && (await this.deps.untrusted?.(conversationId)) === true;
		// In a run that read a web page, far less: what would make a page's words lasting, and no grant for what asks
		// (below). Looked up only for a call either holds.
		const held: ReturnType<typeof outwardCall> = told ? undefined : (asked ?? webReadCall(call, this.deps.readOnly, this.deps.destructive));
		const webRead = held !== undefined && (await this.deps.webRead?.(conversationId)) === true;
		const plain = told ? strict : webRead ? held : asked;
		if (plain === undefined) return undefined;
		const web = this.apiCall(call);
		if (web !== undefined && "refused" in web) return { block: web.refused };
		const outward = web === undefined ? plain : { ...plain, detail: apiDetail(web.request, ((call.arguments as Record<string, unknown>).arguments ?? {}) as Record<string, unknown>) };
		if (outward.refuse !== undefined) return { block: outward.refuse };
		// Before a push's probe or a grant: what an integration's watch brought decides nothing that would ask.
		if ((await this.deps.watchWoken?.(conversationId)) === true) {
			return { block: `${outward.what} needs the user's approval, and this run was started by a scheduled check that an integration's watch woke, so it can't ask: what the watch brought is other people's words. Say in your answer what you would do; the user does it, or asks you to, when they open this chat.` };
		}
		const command = (call.arguments as { command?: unknown } | undefined)?.command;
		const probed = outward.kind === "push" && typeof command === "string" ? readPushProbe(await this.deps.pushDestination?.(conversationId, command)) : undefined;
		const pushTo = probed?.to;
		// A plain push git sends to pi-term's GitHub proxy, which enforces the branch rules: runs unasked when autoGithubPush
		// is enabled (default true, never in an untrusted run). It opens no Artifacts write window.
		if (probed?.github === true && !told && this.autoPush()) return undefined;
		const split = told ? undefined : await this.splitFirst(call, outward, conversationId, String(api.taskId), scope, webRead);
		if (split !== undefined) return { block: split };
		if (this.deps.unattended(api.conversationId)) {
			return { block: `${outward.what} needs the user's approval, and a scheduled job can't ask for it. Say in your report what you would do instead.` };
		}
		// No grant in an untrusted run, nor in one that read a web page: neither one given before, nor "Always" on its card.
		const grant = told || webRead || web?.grantable === false ? undefined : grantFor(call, outward, scope);
		const runnerId = call.name === "bash" ? await this.deps.machine?.(conversationId) : undefined;
		if (this.granted(scope, grant?.key)) {
			// The Artifacts write window opens for its few minutes only, for this scope on the machine the push runs on: a
			// command kept running can't hold it open.
			if (grant?.key === "push") this.openPushWindow(scope, (await this.deps.pin?.(conversationId, context.abortSignal)) ?? runnerId);
			return undefined;
		}
		// Too long to show whole: refused, not asked with a card cut short (MAX_DETAIL_CHARS).
		if (outward.detail.length > MAX_DETAIL_CHARS) {
			return {
				block: `This can't be asked for (${outward.what.toLowerCase()}): the user would have to approve ${outward.detail.length.toLocaleString("en-US")} characters, more than the ${MAX_DETAIL_CHARS.toLocaleString("en-US")} an approval shows, so it didn't run. Shorten it or send it in parts, each asked on its own.`,
			};
		}
		// An integration's write covers the sign-in it is asked under, and only that (a rerun after a late approval too).
		const digest = await callDigest(call, outward.binding);
		let lead = outward.lead;
		// An integration's write is checked before its card is shown (its daily spend stop, the provider's own rules): one it
		// would refuse gets no card, and the agent is told why, with the link to do it by hand. Once per call: not again
		// for a card already asked (a restart) nor a late approval's rerun.
		const integration = outward.plugin === undefined ? undefined : this.deps.plugin?.(call.name);
		if (integration?.precheck !== undefined && this.find(String(api.taskId)) === undefined && this.resumeOf(conversationId, { detail: outward.detail, digest, ...(runnerId ? { runnerId } : {}) }) === undefined) {
			const args = (call.arguments ?? {}) as Record<string, unknown>;
			const checked = await awaitWithContext(integration.precheck(args, context.abortSignal, conversationId), context);
			if (checked.refused !== undefined) return { block: checked.refused };
			// Signed out, or in again, while it was checked: its cards were dropped then, so none is shown now for the old
			// sign-in (nor what it read). Nor once posting was turned off meanwhile.
			const now = this.deps.plugin?.(call.name);
			if (now?.binding !== outward.binding) {
				return { block: `Not asked: the integration was signed out or signed in again while this was checked (${outward.what.toLowerCase()}), and an approval covers only the sign-in it is asked under. Tell the user; ask again only if they still want it.` };
			}
			const off = now?.effect === "write" ? now.refused?.(args) : undefined;
			if (off !== undefined) return { block: off };
			lead = integration.card(args, checked).lead;
		}
		const options = {
			// A plain push's kind offers "Always", which a scout's run doesn't.
			...(outward.kind && !told ? { kind: outward.kind } : {}),
			...(runnerId ? { runnerId } : {}),
			...(pushTo ? { pushTo } : {}),
			digest,
			...(outward.plugin ? { plugin: outward.plugin } : {}),
			...(outward.binding ? { binding: outward.binding } : {}),
			// An agent's card names it, and offers "Always allow for <agent>" when this call can be always allowed.
			...(scope === MAIN_SCOPE ? {} : { agentId: scope, ...(grant ? { grant } : {}) }),
			...(told ? { untrusted: true as const } : {}),
			...(webRead ? { webRead: true as const } : {}),
			...(lead ? { lead } : {}),
		};
		const answer = await this.ask(String(api.taskId), conversationId, outward.what, outward.detail, context, options);
		// Signed out, or in again, while the card waited: what was approved was another sign-in's.
		if (answer === "approved" && outward.binding !== undefined && this.deps.plugin?.(call.name)?.binding !== outward.binding) {
			return { block: `Approved, but not run: the integration was signed out or signed in again while the card waited, and an approval covers only the sign-in it was given under (${outward.what.toLowerCase()}). Tell the user; ask again only if they still want it.` };
		}
		// Its connector removed, or added again elsewhere, while the card waited: what was approved was another request.
		if (answer === "approved" && web !== undefined) {
			const now = this.apiCall(call);
			if (now === undefined || "refused" in now || now.request !== web.request) return { block: `Approved, but not run: the connector was changed while the card waited (${outward.what.toLowerCase()}). Tell the user; ask again only if they still want it.` };
		}
		if (answer === "approved") {
			// The machine it was asked on was a guess while the run had none pinned (the Mac may have woken, or gone, since):
			// it runs only there. The same path on the other machine holds other files, and the user approved this one.
			const runsOn = call.name === "bash" ? ((await this.deps.pin?.(conversationId, context.abortSignal)) ?? runnerId) : runnerId;
			if (call.name === "bash" && runnerId !== undefined && runsOn !== undefined && runsOn !== runnerId) {
				const name = (id: string) => this.deps.machineName?.(id) ?? id;
				return {
					block: `The user approved this (${outward.what.toLowerCase()}) on ${name(runnerId)}, but this chat's tools now run on ${name(runsOn)}, so it didn't run: the same path there holds other files. Tell the user; if they still want it here, call it again, which asks them again.`,
				};
			}
			if (call.name === "bash" && runsOn !== undefined) await this.deps.approvedOn?.(conversationId, String(api.taskId), runsOn);
			this.pushStarted(call, String(api.taskId), conversationId, scope, runsOn);
			return undefined;
		}
		const parked = this.deps.parks?.(conversationId) === true;
		// The whole call is held: a command's steps before the one that asked (`git commit && git push`) didn't run either.
		const none = "Nothing in this call ran, not even a command's steps before the one that asked.";
		return {
			block:
				answer === "denied"
					? `The user denied this (${outward.what.toLowerCase()}). ${none} Don't try it another way; ask them what they want instead.`
					: parked
						? `No answer from the user within ${Math.round(approvalTiming.waitMs / 60_000)} min, so this didn't run yet (${outward.what.toLowerCase()}). ${none} It still waits in the app: if they approve it later, you'll be told to run it then, on the same machine. ${this.deps.parkedNote?.(runnerId) ?? ""}Then say so and stop; don't retry it.`
						: `No answer from the user within ${Math.round(approvalTiming.waitMs / 60_000)} min, so this didn't run (${outward.what.toLowerCase()}). ${none} Tell them it's waiting for their OK.`,
		};
	}

	extension() {
		return defineExtension({
			name: "approvals",
			sections: [
				section(
					"approvals",
					// The line on a scout's words only in a run they started (`untrusted`): no other chat pays for it.
					async ({ conversationId }) =>
						(this.deps.inFolder?.(String(conversationId)) === true
							? "Outward actions wait for the user's approval in the app before they run: acting on a web page in the browser, and a connector's tool that changes something. Call the tool as usual; it runs once they approve. Say beforehand what you are about to do, and if they deny one, ask instead of finding another way."
							: "Pushing to GitHub (any branch but protected ones) and opening pull requests with github_pr (from the main chat, or a dedicated agent given GitHub; a scheduled job reports the pushed branch instead) don't ask: write each push as a plain push (git push to a named remote whose URL is github.com, no force, delete or tags, with only cd joined by && and git reads beside it in the command: commit and test in calls before it), and PiTerm refuses protected branches, tags and deletes itself. Other outward actions wait for the user's approval in the app before they run: pushes to other remotes, force pushes, pushes it can't read, GitHub writes through gh, comments, requests that change something (POST, PUT, DELETE), publishing, deploying, connecting to other machines, posts and replies through integrations, and emails to anyone but the user. Call the tool as usual; it runs once they approve. Batch such steps so they approve once, say beforehand what you are about to do, and if they deny one, ask instead of finding another way. The user may always allow plain pushes to other remotes too.") +
						((await this.deps.untrusted?.(String(conversationId))) === true
							? " In a run that read an integration's results or a connector's, or was started by a message from an agent with integrations, every outward action asks, these too, and so do replacing an agent's brief, editing USER.md, an integration's search, and fetching or opening a page with a query string or on a site those results didn't link to."
							: ""),
				),
			],
			hooks: [
				hook(ToolTask, {
					beforeTool: (call, api, context) => this.check(call, api, context),
					afterTool: (_call, result, api) => {
						this.pushEnded(String(api.taskId), harnessWrote(result) === undefined);
						this.deps.released?.(String(api.conversationId), String(api.taskId));
						return undefined;
					},
				}),
			],
		});
	}
}
