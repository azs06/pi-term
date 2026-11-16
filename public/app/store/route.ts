/*
 * The URL is the route's only home (never copied into the store). #files, #today, #artifacts, #memory and #usage name a
 * view in the chat's place, #p/<id> a project's page, #settings… Settings (its section in the URL, state.js
 * settingsRoute) and #a/<id>, #a/<id>/edit and #a/new an agent's page, each also in the chat's place; #diff?repo=…&path=…
 * and #changes?session=<id> (a coding session's changes, on a phone) a page over them, #c/<id> and #s/<id> a chat,
 * #temp the temporary chat. A page opened here is pushed, so Back closes it; one the URL opened (a reload) is replaced
 * on closing, as there is nothing of this app to go back to.
 *
 * Change the URL only through this file (`goTo`, `replaceUrl`, `pushUrl`, `showTab`, `goBack`): history.replaceState
 * fires no event, so these tell `useRoute` themselves. An agent's page with unsaved edits guards leaving it
 * (setLeaveGuard): every way out passes through here, and is asked first.
 */
import { useMemo, useSyncExternalStore } from "react";
import { agentPageHash, focusHash, leavesPage, MAIN_CONVERSATION, parseRoute, projectHash, settingsHash } from "../state.js";
import { askToConfirm } from "../ui/common/confirm.ts";
import { app, patch } from "./app.ts";
import { openChat } from "./chat.ts";
import { current } from "./conversation.ts";
import type { Tab } from "./types.ts";

/** The views a sidebar row picks (the chat's is "agent"), and the pages over them. */
export const VIEWS = ["agent", "files", "today", "artifacts", "memory", "usage"] as const;
export const PAGES = ["diff", "changes"] as const;
export type Page = (typeof PAGES)[number];
/** What parseRoute knows besides chats. Read it inside functions: store/chat.ts and this file import each other. */
export const KNOWN = { views: [...VIEWS], pages: [...PAGES] };
const isPage = (name: string): name is Page => (PAGES as readonly string[]).includes(name);
const isView = (name: string): name is (typeof VIEWS)[number] => (VIEWS as readonly string[]).includes(name);

/** state.js parseRoute's answer. */
export type ChatRoute =
	| { kind: "main"; fallback?: boolean }
	| { kind: "temp" }
	| { kind: "thread" | "session"; id: number }
	| { kind: "project"; id: string }
	| { kind: "settings"; section: SettingsSection; plugin?: string; legacy?: boolean; fallback?: boolean }
	| { kind: "agent-page"; id: string; tab: "profile" | "configure"; main?: true; legacy?: true; new?: undefined; from?: undefined }
	| { kind: "agent-page"; new: true; from?: string; id?: undefined; tab?: undefined; main?: undefined; legacy?: undefined }
	| { kind: "view"; name: string }
	| { kind: "page"; name: string; params: URLSearchParams }
	| { kind: "unknown"; name: string };

/** Settings' sections, and a built-in connector's own page under Connectors. */
export type SettingsSection = "general" | "connectors" | "approvals" | "token" | "integration";

export type Route = { hash: string; name: string; params: URLSearchParams; chat: ChatRoute };

/** Whether the page on screen was pushed by this page, rather than opened from the URL. */
let pagePushed = false;
/**
 * What had focus when a page closed by going Back (closePage's, or the browser's: its dialog gave focus back, see
 * focusGivenBack). The entry Back lands on may be a fragment that is also an element's id (#today, #artifacts, #memory
 * are their sections'), and moving there takes focus off it (to the body, or to the section): applyRoute gives it back.
 */
let focusBeforeBack: HTMLElement | undefined;
/** The route's name as applyRoute last showed it, and whether the browser's Back is leaving a page now. */
let shownName = "";
let leavingPage = false;
/** The route under the page over it (a diff over Settings' Connectors): where closing a page opened from its link returns. */
let underPage: string | undefined;
/** The control that last went somewhere through goTo: Settings and an agent's page give focus back to it on leaving. */
let opener: HTMLElement | undefined;
const listeners = new Set<() => void>();

