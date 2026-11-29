import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useStore } from "zustand";
import { agentPageHash, agentRows, chatHash, MAIN_CONVERSATION, pageIdentity, type SummaryAgent } from "../../state.js";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { toast } from "../../lib/toast.ts";
import { goToChat } from "../../store/chat.ts";
import { useApp, useConv, useTab } from "../../store/hooks.ts";
import { applyRoute, type ChatRoute, goBack, here, replaceUrl, setLeaveGuard, showTab, takeOpener, useRoute } from "../../store/route.ts";
import type { Approval } from "../../store/types.ts";
import { Avatar, StatusDot } from "../common/Icon.tsx";
import { PageHead } from "../pages/PageHead.tsx";
import { faceExpression, RUN_TONE, rowRun, runWords } from "../transcript/live.ts";
import { AgentFormActions, ConfigureTab, MainForm, NewAgentForm, ProfileTab, SaveBar } from "./AgentFields.tsx";
import { useMainName, useMainRun, useMainTile } from "./main.ts";
import { closeSheet, discardSheetEdits, followMainRow, MAIN_ID, openAgentSheet, pauseAgent, refreshBriefShown, type Sheet, sheetStore, sheetUnsaved, submitSheet } from "./sheet.ts";

type AgentRoute = Extract<ChatRoute, { kind: "agent-page" }>;
type Tab = "profile" | "configure";

/** The fields on an agent's Overview tab; every other field is on Configure (a refused one opens its tab). */
const PROFILE_FIELDS = new Set(["name", "avatar", "color", "face", "purpose"]);

/** Which tabs of an agent's page hold unsaved edits (Overview = PROFILE_FIELDS; Configure = everything else). */
export function dirtyTabs(fields: Record<string, unknown> | undefined, pristine: Record<string, unknown> | undefined): { profile: boolean; configure: boolean } {
	let profile = false;
	let configure = false;
	if (!fields || !pristine) return { profile, configure };
	for (const key of new Set([...Object.keys(fields), ...Object.keys(pristine)])) {
		if (JSON.stringify(fields[key]) === JSON.stringify(pristine[key])) continue;
		if (PROFILE_FIELDS.has(key)) profile = true;
		else configure = true;
	}
	return { profile, configure };
}

/**
 * #agent-page: an agent's page in the chat's place, as Settings is: its fields, always editable, on two tabs, Overview
 * (#a/<id>) and Configure (#a/<id>/configure), saved together by the Save pill; the New agent form (#a/new, from Main's
 * proposal card #a/new?from=<card>), one page with Cancel and Create agent; or Main's own (#a/main), one page with its
 * name, face and model (it can't be paused or deleted). The URL says which; the sheet store (sheet.ts) holds what is
 * read and typed, and follows it. Switching tabs keeps what is typed; leaving with edits not saved asks first
 * (route.ts setLeaveGuard).
 */
