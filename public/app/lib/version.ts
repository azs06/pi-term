/*
 * Tells a tab left open that a newer build is deployed. The page fetches index.html again (always from the network,
 * naming the build's files by content hash) and compares its entry script and stylesheet with the ones this page
 * loaded; ui/common/UpdateNotice.tsx offers a reload. Asked when the socket opens again (a deploy restarts the agent,
 * which closes it) and when the page comes back on screen. A build that changed only the server names the same files.
 */
import { app, patch } from "../store/app.ts";

/** scripts/build.ts names these by content hash */
const BUILT = /\/app\/(?:main|style)-[A-Z0-9]{8}\.(?:js|css)/g;

/** "" for a dev page, which names no built files. */
export function buildOf(html: string): string {
	return [...new Set(html.match(BUILT) ?? [])].sort().join(" ");
}

/** Not when either names no built file: a dev page, a sign-in page answered in index.html's place, or an answer cut short. */
export function isNewBuild(loaded: string, latest: string): boolean {
	return loaded !== "" && latest !== "" && loaded !== latest;
}

/** The least time between two looks. */
const CHECK_EVERY_MS = 3 * 60_000;
let lastCheck = 0;
let checking = false;

const loadedBuild = (): string => buildOf([...document.querySelectorAll('script[src^="/app/"], link[rel="stylesheet"][href^="/app/"]')].map((el) => el.getAttribute("src") ?? el.getAttribute("href") ?? "").join(" "));

/**
 * `force` looks even if one was looked for just now (the socket having opened again). A build the user dismissed is not
 * offered again, a later one is. A failed look (offline, the Access session expired) says nothing.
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

export function dismissUpdate(): void {
	const { update } = app.getState().ui;
	if (update !== undefined) patch("ui", { update: undefined, updateDismissed: update });
}

export function installUpdateCheck(): void {
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "visible") void checkForUpdate();
	});
}
