/*
 * Which chat is on screen, and what moves with it: opening a chat (app.js openChat, goToChat, opened, newChat), each
 * chat's draft (swapDraft, carryDraft, held messages) and the temporary chat (docs/threads.md §7). These are the
 * protocol's, not any one region's: the connection's frames move drafts and end temporary chats, and the sidebar, the
 * composer, notifications and the router all open chats. Regions call these and draw what they publish.
 */
import { flushSync } from "react-dom";
import {
	addSending,
	chatHash,
	chatNavigation,
	focusHash,
	forgetEnd,
	heldToDraft,
	isFreshChat,
	keepFailedText,
	MAIN_CONVERSATION,
	openedFallsBack,
	parseRoute,
	PENDING_END_PREFIX,
	queueEnd,
	resetConversation,
	storedEnds,
	storeEnd,
	tempHasMessages,
	tempLeave,
	dropSavedNote,
	forgetSending,
	urlFollowsOpened,
} from "../state.js";
import { composerInput, focusComposer } from "../lib/focus.ts";
import { toast } from "../lib/toast.ts";
import { app, newDraft, patch, pinToBottom } from "./app.ts";
import { isConnected, publishOutbox, send, sendRaw } from "./connection.ts";
import { draftEdited } from "./drafts.ts";
import { commit, current } from "./conversation.ts";
import { closeDrawer } from "./persist.ts";
import { type End, type Open, PENDING_CHAT, protocol } from "./protocol.ts";
import { agentRecords } from "./queries.ts";
import { keepSeen, recallSeen } from "./seen.ts";
import { applyRoute, here, KNOWN, pushUrl, replaceUrl, showTab } from "./route.ts";
import type { Attachment, Draft, Frame, Photo, Temp } from "./types.ts";

type Model = { provider: string; modelId: string };
/** What openChat opens: a chat by id, or a new thread or temporary chat on a model. */
export type ChatTarget = number | { new: "thread" | "temp"; model?: Model };

/* ---------- Drafts: each chat's unsent words, photos and files, kept while another is shown ---------- */

const draft = (): Draft => app.getState().composer.draft;
const setDraft = (next: Draft): void => patch("composer", { draft: next });
const isEmpty = (d: Draft): boolean => !d.text.trim() && d.photos.length === 0 && d.attachments.length === 0;

/** The composer's text, as typed (composer region). */
export function setDraftText(text: string): void {
	setDraft({ ...draft(), text });
}

/** Replace the draft on screen (after a send, a removed photo). */
export function replaceDraft(change: Partial<Omit<Draft, "key">>): void {
	setDraft({ ...draft(), ...change });
}

/** The draft with this key: on screen, or put away under another chat. */
export function draftByKey(key: number): Draft | undefined {
	if (draft().key === key) return draft();
	for (const kept of protocol.drafts.values()) if (kept.key === key) return kept;
	return undefined;
}

/**
 * Add what finished uploading or shrinking to the draft it was added to (by key), wherever it is now: on screen
 * (published) or put away (changed in place: nothing draws those). `busy` counts files still on their way.
 */
export function addToDraft(key: number, add: { photos?: Photo[]; attachments?: Attachment[]; busy?: number }): void {
	const apply = (d: Draft): Draft => ({ ...d, photos: [...d.photos, ...(add.photos ?? [])], attachments: [...d.attachments, ...(add.attachments ?? [])], busy: (d.busy ?? 0) + (add.busy ?? 0) });
	if (draft().key === key) return setDraft(apply(draft()));
	for (const [id, kept] of protocol.drafts) {
		if (kept.key !== key) continue;
		protocol.drafts.set(id, apply(kept));
		// A file that landed after its chat was left goes to the user's other devices too (the shown draft's changes do).
		if (add.attachments?.length) draftEdited(id);
	}
}

