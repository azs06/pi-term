/*
 * A new build of the app, told to a page still running an older one: a tab left open keeps the code it loaded, so
 * what a deploy added isn't there until it is reloaded, and nothing said so. The page asks for itself again (index.html,
 * which always comes from the network and names the build's files by their content's hash) and compares the entry
 * script and the stylesheet it names with the ones this page loaded. A different one is a newer build: ui/common/
 * UpdateNotice.tsx offers a reload. Asked when the socket opens again (a deploy restarts the agent, which closes it)
 * and when the page comes back on screen, a few minutes apart at most. A build that changed only the server names the
 * same files, and says nothing.
 */
import { app, patch } from "../store/app.ts";

/** The build's own files in a page: its entry script and its stylesheet (scripts/build.ts names them by hash). */
const BUILT = /\/app\/(?:main|style)-[A-Z0-9]{8}\.(?:js|css)/g;

/** The entry script and stylesheet a page's HTML names, sorted and joined: a build's name. "" when it names none (a dev page). */
export function buildOf(html: string): string {
	return [...new Set(html.match(BUILT) ?? [])].sort().join(" ");
}

/**
 * Whether `latest` (the build index.html names now) is another than `loaded` (this page's). Not when either names no
 * built file: a dev page, a sign-in page answered in index.html's place, or an answer cut short.
 */
export function isNewBuild(loaded: string, latest: string): boolean {
	return loaded !== "" && latest !== "" && loaded !== latest;
}

/** The least time between two looks. */
const CHECK_EVERY_MS = 3 * 60_000;
let lastCheck = 0;
let checking = false;

/** This page's build: the files its own document names. */
const loadedBuild = (): string => buildOf([...document.querySelectorAll('script[src^="/app/"], link[rel="stylesheet"][href^="/app/"]')].map((el) => el.getAttribute("src") ?? el.getAttribute("href") ?? "").join(" "));

/**
 * Look for a newer build, unless one was looked for just now (`force`: look anyway, the socket having opened again).
 * Finding one sets `ui.update` to its name; one the user dismissed is not offered again, a later one is. Never throws,
 * and a failed look (offline, the Access session expired) says nothing.
 */
export async function checkForUpdate(force = false): Promise<void> {
	if (checking || (!force && Date.now() - lastCheck < CHECK_EVERY_MS)) return;
	const loaded = loadedBuild();
	if (loaded === "") return;
	checking = true;
	lastCheck = Date.now();
	try {
		const response = await fetch("/", { cache: "no-store", redirect: "manual", headers: { accept: "text/html" } });
		if (!response.ok) return;
		const latest = buildOf(await response.text());
		if (!isNewBuild(loaded, latest)) return;
		const { update, updateDismissed } = app.getState().ui;
		if (update !== latest && updateDismissed !== latest) patch("ui", { update: latest });
	} catch {
		// Offline: the next look finds it.
	} finally {
		checking = false;
	}
}

/** Not now: this build isn't offered again (a later one is). */
export function dismissUpdate(): void {
	const { update } = app.getState().ui;
	if (update !== undefined) patch("ui", { update: undefined, updateDismissed: update });
}

/** Look when the page comes back on screen (main.tsx, once). */
export function installUpdateCheck(): void {
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "visible") void checkForUpdate();
	});
}
