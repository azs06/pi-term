/*
 * The socket to the agent (/client) and the steps each frame takes before and after the reducer. The socket, its
 * backoff and its timers stay here, never in the store; `session.connected` and `session.unsent` are what the UI sees.
 * It connects as this device (store/device.ts), and tells the agent whether the page is on screen (`presence`), which
 * decides where notifications go. It hands drafts between devices (`drafts=1`, store/drafts.ts).
 */
import { toast } from "../lib/toast.ts";
import { TRASH_ICON } from "../ui/common/icons.ts";
import { checkForUpdate } from "../lib/version.ts";
import { acceptOpened, adoptPendingDraft, draftOnOpened, dropReaction, inFocus, keepAnswer, MAIN_CONVERSATION, resendOnOpen, resetConversation, settleEnd, urlFocus } from "../state.js";
import { app, patch } from "./app.ts";
import type { CloudAlert } from "./cloudAlert.ts";
import { deviceId, deviceKind, onScreen } from "./device.ts";
import { askEnd, carryDraft, discardTempDraft, keepAnswered, keepCutOff, opened, recallEnds, releaseHeld, returnHeld, settledEnd, swapDraft } from "./chat.ts";
import { commit, current, receive } from "./conversation.ts";
import { PENDING_CHAT, protocol } from "./protocol.ts";
import { drawnWhole, forgetSeen, shownFromSeen, snapshotCame } from "./seen.ts";
import { type ApiError, invalidateFor, queryClient, refreshSessionLists, refreshSideLists } from "./queries.ts";
import { token, writeToken } from "./token.ts";
import type { Frame, Outgoing } from "./types.ts";
import { draftFrame, draftsCutOff, draftUnsent, syncDrafts } from "./drafts.ts";
import { keepUnsent, pruneDrafts } from "./unsent.ts";

let socket: WebSocket | undefined;
let connected = false;
let backoff = 500;

/** The close code for a socket of a device removed in Settings (DEVICE_REMOVED_CLOSE in src/clients.ts). */
const DEVICE_REMOVED = 4010;
/** Closed as removed from another device: no socket until this page is in use again (backInUse, send). */
let removed = false;
/** The visibility last sent on this socket, so focus and visibilitychange firing together send it once. */
let sentPresence: boolean | undefined;

export function isConnected(): boolean {
	return connected;
}

/** Send on the socket if it is open; false if it isn't (the caller keeps what it must say again). */
export function sendRaw(message: object): boolean {
	if (!connected || !socket) return false;
	socket.send(JSON.stringify(message));
	return true;
}

/**
 * The connection chip counts what is waiting to go, and the device keeps it (store/unsent.ts): every change to the
 * outbox comes through here, so a message is kept as it is sent and forgotten as soon as its ack comes.
 */
export function publishOutbox(): void {
	if (app.getState().session.unsent !== protocol.outbox.size) patch("session", { unsent: protocol.outbox.size });
	keepUnsent();
}

/** Whether the socket waits for a token: one refused stops its retries until another is entered. */
let halted = false;
/** The check at load asked again, while it found no answer (recheck); `checks` counts the chains, so an old one stops. */
let rechecking: ReturnType<typeof setTimeout> | undefined;
let checks = 0;
/** The socket's next try after it closed (its close handler). */
let reconnecting: ReturnType<typeof setTimeout> | undefined;

/**
 * Check the credential, then connect: a refused token asks for another; offline, it tries again soon.
 * At page load (`early`) the socket opens alongside the check, not after it: one round trip less before the chat's
 * snapshot comes, the longest wait for a page on a phone. The check still decides: a refused token closes the socket.
 */