/** Save as note took `text` from chat `from`'s draft, which isn't on screen any more (state.js dropSavedNote). */
export function dropNoteFrom(from: number, text: string): void {
	// state.js types a draft's `busy` as a flag; here it counts files on their way. dropSavedNote only tests it. Handed on
	// only when the note's words were still there to take out.
	if (dropSavedNote(protocol.drafts as unknown as Parameters<typeof dropSavedNote>[0], from, text)) draftEdited(from);
}

/** Put the composer's draft away under the chat shown, and bring out the one for chat `id`. */
export function swapDraft(id: number): void {
	const state = current();
	const put: Draft = { ...draft() };
	// A new chat's names the `open` making it, so it follows the thread made when that `opened` comes late
	// (adoptPendingDraft), not into the next new chat.
	if (state.focusId === PENDING_CHAT) put.request = protocol.lastOpen;
	else delete put.request;
	// One still uploading or shrinking a file is kept: the file lands in it (addToDraft). A temporary chat just ended
	// takes its draft with it.
	const ended = state.focus.kind === "temp" && protocol.temp === undefined;
	if ((!isEmpty(put) || put.busy) && !ended) protocol.drafts.set(state.focusId, put);
	const next = protocol.drafts.get(id) ?? newDraft();
	// The map holds drafts not shown: a new chat's becomes the thread's it turns into, not the next new chat's too.
	protocol.drafts.delete(id);
	setDraft(next);
}

/**
 * Show chat `id`'s draft with what the composer holds added to it: for a thread gone, whose own draft would be kept
 * under an id nothing opens again. One still uploading a file is put away as usual (the file lands in it).
 */
export function carryDraft(id: number): void {
	const shown = draft();
	if (shown.busy) return swapDraft(id);
	const carried = { text: shown.text.trim(), photos: shown.photos, attachments: shown.attachments, mentions: shown.mentions ?? [] };
	setDraft({ ...shown, text: "", photos: [], attachments: [], mentions: [] });
	swapDraft(id);
	const next = draft();
	setDraft({
		...next,
		text: carried.text ? [next.text.trim(), carried.text].filter(Boolean).join("\n\n") : next.text,
		photos: [...next.photos, ...carried.photos],
		attachments: [...next.attachments, ...carried.attachments],
		mentions: [...(next.mentions ?? []), ...carried.mentions],
	});
	// Set while the focus is still the thread gone (the `opened` moves it after): what came along is chat `id`'s change.
	if (carried.text || carried.attachments.length > 0) draftEdited(id);
}

/** Send what waited for a new chat to the thread made for it; one that wasn't made gets its messages back. */
export function releaseHeld(message: Frame): void {
	const temp = protocol.temp;
	// A temporary chat not made: what was typed for it goes nowhere else (not into New chat, kept in your chats).
	if (message.requestId === temp?.request && message.kind !== "temp") {
		const held = protocol.heldForChat.get(message.requestId) ?? [];
		protocol.heldForChat.delete(message.requestId);
		if (held.length > 0) toast("error", "The temporary chat couldn't be made, so your message wasn't sent.");
		return;
	}
	const held = protocol.heldForChat.get(message.requestId) ?? [];
	if (message.kind !== "thread" && message.kind !== "temp") return returnHeld(message.requestId);
	// The temporary chat made: its id known before what waited for it is sent (trackTemp sets the same once this
	// `opened` is taken), so the device never keeps those messages as ones to replay (store/unsent.ts).
	if (temp !== undefined && message.kind === "temp" && message.requestId === temp.request && message.requestId === protocol.lastOpen && message.conversationId !== undefined) setTemp({ ...temp, id: message.conversationId });
	protocol.heldForChat.delete(message.requestId);
	for (const m of held) {
		const sent = send({ ...m, conversationId: message.conversationId });
		// Shown in the new chat at once, as a message to a chat already made is (ui/composer/compose.ts submit).
		if (sent?.type !== "submit") continue;
		const { requestId, conversationId, text } = sent;
		if (typeof requestId !== "string" || typeof conversationId !== "number" || typeof text !== "string") continue;
		const images = Array.isArray(sent.images) ? (sent.images as { data: string; mimeType: string }[]).map((p) => `data:${p.mimeType};base64,${p.data}`) : [];
		commit((s) => addSending(s, { requestId, conversationId, text }, images));
	}
}

