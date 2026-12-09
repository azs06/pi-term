/*
 * This device's choices in localStorage, one key each with today's names and formats (not Zustand's persist, which
 * would put them all under one JSON key and lose every existing setting): pi-term.theme, .sidebar, .agents,
 * .flag.threads and .seen. pi-term.token is store/token.ts's; pi-term.pending-end.* is state.js's (store/chat.ts);
 * pi-term.draft.* and pi-term.outbox.* are store/unsent.ts's.
 * Read once into `prefs` and `chats.marks` before the first render; written back as they change.
 */
import { THREADS_FLAG_KEY, threadsFlag } from "../state.js";
import { MEDIA, mediaQuery } from "../lib/media.ts";
import { readKey, safeStorage, writeKey } from "../lib/storage.ts";
import { app, patch, type Theme } from "./app.ts";
import type { Mark } from "./types.ts";

const THEME_KEY = "pi-term.theme";
const SIDEBAR_KEY = "pi-term.sidebar";
const AGENTS_OPEN_KEY = "pi-term.agents";
const PROJECTS_OPEN_KEY = "pi-term.projects";
const FOLDED_PROJECTS_KEY = "pi-term.projects-folded";
const CHANGES_OPEN_KEY = "pi-term.changes";
const SEEN_KEY = "pi-term.seen";
/**
 * Keys this app no longer reads, removed from a device the first time it opens: pi-term.style held the style picked in
 * Settings (PiTerm, Navy, Graphite, Stark, Warm, Soft) before PiTerm had one look. Whatever it says is ignored.
 */
export const RETIRED_KEYS: readonly string[] = ["pi-term.style"];

export const THEMES: readonly Theme[] = ["system", "light", "dark"];
/** The page's colour in dark and light (style.css :root --bg), for the browser's own bar; index.html says the same. */
export const PAGE_COLORS = { dark: "#121315", light: "#ffffff" } as const;
/**
 * A theme-color meta's colour: the page's (a phone's top bar is the page's header too, so the browser's bar above it
 * matches); the theme chosen, else the system's.
 */
export function themeColor(theme: Theme, media: string): string {
	const scheme = theme === "system" ? (media.includes("dark") ? "dark" : "light") : theme;
	return PAGE_COLORS[scheme];
}

/** The theme a device stored: light or dark, else System. */
export function storedTheme(stored: string | undefined): Theme {
	return THEMES.includes(stored as Theme) ? (stored as Theme) : "system";
}

/** Removes the retired keys, by default through writeKey (which survives storage that throws). */
export function dropRetiredKeys(remove: (key: string) => void = (key) => writeKey(key, undefined)): void {
	for (const key of RETIRED_KEYS) remove(key);
}

function applyTheme(theme: Theme): void {
	if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
	else delete document.documentElement.dataset.theme;
	for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = themeColor(theme, meta.media);
}

/** Choose the theme's mode (Settings). */
export function setTheme(theme: Theme): void {
	patch("prefs", { theme });
}

/** The rendered colour scheme: the explicit choice, else the OS preference. */
export function effectiveTheme(theme: Theme, systemDark: boolean): "light" | "dark" {
	return theme === "system" ? (systemDark ? "dark" : "light") : theme;
}

/** The opposite of the rendered colour scheme, for one-step light/dark toggling. */
export function toggledTheme(theme: Theme, systemDark: boolean): "light" | "dark" {
	return effectiveTheme(theme, systemDark) === "dark" ? "light" : "dark";
}

/** Toggle between dark and light mode based on the currently rendered appearance. */
export function toggleTheme(): "light" | "dark" {
	const next = toggledTheme(app.getState().prefs.theme, mediaQuery(MEDIA.dark).matches);
	setTheme(next);
	return next;
}

/**
 * Open or close the sidebar. Only a docked panel's state is remembered: a phone always starts on the chat. What an open
 * drawer does to the page (inert, focus) is the sidebar's and App's to draw.
 */