export function AgentPage() {
	const shown = useTab() === "agent-page";
	const { chat } = useRoute();
	const sheet = useStore(sheetStore, (s) => s.sheet);
	const created = useStore(sheetStore, (s) => s.created);
	const connected = useApp((s) => s.session.connected);
	const approvals = useConv((c) => c.approvals);
	const wide = useMediaQuery(MEDIA.wide);
	const page = useRef<HTMLElement>(null);
	const form = useRef<HTMLFormElement>(null);

	// The agent route last shown: the URL passes through others while the guard takes a way out back (route.ts checkLeave),
	// and the page keeps to the one it shows meanwhile.
	const last = useRef<AgentRoute | undefined>(undefined);
	if (chat.kind === "agent-page") last.current = chat;
	const at = shown ? last.current : undefined;
	/** Which page this is: an agent's (either tab), or the form (from a card, or not). */
	const target = at ? (at.new ? `new:${at.from ?? ""}` : `id:${at.id}`) : undefined;
	const tab: Tab = at?.tab === "configure" ? "configure" : "profile";
	const proposal = at?.new && at.from ? approvals.find((each) => each.id === at.from && each.kind === "agent") : undefined;

	// Opening: what the URL names, once the socket is open (before the token is entered each read would be a 401). The
	// proposal's form waits for its card (the approvals come with the socket); one gone by then opens as a plain form.
	// A card's form stays its card's once open, the card answered or gone since (Create then says so: sheet.ts submitSheet).
	const opened = useRef<string | undefined>(undefined);
	const hadSheet = useRef(false);
	useEffect(() => {
		if (!target || !connected || !at) return;
		const key = at.new ? `${target}:${proposal ? "card" : "plain"}` : target;
		if (opened.current === key || opened.current === `${target}:card`) return;
		// The plain form, upgraded to the card's once its card is in, only while nothing has been typed in it.
		if (opened.current === `${target}:plain` && sheetUnsaved() !== undefined) return;
		opened.current = key;
		hadSheet.current = false;
		void openAgentSheet(at.new ? (proposal ? { mode: "proposal", approval: proposal as Approval } : { mode: "new" }) : { mode: "settings", agentId: at.id });
	}, [target, connected, proposal?.id]);
	if (sheet) hadSheet.current = true;

	// Leaving the page: nothing of it is kept, and nothing guards it.
	useEffect(() => {
		if (shown) return;
		opened.current = undefined;
		hadSheet.current = false;
		last.current = undefined;
		setLeaveGuard(undefined);
		closeSheet();
	}, [shown]);

	// Guarded while it shows: each way off it asks first while something typed is not saved. Its two tabs are one page
	// (state.js pageIdentity), so switching between them never asks; the guard is set again on each, so a way off that is
	// taken back returns to the tab that was showing.
	const identity = at ? pageIdentity(agentPageHash(at.new ? { from: at.from } : { id: at.id })) : undefined;
	useEffect(() => {
		if (!identity || chat.kind !== "agent-page") return;
		setLeaveGuard({ at: identity, unsaved: () => sheetUnsaved(), discard: discardSheetEdits });
	}, [identity, chat.kind === "agent-page", tab]);

	/** The page's tabs: one in the place of the other, replaced as Settings' sections are (Back doesn't walk through them). */
	const scrollToSection = useRef<string | undefined>(undefined);
	const pick = (to: Tab, sectionId?: string) => {
		if (!at?.id || to === tab) return;
		scrollToSection.current = sectionId;
		replaceUrl(here() + agentPageHash({ id: at.id, tab: to }));
		applyRoute();
	};

	// A new agent made: its chat, in the form's place (Back from it goes where the form was opened from).
	useEffect(() => {
		if (!created) return;
		hadSheet.current = false;
		sheetStore.setState({ created: undefined });
		if (created.conversationId === undefined) return leave();
		replaceUrl(here() + chatHash(created.conversationId));
		applyRoute();
	}, [created]);

	// Deleted while it shows (its menu, or Delete agent here), or gone before it opened (a link to it, Back to it after
	// a delete): the chat in its place.
	useEffect(() => {
		if (!shown) return;
		if (sheet?.gone) toast("info", "That agent was deleted.");
		if ((!sheet && hadSheet.current) || sheet?.gone) {
			hadSheet.current = false;
			closeSheet();
			showTab("agent");
		}
	}, [shown, sheet, sheet?.gone]);

	// Arriving: at its top, focus on its title. Leaving: focus back on what opened it (an agent's menu's row, the +), where
	// focus was lost with the page and it is still there.
	const opener = useRef<HTMLElement>(undefined);
	useLayoutEffect(() => {
		if (shown) {
			opener.current = takeOpener();
			if (page.current) page.current.scrollTop = 0;
			requestAnimationFrame(() => document.getElementById("view-title")?.focus({ preventScroll: true }));
			return;
		}
		const back = opener.current;
		opener.current = undefined;
		const lost = document.activeElement === document.body || (document.activeElement !== null && page.current?.contains(document.activeElement));
		if (back?.isConnected && lost && !back.closest("[inert]") && back.checkVisibility?.() !== false) back.focus({ preventScroll: true });
	}, [shown]);
	// Back at its top: another opening, or the other tab (unless jumping to a specific Configure section, which moves
	// focus to its heading/legend so keyboard and screen-reader users don't lose their place).
	useLayoutEffect(() => {
		const id = scrollToSection.current;
		scrollToSection.current = undefined;
		if (id) {
			const targetEl = form.current?.querySelector<HTMLElement>(`#${id}`);
			if (targetEl) {
				const heading = targetEl.querySelector<HTMLElement>("h2.agent-section[tabindex], legend.agent-field-label[tabindex]");
				const focusTarget = heading ?? targetEl;
				focusTarget.focus?.({ preventScroll: true });
				const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
				targetEl.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
				return;
			}
		}
		if (page.current) page.current.scrollTop = 0;
	}, [sheet?.top, tab]);
	// What the last change asked to focus, once it is drawn (a refused field). A refused field on the other tab opens that
	// tab first, then is focused.
	const focusLater = useRef<string | undefined>(undefined);
	useLayoutEffect(() => {
		if (!sheet?.focus) return;
		const found = form.current?.querySelector<HTMLElement>(sheet.focus.selector);
		if (found) return found.focus();
		const refused = Object.keys(sheet.errors)[0];
		if (sheet.mode === "settings" && sheet.id !== MAIN_ID && refused && refused !== "form") {
			focusLater.current = sheet.focus.selector;
			pick(PROFILE_FIELDS.has(refused) ? "profile" : "configure");
		}
	}, [sheet?.focus?.seq]);
	useLayoutEffect(() => {
		if (!focusLater.current) return;
		form.current?.querySelector<HTMLElement>(focusLater.current)?.focus();
		focusLater.current = undefined;
	}, [tab]);
	// Main's page follows its row (its name, face and model as the rows carry them), and waits for it on a cold link.
	const mainRow = useConv((c) => (sheet?.id === MAIN_ID ? c.summaries.find((r) => r.kind === "main") : undefined));
	useEffect(() => followMainRow(), [mainRow, sheet?.key]);
	// Its record read again when Main has set a new brief.
	const briefAt = useApp((s) => (sheet?.mode === "settings" ? (s.conv.summaries.find((r) => r.agent?.id === sheet.id)?.agent as { briefAt?: number } | undefined)?.briefAt : undefined));
	useEffect(() => refreshBriefShown(), [briefAt, sheet?.record?.briefAt]);

	const settings = sheet?.mode === "settings";
	const main = sheet?.id === MAIN_ID;
	const mainName = useMainName();
	/** The form's Cancel: back where it was opened from (the main chat, after a reload on it). */
	const leave = () => goBack("", () => true);
	const tabs = settings && !main ? <Tabs tab={tab} name={sheet.record?.name ?? "Agent"} dirty={dirtyTabs(sheet.fields, sheet.pristine)} pick={(to) => pick(to)} /> : null;
	return (
		<section id="agent-page" className="page-view agent-page" aria-label={settings ? `${main ? mainName : (sheet.record?.name ?? "Agent")} settings` : "New agent"} hidden={!shown} data-mode={sheet?.mode ?? "new"} data-main={main ? "" : undefined} data-tab={settings && !main ? tab : undefined} ref={page}>
			{sheet && <Head sheet={sheet} wide={wide} onLeave={leave} />}
			<form
				id="agent-form"
				className="agent-form page-lead"
				noValidate
				ref={form}
				onSubmit={(event) => {
					event.preventDefault();
					void submitSheet();
				}}
			>
				{tabs}
				{sheet && (!settings ? <NewAgentForm sheet={sheet} foot={!wide} onCancel={leave} /> : main ? <MainForm sheet={sheet} /> : tab === "configure" ? <ConfigureTab sheet={sheet} /> : <ProfileTab sheet={sheet} onOpenConfigure={(sectionId) => pick("configure", sectionId)} />)}
				{sheet && settings && <SaveBar sheet={sheet} />}
			</form>
		</section>
	);
}