/**
 * What waited for a new chat that wasn't made (or whose answer went with a closed socket): nothing of it is sent
 * anywhere else. It goes back to New chat's draft: the composer if a new chat is shown, else kept for the next one.
 */
export function returnHeld(requestId: string | undefined): void {
	const held = protocol.heldForChat.get(requestId) ?? [];
	protocol.heldForChat.delete(requestId);
	const back = heldToDraft(held) as { text: string; photos: Photo[] };
	if (!back.text && back.photos.length === 0) return;
	const here = current().focusId === PENDING_CHAT;
	const into = here ? draft() : (protocol.drafts.get(PENDING_CHAT) ?? newDraft());
	const text = [into.text.trim(), back.text].filter(Boolean).join("\n\n");
	if (here) setDraft({ ...into, text, photos: [...into.photos, ...back.photos] });
	else {
		// Kept for New chat, as the toast says: not moved to a thread a late `opened` names.
		const kept: Draft = { ...into, text, photos: [...into.photos, ...back.photos] };
		delete kept.request;
		protocol.drafts.set(PENDING_CHAT, kept);
	}
	toast("error", "The new chat couldn't be made, so your message wasn't sent. It's kept in New chat.");
}

/* ---------- Opening chats ---------- */

/** The agent whose chat this is: from its row, else a record just made (not listed yet). */
export function agentByConversation(id: number): { id: string; name: string } | undefined {
	const row = current().summaries.find((r) => r.id === id && r.agent);
	if (row?.agent) return row.agent;
	return agentRecords().find((record) => record.conversationId === id);
}

/** The model in the picker, which answers a new chat (docs/threads.md §16.4); none chosen yet, the server takes the main chat's. */
export function pickerModel(): Model | undefined {
	const model = current().agent?.model as Model | undefined;
	const value = app.getState().composer.picked ?? (model ? `${model.provider}/${model.modelId}` : "");
	const [provider, ...rest] = value.split("/");
	return provider && rest.length ? { provider, modelId: rest.join("/") } : undefined;
}

/**
 * Watch another chat: the main chat, a thread by id, or a new thread or temporary chat. The chat shown is forgotten
 * first (transcript, live reply, reactions not yet recorded, the scroll), so nothing of it lingers while the next one's
 * snapshot comes; frames still in flight for it are dropped by their conversationId (state.js `inFocus`). Leaving a
 * temporary chat ends it, asked first when it has messages (leaveTemp).
 */
export function openChat(target: ChatTarget): void {
	const id = typeof target === "number" ? target : PENDING_CHAT;
	if (id !== PENDING_CHAT && id === current().focusId) return;
	if (protocol.temp !== undefined && id !== protocol.temp.id) return leaveTemp(() => openChat(target));
	const temporary = typeof target === "object" && target.new === "temp";
	// A temporary chat starts with an empty composer, not New chat's kept draft.
	const newChatDraft = temporary ? protocol.drafts.get(PENDING_CHAT) : undefined;
	if (newChatDraft) protocol.drafts.delete(PENDING_CHAT);
	swapDraft(id);
	if (newChatDraft) protocol.drafts.set(PENDING_CHAT, newChatDraft);
	const known = current().conversations.find((c) => c.id === id);
	// An agent's chat is named as its row is until its `opened` says so (a new one may not be listed yet: its record is).
	const agent = agentByConversation(id);
	// The chat left, as it stands, for coming back to; the one opened, as it was last seen here, until its snapshot comes.
	// Not one drawn from its newest entries only, its whole snapshot still to come: a whole copy kept before stays.
	const session = app.getState().session;
	if (!session.partial) keepSeen(current(), session.loadedFocus, current().focus.kind === "temp");
	const seen = recallSeen(id);
	commit(
		(state) => {
			state.focusId = id;
			state.focus =
				id === MAIN_CONVERSATION
					? { kind: "main", title: "" }
					: temporary
						? { kind: "temp", title: "" }
						: agent
							? { kind: "agent", title: agent.name, agentId: agent.id }
							: { kind: "thread", title: known?.title ?? "" };
			resetConversation(state);
			if (seen) Object.assign(state, { entries: [...seen.entries], agent: seen.agent, usage: seen.usage });
			// Working or not as its sidebar row says, until the snapshot says so itself: a chat mid-run opens with Stop, not Send.
			state.busy = id !== PENDING_CHAT && (state.summaries.find((row) => row.id === id) as { busy?: boolean } | undefined)?.busy === true;
		},
		{ sync: true },
	);
	patch("session", { loadedFocus: undefined, partial: false, attachFailed: undefined, epoch: app.getState().session.epoch + 1 });
	pinToBottom();
	protocol.lastOpen = crypto.randomUUID();
	protocol.pendingOpen = { type: "open", conversation: id === PENDING_CHAT ? (target as Exclude<ChatTarget, number>) : id === MAIN_CONVERSATION ? "main" : id, requestId: protocol.lastOpen } satisfies Open;
	protocol.pendingOpenAt = Date.now();
	sendRaw(protocol.pendingOpen);
}

