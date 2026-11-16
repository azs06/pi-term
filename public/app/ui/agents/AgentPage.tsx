import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useStore } from "zustand";
import { agentPageHash, agentRows, chatHash, MAIN_CONVERSATION, pageIdentity, type SummaryAgent } from "../../state.js";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { toast } from "../../lib/toast.ts";
import { goToChat } from "../../store/chat.ts";
import { useApp, useConv, useTab } from "../../store/hooks.ts";
import { applyRoute, type ChatRoute, goBack, goTo, here, replaceUrl, setLeaveGuard, showTab, takeOpener, useRoute } from "../../store/route.ts";
import type { Approval } from "../../store/types.ts";
import { Avatar, StatusDot } from "../common/Icon.tsx";
import { PageHead } from "../pages/PageHead.tsx";
import { faceExpression, RUN_TONE, rowRun, runWords } from "../transcript/live.ts";
import { AgentFields, AgentFormActions, MainFields } from "./AgentFields.tsx";
import { AgentSummary, MainSummary } from "./AgentSummary.tsx";
import { useMainName, useMainRun, useMainTile } from "./main.ts";
import { closeSheet, discardSheetEdits, followMainRow, MAIN_ID, openAgentSheet, pauseAgent, refreshBriefShown, type Sheet, sheetStore, sheetUnsaved, showAgentSummary, startAgentEdit, submitSheet } from "./sheet.ts";

type AgentRoute = Extract<ChatRoute, { kind: "agent-page" }>;

/** The tile, opening its edit with the colour and letter picker: asked for by a tap on it, taken as the edit starts. */
let pickOnEdit = false;

/**
 * #agent-page: an agent's page in the chat's place, as Settings is (AgentView.dc.html, Agent.dc.html): its settings
 * (#a/<id>), the same being edited (#a/<id>/edit, pushed from Edit, so Back and Cancel return), or the New agent form
 * (#a/new, from Main's proposal card #a/new?from=<card>), or Main's own (#a/main, #a/main/edit: its name, face and
 * model; it can't be paused or deleted). The URL says which; the sheet store (sheet.ts) holds what is read and typed,
 * and follows it. Leaving with edits not saved asks first (route.ts setLeaveGuard).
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
	/** Which page this is: an agent's (edited or not), or the form (from a card, or not). */
	const target = at ? (at.new ? `new:${at.from ?? ""}` : `id:${at.id}`) : undefined;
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

	// Guarded while it shows: each way off it asks first while something typed is not saved. Set again on each of its
	// routes (its settings, its edit), only while the URL is on it.
	const identity = at ? pageIdentity(agentPageHash(at.new ? { from: at.from } : { id: at.id, edit: at.edit })) : undefined;
	useEffect(() => {
		if (!identity || chat.kind !== "agent-page") return;
		setLeaveGuard({ at: identity, unsaved: () => sheetUnsaved(), discard: discardSheetEdits });
	}, [identity, chat.kind === "agent-page"]);

	// Its edit follows the URL: arriving at #a/<id>/edit edits (once the record is read), Back from it shows the summary
	// (the guard asked first). A Save or Cancel ends the edit: the URL goes back to its settings.
	const was = useRef<{ key?: number; editing: boolean }>({ editing: false });
	useEffect(() => {
		if (!at || at.new || !sheet || sheet.mode !== "settings") return;
		// Editing a moment ago, on this same opening (another agent's page starts afresh).
		const before = was.current.key === sheet.key && was.current.editing;
		was.current = { key: sheet.key, editing: Boolean(sheet.editing) };
		// Back on its settings (saved, cancelled, or the browser's Back): focus on Edit, the control that opened the edit.
		const focusEdit = () => requestAnimationFrame(() => document.getElementById("agent-edit")?.focus({ preventScroll: true }));
		if (at.edit && !sheet.editing) {
			if (before) {
				goBack(agentPageHash({ id: at.id }));
				focusEdit();
			} else if (sheet.record && !sheet.busy) {
				startAgentEdit(sheet.key, pickOnEdit);
				pickOnEdit = false;
			}
		} else if (!at.edit && sheet.editing) {
			showAgentSummary(sheet.key);
			focusEdit();
		}
	}, [at?.id, at?.edit, sheet?.key, sheet?.editing, sheet?.record, sheet?.busy]);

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
	// Back at its top (turned from the summary to its fields and back).
	useLayoutEffect(() => {
		if (page.current) page.current.scrollTop = 0;
	}, [sheet?.top]);
	// What the last change asked to focus, once it is drawn (the first field on Edit, a refused one, the notes).
	useLayoutEffect(() => {
		if (sheet?.focus) form.current?.querySelector<HTMLElement>(sheet.focus.selector)?.focus();
	}, [sheet?.focus?.seq]);
	// Main's page follows its row (its name, face and model as the rows carry them), and waits for it on a cold link.
	const mainRow = useConv((c) => (sheet?.id === MAIN_ID ? c.summaries.find((r) => r.kind === "main") : undefined));
	useEffect(() => followMainRow(), [mainRow, sheet?.key, sheet?.editing]);
	// Its settings read again when Main has set a new brief.
	const briefAt = useApp((s) => (sheet?.mode === "settings" ? (s.conv.summaries.find((r) => r.agent?.id === sheet.id)?.agent as { briefAt?: number } | undefined)?.briefAt : undefined));
	useEffect(() => refreshBriefShown(), [briefAt, sheet?.record?.briefAt]);

	const settings = sheet?.mode === "settings";
	const summary = settings && !sheet.editing;
	const main = sheet?.id === MAIN_ID;
	const mainName = useMainName();
	/** The form's Cancel: back where it was opened from (the main chat, after a reload on it). */
	const leave = () => goBack("", () => true);
	return (
		<section id="agent-page" className="page-view agent-page" aria-label={settings ? `${main ? mainName : (sheet.record?.name ?? "Agent")} settings` : "New agent"} hidden={!shown} data-mode={sheet?.mode ?? "new"} data-main={main ? "" : undefined} ref={page}>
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
				{sheet && (main ? summary ? <MainSummary sheet={sheet} /> : <MainFields sheet={sheet} foot={!wide} onCancel={leave} /> : summary ? <AgentSummary sheet={sheet} /> : <AgentFields sheet={sheet} foot={!wide} onCancel={leave} />)}
			</form>
		</section>
	);
}

