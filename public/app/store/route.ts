/*
 * The URL is the route's only home (never copied into the store). #files, #today, #artifacts, #memory and #usage name a
 * view in the chat's place, #p/<id> a project's page, #settings and #diff?repo=…&path=… a page over them, #c/<id> and
 * #s/<id> a chat, #temp the temporary chat. A page opened here is pushed, so Back closes it; one the URL opened (a
 * reload) is replaced on closing, as there is nothing of this app to go back to.
 *
 * Change the URL only through this file (`goTo`, `setHash`, `replaceUrl`, `pushUrl`, `showTab`): history.replaceState
 * fires no event, so these tell `useRoute` themselves.
 *
 * The iPhone's home-screen app keeps no entries of its own (`keepsNoHistory`): what pushes elsewhere replaces there.
 */
import { useMemo, useSyncExternalStore } from "react";
import { focusHash, MAIN_CONVERSATION, parseRoute, projectHash, setupTarget } from "../state.js";
import { app, patch } from "./app.ts";
import { openChat } from "./chat.ts";
import { current } from "./conversation.ts";
import type { Tab } from "./types.ts";

/** The views a sidebar row picks (the chat's is "agent"), and the pages over them. */
export const VIEWS = ["agent", "files", "today", "artifacts", "memory", "usage"] as const;
export const PAGES = ["settings", "diff"] as const;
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
	| { kind: "view"; name: string }
	| { kind: "page"; name: string; params: URLSearchParams }
	| { kind: "unknown"; name: string };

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

/** The route as the URL has it now, re-rendering when it changes. */
export function useRoute(): Route {
	const hash = useSyncExternalStore(subscribe, () => location.hash);
	return useMemo(() => ({ hash, ...readRoute(hash), chat: parseRoute(hash, KNOWN) as ChatRoute }), [hash]);
}

/** Whether the URL names page `key`: an always-mounted page's dialog re-renders when that changes, not on every hash. */
export function usePageOpen(key: Page): boolean {
	return useSyncExternalStore(subscribe, () => readRoute().name === key);
}

/**
 * Whether this is the iPhone's home-screen app (navigator.standalone is Safari's own): there an edge swipe goes Back
 * through the page's entries, as in a Safari tab, and no page can stop it, but an app has its own Back in its bar and no
 * address bar to go Back with. So it keeps no entries: with nothing to go Back to the swipe does nothing, and the edge
 * is the drawer's. Android's Back is the system's own button and gesture, which an app without entries would close, so
 * an Android home-screen app keeps them, as a browser tab does.
 */
export const keepsNoHistory = (): boolean => (navigator as { standalone?: boolean }).standalone === true;

/** history.replaceState, told to useRoute. */
export function replaceUrl(url: string): void {
	history.replaceState(null, "", url);
	told();
}

/** history.pushState, told to useRoute (replaced where the app keeps no entries). */
export function pushUrl(url: string): void {
	if (keepsNoHistory()) return replaceUrl(url);
	history.pushState(null, "", url);
	told();
}

/** location.hash = hash, a new entry (hashchange tells the router); replaced, with the same hashchange, where the app keeps none. */
export function setHash(hash: string): void {
	if (keepsNoHistory()) location.replace(hash);
	else location.hash = hash;
}

/** This page's address without its hash: the main chat's. */
export const here = (): string => location.pathname + location.search;

/** The Navigation API (Chrome; Safari 26.2 on), where there is one: the entries Back walks. */
type NavigationEntries = { currentEntry: { index: number } | null; entries(): { url: string | null; sameDocument: boolean }[] };
const navigation = (): NavigationEntries | undefined => (globalThis as { navigation?: NavigationEntries }).navigation;

/**
 * The bar's Back on a thread: to the main chat. By the browser's Back when the entry behind is the main chat's, so the
 * thread isn't left behind it (the browser's edge swipe would go Back to it); else the thread's entry is
 * replaced (a reload on #c/<id> has nothing of this app behind it).
 */