/**
 * The chat shown asked for again, after the server couldn't send it (session.attachFailed): its rows, whatever is drawn
 * of them, stay until its snapshot comes. Offline, the `open` waits for the socket (connection.ts resendOnOpen).
 */
export function retryChat(): void {
	const id = current().focusId;
	if (id === PENDING_CHAT) return;
	patch("session", { attachFailed: undefined });
	protocol.lastOpen = crypto.randomUUID();
	protocol.pendingOpen = { type: "open", conversation: id === MAIN_CONVERSATION ? "main" : id, requestId: protocol.lastOpen } satisfies Open;
	protocol.pendingOpenAt = Date.now();
	sendRaw(protocol.pendingOpen);
}

/** Go to a chat through the URL (pushed, so Back returns): the router opens it. */
export function goToChat(id: number): void {
	// Leaving the temporary chat ends it (asked first), before the URL moves.
	if (protocol.temp !== undefined && id !== protocol.temp.id) return leaveTemp(() => goToChat(id));
	const how = chatNavigation(id, location.hash);
	if (how === "assign") location.hash = chatHash(id);
	else {
		if (how === "push") pushUrl(here());
		applyRoute();
	}
}

/**
 * Put `text` in chat `id`'s composer and go there, the cursor after it: Change it on an approval card ("Change the
 * reply to @alice: "), for the user to finish. What was typed there already is kept, before it.
 */
export function composeIn(id: number, text: string): void {
	const typed = (current().focusId === id ? app.getState().composer.draft.text : (protocol.drafts.get(id)?.text ?? "")).trim();
	const value = typed ? `${typed}\n\n${text}` : text;
	let done = false;
	const ready = () => {
		if (done || current().focusId !== id) return;
		done = true;
		window.removeEventListener("hashchange", ready);
		// Drawn now, so the caret can go after it.
		flushSync(() => replaceDraft({ text: value }));
		const input = composerInput.current;
		input?.focus();
		input?.setSelectionRange(value.length, value.length);
	};
	if (current().focusId === id) return ready();
	protocol.drafts.set(id, { ...(protocol.drafts.get(id) ?? newDraft()), text: value });
	draftEdited(id);
	// The router opens it now, or on the hashchange the URL's move fires (its listener came first, so the chat is shown).
	window.addEventListener("hashchange", ready, { once: true });
	goToChat(id);
	ready();
}

