/*
 * This device's choices in localStorage, one key each with today's names and formats (not Zustand's persist, which
 * would put them all under one JSON key and lose every existing setting): pi-term.theme, .style, .sidebar, .agents,
 * .flag.threads and .seen. pi-term.token is store/token.ts's; pi-term.pending-end.* is state.js's (store/chat.ts).
 * Read once into `prefs` and `chats.marks` before the first render; written back as they change.
 */
import { THREADS_FLAG_KEY, threadsFlag } from "../state.js";
import { MEDIA, mediaQuery } from "../lib/media.ts";
import { readKey, safeStorage, writeKey } from "../lib/storage.ts";
import { app, patch, type Style, type Theme } from "./app.ts";
import type { Mark } from "./types.ts";

const THEME_KEY = "pi-term.theme";
const STYLE_KEY = "pi-term.style";
const SIDEBAR_KEY = "pi-term.sidebar";
const AGENTS_OPEN_KEY = "pi-term.agents";
const CHANGES_OPEN_KEY = "pi-term.changes";
const SEEN_KEY = "pi-term.seen";

export const THEMES: readonly Theme[] = ["system", "light", "dark"];
/** Each style's page colour in dark and light (style.css), for the browser's own bar. */
export const STYLE_COLORS: Record<Style, { dark: string; light: string }> = {
	"pi-term": { dark: "#0b1424", light: "#edf1f6" },
	chatgpt: { dark: "#212121", light: "#ffffff" },
	vercel: { dark: "#000000", light: "#ffffff" },
	claude: { dark: "#262624", light: "#faf9f5" },
	macos: { dark: "#1e1e1e", light: "#f5f5f7" },
};
/** Fonts a style needs beyond the page's own (the others use the system's). */
export const STYLE_FONTS: Partial<Record<Style, string>> = { vercel: "https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&display=swap" };

const isStyle = (style: string | undefined): style is Style => style !== undefined && style in STYLE_COLORS;

/** Ask for a style's font (Settings shows every card in its own, so it asks for Geist on opening). */
export function loadStyleFont(style: Style): void {
	const href = STYLE_FONTS[style];
	if (href && !document.querySelector(`link[href="${href}"]`)) document.head.append(Object.assign(document.createElement("link"), { rel: "stylesheet", href }));
}

function applyTheme(theme: Theme, style: Style): void {
	if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
	else delete document.documentElement.dataset.theme;
	const colors = STYLE_COLORS[style];
	for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = theme === "system" ? (meta.media.includes("dark") ? colors.dark : colors.light) : colors[theme];
}

function applyStyle(style: Style): void {
	if (style === "pi-term") delete document.documentElement.dataset.palette;
	else document.documentElement.dataset.palette = style;
	loadStyleFont(style);
}

/** Choose the theme's mode (Settings). */
export function setTheme(theme: Theme): void {
	patch("prefs", { theme });
}

/** Choose the style (Settings). */
export function setStyle(style: Style): void {
	patch("prefs", { style });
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
	const theme = readKey(THEME_KEY);
	const style = readKey(STYLE_KEY);
	app.setState({
		prefs: {
			theme: THEMES.includes(theme as Theme) ? (theme as Theme) : "system",
			style: isStyle(style) ? style : "pi-term",
			// The page's pre-paint script opened it already, by the same rule (index.html).
			sidebarOpen: mediaQuery(MEDIA.wide).matches && readKey(SIDEBAR_KEY) !== "closed",
			agentsOpen: readKey(AGENTS_OPEN_KEY) !== "closed",
			threadsOn: threadsFlag(safeStorage()),
			changesOpen: readKey(CHANGES_OPEN_KEY) === "open",
		},
		chats: { ...app.getState().chats, marks: readMarks() },
	});
	const { prefs } = app.getState();
	applyStyle(prefs.style);
	applyTheme(prefs.theme, prefs.style);

	app.subscribe(
		(s) => s.prefs.theme,
		(theme) => {
			writeKey(THEME_KEY, theme === "system" ? undefined : theme);
			applyTheme(theme, app.getState().prefs.style);
		},
	);
	app.subscribe(
		(s) => s.prefs.style,
		(style) => {
			writeKey(STYLE_KEY, style === "pi-term" ? undefined : style);
			applyStyle(style);
			applyTheme(app.getState().prefs.theme, style);
		},
	);
	app.subscribe(
		(s) => s.prefs.agentsOpen,
		(open) => writeKey(AGENTS_OPEN_KEY, open ? undefined : "closed"),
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