function subscribe(changed: () => void): () => void {
	listeners.add(changed);
	addEventListener("hashchange", changed);
	addEventListener("popstate", changed);
	return () => {
		listeners.delete(changed);
		removeEventListener("hashchange", changed);
		removeEventListener("popstate", changed);
	};
}

function told(): void {
	for (const listener of listeners) listener();
}

/** The hash's name and its query (app.js readRoute). */
export function readRoute(hash = location.hash): { name: string; params: URLSearchParams } {
	const [name = "", query = ""] = hash.slice(1).split("?");
	return { name, params: new URLSearchParams(query) };
}

/**
 * The route as the URL has it now, re-rendering when it changes. While a way off a page with unsaved edits is being
 * taken back (checkLeave), the page's own: the routes the history passes through on the way are never shown.
 */
export function useRoute(): Route {
	const hash = useSyncExternalStore(subscribe, () => (restoring !== undefined && guard ? new URL(guard.url).hash : location.hash));
	return useMemo(() => ({ hash, ...readRoute(hash), chat: parseRoute(hash, KNOWN) as ChatRoute }), [hash]);
}

/** Whether the URL names page `key`: an always-mounted page's dialog re-renders when that changes, not on every hash. */
export function usePageOpen(key: Page): boolean {
	return useSyncExternalStore(subscribe, () => readRoute().name === key);
}

/** history.replaceState, told to useRoute. The entry's state (where it was pushed from) stays: what is behind it hasn't changed. */
export function replaceUrl(url: string): void {
	history.replaceState(history.state, "", url);
	told();
	checkLeave();
}

/** history.pushState, told to useRoute; the entry remembers the hash it was pushed from (entryBehind). */
export function pushUrl(url: string): void {
	const from = location.hash;
	history.pushState({ from, n: entryNumber() + 1 }, "", url);
	told();
	checkLeave();
}

/**
 * How far along this entry is among the ones the app pushed (goTo, pushUrl): one more than the entry it was pushed
 * from; 0 on an entry the app didn't push. Tells Back from Forward where there is no Navigation API (movedFromGuarded).
 */
function entryNumber(): number {
	const n = (history.state as { n?: unknown } | null)?.n;
	return typeof n === "number" ? n : 0;
}

/** This page's address without its hash: the main chat's. */
export const here = (): string => location.pathname + location.search;

/** The Navigation API (Chrome; Safari 26.2 on), where there is one: the entries Back walks. */
type NavigationEntry = { url: string | null; sameDocument: boolean; key: string; index: number };
type NavigationEntries = { currentEntry: NavigationEntry | null; entries(): NavigationEntry[] };
const navigation = (): NavigationEntries | undefined => (globalThis as { navigation?: NavigationEntries }).navigation;

/**
 * The hash of the entry Back goes to, when it is one of this page's (the same document, the same address but for the
 * hash); undefined when Back would leave the app or reload it, or that isn't known. The Navigation API says; without
 * it, what an entry pushed here remembers (goTo, pushUrl).
 */
export function entryBehind(): string | undefined {
	const nav = navigation();
	if (nav?.currentEntry) {
		const index = nav.currentEntry.index;
		// Only an entry of this document: Back to an earlier one (the tab restored, the app relaunched) would reload the app.
		const entry = index > 0 ? nav.entries()[index - 1] : undefined;
		const url = entry?.sameDocument && entry.url ? new URL(entry.url) : undefined;
		return url && url.origin === location.origin && url.pathname + url.search === here() ? url.hash : undefined;
	}
	const from = (history.state as { from?: unknown } | null)?.from;
	return typeof from === "string" ? from : undefined;
}

/**
 * The bar's Back on a thread: to the main chat. By the browser's Back when the entry behind is the main chat's, so the
 * thread isn't left behind it (the browser's edge swipe would go Back to it); else the thread's entry is
 * replaced (a reload on #c/<id> has nothing of this app behind it).
 */
export function backToMain(): void {
	goBack("", (behind) => (parseRoute(behind, KNOWN) as ChatRoute).kind === "main");
}