/** The server watches this chat for this page now: keep the URL on it (after reduce took the `opened`). */
export function opened(message: Frame): void {
	if (message.requestId === undefined || message.requestId === protocol.pendingOpen?.requestId) protocol.pendingOpen = undefined;
	trackTemp(message);
	// A thread's link (`#c/<id>`, opened as it may be an agent's) while the thread UI is off: the main chat instead.
	if (openedFallsBack(message, app.getState().prefs.threadsOn)) {
		replaceUrl(here());
		return openChat(MAIN_CONVERSATION);
	}
	const hash = focusHash(current());
	const named = parseRoute(location.hash, KNOWN) as { kind: string; id?: number };
	const onChat = named.kind === "main" || named.kind === "thread" || named.kind === "session" || named.kind === "temp";
	// The temporary chat is #temp, never its id; it gets no entry in the history of its own.
	if (message.kind === "temp") {
		if (onChat && named.kind !== "temp") replaceUrl(here() + hash);
		return;
	}
	if (message.requestId !== undefined && message.requestId === protocol.newChatRequest) {
		protocol.newChatRequest = undefined;
		// A new chat gets its own entry in the history; on another view the URL keeps naming that view.
		// One that wasn't made (the main chat is shown instead) gets none: the URL follows below, replaced.
		if (onChat && message.kind === "thread") return pushUrl(here() + hash);
	}
	if (onChat && urlFollowsOpened(named, message)) {
		// The server showed another chat than the URL names (that one was deleted), or a session the URL names as a
		// thread: the URL follows, replaced.
		replaceUrl(here() + hash);
	}
}

/** New chat with Main, on the model in the picker (sidebar's +): a chat with nothing in it yet is one already. */
export function newChat(): void {
	if (protocol.temp !== undefined) return leaveTemp(newChat);
	if (app.getState().ui.tab !== "agent") showTab("agent");
	const fresh = isFreshChat(current(), { pendingChat: PENDING_CHAT, loaded: app.getState().session.loadedFocus, opening: protocol.pendingOpen !== undefined });
	if (!fresh) {
		const model = pickerModel();
		openChat({ new: "thread", ...(model && { model }) });
		protocol.newChatRequest = protocol.lastOpen;
	}
	focusComposer();
}

/**
 * Turn the thread UI on or off for this device (Settings → Experimental); off while a thread is shown goes back to the
 * main chat. A temporary chat isn't a thread: it stays.
 */
export function setThreads(on: boolean): void {
	// Kept on this device by store/persist.ts.
	patch("prefs", { threadsOn: on });
	const state = current();
	if (!on && state.focusId !== MAIN_CONVERSATION && state.focus.kind === "thread") {
		replaceUrl(here() + (location.hash.startsWith("#c/") ? "" : location.hash));
		openChat(MAIN_CONVERSATION);
	}
}

/* ---------- The temporary chat ---------- */

function setTemp(temp: Temp | undefined): void {
	protocol.temp = temp;
	patch("session", { temp });
}

/** Queue the end of this temporary chat, here and on this device: the message to send. */
export function askEnd(conversationId: number): End {
	const end = queueEnd(protocol.pendingEnds, conversationId, crypto.randomUUID(), Date.now()) as End;
	try {
		storeEnd(localStorage, end as Required<End>);
	} catch {
		// Private mode, or storage full: asked again from this page only.
	}
	return end;
}

/** An end answered: no longer kept on this device. */
export function settledEnd(conversationId: number): void {
	try {
		forgetEnd(localStorage, conversationId);
	} catch {
		// Private mode: nothing was kept.
	}
}

/** Take in the ends kept on this device (asked in a tab since reloaded or closed, or in another). Returns those new here. */
export function recallEnds(): End[] {
	let kept: End[] = [];
	try {
		kept = storedEnds(localStorage) as End[];
	} catch {
		// Private mode: this page's own only.
	}
	const added: End[] = [];
	for (const end of kept) if (!protocol.pendingEnds.has(end.conversationId)) added.push(queueEnd(protocol.pendingEnds, end.conversationId, end.requestId, end.at) as End);
	return added;
}

/** The temporary chat with the agent on screen (the bar's toggle): its id is held here only, never in the URL. */
export function startTemp(): void {
	closeDrawer();
	if (app.getState().ui.tab !== "agent") showTab("agent");
	const state = current();
	const from = state.focus.kind === "thread" && state.focusId !== PENDING_CHAT ? state.focusId : MAIN_CONVERSATION;
	const model = pickerModel();
	openChat({ new: "temp", ...(model && { model }) });
	setTemp({ request: protocol.lastOpen, from });
	// Replaced, not pushed: Back from it goes where Back went before, through leaving it.
	replaceUrl(`${here()}#temp`);
	focusComposer();
}