export function setSidebar(open: boolean, { remember = true } = {}): void {
	patch("prefs", { sidebarOpen: open });
	if (remember && mediaQuery(MEDIA.wide).matches) writeKey(SIDEBAR_KEY, open ? "open" : "closed");
}

/** Close the sidebar if it is a phone's drawer; a docked one stays (picking a view, opening a chat or a sheet). */
export function closeDrawer(): void {
	if (!mediaQuery(MEDIA.wide).matches && app.getState().prefs.sidebarOpen) setSidebar(false);
}

/** The sidebar's remembered state, for a screen widening into a docked one. */
export function sidebarPref(): string | undefined {
	return readKey(SIDEBAR_KEY);
}

export function setAgentsOpen(open: boolean): void {
	patch("prefs", { agentsOpen: open });
}

/** Fold or unfold the sidebar's Projects, kept on this device as Agents' fold is. */
export function setProjectsOpen(open: boolean): void {
	patch("prefs", { projectsOpen: open });
}

/** Fold or unfold one project's sessions under its row, kept on this device. */
export function setProjectFolded(id: string, folded: boolean): void {
	const was = app.getState().prefs.foldedProjects;
	if (was.includes(id) === folded) return;
	patch("prefs", { foldedProjects: folded ? [...was, id] : was.filter((each) => each !== id) });
}

/** The folded projects' ids as stored: a JSON list of strings, anything else none. */
function readFolded(): string[] {
	try {
		const kept = JSON.parse(readKey(FOLDED_PROJECTS_KEY) ?? "[]");
		return Array.isArray(kept) ? kept.filter((each) => typeof each === "string") : [];
	} catch {
		return [];
	}
}

function readMarks(): Record<string, Mark> {
	try {
		const kept = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "null");
		return kept && typeof kept === "object" ? kept : {};
	} catch {
		return {};
	}
}

/** Read the prefs into the store and keep them written back (main.tsx, once, before the first render). */
export function installPrefs(): void {
	app.setState({
		prefs: {
			theme: storedTheme(readKey(THEME_KEY)),
			// The page's pre-paint script opened it already, by the same rule (index.html).
			sidebarOpen: mediaQuery(MEDIA.wide).matches && readKey(SIDEBAR_KEY) !== "closed",
			agentsOpen: readKey(AGENTS_OPEN_KEY) !== "closed",
			projectsOpen: readKey(PROJECTS_OPEN_KEY) !== "closed",
			foldedProjects: readFolded(),
			threadsOn: threadsFlag(safeStorage()),
			changesOpen: readKey(CHANGES_OPEN_KEY) === "open",
		},
		chats: { ...app.getState().chats, marks: readMarks() },
	});
	dropRetiredKeys();
	applyTheme(app.getState().prefs.theme);

	app.subscribe(
		(s) => s.prefs.theme,
		(theme) => {
			writeKey(THEME_KEY, theme === "system" ? undefined : theme);
			applyTheme(theme);
		},
	);
	app.subscribe(
		(s) => s.prefs.agentsOpen,
		(open) => writeKey(AGENTS_OPEN_KEY, open ? undefined : "closed"),
	);
	app.subscribe(
		(s) => s.prefs.projectsOpen,
		(open) => writeKey(PROJECTS_OPEN_KEY, open ? undefined : "closed"),
	);
	app.subscribe(
		(s) => s.prefs.foldedProjects,
		(ids) => writeKey(FOLDED_PROJECTS_KEY, ids.length === 0 ? undefined : JSON.stringify(ids)),
	);
	app.subscribe(
		(s) => s.prefs.changesOpen,
		(open) => writeKey(CHANGES_OPEN_KEY, open ? "open" : undefined),
	);
	app.subscribe(
		(s) => s.prefs.threadsOn,
		(on) => writeKey(THREADS_FLAG_KEY, on ? "on" : undefined),
	);
	let saved = JSON.stringify(app.getState().chats.marks);
	app.subscribe(
		(s) => s.chats.marks,
		(marks) => {
			const json = JSON.stringify(marks);
			if (json === saved) return;
			saved = json;
			writeKey(SEEN_KEY, json);
		},
	);
}