/**
 * Overview | Configure: unified segmented pill tab control above the agent's sections (matching Settings, Memory,
 * Artifacts, Usage, Files, and Changes; the URL is replaced and focus stays on the tab button).
 */
export function Tabs({ tab, name, pick, dirty }: { tab: Tab; name: string; pick: (to: Tab) => void; dirty?: { profile: boolean; configure: boolean } }) {
	return (
		<nav className="segmented agent-tabs" aria-label={`${name}: overview or configure`}>
			{(
				[
					["profile", "Overview"],
					["configure", "Configure"],
				] as const
			).map(([to, label]) => {
				const hasChanges = Boolean(dirty?.[to]);
				return (
					<button
						key={to}
						type="button"
						aria-current={tab === to ? "page" : undefined}
						aria-label={hasChanges ? `${label}, unsaved changes` : undefined}
						onClick={() => pick(to)}
					>
						<span>{label}</span>
						{hasChanges && <span className="agent-tab-dirty" aria-hidden="true" />}
					</button>
				);
			})}
		</nav>
	);
}

/**
 * The page's header: an agent's face, its name (the bar's title) and its state in words beside its dot, then Pause or
 * Resume and Open chat (primary); Main's, the same without Pause; the New agent form, Cancel and Create agent.
 */
function Head(props: { sheet: Sheet; wide: boolean; onLeave: () => void }) {
	// Two components, not an early return: the page stays mounted while it turns from an agent's to Main's, and each has
	// hooks of its own.
	if (props.sheet.mode !== "settings") return <PageHead shown>{props.wide && <AgentFormActions sheet={props.sheet} onCancel={props.onLeave} />}</PageHead>;
	return props.sheet.id === MAIN_ID ? <MainHead /> : <AgentHead sheet={props.sheet} />;
}