/**
 * A page's Back (a built-in connector's page to Connectors, a phone's Settings section to General, an agent's edit to
 * its settings): the browser's Back when the entry behind is `fallback` (or one `accept` takes), so the page isn't left
 * ahead of it; else `fallback` in this entry's place (a page opened from its link has nothing of this app behind it).
 */
export function goBack(fallback: string, accept: (hash: string) => boolean = (behind) => behind === fallback): void {
	const behind = entryBehind();
	if (behind !== undefined && accept(behind)) return history.back();
	replaceUrl(here() + fallback);
	applyRoute();
}

/** Open a page or view through the URL, pushed (Back returns). */
export function goTo(hash: string): void {
	pagePushed = true;
	const from = location.hash;
	const before = document.activeElement;
	opener = before instanceof HTMLElement && before !== document.body ? before : undefined;
	if (from === hash) applyRoute();
	else {
		const n = entryNumber() + 1;
		location.hash = hash;
		// The new entry remembers where it came from, for a page's Back where the Navigation API can't say (entryBehind),
		// and how far along it is (entryNumber).
		history.replaceState({ from, n }, "");
	}
	// Moving to a fragment takes focus off the control that asked (the browser blurs it on the spot), so the page's
	// dialog, shown after, would have nothing to give focus back to on closing: it is put back, as app.js's dialog found it.
	if (before instanceof HTMLElement && before !== document.body && document.activeElement !== before && before.isConnected) before.focus({ preventScroll: true });
}

/** The control that last opened a page through goTo, once (Settings and an agent's page give focus back to it). */
export function takeOpener(): HTMLElement | undefined {
	const was = opener;
	opener = undefined;
	return was;
}

/**
 * The URL of tab `name` as it is shown now: the chat's, a project's page, Settings' section or an agent's page as the
 * URL names them (they keep theirs), or the view's own.
 */
function tabHash(name: Tab | undefined): string {
	const kind = (parseRoute(location.hash, KNOWN) as ChatRoute).kind;
	if (name === "settings") return kind === "settings" ? location.hash : settingsHash("general");
	if (name === "agent-page" && kind === "agent-page") return location.hash;
	const { projectShown } = app.getState().ui;
	if (name === "project" && projectShown) return projectHash(projectShown);
	if (name && name !== "agent" && name !== "agent-page" && name !== "project") return `#${name}`;
	return here() + focusHash(current());
}

/**
 * Put view `name` in the chat's place (app.js showTab, the state and the URL; what each view does on showing is its
 * own effect on `ui.tab`). The URL names it, replaced so Back doesn't walk through views; on the chat, the chat shown;
 * on a project's page, its #p/<id>; on Settings or an agent's page, what the URL already says. A page over it (#diff,
 * #changes) keeps the URL until it closes.
 */
export function showTab(name: Tab): void {
	const { ui } = app.getState();
	// Off a project's page, its row is no longer marked; its trash goes with it (projects region, on projectShown).
	const projectShown = name === "project" ? ui.projectShown : undefined;
	patch("ui", { tab: name, projectShown, viewAsked: ui.viewAsked + 1 });
	if (!isPage(readRoute().name)) {
		const hash = tabHash(name);
		if (hash !== location.hash && hash !== here() + location.hash) replaceUrl(hash);
	}
}

/** Show the URL's project (#p/<id>): its page in the chat's place. */
export function showProject(id: string): void {
	if (app.getState().ui.projectShown !== id) patch("ui", { projectShown: id });
	if (app.getState().ui.tab !== "project") showTab("project");
}

/** Back to the main chat in a project page's place (its project gone, or never known): replaced. */
export function leaveProject(): void {
	replaceUrl(here());
	applyRoute();
}

/* ---------- Leaving a page with unsaved edits ---------- */

/**
 * A page with edits not saved yet (an agent's page): `at` is its identity (state.js pageIdentity), `unsaved` says what
 * would be lost in words (undefined: nothing), `discard` drops it once the person chooses to.
 */