export async function start({ early = false } = {}): Promise<void> {
	halted = false;
	// This check stands in for the one at load still retrying offline: one chain of them, not two.
	clearTimeout(rechecking);
	// And for the socket's own next try: this start connects once the check answers (or now, at load).
	clearTimeout(reconnecting);
	const chain = ++checks;
	if (early) connect();
	const who = await checkWho(chain);
	// A start since (a token entered meanwhile) took over: this one's answer is about a token no longer used.
	if (who === "stale") return;
	if (who === "refused") return refuse();
	if (who === "offline") {
		// The socket retries on its own (its close handler); only the check is asked again.
		if (early) rechecking = setTimeout(() => void recheck(chain), 3000);
		else rechecking = setTimeout(start, 3000);
		return;
	}
	if (!early) connect();
}

/**
 * The token refused: no socket and no retry (the one the socket's close queued included) until another is entered
 * (submitToken starts again).
 */
function refuse(): void {
	halted = true;
	clearTimeout(reconnecting);
	socket?.close();
	patch("session", { tokenAsk: { refused: Boolean(token()) } });
}

/** The check again after it failed offline at load, the socket already trying on its own. */
async function recheck(chain: number): Promise<void> {
	if (halted || chain !== checks) return;
	const who = await checkWho(chain);
	if (who === "stale") return;
	if (who === "offline") rechecking = setTimeout(() => void recheck(chain), 3000);
	else if (who === "refused") refuse();
}

/**
 * GET /whoami with the token: refused (401), offline (no answer), or ok, with the addresses it names kept. Online but
 * redirected, the Access session expired, and a reload goes to its login. "stale" once a later start took over (`chain`
 * is no longer the latest): then it changes nothing, its answer being about a token no longer used.
 */
async function checkWho(chain: number): Promise<"ok" | "refused" | "offline" | "stale"> {
	const bearer = token();
	const response = await fetch("/whoami", { headers: bearer ? { authorization: `Bearer ${bearer}` } : {}, redirect: "manual" }).catch(() => undefined);
	if (chain !== checks) return "stale";
	if (response?.status === 401) return "refused";
	if (response === undefined || response.type === "opaqueredirect") {
		if (navigator.onLine && response?.type === "opaqueredirect") location.reload();
		return "offline";
	}
	const who = (await response.json().catch(() => ({}))) as { appsUrl?: string; formerUrls?: Record<string, string> };
	if (chain !== checks) return "stale";
	// What was refused before the token was entered (GET /agents at load, a list opened meanwhile) is asked again with it.
	void queryClient.resetQueries({ predicate: (query) => query.state.status === "error" && (query.state.error as ApiError | null)?.status === 401 });
	// Set only when they changed: new addresses draw every reply's HTML again (lib/markdown.ts), and start() runs again
	// on each reconnect that rechecks the credential.
	const { appsUrl, formerUrls } = app.getState().session;
	const urls = who.formerUrls ?? {};
	const sameUrls = Object.keys(urls).length === Object.keys(formerUrls).length && Object.entries(urls).every(([from, to]) => formerUrls[from] === to);
	if (appsUrl !== (who.appsUrl ?? undefined) || !sameUrls) patch("session", { appsUrl: who.appsUrl ?? undefined, formerUrls: sameUrls ? formerUrls : urls });
	return "ok";
}

export function submitToken(value: string): void {
	writeToken(value.trim());
	// Another token may be another account: nothing of the chats seen with the last one is drawn again.
	forgetSeen();
	patch("session", { tokenAsk: undefined });
	void start();
}