/** The toggle on a temporary chat: back to the chat it came from, through leaving it. */
export function toggleTemp(): void {
	if (protocol.temp === undefined) return startTemp();
	const back = protocol.temp.from;
	leaveTemp(() => goToChat(back));
}

/** The leave the #temp-end dialog is answering. */
let leaving: { temp: Temp; proceed: () => void } | undefined;

/**
 * Leave the temporary chat, then `proceed` (to the chat asked for): an empty one ends at once; one with messages asks
 * first (ui.tempLeave opens the composer's #temp-end dialog, which answers with answerTempLeave), with Keep it as a chat
 * where a kept chat would show (state.js tempLeave). Cancel stays, the URL back on it.
 */
export function leaveTemp(proceed: () => void): void {
	// Being kept: its ack goes on to where the keep was asked to go.
	if (protocol.keeping !== undefined) return stayInTemp();
	const temp = protocol.temp;
	if (temp === undefined) return proceed();
	const choice = tempLeave({ messages: tempHasMessages(current(), protocol.heldForChat.get(temp.request)?.length ?? 0), threads: app.getState().prefs.threadsOn, made: temp.id !== undefined }) as { ask: boolean; keep?: boolean };
	if (!choice.ask) {
		endTemp();
		return proceed();
	}
	if (app.getState().ui.tempLeave) return;
	leaving = { temp, proceed };
	patch("ui", { tempLeave: { keep: Boolean(choice.keep) } });
}

/** The #temp-end dialog closed with `answer` (its returnValue: "end", "keep", or anything else for Cancel). */
export function answerTempLeave(answer: string): void {
	const asked = leaving;
	leaving = undefined;
	patch("ui", { tempLeave: undefined });
	if (!asked) return;
	if (answer !== "end" && answer !== "keep") return stayInTemp();
	// Ended meanwhile (on another device, say): nothing left to end or keep, only to go.
	if (protocol.temp !== asked.temp) return asked.proceed();
	// Kept: the chat stays until the server says so (keepAnswered goes on from there).
	if (answer === "keep") return keepTemp(asked.proceed);
	endTemp();
	asked.proceed();
}

/** Cancel: the URL names the temporary chat again (Back, or a link, may have moved it), or the view on screen. */
export function stayInTemp(): void {
	if (protocol.temp === undefined) return;
	const tab = app.getState().ui.tab;
	const hash = tab && tab !== "agent" ? `#${tab}` : "#temp";
	if (location.hash !== hash) replaceUrl(here() + hash);
}

/** End and delete: the server purges it (docs/threads.md §7). Its draft and anything waiting to be sent to it go too. */
export function endTemp(): void {
	const ended = protocol.temp;
	if (ended === undefined) return;
	setTemp(undefined);
	backToTempOrigin(chatHash(ended.from));
	if (ended.id === undefined) return void protocol.heldForChat.delete(ended.request);
	protocol.drafts.delete(ended.id);
	// Messages sent offline would otherwise be replayed into it on reconnect, within its grace period.
	for (const [requestId, message] of protocol.outbox) if (message.conversationId === ended.id) protocol.outbox.delete(requestId);
	publishOutbox();
	const endedId = ended.id;
	commit((s) => forgetSending(s, (id) => id === endedId));
	// Not the outbox, which those submissions just left: kept apart and sent until answered. Offline, the grace period
	// would end it, but only once no tab shows it; a replay of one already ended is refused, and that settles it too.
	sendRaw(askEnd(ended.id));
}

/**
 * Keep it as a chat: asked of the server, and only on its ack a thread from now on, in the list under Main (its draft
 * stays with it, as a thread's), and `proceed` goes on. Refused or cut off, it stays a temporary chat on screen.
 */