function AgentHead({ sheet }: { sheet: Sheet }) {
	const record = sheet.record;
	const row = useConv((c) => c.summaries.find((r) => r.agent?.id === sheet.id));
	const approvals = useConv((c) => c.approvals);
	const summaries = useConv((c) => c.summaries);
	// Its state as its sidebar row says it (agentRows, live.ts): waiting on you, working, paused, over today's limit, failed.
	const state = useMemo(() => agentRows(summaries, approvals).find((r) => r.agent?.id === sheet.id)?.state, [summaries, approvals, sheet.id]);
	const agent = row?.agent as SummaryAgent | undefined;
	const run = row ? rowRun({ busy: row.busy, state, agent }) : undefined;
	const words = runWords(run, agent?.pausedReason);
	const paused = record?.status === "paused";
	const scheduled = Boolean(record?.schedule && !paused && !run);
	const id = sheet.id ?? "";
	return (
		<PageHead
			shown
			lead={<Avatar key={`agent:${id || "new"}`} agent={record ?? sheet.fields} expression={faceExpression(run)} className="agent-avatar page-face" />}
			summary={
				words && run ? (
					<span className="page-state agent-head-pill" data-tone={RUN_TONE[run]}>
						<StatusDot tone={RUN_TONE[run]} />
						<span className="agent-head-pill-text">{words}</span>
					</span>
				) : scheduled ? (
					<span className="page-state agent-head-pill" data-tone="scheduled">
						<span className="agent-scheduled-dot" aria-hidden="true"></span>
						<span className="agent-head-pill-text">Scheduled</span>
					</span>
				) : undefined
			}
		>
			<button type="button" className="ghost" disabled={!record} onClick={() => void pauseAgent(id, !paused)}>
				{paused ? "Resume" : "Pause"}
			</button>
			<button type="button" className="primary" disabled={record?.conversationId === undefined} onClick={() => record?.conversationId !== undefined && goToChat(record.conversationId)}>
				Open chat
			</button>
		</PageHead>
	);
}

/** Main's header: its face, its name, its state beside its dot, and Open chat. Main is never paused or deleted. */
function MainHead() {
	const tile = useMainTile();
	const run = useMainRun();
	const words = runWords(run, undefined);
	return (
		<PageHead
			shown
			lead={<Avatar key="main" agent={tile} expression={faceExpression(run)} className="agent-avatar page-face" />}
			summary={
				words && run ? (
					<span className="page-state agent-head-pill" data-tone={RUN_TONE[run]}>
						<StatusDot tone={RUN_TONE[run]} />
						<span className="agent-head-pill-text">{words}</span>
					</span>
				) : undefined
			}
		>
			<button type="button" className="primary" onClick={() => goToChat(MAIN_CONVERSATION)}>
				Open chat
			</button>
		</PageHead>
	);
}