function connect(): void {
	// A refused token: no socket until another is entered (a retry queued before the check answered included).
	if (halted) return;
	// One socket at a time: one still opening or open is the one (start runs again on a reconnect's recheck).
	if (socket && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)) return;
	// Back in use after being removed: connecting lists this device again (it was never signed out).
	if (removed) {
		removed = false;
		patch("session", { removed: false });
	}
	// The chat shown, so the server streams it from the start (docs/threads.md §4.1), not the main chat first.
	const inUrl = urlFocus(current().focusId);
	// `parts`: a large snapshot may come in two frames, its newest entries first (src/clients.ts snapshotParts).
	const focus = inUrl > MAIN_CONVERSATION ? `&c=${inUrl}` : "";
	const device = `&device=${encodeURIComponent(deviceId)}&kind=${deviceKind()}`;
	// `drafts`: this page sends each chat's draft and hears the chat shown's (store/drafts.ts).
	const url = `${location.origin.replace(/^http/, "ws")}/client?parts=1&drafts=1${focus}${device}`;
	const bearer = token();
	let ws: WebSocket;
	try {
		ws = new WebSocket(url, bearer ? ["pi-term", `bearer.${bearer}`] : ["pi-term"]);
	} catch {
		// The token isn't one a subprotocol can carry (a space, say: "Bearer abc" pasted whole), so no socket can open
		// with it, and the same one is read again on reload: asked for another.
		socket = undefined;
		refuse();
		return;
	}
	socket = ws;
	ws.addEventListener("open", () => {
		// One another has taken the place of since (a new token entered while it opened): closed, and nothing of it kept.
		if (socket !== ws) return ws.close();
		connected = true;
		backoff = 500;
		// The server takes a new socket as on screen: it is told at once if it isn't.
		sentPresence = undefined;
		sendPresence();
		// A chat picked while offline is in the URL above; one picked during the handshake (after the URL was built), or a
		// new chat asked for and not yet made, is asked for again.
		if (resendOnOpen(protocol.pendingOpen, inUrl, { sentAt: protocol.pendingOpenAt })) ws.send(JSON.stringify(protocol.pendingOpen));
		else protocol.pendingOpen = undefined;
		// What waited for a new chat since overtaken by another `open`: its answer went with the old socket.
		for (const requestId of [...protocol.heldForChat.keys()]) if (requestId !== protocol.pendingOpen?.requestId) returnHeld(requestId);
		for (const message of protocol.outbox.values()) ws.send(JSON.stringify(message));
		// Drafts changed while offline, after the messages: a draft typed after a send is kept after the send empties it.
		syncDrafts();
		// Temporary chats ended while offline (in this tab, or in one since reloaded or closed), or whose end went with the
		// old socket: asked again until answered.
		recallEnds();
		for (const end of protocol.pendingEnds.values()) ws.send(JSON.stringify(end));
		// What this page showed is said again on the new socket (one sent as the old one closed may be lost).
		protocol.seenSent.clear();
		patch("session", { connected: true });
		refreshSideLists();
		// Opened again (not the page's first): a deploy restarts the agent, which closes the socket, so look for a newer build.
		if (opens++ > 0) void checkForUpdate(true);
	});
	ws.addEventListener("message", (event) => {
		// The answer to a keepalive, sent by the platform without waking the agent.
		if (socket === ws && event.data !== "pong") onFrame(JSON.parse(event.data as string) as Frame);
	});
	ws.addEventListener("close", (event) => {
		// A socket closed after another took its place (one closed on a refused token, then a new token entered): the
		// newer one's state is not this one's to change.
		if (socket !== ws) return;
		const wasConnected = connected;
		connected = false;
		keepCutOff();
		draftsCutOff();
		patch("session", { connected: false });
		// Removed in Settings on another device: off until the user is back on this one (it comes on screen, or they tap,
		// type or send), or an open tab would put itself back on the list at once.
		if (event.code === DEVICE_REMOVED) {
			removed = true;
			patch("session", { removed: true });
			return;
		}
		// Repeated failures to get in at all may mean the credential was refused; recheck it before retrying.
		// A refused token waits for another (submitToken starts again).
		if (halted) return;
		const retry = !wasConnected && backoff >= 4000 ? start : connect;
		// Refused meanwhile, the try doesn't happen: `start` would clear `halted` without a token entered.
		reconnecting = setTimeout(() => {
			if (!halted) void retry();
		}, backoff);
		backoff = Math.min(backoff * 2, 15000);
	});
}