export type LeaveGuard = { at: string; unsaved: () => string | undefined; discard: () => void };
let guard: (LeaveGuard & { url: string; entry?: string; n: number }) | undefined;
/** Going back to the guarded page after a way out was taken: routes in between are not shown. */
let restoring: ReturnType<typeof setTimeout> | undefined;

/** Guard the page on screen now (or stop guarding, with none): every way off it asks first while it says something is unsaved. */
export function setLeaveGuard(next: LeaveGuard | undefined): void {
	guard = next && { ...next, url: location.href, entry: navigation()?.currentEntry?.key, n: entryNumber() };
}

/**
 * How many entries the history moved since the guarded page's (forward is positive); 0 when it is that entry still, or
 * that isn't known. `popped`: the URL changed by Back or Forward, not by the app writing it. The Navigation API says;
 * without it, the entries' own numbers do (entryNumber), which differ only when the history moved between entries the
 * app pushed.
 */
function movedFromGuarded(popped: boolean): number {
	if (!guard) return 0;
	const nav = navigation();
	if (!nav?.currentEntry || guard.entry === undefined) return popped ? entryNumber() - guard.n : 0;
	const at = nav.entries().findIndex((entry) => entry.key === guard?.entry);
	return at < 0 ? 0 : nav.currentEntry.index - at;
}

/**
 * The URL just left the guarded page while it has unsaved edits: put the page back (Back or Forward to its entry, or its
 * URL in this entry's place), then ask; Discard goes where the person was going. Whether it did (and the route shouldn't
 * go on). Pages drawn over it (a diff) don't count as leaving.
 */
function checkLeave(popped = false): boolean {
	if (!guard || restoring !== undefined || !leavesPage(guard.at, location.hash, [...PAGES])) return false;
	const words = guard.unsaved();
	if (words === undefined) return false;
	const target = location.href;
	const moved = movedFromGuarded(popped);
	const { url } = guard;
	if (moved !== 0) {
		// The routes the history passes through on its way back are not shown (applyRoute waits for it to land).
		restoring = setTimeout(() => (restoring = undefined), 1000);
		history.go(-moved);
	} else {
		history.replaceState(history.state, "", url);
		told();
		applyRoute();
	}
	askToConfirm({
		title: "Discard your changes?",
		body: `You changed ${words}, and haven't saved. Leaving this page discards them.`,
		action: "Discard",
		keep: "Keep editing",
		run: () => {
			guard?.discard();
			if (moved !== 0) history.go(moved);
			else {
				replaceUrl(target);
				applyRoute();
			}
		},
	});
	return true;
}

/** Closing or reloading the tab with unsaved edits: the browser asks first. */
function beforeUnload(event: BeforeUnloadEvent): void {
	if (guard?.unsaved() === undefined) return;
	event.preventDefault();
	// Older browsers ask only when it is set.
	event.returnValue = "";
}

/* ---------- Showing what the URL names ---------- */