/**
 * The page's header (AgentView.dc.html): on its settings, its face, "Agent settings" and its state in words beside
 * its dot, then Open chat, Pause or Resume, and Edit; editing, "Editing" and Cancel and Save; the form, Cancel and
 * Create agent. A phone has the face in the drawer and the chat, and Cancel and Save at the form's foot.
 */
function Head(props: { sheet: Sheet; wide: boolean; onLeave: () => void }) {
	// Two components, not an early return: the page stays mounted while it turns from an agent's to Main's, and each has
	// hooks of its own.
	return props.sheet.id === MAIN_ID ? <MainHead {...props} /> : <AgentHead {...props} />;
}

function AgentHead({ sheet, wide, onLeave }: { sheet: Sheet; wide: boolean; onLeave: () => void }) {
	const settings = sheet.mode === "settings";
	const record = sheet.record;
	const row = useConv((c) => (settings ? c.summaries.find((r) => r.agent?.id === sheet.id) : undefined));
	const approvals = useConv((c) => c.approvals);
	const summaries = useConv((c) => c.summaries);
	// Its state as its sidebar row says it (agentRows, live.ts): waiting on you, working, paused, over today's limit, failed.
	const state = useMemo(() => agentRows(summaries, approvals).find((r) => r.agent?.id === sheet.id)?.state, [summaries, approvals, sheet.id]);
	const agent = row?.agent as SummaryAgent | undefined;
	const run = row ? rowRun({ busy: row.busy, state, agent }) : undefined;
	const words = runWords(run, agent?.pausedReason);
	const paused = record?.status === "paused";
	if (!settings) return <PageHead shown>{wide && <AgentFormActions sheet={sheet} onCancel={onLeave} />}</PageHead>;
	if (sheet.editing)
		return (
			<PageHead shown lead={<Avatar agent={record ?? sheet.fields} className="agent-avatar page-face" />} summary="Editing">
				{wide && <AgentFormActions sheet={sheet} onCancel={onLeave} />}
			</PageHead>
		);
	const id = sheet.id ?? "";
	return (
		<PageHead
			shown
			lead={
				<button type="button" className="page-face-button" aria-label="Pick a face, colour or letter" title="Edit its face" disabled={!record || sheet.busy} onClick={() => ((pickOnEdit = true), goTo(agentPageHash({ id, edit: true })))}>
					<Avatar agent={record ?? sheet.fields} expression={faceExpression(run)} className="agent-avatar page-face" />
				</button>
			}
			summary={
				<>
					<span>Agent settings</span>
					{words && run && (
						<span className="page-state">
							<StatusDot tone={RUN_TONE[run]} />
							{words}
						</span>
					)}
				</>
			}
		>
			<button type="button" className="ghost" disabled={record?.conversationId === undefined} onClick={() => record?.conversationId !== undefined && goToChat(record.conversationId)}>
				Open chat
			</button>
			<button type="button" className="ghost" disabled={sheet.busy || !record} onClick={() => void pauseAgent(id, !paused)}>
				{paused ? "Resume" : "Pause"}
			</button>
			<button type="button" id="agent-edit" className="primary" disabled={sheet.busy || !record} onClick={() => goTo(agentPageHash({ id, edit: true }))}>
				Edit
			</button>
		</PageHead>
	);
}

/**
 * Main's page's header, as an agent's: its face (a tap edits it), its name, "Agent settings" and its state beside its
 * dot, then Open chat and Edit. Main is never paused or deleted, so there is no Pause; editing, Cancel and Save.
 */
function MainHead({ sheet, wide, onLeave }: { sheet: Sheet; wide: boolean; onLeave: () => void }) {
	const tile = useMainTile();
	const run = useMainRun();
	const words = runWords(run, undefined);
	if (sheet.editing)
		return (
			<PageHead shown lead={<Avatar agent={tile} className="agent-avatar page-face" />} summary="Editing">
				{wide && <AgentFormActions sheet={sheet} onCancel={onLeave} />}
			</PageHead>
		);
	return (
		<PageHead
			shown
			lead={
				<button type="button" className="page-face-button" aria-label="Pick a face" title="Edit its face" disabled={sheet.busy} onClick={() => goTo(agentPageHash({ id: MAIN_ID, edit: true }))}>
					<Avatar agent={tile} expression={faceExpression(run)} className="agent-avatar page-face" />
				</button>
			}
			summary={
				<>
					<span>Agent settings</span>
					{words && run && (
						<span className="page-state">
							<StatusDot tone={RUN_TONE[run]} />
							{words}
						</span>
					)}
				</>
			}
		>
			<button type="button" className="ghost" onClick={() => goToChat(MAIN_CONVERSATION)}>
				Open chat
			</button>
			<button type="button" id="agent-edit" className="primary" disabled={sheet.busy} onClick={() => goTo(agentPageHash({ id: MAIN_ID, edit: true }))}>
				Edit
			</button>
		</PageHead>
	);
}