export function keepTemp(proceed: () => void): void {
	if (!isConnected()) {
		stayInTemp();
		return toast("error", "Reconnect to keep this chat.");
	}
	// Keep is offered only once the chat is made (state.js tempLeave), so it has its id.
	const id = protocol.temp?.id;
	if (id === undefined) return stayInTemp();
	protocol.keeping = { id, requestId: crypto.randomUUID(), proceed };
	sendRaw({ type: "keep", conversationId: protocol.keeping.id, requestId: protocol.keeping.requestId });
	patch("session", { keeping: true });
	stayInTemp();
}

/** The server's answer to the keep: "kept" ends the temporary chat as a thread; "failed" stays in it, saying why. */
export function keepAnswered(answer: "kept" | "failed", message: Frame): void {
	const asked = protocol.keeping;
	protocol.keeping = undefined;
	patch("session", { keeping: false });
	if (asked === undefined) return;
	if (answer === "failed") {
		stayInTemp();
		return toast("error", keepFailedText(message.message));
	}
	// Its `opened` as a thread may have come first, and already ended it here.
	if (protocol.temp?.id === asked.id) setTemp(undefined);
	backToTempOrigin(chatHash(asked.id));
	if (current().focusId === asked.id && current().focus.kind === "temp") commit((s) => void (s.focus = { ...s.focus, kind: "thread" }));
	toast("info", "Kept in your chats.");
	asked.proceed();
}

/**
 * The connection went before the keep was answered: whether it was kept is told by the next socket (an `opened` as a
 * thread, trackTemp). Until then it stays temporary here, and Keep can be asked again once back.
 */
export function keepCutOff(): void {
	if (protocol.keeping === undefined) return;
	protocol.keeping = undefined;
	patch("session", { keeping: false });
	toast("error", "The connection dropped before the chat was kept. Try again once you're back online.");
}

/**
 * A temporary chat over while it was shown (ended elsewhere, or past its grace period while offline): its draft, and
 * anything waiting to be sent to it, go with it. None of it goes to the chat shown instead (Main, where memory applies).
 */
export function discardTempDraft(id: number): void {
	setDraft({ ...draft(), text: "", photos: [], attachments: [] });
	const was = current().focusId;
	swapDraft(id);
	protocol.drafts.delete(was);
	for (const [requestId, message] of protocol.outbox) if (message.conversationId === was) protocol.outbox.delete(requestId);
	publishOutbox();
	commit((s) => forgetSending(s, (id) => id === was));
	if (protocol.temp !== undefined) protocol.heldForChat.delete(protocol.temp.request);
}

/**
 * The history entry the temporary chat took over (#temp replaced the chat it was started from) names a chat again once
 * it is over: the one it came from, or the kept chat. Only while the URL still says #temp.
 */
function backToTempOrigin(hash: string): void {
	if (location.hash === "#temp") replaceUrl(here() + hash);
}

/**
 * Follow the temporary chat through an `opened` the page took: the one made for it (its id, held here), or another chat
 * shown instead, so it is over: not made, kept on another device, or ended there or by the server.
 */
function trackTemp(message: Frame): void {
	// Kept as asked: the keep's ack ends it here (keepAnswered), whichever comes first.
	if (protocol.keeping !== undefined && message.kind === "thread" && message.conversationId === protocol.keeping.id) return;
	if (message.kind === "temp") {
		setTemp({ from: MAIN_CONVERSATION, ...protocol.temp, id: message.conversationId });
		return;
	}
	const was = protocol.temp;
	if (was === undefined) return;
	setTemp(undefined);
	if (message.requestId === undefined && was.id !== undefined) toast("info", message.kind === "thread" && message.conversationId === was.id ? "The temporary chat was kept as a chat." : "The temporary chat ended.");
}

/** Ends kept on this device are taken in at start, and an end asked in another tab (offline there) is sent from this one. */
export function installEnds(): void {
	recallEnds();
	addEventListener("storage", (event) => {
		if (!event.key?.startsWith(PENDING_END_PREFIX)) return;
		for (const end of recallEnds()) sendRaw(end);
	});
}