/** Shows what the URL names (app.js route). `event`: the hashchange or popstate that called it. */
export function applyRoute(event?: Event): void {
	// On the way back to a guarded page (checkLeave): nothing in between is shown, and the page is, once there.
	if (restoring !== undefined) {
		if (guard && leavesPage(guard.at, location.hash, [...PAGES])) return;
		clearTimeout(restoring);
		restoring = undefined;
	} else if (checkLeave(event?.type === "popstate")) return;
	if (event?.type === "popstate") leavingPage = isPage(shownName) && !isPage(readRoute().name);
	// Back fires popstate, then hashchange; the focus may move off between them, to the body or to the section the
	// fragment names (#memory's can take focus).
	if (focusBeforeBack !== undefined) {
		const was = focusBeforeBack;
		if (event?.type === "hashchange") focusBeforeBack = undefined;
		const landed = document.activeElement;
		const moved = landed === document.body || (landed !== null && landed !== was && landed.id !== "" && landed.id === readRoute().name);
		if (moved && was.isConnected) was.focus({ preventScroll: true });
	}
	let chat = parseRoute(location.hash, KNOWN) as ChatRoute;
	// Settings at a link it has a newer form of (an integration's page from before Integrations moved into Connectors),
	// or at a section it doesn't know: the URL says what is shown, in this entry's place.
	if (chat.kind === "settings" && (chat.legacy || chat.fallback)) {
		history.replaceState(history.state, "", here() + settingsHash(chat.section, chat.plugin));
		told();
		chat = parseRoute(location.hash, KNOWN) as ChatRoute;
	}
	// An agent's page at its old edit link (#a/<id>/edit, Main's /edit or /configure): its page, in this entry's place.
	if (chat.kind === "agent-page" && chat.legacy) {
		history.replaceState(history.state, "", here() + agentPageHash({ id: chat.id }));
		told();
		chat = parseRoute(location.hash, KNOWN) as ChatRoute;
	}
	const { name } = readRoute();
	// The main chat (no hash, #agent) or a thread (#c/<id>): watch it, on the chat view. A view or a page keeps the chat.
	// With the thread UI off, a thread's link shows the main chat once its `opened` says it is a thread (openedFallsBack).
	if (chat.kind === "main" && chat.fallback) replaceUrl(here());
	// #temp: the temporary chat this page holds. With none (a reload ended it, or a notification came after it ended),
	// the main chat, and the URL says so.
	if (chat.kind === "temp" && current().focus.kind !== "temp") {
		replaceUrl(here());
		chat = { kind: "main" };
	}
	const tab = () => app.getState().ui.tab;
	if (chat.kind === "temp" && tab() !== "agent") showTab("agent");
	// A coding session (#s/<id>) opens like a thread, whatever the experimental settings.
	if (chat.kind === "main" || chat.kind === "thread" || chat.kind === "session") {
		const id = chat.kind === "main" ? MAIN_CONVERSATION : chat.id;
		if (id !== current().focusId) openChat(id);
		if (tab() !== "agent") showTab("agent");
	}
	// A page the URL no longer names closes (its dialog's `open` is the route's); see closePage.
	if (!isPage(name)) pagePushed = false;
	if (isView(name) && tab() !== name) showTab(name);
	// Settings and an agent's page: in the chat's place, the section or the agent as the URL names it (their components read it).
	if (chat.kind === "settings" && tab() !== "settings") showTab("settings");
	if (chat.kind === "agent-page" && tab() !== "agent-page") showTab("agent-page");
	// An added project's page (#p/<id>): one gone, or never known, shows the main chat (projects region: leaveProject).
	if (chat.kind === "project") showProject(chat.id);
	shownName = readRoute().name;
	if (!isPage(shownName)) underPage = location.hash;
	if (event?.type === "hashchange") leavingPage = false;
}

/**
 * A dialog closed because its `open` went false (Dialog.tsx), and gave focus back to `to`. When the browser's Back closed
 * a page that way, the fragment it lands on may take the focus after: applyRoute gives it back.
 */
export function focusGivenBack(to: Element | null): void {
	if (leavingPage && to instanceof HTMLElement && to !== document.body) focusBeforeBack = to;
}

/**
 * A page's dialog closed (Escape, its ×, the backdrop): the URL leaves it. Pushed, Back; opened from the URL, replaced
 * with the route under it (Settings' section, an agent's page, a chat), or the view's own on a load straight onto it.
 * Call from the dialog's close event; a close because the route moved on does nothing here.
 */
export function closePage(key: Page): void {
	if (readRoute().name !== key) return;
	if (pagePushed) {
		const opener = document.activeElement;
		focusBeforeBack = opener instanceof HTMLElement && opener !== document.body ? opener : undefined;
		history.back();
	} else replaceUrl(underPage !== undefined ? here() + underPage : tabHash(app.getState().ui.tab));
	pagePushed = false;
}

/** Follow the URL from now on: hashchange, and Back and Forward between chats (pushState entries fire no hashchange). */
export function installRouter(): void {
	addEventListener("hashchange", applyRoute);
	addEventListener("popstate", applyRoute);
	addEventListener("beforeunload", beforeUnload);
}