function onFrame(message: Frame): void {
	// A chat's draft, or this page's own answered: nothing for the reducer.
	if (message.type === "draft") return draftFrame(message);
	if (message.type === "opened") {
		// An `opened` for an `open` since overtaken by another, or the URL's chat announced while a later `open` is
		// unanswered: its snapshot is dropped too (not the focus).
		const accepted = acceptOpened(message, { lastOpen: protocol.lastOpen, pending: protocol.pendingOpen });
		// What was sent to a new chat goes to it once made, even if another chat is shown by now.
		if (protocol.heldForChat.has(message.requestId)) releaseHeld(message);
		// The server shows another chat than the one asked for (a new chat not made, a deleted one): its draft, not this
		// one's. A new chat made keeps what is being typed. A thread gone takes nothing with it: what was typed there comes
		// along. A temporary chat over takes its draft with it, never into Main (state.js draftOnOpened).
		const draft = accepted ? draftOnOpened(current(), message, PENDING_CHAT) : "keep";
		const to = message.conversationId ?? MAIN_CONVERSATION;
		if (draft === "swap") swapDraft(to);
		else if (draft === "carry") carryDraft(to);
		else if (draft === "discard") discardTempDraft(to);
		// A new chat left before this came: its draft is the thread's now.
		if (!accepted) adoptPendingDraft(protocol.drafts, message, PENDING_CHAT);
		// A temporary chat made for an `open` since overtaken (it was left before it came): ended now, not after the
		// server's grace period.
		if (!accepted && message.kind === "temp" && message.conversationId !== undefined && message.conversationId !== protocol.temp?.id) sendRaw(askEnd(message.conversationId));
		if (!accepted) return;
		// Another chat than the one asked for (it was deleted, or a new chat wasn't made): what was drawn from its last
		// visit (store/seen.ts) goes now, not when the snapshot of the one shown instead comes.
		const asked = current().focusId;
		if (to !== asked && shownFromSeen() === asked) {
			forgetSeen(asked);
			commit(resetConversation, { sync: true });
		}
	}
	// The chat shown, as the server has it: drawn in this task, with loadedFocus, so no frame shows it loaded with the rows
	// of before (the chat's empty state, or what was kept of it) still drawn.
	const loaded = message.type === "snapshot" && inFocus(current(), message);
	// A partial snapshot (its newest entries; the whole follows in the next frame) of a chat already drawn whole, on a
	// reconnect or from what was kept of it (store/seen.ts): dropped, so the chat isn't cut to its tail and drawn again.
	if (loaded && message.partial === true && drawnWhole(current().focusId, app.getState().session)) return;
	if (message.type === "ack" && message.requestId) {
		protocol.outbox.delete(message.requestId);
		publishOutbox();
	}
	// An end answered, or refused as there is nothing left to end (already gone, or kept): no news to show.
	const settled = settleEnd(protocol.pendingEnds, message);
	if (settled !== undefined) return settledEnd(settled);
	// A keep answered: only now is the temporary chat a thread on this page, or still temporary if refused.
	const kept = keepAnswer(protocol.keeping, message);
	if (kept !== undefined) return keepAnswered(kept, message);
	// The chat shown couldn't be sent: no snapshot is coming, so the loaders give way to a line offering to try again.
	// Said on the chat's own line (ChatView Failed), not again in the notices: the server's words go to the console.
	if (message.type === "error" && typeof message.attach === "number" && message.attach === current().focusId) {
		console.warn(`PiTerm: ${message.message ?? "could not attach"}`);
		return patch("session", { attachFailed: message.attach });
	}
	// The chat shown was deleted, here or on another device: said in passing, as its own delete says it, not as an error.
	if (message.type === "error" && message.deleted === true) return toast("info", "Chat deleted.", undefined, TRASH_ICON);
	// A model the server refused (an agent's is checked first): the picker goes back to the one the chat has.
	if (message.type === "error") patch("session", { pickerReset: app.getState().session.pickerReset + 1 });
	if (message.type === "error" && message.requestId) {
		// A message from a composer refused: its chat's draft, which the server left, comes next (store/drafts.ts).
		const refused = protocol.outbox.get(message.requestId) as { type?: string; conversationId?: number; clearsDraft?: unknown } | undefined;
		if (refused?.type === "submit" && typeof refused.clearsDraft === "number" && refused.conversationId !== undefined) draftUnsent(refused.conversationId);
		protocol.outbox.delete(message.requestId);
		publishOutbox();
		// A refused reaction comes off the message again.
		const key = message.requestId;
		commit((s) => dropReaction(s, key));
	}
	receive(message, { sync: loaded });
	if (loaded) {
		snapshotCame();
		patch("session", { loadedFocus: current().focusId, partial: message.partial === true, attachFailed: undefined });
	}
	// The chats as the server lists them now: drafts kept for ones deleted since go.
	if (message.type === "summaries") pruneDrafts();
	// A coding session renamed (maybe on another device): its project's lists of sessions, and the projects', again.
	if (message.type === "renamed") refreshSessionLists();
	if (message.type === "cloud_alert") patch("ui", { cloudAlert: (message.alert as CloudAlert | null | undefined) ?? undefined });
	// A chat still opening is working or not as its row says (chat.ts openChat), until its snapshot says so itself.
	if (message.type === "summaries" && app.getState().session.loadedFocus !== current().focusId) {
		const row = current().summaries.find((r) => r.id === current().focusId) as { busy?: boolean } | undefined;
		if (row && current().busy !== (row.busy === true)) commit((s) => void (s.busy = row.busy === true));
	}
	if (message.type === "opened") opened(message);
	invalidateFor(message);
}

