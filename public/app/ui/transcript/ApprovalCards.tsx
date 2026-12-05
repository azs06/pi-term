/*
 * The approval strip's cards (app.js approvalCard, cloudWakeCard, agentProposalCard). Each holds its own fold, its
 * answer in flight, and whether it is gone (answered elsewhere, or past its deadline): then it says so and offers
 * Dismiss instead of buttons that would do nothing.
 */
import { useQuery } from "@tanstack/react-query";
import { Fragment, type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { agentEditRows, agentProposalRows, approvalLead, approvalView, cardWait, cloudWakeAnswerError, cloudWakeView, MAIN_CONVERSATION, mainLabel } from "../../state.js";
import { toast } from "../../lib/toast.ts";
import { openNewAgent } from "../agents/sheet.ts";
import { composeIn } from "../../store/chat.ts";
import { send } from "../../store/connection.ts";
import { current } from "../../store/conversation.ts";
import { useConv } from "../../store/hooks.ts";
import { agentsQuery, type AgentRecord, api, type ApiError, authHeaders, qk, queryClient } from "../../store/queries.ts";
import type { Approval, Tile } from "../../store/types.ts";
import { useMainTile } from "../agents/main.ts";
import { Avatar, Icon, IconButton, pictureTile, StatusDot } from "../common/Icon.tsx";
import { Quoted } from "../common/Quoted.tsx";
import { EXTERNAL_ICON } from "../common/icons.ts";
import { offerShowAll, useScrollEdges } from "../common/scrollEdges.ts";
import { approvalActions, askedByMain, askerName, type CardAction, cloudWakeActions, parseCommandDetail, proposalActions } from "./approvalActions.ts";
import { CLOUD, DETAILS } from "./text.ts";

/** A repository's CI review (src/approvals/ ci): the workflow files a push would run. */
type Ci = { repo: string; links?: { label: string; url: string }[]; versions?: string[]; active?: string[] };
/** What Main's and an agent's cards carry beyond the strip's own fields. */
type Fields = { at?: number; what?: string; detail?: string; code?: string; ci?: Ci; conversationTitle?: string };

type Props = { approval: Approval; onDismiss: () => void; /** "1 of 2" while other cards wait under it. */ place?: string };

const GONE = "No longer waiting for an answer.";

function DismissButton({ onDismiss }: { onDismiss: () => void }) {
	return (
		<button type="button" className="ghost" onClick={onDismiss}>
			Dismiss
		</button>
	);
}

/** POST /approvals/<id>: the answer, or undefined when it never got one. */
function answer(id: string, body: { approve: boolean; always?: boolean }): Promise<Response | undefined> {
	return fetch(`/approvals/${encodeURIComponent(id)}`, { method: "POST", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify(body) }).catch(() => undefined);
}

/** Main's card, or a dedicated agent's: the question, what it acts on under it, and its buttons; the chevron shows the rest. */
export function ApprovalCard({ approval, onDismiss, place }: Props) {
	const a = approval as Approval & Fields;
	const summaries = useConv((c) => c.summaries);
	// Open from the start: what a card asks is read whole before deciding (its chevron folds it away).
	const [open, setOpen] = useState(true);
	const [busy, setBusy] = useState(false);
	const [gone, setGone] = useState(false);
	// The deadline's length, timed from now: the server's clock and this device's may disagree, and late is safe (the
	// server refuses a late answer and the card turns into this notice then). Without its asking time (`at`), the time
	// left by this device's clock, as the agent proposal's card does: never NaN, which would end the card at once.
	useEffect(() => {
		if (!a.expiresAt) return;
		const timer = setTimeout(() => setGone(true), typeof a.at === "number" ? Math.max(0, a.expiresAt - a.at) : cardWait(a, Date.now()));
		return () => clearTimeout(timer);
	}, []);

	const ci = a.ci;
	const schedule = a.kind === "schedule";
	// A dedicated agent's (docs/threads.md §18.7): "<agent> wants to …", its tile, and Allow once / Always allow for it / Deny.
	const view = approvalView(a, summaries);
	// An integration's post: the post first, what it answers, its cost, then the call in full folded (state.js approvalLead).
	const lead = approvalLead(a);

	// The card is its question and buttons; the chevron (or a tap on the question) shows what it is about.
	const body: ReactNode[] = [];
	if (ci) {
		// Each link opens the workflow files at a commit that has them, the version the approval covers.
		const links = ci.links ?? [{ label: "default branch", url: `https://github.com/${ci.repo}/tree/HEAD/.github/workflows` }];
		const inventory = ci.versions ? [`Active: ${(ci.active ?? []).join(", ")}`, `Workflow files on branches and tags:`, ...ci.versions.map((line) => `- ${line}`)].join("\n") : a.detail;
		body.push(
			<p key="risk" className="approval-note">
				CI can run agent-written code with repository tokens or secrets, and the agent pushes any branch that isn't protected. Allow only if CI does not run on the agent's branches and PRs, or uses a read-only token and no secrets.
			</p>,
			<p key="lasts" className="approval-note approval-muted">
				This lasts until the workflow files change, then you are asked again. Repository settings and secrets are not checked: revoke if those change. Deny hides this request for a day.
			</p>,
			<p key="links" className="approval-links">
				{"Review workflows: "}
				{links.map(({ label, url }, i) => (
					<Fragment key={i}>
						{i > 0 && " · "}
						<a href={url} target="_blank" rel="noopener noreferrer">
							{label}
						</a>
					</Fragment>
				))}
			</p>,
			<details key="versions">
				<summary>Workflows and versions</summary>
				<pre className="approval-detail">{inventory}</pre>
			</details>,
		);
	} else if (lead) {
		// All of it as text: the quote is other people's words, and its link one the server checked is to the integration.
		body.push(
			<p key="lead" className="approval-lead">
				{lead.text}
			</p>,
		);
		if (lead.quote)
			body.push(
				<div key="quote" className="approval-quote">
					<p className="approval-quote-head">
						{lead.quote.label}
						{lead.quote.url && (
							<>
								{" "}
								<a className="approval-quote-link" href={lead.quote.url} target="_blank" rel="noopener noreferrer" title="Open original" aria-label="Open original">
									<Icon path={EXTERNAL_ICON} size={13} />
								</a>
							</>
						)}
					</p>
					<blockquote>{lead.quote.text}</blockquote>
				</div>,
			);
		if (lead.cost)
			body.push(
				<p key="cost" className={lead.cost.warn ? "approval-note approval-warn" : "approval-note approval-muted"}>
					{lead.cost.text}
				</p>,
			);
		lead.notes.forEach((note, i) =>
			body.push(
				<p key={`note${i}`} className="approval-note approval-muted">
					{note}
				</p>,
			),
		);
		// What approving sends, every argument as the server built it.
		body.push(
			<details key="exact" className="approval-exact">
				<summary>Exact request</summary>
				<pre className="approval-detail">{a.detail}</pre>
			</details>,
		);
	}
	const more = body.length > 0;
	const fold = () => setOpen(!open);

	const decide = async (yes: boolean, forGood = false): Promise<boolean> => {
		setBusy(true);
		if (schedule) {
			// Approve says what the user would type, so the agent hears it too; Deny just drops the proposal.
			// To the main chat, whose tools proposed it, whichever chat is shown.
			// It steers the main chat's run, as typing it there would; while a thread is shown, `busy` is the thread's.
			const state = current();
			if (yes) send({ type: "submit", text: `confirm schedule ${a.code}`, conversationId: MAIN_CONVERSATION, steer: state.focusId === MAIN_CONVERSATION && state.busy, requestId: crypto.randomUUID() });
			else {
				// Only a 404 means it is gone; on any other failure the proposal still waits, so the buttons come back.
				await api(`/jobs/proposals/${encodeURIComponent(String(a.code))}`, { method: "DELETE" }).catch((error: ApiError) => {
					if (error.status === 404) setGone(true);
					else setBusy(false);
				});
			}
			return false;
		}
		const response = await answer(a.id, { approve: yes, always: forGood });
		if (response?.status === 404) setGone(true);
		else if (!response?.ok) setBusy(false);
		// The grants it made are listed afresh where they show: the agent's settings, or Settings → Approvals.
		else if (forGood && view) void queryClient.invalidateQueries({ queryKey: qk.agentGrants(view.agent.id), exact: true });
		else if (forGood) void queryClient.invalidateQueries({ queryKey: qk.approvalGrants });
		return response?.ok === true;
	};

	// Change it: denied, and the chat that asked gets "Change the reply to @alice: " to finish.
	const change = lead?.change;
	const act = async (action: CardAction["action"]) => {
		if (action === "once") return void decide(true);
		if (action === "always") return void decide(true, true);
		// Only once the denial is in: a card answered elsewhere meanwhile leaves the composer alone.
		if (action === "change") return void ((await decide(false)) && change && composeIn(change.conversationId, change.text));
		return void decide(false);
	};
	// The card's choices, as approvalActions.ts lists them: the way out first, the primary last, at the row's right end.
	const buttons = approvalActions(a, summaries).map((choice) => <ChoiceButton key={choice.action} choice={choice} busy={busy} onClick={() => void act(choice.action)} />);

	// An integration's post: its start under the question while folded; opened, the post itself follows, whole.
	const what: ReactNode = lead ? <span className="approval-peek approval-peek-post">{lead.peek}</span> : null;
	// What anything else acts on (a command, an email, a repository and PR title), whole and in view under the question:
	// it is what Approve lets happen, so it is read before the buttons, not behind a fold. Long, it scrolls in its box.
	const command = !gone && !ci && !lead && !schedule && a.detail ? a.detail : undefined;
	const toggles = more && !gone;
	// What gives way when the strip is short: the request, or an opened body (useRoom).
	const room = useRoom(!gone && (command !== undefined || (more && open)));
	const classes = ["approval", ci && "approval-ci", view && "approval-agent", a.parkedAt && "approval-parked", (open || !more) && "approval-open", gone && "approval-gone"].filter(Boolean).join(" ");
	return (
		<article className={classes} ref={room.card}>
			{/* Slack-style bot message header: avatar, bold sender name, APP badge, status, and optional queue place. */}
			{!gone && <TurnHead approval={a} who={view ? view.agent.name : a.conversationTitle} tile={view?.agent} place={place} />}
			<div className="approval-attachment">
				<div className="approval-row">
					{toggles && <IconButton label="Details" path={DETAILS} className="approval-more" aria-expanded={open} onClick={fold} />}
					<p className={toggles ? "approval-what approval-toggle" : "approval-what"} onClick={toggles ? fold : undefined}>
						{gone ? (
							// Answered elsewhere, or a repository approval past its deadline: the buttons would do nothing.
							ci ? (
								`The request to push to ${ci.repo} expired. Ask the agent to push again.`
							) : (
								GONE
							)
						) : (
							<>
								{/* Asked in a thread and parked (no kicker): which one, above the question. */}
								{a.conversationTitle && !view && a.parkedAt ? <span className="approval-chat">{a.conversationTitle}</span> : null}
								{view ? (
									<>
										{/* A face is in the header already, beside who is asking: once is enough. */}
										{!pictureTile(view.agent) && <Avatar agent={view.agent} className="agent-avatar agent-tile approval-tile" />}
										<b>{view.agent.name}</b>
										{` wants to ${view.wants}`}
									</>
								) : ci ? (
									`Allow pushes to ${ci.repo}?`
								) : (
									a.what
								)}
								{what}
							</>
						)}
					</p>
					{gone && (
						<div className="approval-actions">
							<DismissButton onDismiss={onDismiss} />
						</div>
					)}
				</div>
				{command !== undefined && <Detail kind={a.kind} what={a.what} detail={command} room={room} />}
				{/* Approving a parked request means something else, so that stays in view. */}
				{a.parkedAt && !gone ? <p className="approval-note approval-muted">Approving picks the task up again.</p> : null}
				{more && !gone && (
					<div className="approval-body approval-room" hidden={!open} ref={command === undefined ? (room.room as RefObject<HTMLDivElement>) : undefined} data-all={(command === undefined && room.all) || undefined}>
						{body}
					</div>
				)}
				{!gone && <CardFoot room={room}>{buttons}</CardFoot>}
			</div>
		</article>
	);
}

/**
 * Slack-style bot header for every waiting approval message: square bot avatar (or agent face), bold sender name,
 * crisp APP tag, waiting status, and `place` ("1 of 2") when others wait.
 */
export function TurnHead({ approval, who, tile, place }: { approval: Approval; who?: string; tile?: Tile; place?: string }) {
	const asker = useConv((c) => askerName(approval, c.summaries));
	const name = who || asker || "Main";
	// Main's face, when it wears one and Main asked (agents/main.ts), as an agent's is beside its name.
	const main = useMainTile();
	const face = tile ?? (askedByMain(approval) ? main : undefined);
	const status = approval.parkedAt ? "stopped waiting" : "waiting for approval";
	return (
		<header className="turn-head">
			{pictureTile(face) ? (
				<Avatar agent={face} expression={approval.parkedAt ? "ready" : "turn"} className="agent-avatar turn-face" />
			) : (
				<span className="turn-bot-avatar" aria-hidden="true">
					{askedByMain(approval) ? "π" : name.slice(0, 1).toUpperCase()}
				</span>
			)}
			<span className="turn-name">{name}</span>
			<span className="turn-app-badge">APP</span>
			<StatusDot tone={approval.parkedAt ? "stopped" : "turn"} />
			<span className="turn-words">{status}</span>
			{place && <span className="turn-place">{place}</span>}
		</header>
	);
}

/** One of a card's choices (approvalActions.ts): its primary amber, the others outlined. */
function ChoiceButton({ choice, busy, onClick }: { choice: CardAction; busy: boolean; onClick: () => void }) {
	return (
		<button type="button" className={choice.primary ? "primary" : `ghost approval-${choice.action}`} disabled={busy} title={choice.title} onClick={onClick}>
			{choice.label}
		</button>
	);
}

/** The approvals whose detail is header lines, then prose (src/approvals/approvals.ts): an email, a comment, a PR, a brief. */
const PROSE = new Set(["Send an email", "Comment on GitHub", "Open a pull request", "Replace an agent's brief"]);

/**
 * The part of a card that gives way when the strip is short (its request, its body, a proposal's settings, a wake's
 * lines), and the card's foot. That part scrolls in its own box, its foot fading while there is more; Show all, in the
 * card's foot above its choices, lets it grow to all of it (the card scrolls then). The foot is held at the card's
 * bottom, so neither the toggle nor a choice is ever under anything, and while the card itself scrolls past its foot
 * (the keyboard up on a short phone), the foot's top edge fades what passes under it. Show all is offered only while
 * something is really cut (scrollEdges.ts offerShowAll).
 */
type Room = { room: RefObject<HTMLElement | null>; card: RefObject<HTMLElement | null>; toggle: RefObject<HTMLButtonElement | null>; offered: boolean; all: boolean; flip: () => void };
function useRoom(active: boolean): Room {
	const room = useRef<HTMLElement>(null);
	const card = useRef<HTMLElement>(null);
	const toggle = useRef<HTMLButtonElement>(null);
	const [all, setAll] = useState(false);
	const [offered, setOffered] = useState(false);
	const now = useRef({ offered, all, toggleRoom: 0 });
	now.current.offered = offered;
	now.current.all = all;
	const decide = (_cut: boolean, box: HTMLElement) => {
		const at = toggle.current;
		// The room the toggle takes from the card (its height, its margins and the gap under it), learned while it shows.
		if (at) {
			const style = getComputedStyle(at);
			now.current.toggleRoom = at.offsetHeight + parseFloat(style.marginTop) + parseFloat(style.marginBottom) + (parseFloat(getComputedStyle(at.parentElement ?? at).rowGap) || 0);
		}
		const c = card.current;
		setOffered(offerShowAll({ scrollHeight: box.scrollHeight, clientHeight: box.clientHeight, toggleRoom: now.current.toggleRoom, cardOverflow: c ? c.scrollHeight - c.clientHeight : 0, shown: now.current.offered, all: now.current.all }));
	};
	useScrollEdges(room, active, decide);
	// The card's own edges: while it scrolls past its foot, the foot's top fades what is under it.
	useScrollEdges(card, true);
	return { room, card, toggle, offered: active && offered, all: active && all, flip: () => setAll(!all) };
}

/** A card's foot: Show all (or Show less) while its room is cut short, then its choices. */
function CardFoot({ room, children }: { room?: Room; children: ReactNode }) {
	return (
		<div className="approval-foot">
			{room?.offered && (
				<button type="button" ref={room.toggle} className="text-button approval-show-all" aria-expanded={room.all} onClick={room.flip}>
					{room.all ? "Show less" : "Show all"}
				</button>
			)}
			<div className="approval-actions">{children}</div>
		</div>
	);
}

/**
 * What Approve lets happen, whole and in view under the question, read before the buttons: a command in the machine's
 * mono (with a structured diff summary and file pills when present); an email, a comment, a pull request or a brief
 * with its header lines (To, Subject; the repository) in mono and its words as prose, in the reading face, a paragraph
 * to each blank line (a fade at its foot then always crosses words, never only the blank line between two paragraphs,
 * so a request cut short never reads as finished).
 */
function Detail({ kind, what, detail, room }: { kind?: string; what?: string; detail: string; room: Room }) {
	const split = detail.indexOf("\n\n");
	const prose = PROSE.has(what ?? "") && split >= 0;
	if (prose) {
		return (
			<div className="approval-command approval-mail approval-room" ref={room.room as RefObject<HTMLDivElement>} data-all={room.all || undefined}>
				<pre className="approval-mail-head">{detail.slice(0, split)}</pre>
				<div className="approval-prose">
					{detail
						.slice(split + 2)
						.split(/\n{2,}/)
						.map((paragraph, i) => (
							<p key={i}>{paragraph}</p>
						))}
				</div>
			</div>
		);
	}
	const parsed = parseCommandDetail(detail, kind, what);
	if (parsed.diff) {
		return (
			<div className="approval-command-structured approval-room" ref={room.room as RefObject<HTMLDivElement>} data-all={room.all || undefined}>
				<pre className={parsed.shell ? "approval-command approval-command-shell" : "approval-command"}>
					{parsed.shell && (
						<span className="approval-cmd-prompt" aria-hidden="true">
							{"$ "}
						</span>
					)}
					{parsed.command}
				</pre>
				<div className="approval-diff">
					<div className="approval-diff-stat">
						<span>{`${parsed.diff.filesChanged} ${parsed.diff.filesChanged === 1 ? "file" : "files"} changed`}</span>
						{parsed.diff.insertions !== undefined && <span className="approval-diff-ins">{`+${parsed.diff.insertions}`}</span>}
						{parsed.diff.deletions !== undefined && <span className="approval-diff-del">{`−${parsed.diff.deletions}`}</span>}
					</div>
					{parsed.diff.files.length > 0 && (
						<div className="approval-diff-files">
							{parsed.diff.files.map((file, i) => (
								<span key={i} className="approval-file-pill">
									{file}
								</span>
							))}
						</div>
					)}
				</div>
			</div>
		);
	}
	return (
		<pre className={parsed.shell ? "approval-command approval-command-shell approval-room" : "approval-command approval-room"} ref={room.room as RefObject<HTMLPreElement>} data-all={room.all || undefined}>
			{parsed.shell && (
				<span className="approval-cmd-prompt" aria-hidden="true">
					{"$ "}
				</span>
			)}
			{parsed.command}
		</pre>
	);
}

/**
 * The agent asks to wake the cloud machine after a failed start (src/agent-do.ts `askWake`): one card whichever chat
 * asked, with when and why it failed, where tools run meanwhile, and Wake it / Not now (`POST /approvals/<id>`).
 */
export function CloudWakeCard({ approval, macOnline, onDismiss, place }: Props & { macOnline: boolean }) {
	const view = cloudWakeView(approval as Approval & { wake?: { at?: number; reason?: string } }, macOnline);
	const [busy, setBusy] = useState(false);
	const [gone, setGone] = useState(false);
	const decide = async (yes: boolean) => {
		setBusy(true);
		const response = await answer(approval.id, { approve: yes });
		if (response?.status === 404) setGone(true);
		else if (!response?.ok) {
			setBusy(false);
			toast("error", cloudWakeAnswerError(response?.status));
		}
	};
	// Not now, then Wake it (approvalActions.ts).
	const buttons = cloudWakeActions(approval, macOnline).map((choice) => <ChoiceButton key={choice.action} choice={choice} busy={busy} onClick={() => void decide(choice.action === "once")} />);
	const room = useRoom(!gone);
	return (
		<article className={["approval approval-open approval-wake", approval.parkedAt && "approval-parked", gone && "approval-gone"].filter(Boolean).join(" ")} ref={room.card}>
			{!gone && <TurnHead approval={approval} who={(approval as { conversationTitle?: string }).conversationTitle} place={place} />}
			<div className="approval-attachment">
				<div className="approval-row">
					<p className="approval-what">
						{!gone && <Icon path={CLOUD} size={18} className="icon approval-what-icon" />}
						{gone ? GONE : view.title}
					</p>
					{gone && (
						<div className="approval-actions">
							<DismissButton onDismiss={onDismiss} />
						</div>
					)}
				</div>
				{!gone && (
					<div className="approval-body approval-room" ref={room.room as RefObject<HTMLDivElement>} data-all={room.all || undefined}>
						{view.lines.map((line, i) => (
							<p key={i} className={i === 0 ? "approval-note" : "approval-note approval-muted"}>
								{line}
							</p>
						))}
					</div>
				)}
				{approval.parkedAt && !gone ? <p className="approval-note approval-muted">Approving picks the task up again.</p> : null}
				{!gone && <CardFoot room={room}>{buttons}</CardFoot>}
			</div>
		</article>
	);
}

/** The agent Main proposes, or the settings it proposes for one (an edit, before → after). */
type Proposed = { name?: string; avatar?: string; color?: string; face?: string; purpose?: string; brief?: string; agentId?: string; before?: Record<string, unknown>; after?: Record<string, unknown> };

/**
 * Main's proposal (docs/threads.md §18.2, §18.9), as the mockup has it (Proposal.dc.html): a new agent with every field
 * and Main's brief, or an edit of one as a diff. Approve and Reject answer it (`POST /agents/drafts/<code>`); Edit opens
 * the New agent form prefilled, whose Create is the approval.
 */
export function AgentProposalCard({ approval, onDismiss, place }: Props) {
	const a = approval as Approval & { code?: string; edit?: Proposed & { agentId: string; before: Record<string, unknown>; after: Record<string, unknown> }; agent?: Proposed };
	const edit = a.edit;
	const shown: Proposed = edit ?? a.agent ?? {};
	const choices = useConv((c) => c.choices);
	const summaries = useConv((c) => c.summaries);
	const { data: records } = useQuery(agentsQuery);
	const [busy, setBusy] = useState(false);
	const [gone, setGone] = useState(false);
	useEffect(() => {
		if (!a.expiresAt) return;
		const timer = setTimeout(() => setGone(true), cardWait(a, Date.now()));
		return () => clearTimeout(timer);
	}, []);
	const ariaLabel = edit ? `New settings for ${shown.name}` : "Proposed agent";
	// Its settings and Main's brief give way when the strip is short (useRoom).
	const room = useRoom(!gone);

	if (gone)
		return (
			<article className="approval agent-proposal approval-gone" aria-label={ariaLabel}>
				<div className="approval-row">
					<p className="approval-what">{GONE}</p>
					<div className="approval-actions">
						<DismissButton onDismiss={onDismiss} />
					</div>
				</div>
			</article>
		);

	const decide = async (decision: "approve" | "reject") => {
		setBusy(true);
		try {
			const answered = await api<{ agent?: AgentRecord }>(`/agents/drafts/${encodeURIComponent(String(a.code))}`, { method: "POST", body: JSON.stringify({ decision }) });
			if (answered.agent) {
				learnAgent(answered.agent);
				toast("info", edit ? `Changed ${answered.agent.name}.` : `Made ${answered.agent.name}.`);
			}
		} catch (error) {
			// Only a 404 means it is gone; on any other failure it still waits, so the buttons come back.
			if ((error as ApiError).status === 404) setGone(true);
			else {
				setBusy(false);
				toast("error", `Couldn't answer ${mainLabel()}'s proposal: ${(error as Error).message ?? error}`);
			}
		}
	};

	let grid: ReactNode;
	if (edit) {
		// A gate changed alone reads with the schedule the agent has now.
		const now = summaries.find((r) => r.agent?.id === edit.agentId)?.agent ?? (records?.agents.find((record) => record.id === edit.agentId) as { schedule?: unknown; gate?: unknown } | undefined);
		grid = (
			<div className="agent-proposal-grid">
				{agentEditRows(edit, choices, now).map((row, i) => (
					<Fragment key={i}>
						<span className="agent-proposal-label">{row.label}</span>
						<span className="agent-proposal-change">
							<s className="agent-proposal-before">{row.before}</s>
							<span className="agent-proposal-arrow"> → </span>
							<span>{row.after}</span>
						</span>
					</Fragment>
				))}
			</div>
		);
	} else {
		grid = (
			<>
				<p className="agent-proposal-purpose">{shown.purpose ?? ""}</p>
				<div className="agent-proposal-grid">
					{agentProposalRows(shown, choices).map((row, i) => (
						<Fragment key={i}>
							<span className="agent-proposal-label">{row.label}</span>
							{!row.chips ? (
								<span>{row.text}</span>
							) : (
								<span className="agent-proposal-chips">
									{row.chips.map((chip, j) => (
										<span key={j} className="agent-proposal-chip">
											{chip}
										</span>
									))}
								</span>
							)}
						</Fragment>
					))}
				</div>
				<details className="agent-proposal-brief">
					<summary>{`Brief from ${mainLabel()} (what it will know)`}</summary>
					<ProposalBrief text={shown.brief ?? ""} />
				</details>
			</>
		);
	}
	return (
		<article className={approval.parkedAt ? "approval agent-proposal approval-parked" : "approval agent-proposal"} aria-label={ariaLabel} ref={room.card}>
			{/* The same Slack bot header as every card: Main's run waits on this, as on any card it asked for. */}
			<TurnHead approval={approval} place={place} />
			<div className="approval-attachment">
				<div className="agent-proposal-head">
					<Avatar agent={{ name: shown.name ?? "", avatar: shown.avatar, color: shown.color, face: shown.face }} className="agent-avatar agent-proposal-tile" />
					<span className="agent-proposal-words">
						<span className="agent-proposal-kicker">{edit ? "New settings" : "New agent"}</span>
						<span className="agent-proposal-name">{shown.name ?? ""}</span>
					</span>
				</div>
				<div className="approval-body approval-room agent-proposal-room" ref={room.room as RefObject<HTMLDivElement>} data-all={room.all || undefined}>
					{grid}
				</div>
				{/* Choices stay pinned in approvalActions.ts; CSS places Approve first on the left like Slack. */}
				<CardFoot room={room}>
					{proposalActions(approval).map((choice) => (
						<ChoiceButton
							key={choice.action}
							choice={choice}
							busy={busy}
							onClick={() => (choice.action === "edit" ? openNewAgent(approval) : void decide(choice.action === "approve" ? "approve" : "reject"))}
						/>
					))}
				</CardFoot>
			</div>
		</article>
	);
}

/** The agent made or changed, known at once (a chat with it is named from its record), then listed afresh in full. */
function learnAgent(agent: AgentRecord): void {
	queryClient.setQueryData(agentsQuery.queryKey, (old) =>
		old ? { ...old, agents: old.agents.some((record) => record.id === agent.id) ? old.agents.map((record) => (record.id === agent.id ? agent : record)) : [...old.agents, agent] } : old,);
	void queryClient.invalidateQueries({ queryKey: qk.agents });
}

/**
 * The brief a proposal asks the user to approve: drawn from its Markdown to read, and as written a tap away, since what is
 * drawn hides a link's address and a reference's definition, and the agent gets the text as written.
 */
function ProposalBrief({ text }: { text: string }) {
	const [written, setWritten] = useState(false);
	return (
		<>
			{written ? <pre className="agent-proposal-brief-text agent-proposal-brief-raw">{text}</pre> : <Quoted className="body agent-proposal-brief-text" text={text} />}
			<button type="button" className="link-button agent-proposal-brief-toggle" aria-pressed={written} onClick={() => setWritten((was) => !was)}>
				{written ? "Show formatted" : "Show as written"}
			</button>
		</>
	);
}