export function backToMain(): void {
	const nav = navigation();
	const index = nav?.currentEntry?.index ?? 0;
	// Only an entry of this document: Back to an earlier one (the tab restored, the app relaunched) would reload the app.
	const entry = index > 0 ? nav?.entries()[index - 1] : undefined;
	const url = entry?.sameDocument && entry.url ? new URL(entry.url) : undefined;
	if (url && url.origin === location.origin && url.pathname + url.search === here() && (parseRoute(url.hash, KNOWN) as ChatRoute).kind === "main") return history.back();
	replaceUrl(here());
	applyRoute();
}

/** Open a page or view through the URL, pushed (Back returns). */
export function goTo(hash: string): void {
	pagePushed = !keepsNoHistory();
	const opener = document.activeElement;
	if (location.hash === hash) applyRoute();
	else setHash(hash);
	// Moving to a fragment takes focus off the control that asked (the browser blurs it on the spot), so the page's
	// dialog, shown after, would have nothing to give focus back to on closing: it is put back, as app.js's dialog found it.
	if (opener instanceof HTMLElement && opener !== document.body && document.activeElement !== opener && opener.isConnected) opener.focus({ preventScroll: true });
}

/**
 * Put view `name` in the chat's place (app.js showTab, the state and the URL; what each view does on showing is its
 * own effect on `ui.tab`). The URL names it, replaced so Back doesn't walk through views; on the chat, the chat shown;
 * on a project's page, its #p/<id>. A page over it (#settings, #diff) keeps the URL until it closes.
 */
export function showTab(name: Tab): void {
	const { ui } = app.getState();
	// Off a project's page, its row is no longer marked; its trash goes with it (projects region, on projectShown).
	const projectShown = name === "project" ? ui.projectShown : undefined;
	patch("ui", { tab: name, projectShown, viewAsked: ui.viewAsked + 1 });
	if (!isPage(readRoute().name)) replaceUrl(name === "agent" ? here() + focusHash(current()) : name === "project" ? projectHash(projectShown) : `#${name}`);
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

/**
 * Open Settings on `page` next (or now, if it is open): a sign-in's return, a setup link. `integration` names the
 * integration whose page it is.
 */
export function settingsAt(page: string, integration?: string): void {
	patch("ui", { settingsStart: page, ...(integration !== undefined && { integrationShown: integration }), settingsJump: app.getState().ui.settingsJump + 1 });
}

/** Shows what the URL names (app.js route). `event`: the hashchange or popstate that called it. */
export function applyRoute(event?: Event): void {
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
	// A setup chip's link (#settings/connectors/<id>, or the older #settings/integrations/<id>): Settings, on that
	// integration's page. A tap on the chip pushed the entry, which closing goes back from; a page opened at the link has
	// nothing to go back to in the app.
	const setup = setupTarget(location.hash);
	if (setup !== undefined) {
		replaceUrl("#settings");
		pagePushed = event?.type === "hashchange";
		settingsAt("integration", setup);
	}
	const { name } = readRoute();
	// The main chat (no hash, #agent) or a thread (#c/<id>): watch it, on the chat view. A view or a page keeps the chat.
	// With the thread UI off, a thread's link shows the main chat once its `opened` says it is a thread (openedFallsBack).
	let chat = parseRoute(location.hash, KNOWN) as ChatRoute;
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
	// An added project's page (#p/<id>): one gone, or never known, shows the main chat (projects region: leaveProject).
	if (chat.kind === "project") showProject(chat.id);
	shownName = readRoute().name;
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
 * with the view under it. Call from the dialog's close event; a close because the route moved on does nothing here.
 */
export function closePage(key: Page): void {
	if (readRoute().name !== key) return;
	if (pagePushed) {
		const opener = document.activeElement;
		focusBeforeBack = opener instanceof HTMLElement && opener !== document.body ? opener : undefined;
		history.back();
	} else {
		const { tab, projectShown } = app.getState().ui;
		replaceUrl(tab === "project" && projectShown ? projectHash(projectShown) : tab && tab !== "agent" ? `#${tab}` : here() + focusHash(current()));
	}
	pagePushed = false;
}

/** Follow the URL from now on: hashchange, and Back and Forward between chats (pushState entries fire no hashchange). */
export function installRouter(): void {
	addEventListener("hashchange", applyRoute);
	addEventListener("popstate", applyRoute);
}