/** Messages that act on one conversation: each names the one shown when it was sent, so a replay goes there too. */
const TARGETED = new Set(["submit", "abort", "retry", "react", "configure"]);

/** Returns the message as sent, naming its chat; undefined when it waits for a new chat to be made. */
export function send(message: Outgoing): Outgoing | undefined {
	// Sent from a removed page: connect again, which sends the outbox once open.
	if (removed) connect();
	const focusId = current().focusId;
	// A new chat not made yet has no id to name: what is sent to it waits for its `opened`.
	if (TARGETED.has(message.type) && message.conversationId === undefined && focusId === PENDING_CHAT) {
		const held = protocol.heldForChat.get(protocol.lastOpen) ?? [];
		protocol.heldForChat.set(protocol.lastOpen, [...held, message]);
		return undefined;
	}
	const sent = TARGETED.has(message.type) && message.conversationId === undefined ? { ...message, conversationId: focusId } : message;
	if (sent.requestId) protocol.outbox.set(sent.requestId, sent);
	sendRaw(sent);
	publishOutbox();
	return sent;
}

/** How many times a socket has opened in this page's life. */
let opens = 0;

/* A sleeping Mac sends no event, so ask for fresh runner status while the app is on screen. */
function refreshStatus(): void {
	if (document.visibilityState === "visible") sendRaw({ type: "status" });
}

/** Tell the agent whether this device is being looked at (src/clients.ts presence), when that changed. */
function sendPresence(visible = onScreen()): void {
	if (!connected || visible === sentPresence) return;
	sentPresence = visible;
	sendRaw({ type: "presence", visible });
}

/** The page came on screen, or the user tapped or typed: a removed page connects again, any other says it is seen. */
function backInUse(): void {
	if (removed && onScreen()) connect();
	else sendPresence();
}

export function installConnection(): void {
	setInterval(refreshStatus, 30000);
	document.addEventListener("visibilitychange", refreshStatus);
	document.addEventListener("visibilitychange", refreshSideLists);
	document.addEventListener("visibilitychange", backInUse);
	addEventListener("focus", backInUse);
	// A focused window removed from elsewhere gets no focus event when the user comes back to it; a tap or a key does.
	addEventListener("pointerdown", backInUse, { passive: true });
	addEventListener("keydown", backInUse);
	addEventListener("blur", () => sendPresence());
	// A page going away (closed, or frozen in the background on a phone) may get no visibilitychange first.
	addEventListener("pagehide", () => sendPresence(false));
}
