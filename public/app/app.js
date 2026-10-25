import DOMPurify from "dompurify";
import { Marked, marked } from "marked";
import { renderUsage } from "./usage.js";
import { EVENTS_SHOWN, pinned as pinnedTickers, view as tickerView } from "./ticker.js";
import {  acceptOpened, shownUnread, addReaction, adoptPendingDraft, AGENT_COLORS, askBody, agentTextFolds, agentBriefHead, agentComposerHint, agentNotesConflict, agentNotesPayload, askState, agentChanges, agentErrorField, agentErrorText, agentFormFields, agentGrantRows, agentGrantsNote, agentGrantsPath, agentShellNote, agentToolToggle, approvalView, agentPreview, agentPayload, agentRows, agentStatusLine, agentTodayLine, ago, answerPath, avatarText, chatHash, chatNavigation, draftOnOpened, dropReaction, dropSavedNote, emptyState, extensionLabel, focusHash, forgetEnd, groupChats, heldToDraft, inFocus, inSightOf, isFreshChat, keepAnswer, keepFailedText, keepReady, lastMessage, macRunner, MAIN_CONVERSATION, markUnread, meter, modelName, modelOptions, money, nextAgentColor, openedFallsBack, parseRoute, pathNote, PENDING_END_PREFIX, pickerChoices, pickerSignature, previewText, queueEnd, REACTIONS, reduce, relativeTime, resendOnOpen, resetConversation, seenToSend, settleEnd, sizeLabel, storedEnds, storeEnd, tempHasMessages, tempLeave, THREADS_FLAG_KEY, threadsFlag, tokens, toolSummary, transcript, unreadOf, urlFocus, agentEditRows, agentProposalRows, agentRunsLine, cardWait, DAY_LETTERS, cloudWakeAnswerError, cloudWakeView, forgetSentOnReset, sessionCard, sessionHash, learnPluginLabels, approvalLead, agentAskView, askNotSent, askNotSentBody, reportPieces } from "./state.js";

const TOKEN_KEY = "pi-term.token";
const $ = (id) => document.getElementById(id);
const els = {
	log: $("log"),
	empty: $("empty"),
	scroller: $("scroller"),
	notices: $("notices"),
	toast: $("toast"),
	connection: $("connection"),
	connectionLabel: $("connection-label"),
	devices: $("devices"),
	model: $("model"),
	modelWrap: $("model-wrap"),
	composer: $("composer"),
	input: $("input"),
	send: $("send"),
	add: $("add"),
	addMenu: $("add-menu"),
	camera: $("add-camera"),
	note: $("note"),
	tray: $("tray"),
	queue: $("queue"),
	voice: $("voice"),
	voiceLabel: $("voice-label"),
	stop: $("stop"),
	working: $("working"),
	meter: $("meter"),
	meterSummary: $("meter-summary"),
	meterModels: $("meter-models"),
	tokenDialog: $("token-dialog"),
	tokenForm: $("token-form"),
	tokenInput: $("token-input"),
	tokenError: $("token-error"),
	notify: $("notify"),
	notifyNote: $("notify-note"),
	alerts: $("setting-alerts"),
	approvals: $("approvals"),
	tickers: $("tickers"),
	composerHint: $("composer-hint"),
};

let state = emptyState();
let socket;
let connected = false;
let backoff = 500;
/** Sends not yet acknowledged; replayed on reconnect with the same requestId, which the agent deduplicates. */
const outbox = new Map();

function readToken() {
	try {
		return localStorage.getItem(TOKEN_KEY) ?? undefined;
	} catch {
		return undefined;
	}
}

function writeToken(token) {
	try {
		if (token) localStorage.setItem(TOKEN_KEY, token);
		else localStorage.removeItem(TOKEN_KEY);
	} catch {
		// Private mode: the token lasts for this page only.
	}
	memoryToken = token;
}

let memoryToken = readToken();

/* ---------- Sidebar: the views and pages, the machines and the repos, docked on a wide screen and a drawer on a phone ---------- */

const SIDEBAR_KEY = "pi-term.sidebar";
const sidebar = { el: $("sidebar"), toggle: $("sidebar-toggle"), close: $("sidebar-close"), backdrop: $("sidebar-backdrop") };
const wide = matchMedia("(min-width: 960px)");

function readSidebarPref() {
	try {
		return localStorage.getItem(SIDEBAR_KEY) ?? undefined;
	} catch {
		return undefined;
	}
}

function setSidebar(open, { remember = true } = {}) {
	document.body.dataset.sidebar = open ? "open" : "closed";
	sidebar.toggle.setAttribute("aria-expanded", String(open));
	// A drawer covers the chat, so the backdrop takes the taps that would land on it; a docked panel sits beside it.
	const drawer = open && !wide.matches;
	sidebar.backdrop.classList.toggle("shown", drawer);
	// An open drawer is modal: what it covers takes neither focus nor a screen reader's cursor. The notices stay live,
	// so news is still announced.
	for (const el of document.querySelectorAll("body > .bar, body > .panels, #tickers, #approvals, #composer")) el.inert = drawer;
	// Focus inside a sidebar about to go inert would fall to the page's top: it goes back to the toggle instead (once
	// the header is live again, above).
	if (!open && sidebar.el.contains(document.activeElement)) sidebar.toggle.focus();
	sidebar.el.inert = !open;
	// Only a docked panel's state is remembered: a phone always starts on the chat.
	if (remember && wide.matches) {
		try {
			localStorage.setItem(SIDEBAR_KEY, open ? "open" : "closed");
		} catch {
			// Private mode: it opens as before next time.
		}
	}
	if (drawer) sidebar.close.focus();
}

function closeDrawer() {
	if (!wide.matches && document.body.dataset.sidebar === "open") setSidebar(false);
}

sidebar.toggle.addEventListener("click", () => {
	const open = document.body.dataset.sidebar !== "open";
	setSidebar(open);
	// Background runs come and go between the agent's turns: opening the sidebar lists them afresh.
	if (open) refreshGitSoon();
});
sidebar.close.addEventListener("click", () => setSidebar(false));
sidebar.backdrop.addEventListener("click", closeDrawer);
document.addEventListener("keydown", (event) => event.key === "Escape" && !document.querySelector("dialog[open]") && closeDrawer());
wide.addEventListener("change", () => setSidebar(wide.matches && readSidebarPref() !== "closed", { remember: false }));

/*
 * Slide the drawer on a phone: a swipe right from the left edge pulls it open, a swipe left on it (or on the chat
 * behind it) pushes it shut. It follows the finger, then settles open or shut by how far and how fast it went.
 */
const EDGE_PX = 24;
/** A flick is judged by the finger's last moments, and a finger that stopped before it let go isn't flicking. */
const FLICK_MS = 100;
let swipe;

/** The tallest the viewport has been at each width (an orientation), learned as it resizes. */
const tallest = new Map();
function viewportHeight() {
	const height = window.visualViewport?.height ?? window.innerHeight;
	tallest.set(window.innerWidth, Math.max(tallest.get(window.innerWidth) ?? 0, height));
	return height;
}
window.visualViewport?.addEventListener("resize", viewportHeight);
viewportHeight();

/**
 * Whether the on-screen keyboard is up. Focus alone doesn't say: a select keeps focus once its picker closes (and never
 * raises a keyboard), Back on Android drops the keyboard but not the focus, and iOS keeps the composer focused after a
 * tap on the chat. The keyboard shrinks the viewport (the visual one on iOS; the page on Android, which this page asks
 * for with interactive-widget=resizes-content), so it is up when a text field has focus and the viewport is well short
 * of the tallest it has been at this width. Safari's toolbars change it by less than 120px.
 */
function keyboardUp() {
	const el = document.activeElement;
	const text = !!el && el.matches("input:not([type=checkbox],[type=radio],[type=button],[type=submit],[type=range],[type=file]), textarea, [contenteditable]:not([contenteditable=false])");
	return text && tallest.get(window.innerWidth) - viewportHeight() > 120;
}
// The move and end listeners exist only during a swipe: a page-wide touchmove listener that may cancel would make every
// scroll of the chat wait for this code first.
function swipeStart(event) {
	if (swipe || wide.matches || event.touches.length !== 1 || document.querySelector("dialog[open]")) return;
	const touch = event.touches[0];
	const open = document.body.dataset.sidebar === "open";
	if (open ? !event.target.closest("#sidebar, #sidebar-backdrop") : touch.clientX > EDGE_PX) return;
	// With the keyboard up an edge swipe stays with the page: it can't pull the drawer open.
	if (!open && keyboardUp()) return;
	swipe = { open, x: touch.clientX, y: touch.clientY, dx: 0, dragging: false, last: { x: touch.clientX, t: event.timeStamp }, velocity: 0 };
	document.addEventListener("touchmove", swipeMove, { passive: false });
	document.addEventListener("touchend", swipeEnd);
	document.addEventListener("touchcancel", swipeEnd);
}

function swipeStop() {
	swipe = undefined;
	document.removeEventListener("touchmove", swipeMove);
	document.removeEventListener("touchend", swipeEnd);
	document.removeEventListener("touchcancel", swipeEnd);
}

function swipeMove(event) {
	if (!swipe) return;
	const touch = event.touches[0];
	const dx = touch.clientX - swipe.x;
	const dy = touch.clientY - swipe.y;
	if (!swipe.dragging) {
		if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
		// A scroll, or a swipe the wrong way for the drawer's state: not ours.
		if (Math.abs(dy) > Math.abs(dx) || (swipe.open ? dx > 0 : dx < 0)) {
			swipeStop();
			return;
		}
		swipe.dragging = true;
		swipe.travel = sidebar.el.offsetWidth; // shut, it sits one width off screen (translateX(-100%))
		sidebar.el.style.transition = "none";
		sidebar.el.style.visibility = "visible";
		sidebar.backdrop.style.transition = "none";
		sidebar.backdrop.style.visibility = "visible";
	}
	if (event.cancelable) event.preventDefault();
	const elapsed = event.timeStamp - swipe.last.t;
	if (elapsed > 0) {
		swipe.velocity = (touch.clientX - swipe.last.x) / elapsed;
		swipe.last = { x: touch.clientX, t: event.timeStamp };
	}
	swipe.dx = dx;
	swipe.progress = Math.min(1, Math.max(0, (swipe.open ? 1 : 0) + dx / swipe.travel));
	sidebar.el.style.transform = `translateX(${(swipe.progress - 1) * swipe.travel}px)`;
	sidebar.backdrop.style.opacity = String(swipe.progress);
}

function swipeEnd(event) {
	const drag = swipe;
	swipeStop();
	if (!drag?.dragging) return;
	const velocity = event.timeStamp - drag.last.t > FLICK_MS ? 0 : drag.velocity;
	// A flick decides it; a slow drag goes by which side of halfway it let go on. Both slide on from where the finger left
	// them (the stylesheet's transitions take over from the inline position).
	const open = event.type === "touchcancel" ? drag.open : Math.abs(velocity) > 0.4 ? velocity > 0 : drag.progress > 0.5;
	for (const el of [sidebar.el, sidebar.backdrop]) el.removeAttribute("style");
	setSidebar(open);
	if (open) refreshGitSoon();
}

document.addEventListener("touchstart", swipeStart, { passive: true });

/* ---------- Views: the chat, or the agent's folders, its day, what it made or what it remembers in its place, picked in the sidebar ---------- */

/** Each view's row in the sidebar's list, marked while it is on screen. */
const views = { agent: $("nav-agent"), files: $("nav-files"), today: $("nav-today"), artifacts: $("nav-artifacts"), memory: $("nav-memory"), usage: $("nav-usage") };
const VIEW_TITLES = { files: "Files", today: "Today", artifacts: "Artifacts", memory: "Memory", usage: "Usage" };
const viewTitle = $("view-title");
const viewBack = $("view-back");

/** Whether the chat was pinned to its newest message when another view took its place. */
let stuckBeforeFiles = true;

function showTab(name) {
	const onAgent = name === "agent";
	if (!onAgent && !els.scroller.hidden) stuckBeforeFiles = stickToBottom;
	for (const [key, row] of Object.entries(views)) {
		// The chat view is the main chat's row only while the main chat is shown; a thread's row is marked instead.
		if (key === name && (key !== "agent" || state.focusId === MAIN_CONVERSATION)) row.setAttribute("aria-current", "page");
		else row.removeAttribute("aria-current");
	}
	// The bar names the view in the model picker's place (style.css, keyed on body[data-tab]).
	viewTitle.textContent = VIEW_TITLES[name] ?? "";
	els.scroller.hidden = !onAgent;
	files.panel.hidden = name !== "files";
	today.panel.hidden = name !== "today";
	artifactsUi.panel.hidden = name !== "artifacts";
	memoryUi.panel.hidden = name !== "memory";
	usageUi.panel.hidden = name !== "usage";
	projectUi.panel.hidden = name !== "project";
	// Off a project's page, its row is no longer marked; its trash goes with it.
	if (name !== "project" && projectShown !== undefined) {
		projectShown = undefined;
		if (projectUi.trash.open) projectUi.trash.close();
		markProjectRows();
	}
	// Approvals stay in view on every view: they have deadlines.
	els.composer.hidden = !onAgent;
	if (!onAgent && els.addMenu.matches(":popover-open")) els.addMenu.hidePopover();
	// A hidden chat can't scroll, so replies that came in meanwhile are below the fold until it is pinned again (at the
	// end, after the composer is back, which shortens it).
	if (onAgent) stickToBottom = stuckBeforeFiles;
	document.body.dataset.tab = name;
	// The view in the URL, so a reload comes back to it; replaced, not pushed, so Back doesn't walk through views. On the
	// chat, the thread shown (#c/<id>) stays in it, or #temp for the temporary chat; on a project's page, its #p/<id>.
	if (!(readRoute().name in pages)) history.replaceState(null, "", onAgent ? location.pathname + location.search + focusHash(state) : name === "project" ? projectHash(projectShown) : `#${name}`);
	// Listed afresh each time: the agent may have written files or set reminders since, and the open folders reopen
	// as they were.
	if (name === "files") void loadTree();
	if (name === "today") void refreshToday();
	if (name === "artifacts") void loadArtifacts();
	if (name === "memory") void loadMemory();
	if (name === "usage") void loadUsage();
	renderChats();
	// Pinned once the chat's rows are drawn: a scheduled agent's next check is a line after its messages.
	if (onAgent && stickToBottom) els.scroller.scrollTop = els.scroller.scrollHeight;
}

// Picking a view closes the drawer on a phone; a docked sidebar stays.
for (const [name, row] of Object.entries(views)) {
	row.addEventListener("click", () => {
		closeDrawer();
		// Main: the main chat, from a thread too (pushed, so Back returns to the thread).
		if (name === "agent" && state.focusId !== MAIN_CONVERSATION) return goToChat(MAIN_CONVERSATION);
		showTab(name);
	});
}
viewBack.addEventListener("click", () => {
	showTab("agent");
	sidebar.toggle.focus();
});

/* ---------- Files: a read-only tree of the agent's folders on the connected machine ---------- */

const files = { panel: $("files"), back: $("files-back"), path: $("files-path"), body: $("files-body") };
const tree = { list: $("tree"), machine: $("tree-machine"), refresh: $("tree-refresh") };
const MEDIA = /\.(png|jpe?g|gif|webp|avif|svg|mp4|m4v|webm|mov|mp3|m4a|aac|wav|ogg|flac)$/i;
/** Which folders are open (their real paths), kept across a refresh. */
const treeOpen = new Set();
/** Each listing's number: one overtaken by a newer listing (a refresh, another machine) is dropped. */
let treeListing = 0;
/** Where the tree and the file show side by side; narrower, one replaces the other. */
const twoPanes = matchMedia("(min-width: 720px)");
/** The file being shown: a slower read of one picked earlier must not replace it. */
let shownPath;

async function browseApi(params) {
	const query = new URLSearchParams(params).toString();
	const response = await fetch(`/browse${query ? `?${query}` : ""}`, { headers: memoryToken ? { authorization: `Bearer ${memoryToken}` } : {} });
	const result = await response.json().catch(() => ({}));
	if (!response.ok) throw new Error(result.error ?? `${response.status}`);
	return result;
}

const TREE_ICON = `<svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 3.5v11h5M4 8h5M10.5 6h5.5v4h-5.5zM10.5 12.5h5.5v4h-5.5z" /></svg>`;

/** The whole view's state while there is no tree to show: the Files icon over a muted line, centered (Amp). */
function treeState(text) {
	const div = Object.assign(document.createElement("div"), { className: "tree-state" });
	div.innerHTML = TREE_ICON;
	div.append(Object.assign(document.createElement("p"), { textContent: text }));
	return div;
}

/*
 * The folders as a tree (@pierre/trees, as for changed files). It is keyed by its own paths: each root by its name
 * (two roots can share one), then the names below it; `folderKeys` maps each back to the real path. A folder's entries
 * load the first time it opens, a "Loading…" row standing in until then so it has something to open onto.
 */
let folders;
const foldersMount = Object.assign(document.createElement("div"), { className: "changed-tree folders-tree" });
/** Tree path → { path, kind: "root" | "directory" | "file" | "note", sub? }. */
const folderKeys = new Map();
/** Folders whose entries are loaded or loading, by tree path. */
const foldersLoaded = new Set();
/**
 * Folders seen open, by tree path. Only one of these closing counts as the user closing it: rows the tree has just
 * added (a refresh, a folder's entries coming in) are closed until reopened, and must not wipe `treeOpen`.
 */
const foldersSeenOpen = new Set();
const LOADING_ROW = "Loading…";

function fitFolders() {
	foldersMount.style.height = `${folders.getVisibleCount() * folders.getItemHeight()}px`;
}

async function makeFolders() {
	const { FileTree } = await (treesLib ??= import("@pierre/trees"));
	if (folders) return;
	const order = (key) => [...folderKeys.keys()].indexOf(key);
	folders = new FileTree({
		paths: [],
		density: "compact",
		// The roots in the server's order (the workspace first); below them folders first, then by name.
		sort: (a, b) => (a.depth === 0 && b.depth === 0 ? order(a.path) - order(b.path) : a.isDirectory !== b.isDirectory ? (a.isDirectory ? -1 : 1) : a.basename.localeCompare(b.basename)),
		renderRowDecoration: ({ item }) => {
			const sub = folderKeys.get(item.path)?.sub;
			return sub ? { text: sub, title: folderKeys.get(item.path).path } : null;
		},
		unsafeCSS: `${TREE_CSS}
[data-item-section="decoration"] { color: var(--muted); font: var(--type-hint); padding-left: 8px; }`,
	});
	folders.render({ containerWrapper: foldersMount });
	folders.subscribe(() => {
		fitFolders();
		for (const [key, entry] of folderKeys) {
			if (entry.kind !== "root" && entry.kind !== "directory") continue;
			const open = folders.getItem(key)?.isExpanded() ?? false;
			if (open) {
				foldersSeenOpen.add(key);
				treeOpen.add(entry.path);
				if (!foldersLoaded.has(key)) void loadFolder(key);
			} else if (foldersSeenOpen.delete(key)) treeOpen.delete(entry.path);
		}
	});
	// A click, not a selection change: the file already shown is opened again from a phone's folder view.
	foldersMount.addEventListener("click", (event) => {
		const row = event.composedPath().find((el) => el instanceof HTMLElement && el.dataset.itemType === "file");
		const entry = row && folderKeys.get(row.dataset.itemPath);
		if (entry?.kind === "file") void showFile(entry.path);
	});
}

/** The rows a folder's tree path stands on until its entries load. */
function placeholder(key, entry) {
	folderKeys.set(key, entry);
	folderKeys.set(`${key}${LOADING_ROW}`, { kind: "note" });
	return [key, `${key}${LOADING_ROW}`];
}

async function loadFolder(key) {
	foldersLoaded.add(key);
	const { path } = folderKeys.get(key);
	const notes = [...folderKeys].filter(([child, entry]) => entry.kind === "note" && child.startsWith(key) && !child.slice(key.length).includes("/")).map(([child]) => child);
	let rows;
	try {
		const result = await browseApi({ path });
		rows = result.entries.flatMap((entry) => {
			if (entry.kind === "directory") return placeholder(`${key}${entry.name}/`, { path: entry.path, kind: "directory" });
			folderKeys.set(`${key}${entry.name}`, { path: entry.path, kind: "file" });
			return [`${key}${entry.name}`];
		});
		const note = !rows.length ? "Empty folder" : result.more ? "… more not shown" : undefined;
		if (note) {
			folderKeys.set(`${key}${note}`, { kind: "note" });
			rows.push(`${key}${note}`);
		}
	} catch (error) {
		// Opened again, it tries again.
		foldersLoaded.delete(key);
		const note = `Can't open this: ${error.message ?? error}`.replaceAll("/", "∕");
		folderKeys.set(`${key}${note}`, { kind: "note" });
		rows = [`${key}${note}`];
	}
	if (!folders.getItem(key)) return;
	folders.batch([...notes.map((note) => ({ type: "remove", path: note })), ...rows.map((row) => ({ type: "add", path: row }))]);
	for (const note of notes) folderKeys.delete(note);
	// Folders that were open before a refresh open again, once their parent's entries are in.
	for (const row of rows) if (row.endsWith("/") && treeOpen.has(folderKeys.get(row).path)) folders.getItem(row)?.expand();
	if (shownPath) for (const [child, entry] of folderKeys) if (entry.path === shownPath) folders.getItem(child)?.select();
}

async function loadTree() {
	const listing = ++treeListing;
	// A tree already on screen stays until the new one is ready, instead of blinking to "Loading…".
	if (!tree.list.contains(foldersMount)) tree.list.replaceChildren(treeState("Listing the agent's folders…"));
	try {
		const result = await browseApi({});
		await makeFolders();
		if (listing !== treeListing) return;
		tree.machine.hidden = !result.machine;
		tree.machine.textContent = `On ${result.machine}`;
		if (!result.roots.length) return tree.list.replaceChildren(treeState(`The agent has no folders on ${result.machine}.`));
		folderKeys.clear();
		foldersLoaded.clear();
		foldersSeenOpen.clear();
		const taken = new Set();
		const paths = result.roots.flatMap((root) => {
			// The parent stays visible: two roots can share a name (~/code/app, ~/work/app), and a phone shows no tooltips.
			const base = root.path.split("/").at(-1) || root.path;
			let name = base;
			for (let n = 2; taken.has(name); n++) name = `${base} (${n})`;
			taken.add(name);
			const parent = root.path.replace(/\/[^/]*\/?$/, "") || "/";
			return placeholder(`${name}/`, { path: root.path, kind: "root", sub: `${parent} · ${root.access === "read-write" ? "read & write" : "read only"}${root.note ? ` · ${root.note}` : ""}` });
		});
		folders.resetPaths(paths);
		tree.list.replaceChildren(foldersMount);
		fitFolders();
		for (const [key, entry] of folderKeys) if (entry.kind === "root" && treeOpen.has(entry.path)) folders.getItem(key)?.expand();
	} catch (error) {
		// No machine yet: listed again when one comes online, on Refresh, or when Files opens again.
		if (listing !== treeListing) return;
		tree.machine.hidden = true;
		tree.list.replaceChildren(treeState(`Can't list folders: ${error.message ?? error}`));
	}
}

function filesMessage(text) {
	files.body.replaceChildren(Object.assign(document.createElement("p"), { className: "files-note", textContent: text }));
}

async function showFile(path) {
	shownPath = path;
	if (folders) {
		for (const selected of folders.getSelectedPaths()) if (folderKeys.get(selected)?.path !== path) folders.getItem(selected)?.deselect();
		for (const [key, entry] of folderKeys) if (entry.path === path && entry.kind === "file") folders.getItem(key)?.select();
	}
	files.path.textContent = path;
	// The body first: the path is hidden while the "pick a file" placeholder is there, and couldn't take focus.
	const media = MEDIA.test(path);
	if (media) files.body.replaceChildren(Object.assign(document.createElement("a"), { href: `/file?path=${encodeURIComponent(path)}`, target: "_blank", rel: "noopener", textContent: "Open this file" }));
	else filesMessage("Loading…");
	// Side by side on a wide screen; on a phone the file takes the panel, with a way back to the folders.
	const fromTree = tree.list.contains(document.activeElement);
	files.panel.dataset.view = "file";
	if (fromTree && !twoPanes.matches) files.path.focus();
	if (media) return;
	try {
		const { text } = await browseApi({ path, read: "1" });
		if (shownPath !== path) return;
		if (/\.(md|markdown)$/i.test(path)) {
			const doc = document.createElement("div");
			doc.className = "files-doc body";
			doc.innerHTML = markdown(text);
			files.body.replaceChildren(doc);
		} else {
			files.body.replaceChildren(Object.assign(document.createElement("pre"), { className: "files-text", textContent: text }));
		}
	} catch (error) {
		if (shownPath === path) filesMessage(`Can't show this file: ${error.message ?? error}`);
	}
}

files.back.addEventListener("click", () => {
	files.panel.dataset.view = "tree";
	// Back to the file's row, or, if a refresh or a closed folder took it away, to the top of the tree.
	const current = folders && [...folderKeys].find(([key, entry]) => entry.path === shownPath && folders.getItem(key))?.[0];
	if (current) folders.focusPath(current);
	else if (folders?.getVisibleCount()) folders.focusFirstItem();
	else tree.refresh.focus();
});
tree.refresh.addEventListener("click", () => void loadTree());

setSidebar(wide.matches && readSidebarPref() !== "closed", { remember: false });

/* ---------- Connection ---------- */

async function start() {
	const headers = memoryToken ? { authorization: `Bearer ${memoryToken}` } : {};
	const response = await fetch("/whoami", { headers, redirect: "manual" }).catch(() => undefined);
	if (response?.status === 401) return askForToken(Boolean(memoryToken));
	if (response === undefined || response.type === "opaqueredirect") {
		// Offline: try again soon. Online but redirected: the Access session expired; a reload goes to its login.
		if (navigator.onLine && response?.type === "opaqueredirect") return location.reload();
		setTimeout(start, 3000);
		return;
	}
	const who = await response.json().catch(() => ({}));
	appsUrl = who.appsUrl ?? undefined;
	formerUrls = who.formerUrls ?? {};
	connect();
}

function askForToken(refused) {
	els.tokenError.hidden = !refused;
	els.tokenDialog.showModal();
	els.tokenInput.focus();
}

els.tokenForm.addEventListener("submit", (event) => {
	event.preventDefault();
	writeToken(els.tokenInput.value.trim());
	els.tokenDialog.close();
	start();
});

function connect() {
	// The chat shown, so the server streams it from the start (docs/threads.md §4.1), not the main chat first.
	const inUrl = urlFocus(state.focusId);
	const focus = inUrl > MAIN_CONVERSATION ? `?c=${inUrl}` : "";
	const url = `${location.origin.replace(/^http/, "ws")}/client${focus}`;
	const protocols = memoryToken ? ["pi-term", `bearer.${memoryToken}`] : ["pi-term"];
	socket = new WebSocket(url, protocols);
	socket.addEventListener("open", () => {
		connected = true;
		backoff = 500;
		// A chat picked while offline is in the URL above; one picked during the handshake (after the URL was built), or a
		// new chat asked for and not yet made, is asked for again.
		if (resendOnOpen(pendingOpen, inUrl, { sentAt: pendingOpenAt })) socket.send(JSON.stringify(pendingOpen));
		else pendingOpen = undefined;
		// What waited for a new chat since overtaken by another `open`: its answer went with the old socket.
		for (const requestId of [...heldForChat.keys()]) if (requestId !== pendingOpen?.requestId) returnHeld(requestId);
		for (const message of outbox.values()) socket.send(JSON.stringify(message));
		// Temporary chats ended while offline (in this tab, or in one since reloaded or closed), or whose end went with the
		// old socket: asked again until answered.
		recallEnds();
		for (const end of pendingEnds.values()) socket.send(JSON.stringify(end));
		// What this page showed is said again on the new socket (one sent as the old one closed may be lost).
		seenSent.clear();
		render();
		refreshGitSoon();
	});
	socket.addEventListener("message", (event) => {
		const message = JSON.parse(event.data);
		if (message.type === "opened") {
			// An `opened` for an `open` since overtaken by another, or the URL's chat announced while a later `open` is
			// unanswered: its snapshot is dropped too (not the focus).
			const accepted = acceptOpened(message, { lastOpen, pending: pendingOpen });
			// What was sent to a new chat goes to it once made, even if another chat is shown by now.
			if (heldForChat.has(message.requestId)) releaseHeld(message);
			// The server shows another chat than the one asked for (a new chat not made, a deleted one): its draft, not
			// this one's. A new chat made keeps what is being typed. A thread gone (deleted elsewhere, or found gone) takes
			// nothing with it: what was typed there comes along. A temporary chat over takes its draft with it, never into
			// Main (state.js draftOnOpened).
			const draft = accepted ? draftOnOpened(state, message, PENDING_CHAT) : "keep";
			const to = message.conversationId ?? MAIN_CONVERSATION;
			if (draft === "swap") swapDraft(to);
			else if (draft === "carry") carryDraft(to);
			else if (draft === "discard") discardTempDraft(to);
			// A new chat left before this came: its draft is the thread's now.
			if (!accepted) adoptPendingDraft(drafts, message, PENDING_CHAT);
			// A temporary chat made for an `open` since overtaken (it was left before it came): ended now, not after the
			// server's grace period.
			if (!accepted && message.kind === "temp" && message.conversationId !== temp?.id) socket.send(JSON.stringify(askEnd(message.conversationId)));
			if (!accepted) return;
		}
		if (message.type === "snapshot" && inFocus(state, message)) loadedFocus = state.focusId;
		if (message.type === "ack" && message.requestId) outbox.delete(message.requestId);
		// An end answered, or refused as there is nothing left to end (already gone, or kept): no news to show.
		const settled = settleEnd(pendingEnds, message);
		if (settled !== undefined) return settledEnd(settled);
		// A keep answered: only now is the temporary chat a thread on this page, or still temporary if refused.
		const kept = keepAnswer(keeping, message);
		if (kept !== undefined) return keepAnswered(kept, message);
		// A model the server refused (an agent's is checked first): the picker goes back to the one the chat has.
		if (message.type === "error") els.model.dataset.signature = "";
		if (message.type === "error" && message.requestId) {
			outbox.delete(message.requestId);
			// A refused reaction comes off the message again.
			dropReaction(state, message.requestId);
		}
		state = reduce(state, message);
		if (message.type === "opened") opened(message);
		scheduleRender();
		// The agent may have changed its repos (after a run, a file write, a command), or one of its PRs moved on (a
		// GitHub card: CI, a review, a merge).
		if (message.type === "events" && message.events?.some((e) => e.type === "run_end" || (e.type === "tool_execution_end" && GIT_TOOLS.has(e.toolName)) || (e.type === "tool_execution_end" && PROJECT_TOOLS.has(e.toolName)) || (e.type === "entry_appended" && e.entry?.kind === "pt.github-event"))) {
			refreshGitSoon();
		}
		// A machine came online or went away: its repos appear or go.
		if (message.type === "runners") {
			const online = (message.runners ?? []).filter((r) => r.online).map((r) => r.runnerId).join(",");
			if (online !== gitMachines) refreshGitSoon();
			gitMachines = online;
		}
	});
	socket.addEventListener("close", () => {
		const wasConnected = connected;
		connected = false;
		keepCutOff();
		render();
		// Repeated failures to get in at all may mean the credential was refused; recheck it before retrying.
		const retry = !wasConnected && backoff >= 4000 ? start : connect;
		setTimeout(retry, backoff);
		backoff = Math.min(backoff * 2, 15000);
	});
}

/** Messages that act on one conversation: each names the one shown when it was sent, so a replay goes there too. */
const TARGETED = new Set(["submit", "abort", "react", "configure"]);

function send(message) {
	// A new chat not made yet has no id to name: what is sent to it waits for its `opened`.
	if (TARGETED.has(message.type) && message.conversationId === undefined && state.focusId === PENDING_CHAT) {
		const held = heldForChat.get(lastOpen) ?? [];
		heldForChat.set(lastOpen, [...held, message]);
		return render();
	}
	if (TARGETED.has(message.type) && message.conversationId === undefined) message = { ...message, conversationId: state.focusId };
	if (message.requestId) outbox.set(message.requestId, message);
	if (connected) socket.send(JSON.stringify(message));
	render();
}

/* ---------- Composer ---------- */

/* Photos to send with the next message, shrunk in the browser so a phone photo is a few hundred KB, not several MB. */
const MAX_PHOTOS = 4;
const MAX_EDGE = 1280;
/** Base64 characters for all photos of one message (the server's limit: they are stored in one transcript row). */
const MAX_PHOTO_CHARS = 1_400_000;
let photos = [];
/** Other files, uploaded at once to the user's file storage; the message names them for the agent's attachment tool. */
let attachments = [];
const MAX_ATTACHMENT_BYTES = 95 * 1024 * 1024;

async function uploadAttachment(file) {
	if (file.size > MAX_ATTACHMENT_BYTES) throw new Error(`${file.name} is over 95 MB`);
	const headers = { "content-type": "application/octet-stream", ...(memoryToken ? { authorization: `Bearer ${memoryToken}` } : {}) };
	const response = await fetch(`/files/upload?name=${encodeURIComponent(file.name)}`, { method: "POST", headers, body: file });
	const result = await response.json().catch(() => ({}));
	if (!response.ok) throw new Error(result.error ?? `upload failed (${response.status})`);
	return result;
}

async function shrink(file) {
	const bitmap = await createImageBitmap(file);
	const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
	const canvas = document.createElement("canvas");
	canvas.width = Math.round(bitmap.width * scale);
	canvas.height = Math.round(bitmap.height * scale);
	canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
	bitmap.close?.();
	const url = canvas.toDataURL("image/jpeg", 0.8);
	return { url, mimeType: "image/jpeg", data: url.slice(url.indexOf(",") + 1) };
}

function renderTray() {
	els.tray.hidden = photos.length === 0 && attachments.length === 0;
	const chips = attachments.map((file, index) => {
		const chip = document.createElement("figure");
		chip.className = "file-chip";
		chip.append(Object.assign(document.createElement("span"), { textContent: `${file.name} · ${sizeLabel(file.size)}` }));
		const remove = Object.assign(document.createElement("button"), { type: "button", textContent: "×", title: "Remove" });
		remove.setAttribute("aria-label", `Remove ${file.name}`);
		remove.addEventListener("click", () => {
			attachments.splice(index, 1);
			renderTray();
			renderSend();
		});
		chip.append(remove);
		return chip;
	});
	els.tray.replaceChildren(
		...chips,
		...photos.map((photo, index) => {
			const figure = document.createElement("figure");
			const img = Object.assign(document.createElement("img"), { src: photo.url, alt: `Photo ${index + 1}` });
			const remove = Object.assign(document.createElement("button"), { type: "button", textContent: "×", title: "Remove" });
			remove.setAttribute("aria-label", `Remove photo ${index + 1}`);
			remove.addEventListener("click", () => {
				photos.splice(index, 1);
				renderTray();
				renderSend();
			});
			figure.append(img, remove);
			return figure;
		}),
	);
}

/* The + menu: photos, the camera, any file, then the typed text as a note, and compacting memory. A popover, so a tap
   outside, Escape or a pick closes it; the + button toggles it (popovertarget). */
const addItems = [...els.addMenu.querySelectorAll('[role="menuitem"]')];
const touch = matchMedia("(pointer: coarse)");
const showCamera = () => (els.camera.hidden = !touch.matches);
showCamera();
touch.addEventListener("change", showCamera);

// Above the + button, its left edges in line; anchored by its bottom, so it needs no measuring before it shows.
els.addMenu.addEventListener("beforetoggle", (event) => {
	if (event.newState !== "open") return;
	const at = els.add.getBoundingClientRect();
	els.addMenu.style.left = `${Math.max(8, Math.min(at.left, innerWidth - 256))}px`;
	els.addMenu.style.top = "auto";
	els.addMenu.style.bottom = `${innerHeight - at.top + 8}px`;
	// A short screen (landscape, keyboard up) may not fit every row above the button; the menu scrolls instead.
	els.addMenu.style.maxHeight = `${Math.max(120, at.top - 16)}px`;
});
els.addMenu.addEventListener("toggle", (event) => {
	const open = event.newState === "open";
	els.add.setAttribute("aria-expanded", String(open));
	els.add.setAttribute("aria-label", open ? "Close add menu" : "Add");
	if (open) addItems.find((item) => !item.hidden)?.focus();
});
// Up and Down move between the items, wrapping at the ends.
els.addMenu.addEventListener("keydown", (event) => {
	if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
	event.preventDefault();
	const shown = addItems.filter((item) => !item.hidden);
	const step = event.key === "ArrowDown" ? 1 : -1;
	shown[(shown.indexOf(document.activeElement) + step + shown.length) % shown.length]?.focus();
});

/** A menu item: closes the menu, then acts. */
function addItem(id, run) {
	$(id).addEventListener("click", () => {
		els.addMenu.hidePopover();
		run();
	});
}
addItem("add-photos", () => $("photos-input").click());
addItem("add-camera", () => $("camera-input").click());
addItem("add-files", () => $("files-input").click());

/** Whatever was picked: pictures shrink to photos sent with the message, anything else uploads at once. */
async function addFiles(chosen) {
	const images = chosen.filter((f) => f.type.startsWith("image/")).slice(0, MAX_PHOTOS - photos.length);
	// The chat's draft these are for: another chat may be shown by the time each is ready (swapDraft).
	const owner = composerDraft;
	owner.busy = (owner.busy ?? 0) + 1;
	const into = () => (owner === composerDraft ? { photos, attachments } : owner);
	els.add.disabled = true;
	try {
		await addFilesTo(chosen, images, into);
	} finally {
		owner.busy -= 1;
		els.add.disabled = false;
	}
	renderTray();
	render();
}

async function addFilesTo(chosen, images, into) {
	for (const file of chosen.filter((f) => !f.type.startsWith("image/"))) {
		try {
			const uploaded = await uploadAttachment(file);
			into().attachments.push(uploaded);
		} catch (error) {
			state.notices.push({ level: "error", text: `Could not attach ${file.name}: ${error.message ?? error}`, at: Date.now() });
		}
	}
	for (const file of images) {
		try {
			const photo = await shrink(file);
			if (into().photos.reduce((sum, p) => sum + p.data.length, photo.data.length) > MAX_PHOTO_CHARS) {
				state.notices.push({ level: "error", text: "That's as many photos as one message can carry; send these first.", at: Date.now() });
				break;
			}
			into().photos.push(photo);
		} catch {
			state.notices.push({ level: "error", text: `Could not read ${file.name} as a photo.`, at: Date.now() });
		}
	}
}
for (const input of document.querySelectorAll(".attach-input")) {
	input.addEventListener("change", () => {
		const chosen = [...input.files];
		input.value = "";
		void addFiles(chosen);
	});
}

function submit(steer) {
	const typed = els.input.value.trim();
	if (!typed && photos.length === 0 && attachments.length === 0) return;
	const named = attachments.map((f) => `[Attached file "${f.name}" (${sizeLabel(f.size)}), id ${f.id}: save it to the machine with the attachment tool to use it]`);
	const text = [typed, ...named].filter(Boolean).join("\n");
	const images = photos.map(({ data, mimeType }) => ({ data, mimeType }));
	send({ type: "submit", text, steer, requestId: crypto.randomUUID(), ...(images.length && { images }) });
	photos = [];
	attachments = [];
	renderTray();
	els.input.value = "";
	autosize();
	// send() rendered the composer while the text was still in it.
	renderSend();
	stickToBottom = true;
}

els.composer.addEventListener("submit", (event) => {
	event.preventDefault();
	submit(state.busy);
});
els.queue.addEventListener("click", () => submit(false));
els.stop.addEventListener("click", () => send({ type: "abort" }));

/* Voice notes: record, then the agent transcribes it into workspace/inbox.md (no model call beyond the transcription). */
const voiceSupported = typeof MediaRecorder !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);
const MAX_VOICE_MS = 2 * 60_000;
let recording;

function voiceType() {
	return ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"].find((type) => MediaRecorder.isTypeSupported?.(type)) ?? "";
}

/** The voice button is a microphone; while recording it shows the time and stops on a tap. */
function voiceState(text, name = "Voice note") {
	els.voiceLabel.textContent = text;
	els.voice.setAttribute("aria-label", text && name === "Voice note" ? `Voice note: ${text}` : name);
}

async function startVoice() {
	const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
	const recorder = new MediaRecorder(stream, voiceType() ? { mimeType: voiceType() } : undefined);
	const chunks = [];
	const startedAt = Date.now();
	recorder.addEventListener("dataavailable", (event) => event.data.size && chunks.push(event.data));
	recorder.addEventListener("stop", () => {
		stream.getTracks().forEach((track) => track.stop());
		clearInterval(recording?.timer);
		recording = undefined;
		voiceState("");
		els.voice.classList.remove("recording");
		void saveVoice(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }));
	});
	recorder.start();
	const timer = setInterval(() => {
		const elapsed = Date.now() - startedAt;
		voiceState(`${Math.floor(elapsed / 60_000)}:${String(Math.floor((elapsed % 60_000) / 1000)).padStart(2, "0")}`, "Stop recording");
		if (elapsed >= MAX_VOICE_MS) recorder.stop();
	}, 250);
	recording = { recorder, timer };
	els.voice.classList.add("recording");
	voiceState("0:00", "Stop recording");
}

async function saveVoice(blob) {
	els.voice.disabled = true;
	voiceState("Saving…");
	const headers = { "content-type": blob.type.split(";")[0] || "audio/webm", ...(memoryToken ? { authorization: `Bearer ${memoryToken}` } : {}) };
	try {
		const response = await fetch(`/capture/voice?requestId=${crypto.randomUUID()}`, { method: "POST", headers, body: blob });
		const result = await response.json();
		if (!response.ok) throw new Error(result.error ?? response.status);
		stickToBottom = true;
		toast("info", result.written ? "Voice note saved to workspace/inbox.md." : "Voice note noted; it goes into workspace/inbox.md when your Mac wakes.");
	} catch (error) {
		toast("error", `Could not save the voice note: ${error.message ?? error}`);
	} finally {
		els.voice.disabled = false;
		voiceState("");
		render();
	}
}

els.voice.addEventListener("click", async () => {
	if (recording) return recording.recorder.stop();
	try {
		await startVoice();
	} catch (error) {
		toast("error", `Microphone unavailable: ${error.message ?? error}`);
	}
});

/* Save as note: the typed text straight into workspace/inbox.md (and the chat), no model call. */
addItem("note", async () => {
	const text = els.input.value.trim();
	if (!text) return els.input.focus();
	// The chat it was typed in: another may be shown by the time it is saved.
	const from = state.focusId;
	els.add.disabled = true;
	const headers = { "content-type": "application/json", ...(memoryToken ? { authorization: `Bearer ${memoryToken}` } : {}) };
	try {
		const response = await fetch("/capture", { method: "POST", headers, body: JSON.stringify({ text, requestId: crypto.randomUUID() }) });
		const result = await response.json();
		if (!response.ok) throw new Error(result.error ?? response.status);
		// Out of the draft it came from: the composer if that chat is shown, else its kept draft (not another chat's).
		if (state.focusId === from) els.input.value = "";
		else dropSavedNote(drafts, from, text);
		autosize();
		stickToBottom = true;
		toast("info", result.written ? "Saved to workspace/inbox.md." : "Noted; it goes into workspace/inbox.md when your Mac wakes.");
	} catch (error) {
		toast("error", `Could not save the note: ${error.message ?? error}`);
	} finally {
		els.add.disabled = false;
		render();
	}
});

// Enter sends, Shift+Enter breaks the line. A phone's keyboard has no Shift+Enter, so there Enter breaks the line and
// the button sends; a tablet counts as touch even with a keyboard attached, so it sends like a computer.
const phone = matchMedia("(pointer: coarse) and (max-width: 640px), (pointer: coarse) and (max-height: 500px)");
els.input.addEventListener("keydown", (event) => {
	if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !phone.matches) {
		event.preventDefault();
		els.composer.requestSubmit();
	}
});

function autosize() {
	els.input.style.height = "auto";
	els.input.style.height = `${els.input.scrollHeight}px`;
}
els.input.addEventListener("input", () => {
	autosize();
	renderSend();
});

/** A select is as wide as its longest option: sized to the chosen one instead, so the chevron sits just after its name. */
function fitModel() {
	const style = getComputedStyle(els.model);
	const context = (fitModel.canvas ??= document.createElement("canvas")).getContext("2d");
	context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
	const text = els.model.selectedOptions[0]?.textContent ?? "";
	els.model.style.width = `${Math.ceil(context.measureText(text).width + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)) + 2}px`;
}
// A style's own font (Vercel's Geist) arrives after the first measure.
void document.fonts?.ready.then(fitModel);

els.model.addEventListener("change", () => {
	fitModel();
	const [provider, ...rest] = els.model.value.split("/");
	send({ type: "configure", model: { provider, modelId: rest.join("/") } });
});

/* ---------- Rendering ---------- */

let stickToBottom = true;
els.scroller.addEventListener("scroll", () => {
	const { scrollTop, scrollHeight, clientHeight } = els.scroller;
	stickToBottom = scrollHeight - scrollTop - clientHeight < 80;
});

let renderQueued = false;
function scheduleRender() {
	if (renderQueued) return;
	renderQueued = true;
	requestAnimationFrame(() => {
		renderQueued = false;
		render();
	});
}

// Strikethrough only with double tildes: the agent writes paths like ~/workspace/a.gif, and single-tilde strikethrough would
// strike out everything between two of them. (A tokenizer returning undefined, not false, means no match.)
const doubleTildes = {
	tokenizer: {
		del(src) {
			const cap = /^~~(?=[^\s~])([\s\S]*?[^\s~])~~(?=[^~]|$)/.exec(src);
			if (cap) return { type: "del", raw: cap[0], text: cap[1], tokens: this.lexer.inlineTokens(cap[1]) };
			return undefined;
		},
	},
};
marked.use(doubleTildes);

/**
 * Notes and briefs an agent keeps: Markdown, with any HTML in them shown as written. They name placeholders like `<id>`
 * and `subreddit=<s>&limit=100`, which as HTML would vanish or strike out everything after them.
 */
const notesMarked = new Marked(doubleTildes, {
	renderer: {
		html: ({ text }) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
	},
});
const notesCache = new Map();
function notesMarkdown(text) {
	let html = notesCache.get(text);
	if (html === undefined) {
		html = enhance(DOMPurify.sanitize(notesMarked.parse(text)));
		if (notesCache.size > 50) notesCache.clear();
		notesCache.set(text, html);
	}
	return html;
}

const markdownCache = new Map();
function markdown(text) {
	let html = markdownCache.get(text);
	if (html === undefined) {
		html = enhance(DOMPurify.sanitize(marked.parse(text)));
		if (markdownCache.size > 500) markdownCache.clear();
		markdownCache.set(text, html);
	}
	return html;
}

/** Where the agent's apps live (from /whoami); their links get a public-link control. */
let appsUrl;

/** Origins pi-term and its apps host had before → where they are now ("" for this site), from /whoami. */
let formerUrls = {};

/** A link to a former address, at the current one (relative, for this site); anything else as it was. */
function atCurrentAddress(href) {
	try {
		const url = new URL(href, location.href);
		const now = formerUrls[url.origin];
		return now === undefined ? href : `${now}${url.pathname}${url.search}${url.hash}`;
	} catch {
		return href;
	}
}

/** An app's link (`<appsUrl>/<name>/`, or its public `/p/<name>/`), giving its name. */
function appName(href) {
	if (!appsUrl) return undefined;
	try {
		const url = new URL(href, location.href);
		const base = new URL(appsUrl);
		return url.origin === base.origin ? /^\/(?:p\/)?([a-z][a-z0-9-]{0,39})\//.exec(url.pathname)?.[1] : undefined;
	} catch {
		return undefined;
	}
}

/** A shared file's link (`/files/<id>/<name>`, on this site), giving its id. */
const FILE_LINK = /^\/files\/([A-Za-z0-9_-]{22})\//;

function sharedFileId(href) {
	try {
		const url = new URL(href, location.href);
		return url.origin === location.origin ? FILE_LINK.exec(url.pathname)?.[1] : undefined;
	} catch {
		return undefined;
	}
}

/**
 * After sanitizing: images the agent embeds by a path on its machine (`/Users/…/a.gif`, `~/workspace/a.gif`, `file://…`)
 * load through `/file`, which reads them from the machine (web images are left alone); links to files the agent
 * shared get a control to make a public link. Links to pi-term's or the apps host's former addresses point at the current ones.
 */
function enhance(html) {
	const template = document.createElement("template");
	template.innerHTML = html;
	const images = template.content.querySelectorAll("img[src]");
	const links = template.content.querySelectorAll("a[href]");
	if (images.length === 0 && links.length === 0) return html;
	// Older messages point at pi-term's and the apps host's former addresses; draw them at the current ones.
	for (const img of images) img.setAttribute("src", atCurrentAddress(img.getAttribute("src")));
	for (const link of links) link.setAttribute("href", atCurrentAddress(link.getAttribute("href")));
	for (const img of images) {
		const src = img.getAttribute("src");
		const local =
			src.startsWith("~/") ||
			src.startsWith("file://") ||
			(src.startsWith("/") && !src.startsWith("//") && !src.startsWith("/file?") && !src.startsWith("/files/"));
		if (!local) continue;
		let path = src;
		try {
			path = decodeURI(src);
		} catch {}
		img.setAttribute("src", `/file?path=${encodeURIComponent(path)}`);
		img.setAttribute("loading", "lazy");
		img.dataset.machinePath = path;
	}
	// Video and audio embedded like an image (by the machine path, or a shared file's link) get a player.
	for (const img of template.content.querySelectorAll("img[src]")) {
		const kind = mediaKind(img.dataset.machinePath ?? img.getAttribute("src"));
		if (kind === undefined) continue;
		const player = document.createElement(kind);
		player.src = img.getAttribute("src");
		player.controls = true;
		player.preload = "metadata";
		if (kind === "video") player.playsInline = true;
		if (img.alt) player.title = img.alt;
		if (img.dataset.machinePath) player.dataset.machinePath = img.dataset.machinePath;
		img.replaceWith(player);
	}
	for (const link of links) {
		// Main's link to an integration's setup ([Set up X](#settings/connectors/x)): a chip that opens it in Settings.
		const chip = setupChip(link.getAttribute("href"));
		if (chip !== undefined) {
			link.className = "setup-chip";
			link.textContent = chip.label;
			continue;
		}
		const name = appName(link.getAttribute("href"));
		if (name !== undefined && name !== "p") {
			const box = document.createElement("span");
			box.className = "file-share";
			box.dataset.appName = name;
			box.append(appButton("status", "Public link…"));
			link.after(box);
			continue;
		}
		const id = sharedFileId(link.getAttribute("href"));
		if (id === undefined) continue;
		const box = document.createElement("span");
		box.className = "file-share";
		box.dataset.fileId = id;
		box.append(shareButton("share", "Get public link"));
		link.after(box);
	}
	return template.innerHTML;
}

// Imported here, next to its use, so this change stays apart from others to the import line above.
import { setupChip, setupTarget } from "./state.js";

/** "video" or "audio" for a media file's path or link, by its extension. */
function mediaKind(path) {
	const extension = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(path ?? "")?.[1]?.toLowerCase();
	if (["mp4", "m4v", "webm", "mov", "ogv"].includes(extension)) return "video";
	if (["mp3", "m4a", "aac", "wav", "ogg", "oga", "flac"].includes(extension)) return "audio";
	return undefined;
}

function shareButton(action, label) {
	const button = document.createElement("button");
	button.type = "button";
	button.className = "share-button";
	button.dataset.shareAction = action;
	button.textContent = label;
	return button;
}

/** The share control: a public link is made (and copied) or removed only when the user asks. */
document.addEventListener("click", async (event) => {
	const button = event.target instanceof Element ? event.target.closest("button[data-share-action]") : null;
	const box = button?.closest(".file-share");
	if (!button || !box) return;
	button.disabled = true;
	try {
		const headers = memoryToken ? { authorization: `Bearer ${memoryToken}` } : {};
		const method = button.dataset.shareAction === "share" ? "POST" : "DELETE";
		const response = await fetch(`/share/${box.dataset.fileId}`, { method, headers });
		const state = await response.json();
		if (!response.ok) throw new Error(state.error ?? `HTTP ${response.status}`);
		box.replaceChildren();
		if (state.public) {
			const link = document.createElement("a");
			link.href = state.url;
			link.textContent = "Public link";
			link.target = "_blank";
			link.rel = "noopener";
			const copied = await navigator.clipboard?.writeText(state.url).then(
				() => true,
				() => false,
			);
			box.append(link, copied ? " (copied) " : " ", shareButton("unshare", "Stop sharing"));
		} else {
			box.append(shareButton("share", "Get public link"));
		}
	} catch (error) {
		button.textContent = `Failed: ${error instanceof Error ? error.message : error}. Try again`;
		button.disabled = false;
	}
});

function appButton(action, label) {
	const button = shareButton(action, label);
	delete button.dataset.shareAction;
	button.dataset.appAction = action;
	return button;
}

/**
 * An app's public link: only the user makes one (the agent can't), and it serves the version they approved; when the
 * agent publishes a newer one, "Update public link" moves it there.
 */
document.addEventListener("click", async (event) => {
	const button = event.target instanceof Element ? event.target.closest("button[data-app-action]") : null;
	const box = button?.closest(".file-share");
	if (!button || !box) return;
	button.disabled = true;
	try {
		const headers = memoryToken ? { authorization: `Bearer ${memoryToken}` } : {};
		const action = button.dataset.appAction;
		const method = action === "status" ? "GET" : action === "unshare" ? "DELETE" : "POST";
		const path = action === "status" ? "" : "/public";
		const response = await fetch(`/apps/${box.dataset.appName}${path}`, { method, headers });
		const state = await response.json();
		if (!response.ok) throw new Error(state.error ?? `HTTP ${response.status}`);
		box.replaceChildren();
		if (state.publicUrl) {
			const link = document.createElement("a");
			link.href = state.publicUrl;
			link.textContent = `Public link (v${state.publicVersion})`;
			link.target = "_blank";
			link.rel = "noopener";
			const copied =
				action === "share" &&
				(await navigator.clipboard?.writeText(state.publicUrl).then(
					() => true,
					() => false,
				));
			box.append(link, copied ? " (copied) " : " ");
			if (state.version > state.publicVersion) box.append(appButton("share", `Update public link to v${state.version}`), " ");
			box.append(appButton("unshare", "Stop sharing"));
		} else {
			box.append("Private ", appButton("share", "Make public"));
		}
	} catch (error) {
		button.textContent = `Failed: ${error instanceof Error ? error.message : error}. Try again`;
		button.disabled = false;
	}
});

// Machine media that cannot load (the machine is asleep, the file is gone) says so instead of showing a broken icon.
document.addEventListener(
	"error",
	(event) => {
		const media = event.target;
		if (!(media instanceof HTMLImageElement || media instanceof HTMLMediaElement) || media.dataset.machinePath === undefined) return;
		const note = document.createElement("span");
		note.className = "image-missing";
		const what = media instanceof HTMLVideoElement ? "Video" : media instanceof HTMLAudioElement ? "Audio" : "Image";
		note.textContent = `${what} not available: ${media.dataset.machinePath} (the machine may be asleep)`;
		media.replaceWith(note);
	},
	true,
);

/** Keyed rendering: each item keeps its element, rebuilt only when its content changes. */
const rendered = new Map();
/** The item each message element shows, for its menu. */
const itemOf = new WeakMap();

function renderItem(item) {
	const li = document.createElement("li");
	itemOf.set(li, item);
	li.className = `item ${item.kind}`;
	if (item.live) li.dataset.live = "true";
	if (item.kind === "user") {
		li.innerHTML = `<span class="item-label">You</span><div class="body"></div>`;
		li.querySelector(".body").textContent = item.text;
		if (item.images?.length) {
			const strip = document.createElement("div");
			strip.className = "photos";
			strip.append(...item.images.map((src, i) => Object.assign(document.createElement("img"), { src, alt: `Photo ${i + 1}`, loading: "lazy" })));
			li.append(strip);
		}
	} else if (item.kind === "agent-message") {
		// A message from another agent or Main (Main.dc.html): "from <name>" over a bordered bubble, on the left. Plain
		// text: it is another agent's words, which may quote what it read.
		li.innerHTML = `<span class="from-label"></span><div class="body"></div>`;
		li.querySelector(".from-label").textContent = `from ${item.name}`;
		li.querySelector(".body").textContent = item.text;
	} else if (item.kind === "report") {
		// An agent's message to Main: its tile, "Scout answered" and Open chat over its words, then chips for what its
		// integrations read that the words cite. Plain text, never Markdown: its words quote what it read, so only a link
		// to one of its integrations' own hosts is a link.
		li.innerHTML = `<article class="report-card"><header class="report-head"><span class="agent-avatar agent-tile report-tile" aria-hidden="true"></span><span class="report-title"></span><a class="report-open" hidden>Open chat</a></header><div class="report-body"></div></article>`;
		paintAvatar(li.querySelector(".report-tile"), item.tile ?? { name: item.name });
		li.querySelector(".report-title").textContent = item.answers ? `${item.name} answered` : `From ${item.name}`;
		// Its chat, while the agent is there (transcript's followAgents).
		const open = li.querySelector(".report-open");
		if (item.chat !== undefined) {
			open.href = chatHash(item.chat);
			open.hidden = false;
		}
		li.querySelector(".report-body").append(
			...reportPieces(item.text, item.hosts).map((piece) => ("href" in piece ? Object.assign(document.createElement("a"), { href: piece.href, target: "_blank", rel: "noopener noreferrer", textContent: piece.text }) : piece.text)),
		);
		if (item.sources.length > 0) {
			const chips = Object.assign(document.createElement("div"), { className: "report-sources" });
			chips.append(
				...item.sources.map((source) =>
					Object.assign(document.createElement("a"), { className: "report-source", href: source.url, target: "_blank", rel: "noopener noreferrer", textContent: [source.source, source.title, source.figure].filter(Boolean).join(" · ") }),
				),
			);
			li.querySelector(".report-card").append(chips);
		}
	} else if (item.kind === "agent-ask") {
		// Main's message to an agent: one folded line, "Asked Scout: …", then "Scout is working…" while it does; opened,
		// all of what Main sent (or why it wasn't sent) and a link to the agent's chat.
		const names = new Map(state.summaries.flatMap((row) => (row.agent ? [[row.agent.id, row.agent.name]] : [])));
		const view = agentAskView(item, names);
		li.dataset.status = item.status;
		li.dataset.working = String(Boolean(item.working));
		// Not sent: "· not sent" in the colour of a failure, not of a step that went.
		if (askNotSent(item)) li.dataset.error = "true";
		li.innerHTML = `<details class="ask-card"><summary><svg class="icon" viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M8 4l6 6-6 6" /></svg><span class="ask-question"></span><span class="ask-state"></span></summary><div class="body"></div></details>`;
		li.querySelector(".ask-question").textContent = view.line;
		li.querySelector(".ask-state").textContent = view.state ? `· ${view.state}` : "";
		const body = li.querySelector(".body");
		if (askNotSent(item)) {
			const why = askNotSentBody(item);
			body.textContent = why.text;
			if (why.setup) body.append(" ", Object.assign(document.createElement("a"), { className: "setup-chip", href: `#settings/connectors/${why.setup.id}`, textContent: why.setup.label }));
		} else body.textContent = String(item.args?.text ?? "");
		if (item.chat !== undefined) body.append(" ", Object.assign(document.createElement("a"), { className: "session-open", href: chatHash(item.chat), textContent: "Open chat" }));
	} else if (item.kind === "assistant") {
		li.innerHTML = `<div class="body">${markdown(item.text)}</div>`;
	} else if (item.kind === "thinking") {
		li.innerHTML = `<details><summary>Thinking</summary><div class="body"></div></details>`;
		li.querySelector(".body").textContent = item.text;
	} else if (item.kind === "tools") {
		// A burst of tool calls is one muted line; tap it for the calls, each foldable as before.
		li.innerHTML = `<details class="tool-group"><summary><span></span><span class="rule"></span></summary><ol class="tool-list"></ol></details>`;
		li.querySelector("summary span").textContent = item.active ? `${item.summary}…` : item.summary;
		li.dataset.failed = String(item.failed);
		li.querySelector(".tool-list").append(...item.tools.map(renderItem));
		if (item.active) li.querySelector("details").open = true;
	} else if (item.kind === "tool") {
		const output = item.result ?? item.output ?? "";
		const stateLabel = item.status === "done" ? (item.isError ? "failed" : "done") : item.status === "running" ? "running on Mac" : "starting";
		li.dataset.status = item.status;
		li.dataset.error = String(Boolean(item.isError));
		li.innerHTML = `<details class="tool-card"><summary><span class="tool-name"></span><span class="tool-cmd"></span><span class="tool-state"></span></summary><pre class="tool-output"></pre></details>`;
		li.querySelector(".tool-name").textContent = item.name;
		// message_agent's receiver by name, from the sidebar's agent rows.
		const names = new Map(state.summaries.flatMap((row) => (row.agent ? [[row.agent.id, row.agent.name]] : [])));
		li.querySelector(".tool-cmd").textContent = toolSummary(item.name, item.args, names);
		li.querySelector(".tool-state").textContent = stateLabel;
		const pre = li.querySelector(".tool-output");
		pre.textContent = output || "(no output)";
		// A call still starting or running with nothing printed yet shows no box: the state on its line says it's working.
		pre.hidden = !output && item.status !== "done";
		// Running commands open so their output streams in view; finished ones fold away.
		if (item.status !== "done" || item.isError) li.querySelector("details").open = true;
	} else if (item.kind === "ask") {
		// An agent's question to Main's memory (Main.dc.html): one folded line, "Asked Main: …", the answer under it.
		li.dataset.status = item.status;
		li.dataset.error = String(Boolean(item.isError));
		li.innerHTML = `<details class="ask-card"><summary><svg class="icon" viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M8 4l6 6-6 6" /></svg><span class="ask-question"></span><span class="ask-state"></span></summary><div class="body"></div></details>`;
		li.querySelector(".ask-question").textContent = `Asked Main: ${item.question}`;
		li.querySelector(".ask-state").textContent = `· ${askState(item)}`;
		// The reader answers in Markdown, as any reply does: rendered (and sanitized) like one.
		const body = askBody(item);
		if ("markdown" in body) li.querySelector(".body").innerHTML = markdown(body.markdown);
		else li.querySelector(".body").textContent = body.text;
	} else if (item.kind === "session") {
		// Main handed coding work to a session (docs/coding-sessions.md §5): one line, its title and state, with a link.
		const card = sessionCard(item);
		li.dataset.status = item.status;
		li.dataset.error = String(Boolean(item.isError));
		li.innerHTML = `<div class="ask-card session-card"><span class="ask-question"></span><span class="ask-state"></span><a class="session-open" hidden>Open</a></div>`;
		li.querySelector(".ask-question").textContent = `Coding session: ${card.title}`;
		// Where it went (repo · branch), or why it didn't: the card is the only place the user sees either.
		li.querySelector(".ask-state").textContent = ` · ${card.state}${card.detail ? ` · ${card.detail}` : ""}`;
		const open = li.querySelector(".session-open");
		if (card.sessionId !== undefined) {
			open.href = sessionHash(card.sessionId);
			open.hidden = false;
		}
	} else if (item.kind === "divider" || item.kind === "notice") {
		li.textContent = item.text;
	} else if (item.kind === "job" || item.kind === "capture" || item.kind === "github" || item.kind === "plugin" || item.kind === "ticker" || item.kind === "brief") {
		// A job report, a note, a GitHub event, an integration's notice or pi-term's brief request to Main folds to one
		// line, its label and the first line of its text; a tap shows the rest.
		li.innerHTML = `<details class="card"><summary><span class="item-label"></span><span class="card-peek"></span></summary><div class="body"></div></details>`;
		const when = item.at ? new Date(item.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
		const title = item.kind === "job" ? `⏰ ${item.title}` : item.kind === "capture" ? "Note" : item.title;
		li.querySelector(".item-label").textContent = `${title}${when ? ` · ${when}` : ""}`;
		li.querySelector(".card-peek").textContent = peek(item.text);
		const body = li.querySelector(".body");
		// Names and quoted words come from GitHub, an integration or a ticker's web source, and a note is the user's own
		// words: plain text.
		if (item.kind === "job") body.innerHTML = markdown(item.text);
		else body.textContent = item.text;
		if (item.kind === "github" && item.url.startsWith("https://github.com/")) {
			const link = Object.assign(document.createElement("a"), { href: item.url, target: "_blank", rel: "noopener noreferrer", textContent: "Open on GitHub" });
			link.className = "github-link";
			body.append(" ", link);
		}
		// The server keeps an integration's link only when it goes to one of that integration's own hosts.
		if (item.kind === "plugin" && item.url.startsWith("https://")) {
			const link = Object.assign(document.createElement("a"), { href: item.url, target: "_blank", rel: "noopener noreferrer", textContent: "Open" });
			link.className = "github-link";
			body.append(" ", link);
		}
	} else if (item.kind === "error") {
		li.innerHTML = `<div class="body"></div>`;
		li.querySelector(".body").textContent = item.text;
	}
	if (item.kind === "user" || (item.kind === "assistant" && item.entry !== undefined)) li.append(reactionRow(item));
	return li;
}

/** The first line of some text, without Markdown's marks, for a folded card. */
function peek(text) {
	const line = text.split("\n").find((l) => l.trim()) ?? "";
	return line.replace(/^\s*(#+|>|[-*+]|\d+\.)\s+/, "").replace(/[*_`]+/g, "").trim();
}

/* ---------- Reactions ---------- */

const SMILE_PLUS = "M16.9 9.3A7 7 0 1 1 10.7 3M7.5 8.3h.01M11.5 8.3h.01M7 11.8c1.6 1.7 4 1.7 5.6 0M16 1.8v4.4M13.8 4h4.4";
const COPY = "M7.5 7.5h8.5v8.5H7.5zM4 12.5V4h8.5";

/**
 * Under a message: its reactions, and under a reply a button to add one (shown on hover, and always on a touch screen).
 * The agent's reactions on the user's messages are only shown; the user's on a reply take it back when tapped.
 */
function reactionRow(item) {
	const row = Object.assign(document.createElement("div"), { className: "reactions" });
	for (const r of item.reactions ?? []) {
		const mine = item.kind === "assistant" && r.user;
		const chip = Object.assign(document.createElement(mine ? "button" : "span"), { className: "reaction", textContent: r.emoji });
		if (mine) {
			chip.type = "button";
			chip.dataset.mine = "true";
			chip.title = "Take back your reaction";
			chip.addEventListener("click", () => react(item, r.emoji, false));
		} else chip.title = item.kind === "user" ? "The agent reacted" : "";
		row.append(chip);
	}
	if (item.kind === "assistant") {
		const add = memoryIcon("React", SMILE_PLUS, "react-add");
		add.addEventListener("click", (event) => {
			openMessageMenu(item, add.getBoundingClientRect());
			// Opened from the keyboard (a click with no pointer): carry on in the menu.
			if (event.detail === 0) messageMenu.querySelector("button")?.focus();
		});
		row.append(add);
	}
	row.hidden = row.childElementCount === 0;
	return row;
}

function react(item, emoji, on) {
	send(addReaction(state, item.entry, emoji, on));
	scheduleRender();
}

const messageMenu = Object.assign(document.createElement("div"), { className: "message-menu", role: "menu" });
messageMenu.popover = "auto";
document.body.append(messageMenu);
// The arrow keys move through its rows, as in the + menu.
messageMenu.addEventListener("keydown", (event) => {
	if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
	event.preventDefault();
	const rows = [...messageMenu.querySelectorAll("button:not([hidden])")].filter((row) => row.offsetParent);
	const step = event.key === "ArrowDown" ? 1 : -1;
	rows[(rows.indexOf(document.activeElement) + step + rows.length) % rows.length]?.focus();
});

/** The menu of a message, at `at` (a rect: the button's, or the point pressed): emoji for a reply, then Copy. */
function openMessageMenu(item, at) {
	const mine = new Set((item.reactions ?? []).filter((r) => r.user).map((r) => r.emoji));
	const emojiButton = (emoji) => {
		const button = Object.assign(document.createElement("button"), { type: "button", className: "menu-emoji", textContent: emoji });
		button.setAttribute("aria-pressed", String(mine.has(emoji)));
		button.setAttribute("aria-label", mine.has(emoji) ? `Take back ${emoji}` : `React ${emoji}`);
		button.addEventListener("click", () => {
			messageMenu.hidePopover();
			react(item, emoji, !mine.has(emoji));
		});
		return button;
	};
	const parts = [];
	if (item.kind === "assistant" && item.entry !== undefined) {
		const quick = Object.assign(document.createElement("div"), { className: "menu-emojis" });
		const more = Object.assign(document.createElement("div"), { className: "menu-emojis more", hidden: true });
		const toggle = memoryIcon("More reactions", SMILE_PLUS, "menu-more");
		toggle.addEventListener("click", () => {
			more.hidden = !more.hidden;
			toggle.setAttribute("aria-expanded", String(!more.hidden));
			place(at);
		});
		quick.append(...REACTIONS.slice(0, 6).map(emojiButton), toggle);
		more.append(...REACTIONS.slice(6).map(emojiButton));
		parts.push(quick, more);
	}
	const copy = Object.assign(document.createElement("button"), { type: "button", className: "menu-row" });
	copy.innerHTML = `<svg class="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="${COPY}" /></svg><span>Copy</span>`;
	copy.addEventListener("click", async () => {
		messageMenu.hidePopover();
		try {
			await navigator.clipboard.writeText(item.text);
			toast("info", "Copied.");
		} catch {
			toast("error", "Could not copy.");
		}
	});
	parts.push(copy);
	messageMenu.replaceChildren(...parts);
	if (!messageMenu.matches(":popover-open")) messageMenu.showPopover();
	place(at);
}

/** Below `at` if it fits, else above; kept inside the window. */
function place(at) {
	const { width, height } = messageMenu.getBoundingClientRect();
	const margin = 8;
	const left = Math.min(Math.max(margin, at.left), innerWidth - width - margin);
	const top = at.bottom + margin + height <= innerHeight - margin ? at.bottom + margin : Math.max(margin, at.top - margin - height);
	messageMenu.style.left = `${left}px`;
	messageMenu.style.top = `${top}px`;
}

const menuItem = (target) => {
	const li = target.closest?.(".item.user, .item.assistant");
	const item = li && itemOf.get(li);
	return item && (item.kind === "user" || item.entry !== undefined) ? { li, item } : undefined;
};
const pointRect = (x, y) => ({ left: x, right: x, top: y, bottom: y });

// A long press on Android opens a message's menu (it arrives as a touch "contextmenu"); a right-click with a mouse keeps the
// browser's own menu. A link keeps the browser's own too.
els.log.addEventListener("contextmenu", (event) => {
	if (event.pointerType !== "touch") return;
	const found = !event.target.closest("a, img, video, audio") && menuItem(event.target);
	if (!found) return;
	event.preventDefault();
	openMessageMenu(found.item, pointRect(event.clientX, event.clientY));
});

// A long press on a phone. One that moves is a scroll; the browser's own text selection cancels it.
let press;
els.log.addEventListener("pointerdown", (event) => {
	if (event.pointerType !== "touch") return;
	const found = menuItem(event.target);
	if (!found || event.target.closest("a, button, summary, video, audio")) return;
	clearTimeout(press?.timer);
	press = {
		x: event.clientX,
		y: event.clientY,
		timer: setTimeout(() => {
			press = undefined;
			getSelection()?.removeAllRanges();
			openMessageMenu(found.item, pointRect(event.clientX, event.clientY));
		}, 450),
	};
});
els.log.addEventListener("pointermove", (event) => {
	if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) {
		clearTimeout(press.timer);
		press = undefined;
	}
});
for (const type of ["pointerup", "pointercancel"]) {
	els.log.addEventListener(type, () => {
		clearTimeout(press?.timer);
		press = undefined;
	});
}

// Imported here, next to its one use, so this change stays apart from others to the import line above.
import { groupTools } from "./state.js";

function renderTranscript() {
	const items = groupTools(transcript(state));
	const keep = new Set();
	let previous = null;
	for (const item of items) {
		const key = String(item.id);
		keep.add(key);
		const signature = JSON.stringify(item);
		let entry = rendered.get(key);
		if (!entry || entry.signature !== signature) {
			const wasOpen = entry?.el.querySelector("details")?.open;
			const el = renderItem(item);
			if (wasOpen !== undefined && item.kind !== "tool" && !(item.kind === "tools" && item.active)) el.querySelector("details") && (el.querySelector("details").open = wasOpen);
			if (entry) entry.el.replaceWith(el);
			entry = { el, signature };
			rendered.set(key, entry);
		}
		const expectedNext = previous ? previous.nextSibling : els.log.firstChild;
		if (entry.el !== expectedNext) els.log.insertBefore(entry.el, expectedNext);
		previous = entry.el;
	}
	for (const [key, entry] of rendered) {
		if (!keep.has(key)) {
			entry.el.remove();
			rendered.delete(key);
		}
	}
	els.empty.hidden = items.length > 0 || state.busy;
	const kind = state.focusId === MAIN_CONVERSATION ? "main" : state.focus.kind === "temp" ? "temp" : state.focus.kind === "agent" ? "agent" : "thread";
	// An agent's says its name, so it is drawn again for another agent's.
	const emptyKey = kind === "agent" ? `agent:${state.focus.title}` : kind;
	if (els.empty.dataset.kind !== emptyKey) {
		els.empty.dataset.kind = emptyKey;
		$("empty-title").textContent = { main: "Nothing here yet.", thread: "What can I help with?", temp: "What can Main help with?", agent: `What can ${state.focus.title || "this agent"} help with?` }[kind];
		// What "temporary" honestly means (docs/threads.md §7): kept out of memory, the chat list and search; its words are
		// in storage until the next sweep, about a day at most.
		$("empty-text").textContent = {
			main: "Ask anything. Your agent keeps working after you close this tab, and its tools run on your Mac while it's awake.",
			thread: "A new chat starts fresh: it has your instructions and skills, not the main chat's memory.",
			temp: "Nothing said here goes into Main's memory, your chats or search. Once it ends, it's deleted from storage within about a day.",
			agent: "Its own ongoing chat: it has your instructions and skills, not Main's memory, and runs on its own model and tools.",
		}[kind];
	}
}

/** The machines tools can run on: the Mac always (the server lists only those connected, so a missing one is asleep), then the others. */
const DEVICE_ICONS = {
	mac: "M4.5 5h11a1 1 0 0 1 1 1v7h-13V6a1 1 0 0 1 1-1ZM2 13h16l-1 2H3Z",
	cloud: "M6 15.5a3.5 3.5 0 0 1-.4-7A4.5 4.5 0 0 1 14.3 7.5 3.5 3.5 0 0 1 14 15.5Z",
};

function renderDevices() {
	const mac = state.runners.find((runner) => runner.runnerId === "mac");
	const others = state.runners.filter((runner) => runner.runnerId !== "mac");
	const rows = [{ runner: mac, id: "mac", name: "Mac" }, ...others.map((runner) => ({ runner, id: runner.runnerId, name: runner.runnerId === "cloud" ? "Cloud" : runner.hostname }))];
	els.devices.replaceChildren(
		sideHeading("Devices"),
		...rows.map(({ runner, id, name }) => {
			const deviceState = !connected ? "unknown" : runner?.online ? "online" : "offline";
			const row = sideRow("div", DEVICE_ICONS[id] ?? DEVICE_ICONS.mac, name, ["device-state", !connected ? "…" : runner?.online ? "online" : id === "cloud" ? "stopped" : "asleep"]);
			row.classList.add("device");
			row.dataset.state = deviceState;
			row.title = runner?.online ? `Tools run on ${runner.hostname}` : id === "mac" ? "Tools are unavailable until your Mac wakes up" : `${name} is off`;
			return row;
		}),
	);
}

function renderStatus() {
	const mac = macRunner(state);
	const macState = !connected ? "unknown" : mac?.online ? "online" : "offline";
	els.connection.hidden = connected;
	els.connectionLabel.textContent = outbox.size ? `Connecting · ${outbox.size} unsent` : "Connecting";
	renderDevices();
	// Another machine (or none) serves the folders now: the listed tree is stale, so list it again when it is in view.
	if (macState !== document.body.dataset.mac && !files.panel.hidden) void loadTree();
	document.body.dataset.mac = macState;

	const current = state.agent?.model ? `${state.agent.model.provider}/${state.agent.model.modelId}` : "";
	// The server's short list, without models whose sign-in on the Mac is broken; the current model stays selectable
	// even when it isn't on it, or is one of those.
	const choices = pickerChoices(state.choices, current);
	// Who answers the chosen model now: through the Mac, or a fallback while it can't (it changes as the Mac comes and goes).
	const path = answerPath(state);
	const signature = pickerSignature(choices, current, path);
	if (els.model.dataset.signature !== signature) {
		els.model.replaceChildren(
			...choices.map((choice) => {
				const option = document.createElement("option");
				option.value = choice.value;
				const standIns = choice.fallbacks?.length ? choice.fallbacks.join(", then ") : "another model";
				if (choice.value === current && path.kind === "fallback") {
					// Short, for a phone's top bar; who stands in is in the title and on the answers.
					option.textContent = `${choice.label} · ${path.state}`;
					option.title = `${choice.value}: ${path.why}, so ${path.standIn ?? "a fallback"} answers ${path.until ?? "until it can run there"}${path.reason ? ` (the Mac said: ${path.reason})` : ""}`;
				} else {
					option.textContent = choice.viaMac ? `${choice.label} · via Mac` : choice.label;
					option.title = choice.viaMac ? `${choice.value}: your ChatGPT login on the Mac; while the Mac can't, ${standIns} answers` : choice.value;
				}
				return option;
			}),
		);
		els.model.value = current;
		els.modelWrap.dataset.path = path.kind;
		els.modelWrap.title = els.model.selectedOptions[0]?.title ?? "";
		els.model.dataset.signature = signature;
	}
	els.modelWrap.hidden = !connected;
	if (connected) fitModel();
}

function renderComposer() {
	const busy = state.busy;
	document.body.dataset.busy = String(busy);
	els.working.hidden = !busy;
	// An arrow either way; while busy it steers, and turns the live color to say so.
	els.send.setAttribute("aria-label", busy ? "Steer" : "Send");
	els.send.title = busy ? "Steer: add this to the current task after its next step" : "Send";
	els.queue.hidden = !busy;
	els.note.hidden = busy;
	els.voice.hidden = busy || !voiceSupported;
	els.stop.hidden = !busy;
	const temporary = state.focus.kind === "temp";
	// An agent's chat: over today's limit or paused, it runs only when the user sends (docs/threads.md §18.3), said above the input.
	const agent = shownAgent();
	const agentHint = agent && !busy ? agentComposerHint(agent.agent, agent.title) : "";
	// A broken sign-in on the Mac keeping the chosen model off it, and how to bring it back: the picker's tooltip says
	// it too, but a phone can't hover.
	const hint = [agentHint === `Message ${agent?.title}` ? "" : agentHint, connected ? pathNote(answerPath(state)) : ""].filter(Boolean).join(" ");
	els.composerHint.hidden = !hint;
	els.composerHint.textContent = hint;
	els.input.placeholder = busy ? "Steer the current task, or queue a follow-up" : temporary ? "Message Main (temporary)" : agent ? `Message ${agent.title}` : state.focusId === MAIN_CONVERSATION ? "Message Main" : "Ask anything";
	// A temporary chat's composer is dashed, as its pill above the chat (TempActive.dc.html).
	els.composer.classList.toggle("composer-temp", temporary);
	renderSend();
}

/** Idle with nothing to send, the microphone takes Send's place as the filled button; once there is, Send is back. */
function renderSend() {
	const something = els.input.value.trim() !== "" || photos.length > 0 || attachments.length > 0;
	els.send.hidden = !state.busy && voiceSupported && !something;
	els.voice.classList.toggle("primary", !something);
}

/* Outward actions the agent wants to take, waiting for the user's OK (src/approvals/). */
let approvalsSignature = "";
// Kept across renders, so a card someone is reading keeps its open details and its deadline when another arrives.
const approvalCards = new Map();
const dismissedApprovals = new Set();

function renderApprovals() {
	const pending = (state.approvals ?? []).filter((a) => !dismissedApprovals.has(a.id));
	// A card that parks (the agent stopped waiting) is drawn again, with its note; a cloud wake's, when the Mac comes or
	// goes (its line says where tools run).
	const macOnline = macRunner(state) !== undefined;
	const signature = `${macOnline}|${pending.map((a) => `${a.id}:${a.parkedAt ?? ""}`).join()}`;
	if (signature === approvalsSignature) return;
	approvalsSignature = signature;
	for (const [id, card] of approvalCards) if (!pending.some((a) => a.id === id && Boolean(a.parkedAt) === card.parked) || (card.macOnline !== undefined && card.macOnline !== macOnline)) approvalCards.delete(id);
	els.approvals.hidden = pending.length === 0;
	els.approvals.replaceChildren(
		...pending.map((approval) => {
			if (!approvalCards.has(approval.id)) approvalCards.set(approval.id, approvalCard(approval));
			return approvalCards.get(approval.id);
		}),
	);
}

function approvalCard(approval) {
	if (approval.kind === "agent") return agentProposalCard(approval);
	if (approval.kind === "cloud-wake") return cloudWakeCard(approval);
	const ci = approval.ci;
	const card = document.createElement("article");
	card.className = ci ? "approval approval-ci" : "approval";
	const el = (tag, className, textContent) => Object.assign(document.createElement(tag), { className, textContent });
	const schedule = approval.kind === "schedule";
	// A dedicated agent's (docs/threads.md §18.7): "<agent> wants to …", its tile, and Allow once / Always allow for it / Deny.
	const view = approvalView(approval, state.summaries);
	// An integration's post: the post first, what it answers, its cost, then the call in full folded (state.js approvalLead).
	const lead = approvalLead(approval);
	const title = el("p", "approval-what", view ? "" : ci ? `Allow pushes to ${ci.repo}?` : approval.what);
	if (view) {
		const tile = el("span", "agent-avatar agent-tile approval-tile");
		tile.setAttribute("aria-hidden", "true");
		paintAvatar(tile, view.agent);
		title.append(tile, el("b", "", view.agent.name), ` wants to ${view.wants}`);
		card.classList.add("approval-agent");
	}
	// What it acts on (a repository and PR title, a command), cut to the line's end until the card is opened.
	// The opened card wraps it, so a long one (a post or command on one line) is cut here: the detail below has all of it.
	// Its post's start while folded; opened, the post itself follows, whole.
	if (lead) title.append(el("span", "approval-peek approval-peek-post", `: ${lead.peek}`));
	else if (!ci && !schedule && approval.detail) {
		const line = peek(approval.detail).replace(/:$/, "");
		title.append(" ", el("span", "approval-peek", line.length > 200 ? `${line.slice(0, 200)}…` : line));
	}
	// Asked in a thread: which one, above the question.
	if (approval.conversationTitle && !view) title.prepend(el("span", "approval-chat", approval.conversationTitle));
	// The card is one line, its question and buttons; the chevron (or a tap on the question) shows what it is about.
	const body = [];
	if (ci) {
		body.push(
			el("p", "approval-note", "CI can run agent-written code with repository tokens or secrets, and the agent pushes any branch that isn't protected. Allow only if CI does not run on the agent's branches and PRs, or uses a read-only token and no secrets."),
			el("p", "approval-note approval-muted", "This lasts until the workflow files change, then you are asked again. Repository settings and secrets are not checked: revoke if those change. Deny hides this request for a day."),
		);
		// Each link opens the workflow files at a commit that has them, the version the approval covers.
		const links = ci.links ?? [{ label: "default branch", url: `https://github.com/${ci.repo}/tree/HEAD/.github/workflows` }];
		const review = el("p", "approval-links", "Review workflows: ");
		links.forEach(({ label, url }, i) => {
			if (i > 0) review.append(" · ");
			review.append(Object.assign(el("a", "", label), { href: url, target: "_blank", rel: "noopener noreferrer" }));
		});
		body.push(review);
		const details = document.createElement("details");
		const inventory = ci.versions
			? [`Active: ${ci.active.join(", ")}`, `Workflow files on branches and tags:`, ...ci.versions.map((line) => `- ${line}`)].join("\n")
			: approval.detail;
		details.append(el("summary", "", "Workflows and versions"), el("pre", "approval-detail", inventory));
		body.push(details);
	} else if (lead) {
		// All of it as text: the quote is other people's words, and its link one the server checked is to the integration.
		body.push(el("p", "approval-lead", lead.text));
		if (lead.quote) {
			const quote = el("div", "approval-quote");
			const head = el("p", "approval-quote-head", lead.quote.label);
			if (lead.quote.url) head.append(" ", Object.assign(el("a", "", "↗"), { href: lead.quote.url, target: "_blank", rel: "noopener noreferrer", title: "Open it" }));
			quote.append(head, el("blockquote", "", lead.quote.text));
			body.push(quote);
		}
		if (lead.cost) body.push(el("p", lead.cost.warn ? "approval-note approval-warn" : "approval-note approval-muted", lead.cost.text));
		for (const note of lead.notes) body.push(el("p", "approval-note approval-muted", note));
		// What approving sends, every argument as the server built it.
		const exact = document.createElement("details");
		exact.className = "approval-exact";
		exact.append(el("summary", "", "Exact request"), el("pre", "approval-detail", approval.detail));
		body.push(exact);
	} else if (approval.detail) body.push(el("pre", "approval-detail", approval.detail));
	// Approving a parked request means something else, so that stays in view.
	const parked = approval.parkedAt ? el("p", "approval-note approval-muted", "The agent stopped waiting. Approving picks the task up again.") : undefined;
	const more = body.length > 0 ? memoryIcon("Details", "M7.5 5l5 5-5 5", "approval-more") : undefined;
	const folded = el("div", "approval-body");
	folded.append(...body);
	const fold = (open) => {
		folded.hidden = !open;
		card.classList.toggle("approval-open", open || !more);
		more?.setAttribute("aria-expanded", String(open));
	};
	fold(false);
	more?.addEventListener("click", () => fold(folded.hidden));
	if (more) {
		title.addEventListener("click", () => fold(folded.hidden));
		title.classList.add("approval-toggle");
	}
	// A plain push may be allowed for good: No, Allow (this once), Always (every plain push from now on, on any machine).
	const push = !view && !ci && approval.kind === "push";
	const label = (action, fallback) => view?.buttons.find((button) => button.action === action)?.label ?? fallback;
	const deny = el("button", "ghost approval-deny", label("deny", push ? "No" : "Deny"));
	const approve = el("button", "primary", label("once", ci ? "Allow pushes" : push ? "Allow" : "Approve"));
	const offered = view?.buttons.find((button) => button.action === "always");
	const always = push || offered ? el("button", "ghost", offered?.label ?? "Always") : undefined;
	if (always) always.title = offered?.title ?? "Allow plain pushes from now on, without asking (revoke in Settings)";
	// Change it: denied, and the chat that asked gets "Change the reply to @alice: " to finish.
	const change = lead?.change ? el("button", "ghost", label("change", "Change it")) : undefined;
	if (change) change.title = view?.buttons.find((button) => button.action === "change")?.title ?? "Deny this, and say what to change";
	// An agent's in the mockups' order: Allow once, Always allow for it, Change it, Deny. Main's as they were.
	const buttons = view ? [approve, ...(always ? [always] : []), ...(change ? [change] : []), deny] : [deny, ...(change ? [change] : []), ...(always ? [always] : []), approve];
	for (const button of buttons) button.type = "button";
	const actions = el("div", "approval-actions");
	actions.append(...buttons);
	// Answered elsewhere, or a repository approval past its deadline: the buttons would do nothing.
	const gone = () => {
		if (card.classList.contains("approval-gone")) return;
		card.classList.add("approval-gone");
		title.textContent = ci ? `The request to push to ${ci.repo} expired. Ask the agent to push again.` : "No longer waiting for an answer.";
		title.classList.remove("approval-toggle");
		for (const node of [more, folded, parked]) node?.remove();
		const dismiss = el("button", "ghost", "Dismiss");
		dismiss.type = "button";
		dismiss.addEventListener("click", () => {
			dismissedApprovals.add(approval.id);
			renderApprovals();
		});
		actions.replaceChildren(dismiss);
	};
	const decide = (yes, forGood = false) => async () => {
		for (const button of buttons) button.disabled = true;
		if (schedule) {
			// Approve says what the user would type, so the agent hears it too; Deny just drops the proposal.
			// To the main chat, whose tools proposed it, whichever chat is shown.
			// It steers the main chat's run, as typing it there would; while a thread is shown, `state.busy` is the thread's.
			if (yes) send({ type: "submit", text: `confirm schedule ${approval.code}`, conversationId: MAIN_CONVERSATION, steer: state.focusId === MAIN_CONVERSATION && state.busy, requestId: crypto.randomUUID() });
			else {
				// Only a 404 means it is gone; on any other failure the proposal still waits, so the buttons come back.
				await api(`/jobs/proposals/${encodeURIComponent(approval.code)}`, { method: "DELETE" }).catch((error) => {
					if (error.status === 404) gone();
					else for (const button of buttons) button.disabled = false;
				});
			}
			return;
		}
		const headers = { "content-type": "application/json", ...(memoryToken ? { authorization: `Bearer ${memoryToken}` } : {}) };
		const response = await fetch(`/approvals/${encodeURIComponent(approval.id)}`, { method: "POST", headers, body: JSON.stringify({ approve: yes, always: forGood }) }).catch(() => undefined);
		if (response?.status === 404) gone();
		else if (!response?.ok) for (const button of buttons) button.disabled = false;
		else if (forGood && view) {
			if (agentSheet?.id === view.agent.id) void reloadAgentGrants(agentSheet).catch(() => {});
		} else if (forGood) void loadGrants();
		return response?.ok === true;
	};
	deny.addEventListener("click", decide(false));
	approve.addEventListener("click", decide(true));
	always?.addEventListener("click", decide(true, true));
	// Only once the denial is in: a card answered elsewhere meanwhile leaves the composer alone.
	change?.addEventListener("click", async () => {
		if (await decide(false)()) composeIn(lead.change.conversationId, lead.change.text);
	});
	const row = el("div", "approval-row");
	row.append(...(more ? [more] : []), title, actions);
	card.append(row, ...(parked ? [parked] : []), ...(body.length ? [folded] : []));
	card.parked = Boolean(approval.parkedAt);
	// The deadline's length, timed from now: the server's clock and this device's may disagree, and late is safe (the
	// server refuses a late answer and the card turns into this notice then).
	if (approval.expiresAt) setTimeout(gone, Math.max(0, approval.expiresAt - approval.at));
	return card;
}

/**
 * Put `text` in chat `id`'s composer and go there, the cursor after it: Change it on an approval card ("Change the
 * reply to @alice: "), for the user to finish. What was typed there already is kept, before it.
 */
function composeIn(id, text) {
	const typed = (state.focusId === id ? els.input.value : (drafts.get(id)?.text ?? "")).trim();
	const value = typed ? `${typed}\n\n${text}` : text;
	let done = false;
	const ready = () => {
		if (done || state.focusId !== id) return;
		done = true;
		window.removeEventListener("hashchange", ready);
		els.input.value = value;
		autosize();
		renderSend();
		els.input.focus();
		els.input.setSelectionRange(value.length, value.length);
	};
	if (state.focusId === id) return ready();
	drafts.set(id, { photos: [], attachments: [], ...drafts.get(id), text: value });
	// route() opens it now, or on the hashchange the URL's move fires (its listener came first, so the chat is shown).
	window.addEventListener("hashchange", ready, { once: true });
	goToChat(id);
	ready();
}

/**
 * The agent asks to wake the cloud machine after a failed start (src/agent-do.ts `askWake`): one card whichever chat
 * asked, with when and why it failed, where tools run meanwhile, and Wake it / Not now (`POST /approvals/<id>`).
 */
function cloudWakeCard(approval) {
	const el = (tag, className, textContent) => Object.assign(document.createElement(tag), { className, textContent });
	const macOnline = macRunner(state) !== undefined;
	const view = cloudWakeView(approval, macOnline);
	const card = el("article", "approval approval-open approval-wake");
	const title = el("p", "approval-what", view.title);
	const [wake, notNow] = view.buttons.map(({ action, label }) => {
		const button = el("button", action === "once" ? "primary" : "ghost approval-deny", label);
		button.type = "button";
		return button;
	});
	const actions = el("div", "approval-actions");
	actions.append(notNow, wake);
	const row = el("div", "approval-row");
	row.append(title, actions);
	const lines = view.lines.map((line, i) => el("p", i === 0 ? "approval-note" : "approval-note approval-muted", line));
	const parked = approval.parkedAt ? el("p", "approval-note approval-muted", "The agent stopped waiting. Wake it picks the task up again.") : undefined;
	card.append(row, ...lines, ...(parked ? [parked] : []));
	const gone = () => {
		if (card.classList.contains("approval-gone")) return;
		card.classList.add("approval-gone");
		title.textContent = "No longer waiting for an answer.";
		for (const node of [...lines, parked]) node?.remove();
		const dismiss = el("button", "ghost", "Dismiss");
		dismiss.type = "button";
		dismiss.addEventListener("click", () => {
			dismissedApprovals.add(approval.id);
			renderApprovals();
		});
		actions.replaceChildren(dismiss);
	};
	const decide = (yes) => async () => {
		wake.disabled = notNow.disabled = true;
		const headers = { "content-type": "application/json", ...(memoryToken ? { authorization: `Bearer ${memoryToken}` } : {}) };
		const response = await fetch(`/approvals/${encodeURIComponent(approval.id)}`, { method: "POST", headers, body: JSON.stringify({ approve: yes }) }).catch(() => undefined);
		if (response?.status === 404) gone();
		else if (!response?.ok) {
			wake.disabled = notNow.disabled = false;
			toast("error", cloudWakeAnswerError(response?.status));
		}
	};
	wake.addEventListener("click", decide(true));
	notNow.addEventListener("click", decide(false));
	card.parked = Boolean(approval.parkedAt);
	card.macOnline = macOnline;
	return card;
}

/**
 * Main's proposal (docs/threads.md §18.2, §18.9), as the mockup has it (Proposal.dc.html): a new agent with every field
 * and Main's brief, or an edit of one as a diff. Approve and Reject answer it (`POST /agents/drafts/<code>`); Edit opens
 * the New agent form prefilled, whose Create is the approval.
 */
function agentProposalCard(approval) {
	const el = (tag, className, textContent) => Object.assign(document.createElement(tag), { className, ...(textContent === undefined ? {} : { textContent }) });
	const edit = approval.edit;
	const shown = edit ?? approval.agent ?? {};
	const card = el("article", "approval agent-proposal");
	card.setAttribute("aria-label", edit ? `New settings for ${shown.name}` : "Proposed agent");
	const tile = el("span", "agent-avatar agent-proposal-tile");
	paintAvatar(tile, shown);
	const words = el("span", "agent-proposal-words");
	words.append(el("span", "agent-proposal-kicker", edit ? "New settings · needs your approval" : "New agent · needs your approval"), el("span", "agent-proposal-name", shown.name ?? ""));
	const head = el("div", "agent-proposal-head");
	head.append(tile, words);
	const parts = [head];
	const grid = el("div", "agent-proposal-grid");
	if (edit) {
		// A gate changed alone reads with the schedule the agent has now.
		const current = state.summaries.find((r) => r.agent?.id === edit.agentId)?.agent ?? agentRecords.get(edit.agentId);
		for (const row of agentEditRows(edit, state.choices, current)) {
			const change = el("span", "agent-proposal-change");
			change.append(el("s", "agent-proposal-before", row.before), el("span", "agent-proposal-arrow", " → "), el("span", "", row.after));
			grid.append(el("span", "agent-proposal-label", row.label), change);
		}
		parts.push(grid);
	} else {
		parts.push(el("p", "agent-proposal-purpose", shown.purpose ?? ""));
		for (const row of agentProposalRows(shown, state.choices)) {
			grid.append(el("span", "agent-proposal-label", row.label));
			if (!row.chips) grid.append(el("span", "", row.text));
			else {
				const chips = el("span", "agent-proposal-chips");
				chips.append(...row.chips.map((chip) => el("span", "agent-proposal-chip", chip)));
				grid.append(chips);
			}
		}
		const brief = el("details", "agent-proposal-brief");
		brief.append(el("summary", "", "Brief from Main (what it will know)"), el("p", "", shown.brief ?? ""));
		parts.push(grid, brief);
	}
	const approve = el("button", "primary", "Approve");
	const change = !edit ? el("button", "ghost", "Edit") : undefined;
	const reject = el("button", "ghost agent-proposal-reject", "Reject");
	const buttons = [approve, ...(change ? [change] : []), reject];
	for (const button of buttons) button.type = "button";
	const actions = el("div", "agent-proposal-actions");
	actions.append(...buttons);
	parts.push(actions);
	const gone = (text = "No longer waiting for an answer.") => {
		if (card.classList.contains("approval-gone")) return;
		card.classList.add("approval-gone");
		const dismiss = el("button", "ghost", "Dismiss");
		dismiss.type = "button";
		dismiss.addEventListener("click", () => {
			dismissedApprovals.add(approval.id);
			renderApprovals();
		});
		const line = el("p", "approval-what", text);
		const row = el("div", "approval-row");
		row.append(line, el("div", "approval-actions"));
		row.lastChild.append(dismiss);
		card.replaceChildren(row);
	};
	const decide = (decision) => async () => {
		for (const button of buttons) button.disabled = true;
		try {
			const answer = await api(`/agents/drafts/${encodeURIComponent(approval.code)}`, { method: "POST", body: JSON.stringify({ decision }) });
			if (answer.agent) {
				agentRecords.set(answer.agent.id, answer.agent);
				toast("info", edit ? `Changed ${answer.agent.name}.` : `Made ${answer.agent.name}.`);
			}
		} catch (error) {
			// Only a 404 means it is gone; on any other failure it still waits, so the buttons come back.
			if (error.status === 404) gone();
			else {
				for (const button of buttons) button.disabled = false;
				toast("error", `Couldn't answer Main's proposal: ${error.message ?? error}`);
			}
		}
	};
	approve.addEventListener("click", decide("approve"));
	reject.addEventListener("click", decide("reject"));
	change?.addEventListener("click", () => openAgentSheet("proposal", undefined, approval));
	card.append(...parts);
	card.parked = false;
	if (approval.expiresAt) setTimeout(gone, cardWait(approval, Date.now()));
	return card;
}

/* Live tickers pinned under the bar (src/ticker/): a scoreboard card each; the chevron folds one to its headline, × stops it. */
let tickersSignature = "";
/** Cards the user folded, and cards listing every event; kept here because a new update rebuilds the card. */
const foldedTickers = new Set();
const allEventsTickers = new Set();

/** The server's clock, as this device reads it: the cards' times are the server's. */
const serverNow = () => Date.now() - (state.tickerSkew ?? 0);

function renderTickers() {
	const cards = pinnedTickers(state.tickers, serverNow());
	const signature = JSON.stringify(cards);
	if (signature === tickersSignature) return;
	tickersSignature = signature;
	for (const set of [foldedTickers, allEventsTickers]) for (const id of set) if (!cards.some((card) => card.id === id)) set.delete(id);
	els.tickers.hidden = cards.length === 0;
	els.tickers.replaceChildren(...cards.map(tickerCard));
}

const CHEVRON = `<svg class="icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M5.5 8l4.5 4.5L14.5 8" /></svg>`;
const CROSS = `<svg class="icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M5.5 5.5l9 9M14.5 5.5l-9 9" /></svg>`;

function tickerCard(card) {
	const el = (tag, className, textContent = "") => Object.assign(document.createElement(tag), { className, textContent });
	const shown = tickerView(card, serverNow());
	const article = el("article", "ticker");
	article.dataset.tone = shown.badge.tone;

	// Header: state, title, how fresh, fold, stop.
	const head = el("div", "ticker-head");
	const badgeEl = el("span", "ticker-badge");
	if (shown.badge.live) badgeEl.append(Object.assign(el("span", "ticker-dot"), { ariaHidden: "true" }));
	badgeEl.append(shown.badge.text);
	const ago = el("span", "ticker-ago", shown.updated);
	ago.dataset.at = String(card.updatedAt ?? "");
	const fold = el("button", "ticker-fold");
	fold.type = "button";
	fold.innerHTML = CHEVRON;
	const close = el("button", "ticker-close");
	close.type = "button";
	const label = card.ended ? "Dismiss" : "Stop this ticker";
	close.setAttribute("aria-label", label);
	close.title = label;
	close.innerHTML = CROSS;
	head.append(badgeEl, ago, fold, close);
	const title = el("h3", "ticker-title", shown.title);

	// The scoreboard: one row per side, else the headline; a folded card keeps only the headline.
	const board = el("div", "ticker-board");
	if (shown.teams.length > 0) {
		const rows = el("ul", "ticker-teams");
		for (const team of shown.teams) {
			const row = el("li", "ticker-team");
			if (team.active) row.dataset.active = "";
			if (team.winner) row.dataset.winner = "";
			const who = el("span", "ticker-who");
			who.append(el("span", "ticker-name", team.name));
			if (team.detail) who.append(el("span", "ticker-detail", team.detail));
			// "73/2" is a score, "yet to bat" a sentence: the sentence doesn't get the big numerals.
			row.append(who, el("span", /\d/.test(team.score ?? "") ? "ticker-score" : "ticker-score ticker-score-text", team.score ?? "–"));
			rows.append(row);
		}
		board.append(rows);
	} else {
		board.append(el("p", "ticker-headline", shown.headline));
	}
	const summary = el("p", "ticker-summary", shown.headline);
	const more = el("div", "ticker-more");
	if (shown.lines.length > 0) {
		const lines = el("ul", "ticker-lines");
		lines.append(...shown.lines.map((line) => el("li", "", line)));
		more.append(lines);
	}
	if (shown.note) more.append(el("p", "ticker-note", shown.note));
	if (shown.events.length > 0) {
		const section = el("div", "ticker-latest");
		section.append(el("p", "ticker-eyebrow", "Latest"));
		const events = el("ol", "ticker-events");
		const list = () => {
			const every = allEventsTickers.has(card.id);
			events.replaceChildren(...shown.events.slice(0, every ? undefined : EVENTS_SHOWN).map((event) => el("li", event.big ? "ticker-big" : "", event.text)));
		};
		list();
		section.append(events);
		if (shown.events.length > EVENTS_SHOWN) {
			const all = el("button", "ticker-all");
			all.type = "button";
			const text = () => {
				all.textContent = allEventsTickers.has(card.id) ? "Show less" : `Show all ${shown.events.length}`;
				all.setAttribute("aria-expanded", String(allEventsTickers.has(card.id)));
			};
			text();
			all.addEventListener("click", () => {
				if (allEventsTickers.has(card.id)) allEventsTickers.delete(card.id);
				else allEventsTickers.add(card.id);
				list();
				text();
			});
			section.append(all);
		}
		more.append(section);
	}
	if (shown.error) more.append(el("p", "ticker-error", shown.error));

	const folded = (yes) => {
		article.classList.toggle("ticker-folded", yes);
		board.hidden = yes && shown.teams.length > 0;
		summary.hidden = !(yes && shown.teams.length > 0);
		more.hidden = yes || !shown.more;
		fold.setAttribute("aria-expanded", String(!yes));
		fold.setAttribute("aria-label", yes ? "Show the whole card" : "Fold to one line");
		fold.title = yes ? "Show the whole card" : "Fold to one line";
		if (yes) foldedTickers.add(card.id);
		else foldedTickers.delete(card.id);
	};
	folded(shown.more && foldedTickers.has(card.id));
	if (shown.more) fold.addEventListener("click", () => folded(!article.classList.contains("ticker-folded")));
	else fold.hidden = true;

	// Stopping a running ticker takes a second tap within a few seconds; an ended card just goes.
	let armed;
	close.addEventListener("click", () => {
		if (!card.ended && armed === undefined) {
			close.classList.add("ticker-armed");
			close.replaceChildren(document.createTextNode("Stop?"));
			close.setAttribute("aria-label", "Tap again to stop");
			armed = setTimeout(() => {
				armed = undefined;
				tickersSignature = "";
				renderTickers();
			}, 4000);
			return;
		}
		clearTimeout(armed);
		close.disabled = true;
		send({ type: "ticker_stop", id: card.id, requestId: crypto.randomUUID() });
	});
	article.append(head, title, board, summary, more);
	return article;
}

/** "updated 12s ago" moves on between updates; an ended card's time ends its pin. */
setInterval(() => {
	if (!state.tickers?.length) return;
	if (pinnedTickers(state.tickers, serverNow()).length !== els.tickers.childElementCount) return renderTickers();
	for (const span of els.tickers.querySelectorAll(".ticker-ago")) {
		const at = Number(span.dataset.at);
		if (at) span.textContent = tickerView({ title: "", updatedAt: at }, serverNow()).updated;
	}
}, 5000);

function renderNotices() {
	const fresh = state.notices.filter((n) => Date.now() - n.at < 30000).slice(-3);
	els.notices.replaceChildren(
		...fresh.map((n) => {
			const div = document.createElement("div");
			div.className = "notice";
			div.dataset.level = n.level;
			div.textContent = n.text;
			return div;
		}),
	);
}

let meterSignature = "";

function renderMeter() {
	const m = meter(state);
	els.meter.hidden = m.total === 0 && m.context === undefined;
	// Just the context closed; what the chat has cost shows when it opens. Before the first answer there's no context
	// yet, so the cost stands in.
	const summary = m.context !== undefined ? `context ${tokens(m.context)}` : `${money(m.total)} this chat`;
	const signature = summary + m.total + m.lastCost + m.models.map((x) => x.key + x.cost).join() + m.memory;
	if (signature === meterSignature) return;
	meterSignature = signature;
	els.meterSummary.textContent = summary;
	els.meterSummary.title = m.lastModel ? `Last answer by ${m.lastModel}` : "";
	els.meterModels.replaceChildren(
		spendRow("this chat", money(m.total)),
		...(m.lastCost !== undefined ? [spendRow("last answer", money(m.lastCost))] : []),
		...m.models.map((x) => {
			const li = document.createElement("li");
			const name = document.createElement("span");
			name.textContent = x.key;
			const nums = document.createElement("span");
			nums.textContent = `${tokens(x.input)} in · ${tokens(x.output)} out · ${money(x.cost)}`;
			li.append(name, nums);
			return li;
		}),
		// Memory's compactor: it summarizes every message in the background, outside the chat's own model calls.
		...(m.memory > 0 ? [spendRow("memory summaries", money(m.memory))] : []),
	);
}

function spendRow(label, amount) {
	const li = document.createElement("li");
	const name = document.createElement("span");
	name.textContent = label;
	const nums = document.createElement("span");
	nums.textContent = amount;
	li.append(name, nums);
	return li;
}

function render() {
	renderTranscript();
	renderStatus();
	refreshAgentModels();
	renderComposer();
	renderMeter();
	renderNotices();
	renderApprovals();
	renderTickers();
	renderChats();
	if (stickToBottom) els.scroller.scrollTop = els.scroller.scrollHeight;
}

setInterval(renderNotices, 5000);

/* ---------- Usage: what the models cost, by model and by day ---------- */

const usageUi = { panel: $("usage"), status: $("usage-status"), body: $("usage-body"), view: { days: 30, metric: "cost", day: undefined }, report: undefined, asked: 0 };

async function loadUsage() {
	// Only the latest request draws: switching periods quickly must not let an older answer land last.
	const asked = ++usageUi.asked;
	usageUi.status.textContent = usageUi.report ? "" : "Loading…";
	try {
		const report = await memoryApi(`/usage?days=${usageUi.view.days}`);
		if (asked !== usageUi.asked) return;
		usageUi.report = report;
		usageUi.status.textContent = "";
		drawUsage();
	} catch (error) {
		if (asked === usageUi.asked) usageUi.status.textContent = `Could not load usage: ${error.message ?? error}`;
	}
}

function drawUsage() {
	if (!usageUi.report) return;
	// Today is picked first: it is the day most likely to be asked about.
	usageUi.view.day ??= usageUi.report.days.at(-1);
	renderUsage(usageUi.body, usageUi.report, usageUi.view, {
		days: (n) => {
			usageUi.view.days = n;
			usageUi.view.day = undefined;
			void loadUsage();
		},
		metric: (key) => {
			usageUi.view.metric = key;
			drawUsage();
		},
	});
}

/* ---------- Memory panel: what the agent remembers, with correct and forget ---------- */

// Imported here, next to its use, so this change stays apart from others to the import line above.
import { parseMemoryView } from "./state.js";

const memoryUi = {
	panel: $("memory"),
	stats: $("memory-stats"),
	compact: $("memory-compact"),
	filter: $("memory-filter"),
	lines: $("memory-lines"),
};
let memoryLines = [];

async function memoryApi(path, body) {
	const headers = { ...(body ? { "content-type": "application/json" } : {}), ...(memoryToken ? { authorization: `Bearer ${memoryToken}` } : {}) };
	const response = await fetch(path, body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers });
	const result = await response.json().catch(() => ({}));
	if (!response.ok) throw new Error(result.error ?? `${path}: ${response.status}`);
	return result;
}

async function loadMemory() {
	memoryUi.stats.textContent = "Loading…";
	try {
		const result = await memoryApi("/memory?view");
		memoryLines = parseMemoryView(result.view).reverse();
		memoryUi.stats.textContent = `${result.messages} messages remembered as ${result.lines} lines (${Math.round(result.bytes / 1024)} KB). Newest first.`;
		renderMemory();
	} catch (error) {
		memoryUi.stats.textContent = `Could not load memory: ${error.message ?? error}`;
	}
}

function renderMemory() {
	const filter = memoryUi.filter.value.trim().toLowerCase();
	const shown = memoryLines.filter((line) => !filter || line.text.toLowerCase().includes(filter)).slice(0, 300);
	memoryUi.lines.replaceChildren(...(shown.length ? shown.map(memoryRow) : [empty(filter ? "No line matches." : "Nothing remembered yet.")]));
}

const CHECK_PATH = "M4.5 10.5l3.5 3.5 7.5-8";
const CROSS_PATH = "M5.5 5.5l9 9M14.5 5.5l-9 9";

/** A small square button holding one icon, named for screen readers and on hover. */
function memoryIcon(label, path, className = "") {
	const button = Object.assign(document.createElement("button"), { type: "button", className: `memory-icon ${className}`.trim(), title: label });
	button.setAttribute("aria-label", label);
	button.innerHTML = `<svg class="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="${path}" /></svg>`;
	return button;
}

function memoryRow(line) {
	const li = document.createElement("li");
	const text = Object.assign(document.createElement("p"), { textContent: line.text });
	const metaText = line.n === 1 ? `message ${line.id}` : `messages ${line.id}–${line.id + line.n - 1}`;
	const meta = () => Object.assign(document.createElement("small"), { textContent: metaText });
	const fix = Object.assign(document.createElement("button"), { type: "button", textContent: "Correct" });
	const forget = Object.assign(document.createElement("button"), { type: "button", className: "danger", textContent: "Forget" });
	const actions = document.createElement("div");
	actions.className = "memory-actions";
	actions.append(meta(), fix, forget);
	li.append(text, actions);

	/** Swaps the row's buttons for a cross and a check, keeping the message id where it was. */
	function confirmRow(checkLabel, checkClass, onCheck) {
		const note = meta();
		const cancel = memoryIcon("Cancel", CROSS_PATH);
		const check = memoryIcon(checkLabel, CHECK_PATH, checkClass);
		cancel.addEventListener("click", () => li.replaceWith(memoryRow(line)));
		check.addEventListener("click", async () => {
			check.disabled = cancel.disabled = true;
			try {
				await onCheck();
			} catch (error) {
				note.textContent = `Failed: ${error.message ?? error}`;
				note.className = "memory-error";
				check.disabled = cancel.disabled = false;
			}
		});
		const box = document.createElement("div");
		box.className = "memory-actions";
		box.append(note, cancel, check);
		return box;
	}

	fix.addEventListener("click", () => {
		const area = Object.assign(document.createElement("textarea"), { rows: 3, value: line.text.replace(/^\w+: /, "") });
		area.setAttribute("aria-label", "Corrected summary");
		const box = confirmRow("Save correction", "", async () => {
			await memoryApi("/memory/correct", { id: line.id, n: line.n, text: area.value.trim() });
			await loadMemory();
		});
		// Esc puts the row back rather than closing the panel; Cmd/Ctrl+Enter saves.
		area.addEventListener("keydown", (event) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				li.replaceWith(memoryRow(line));
			} else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
				event.preventDefault();
				box.lastElementChild.click();
			}
		});
		li.className = "editing";
		li.replaceChildren(area, box);
		area.focus();
	});

	forget.addEventListener("click", async () => {
		forget.disabled = true;
		try {
			// Always a dry run first: the user sees what goes before anything is erased.
			const plan = await memoryApi("/memory/forget", { id: line.id, n: line.n, dryRun: true });
			const day = (at) => (at ? new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "?");
			const what = `Erase ${plan.messages} message${plan.messages === 1 ? "" : "s"} (${day(plan.first)} – ${day(plan.last)})${plan.repeating ? `, plus ${plan.repeating} later ${plan.repeating === 1 ? "copy" : "copies"} of the same text` : ""}. This can't be undone; text already sent to a model provider can't be recalled.${plan.inInstructions ? " Some of it is also in your standing instructions (USER.md), which stay as they are." : ""}`;
			const box = confirmRow("Forget it", "danger", async () => {
				await memoryApi("/memory/forget", { id: line.id, n: line.n });
				li.replaceChildren(Object.assign(document.createElement("p"), { className: "sheet-note", textContent: "Forgetting. pi-term restarts for a moment once it is idle." }));
			});
			li.replaceChildren(text, Object.assign(document.createElement("p"), { className: "sheet-note", textContent: what }), box);
			// Focus lands on the cross, never on the erase.
			box.children[1].focus();
		} catch (error) {
			forget.textContent = `Failed: ${error.message ?? error}`;
		}
	});
	return li;
}

memoryUi.filter.addEventListener("input", renderMemory);
/** Both compact buttons, the Memory panel's and the composer's + menu's, run this. */
async function compactMemory(button) {
	button.disabled = true;
	try {
		const { before, after } = await memoryApi("/memory/compact", {});
		const kb = (n) => `${Math.max(1, Math.round(n / 1024))} KB`;
		// Only summarized lines merge: right after a burst of messages there may be nothing to fold yet. The context meter
		// counts the last answer, so it shows the saving from the next one.
		toast("info", after < before ? `Memory compacted: ${kb(before)} → ${kb(after)}.` : "Nothing to compact yet: the recent lines are still being summarized.");
		if (!memoryUi.panel.hidden) await loadMemory();
	} catch (error) {
		toast("error", `Could not compact memory: ${error.message ?? error}`);
	} finally {
		button.disabled = false;
	}
}
memoryUi.compact.addEventListener("click", () => compactMemory(memoryUi.compact));
addItem("compact", () => compactMemory(els.add));

/* ---------- Settings: the theme's mode and style, the access token this browser keeps, and its pages ---------- */

const THEME_KEY = "pi-term.theme";
const THEMES = ["system", "light", "dark"];
const STYLE_KEY = "pi-term.style";
const settingsUi = {
	dialog: $("settings"),
	open: $("settings-open"),
	close: $("settings-close"),
	nav: $("settings-nav"),
	back: $("settings-back"),
	agent: $("settings-agent"),
	tokenRow: $("settings-token-row"),
	title: $("settings-title"),
	body: document.querySelector("#settings .settings-body"),
	connectors: $("settings-connectors-count"),
	theme: $("theme"),
	style: $("style"),
	token: $("setting-token"),
	forget: $("token-forget"),
};
/** Where Settings picks its pages from a list on its left; narrower, from the Agent card's rows, with no token page. */
const settingsWide = matchMedia("(min-width: 720px)");
/** The page Settings opens on next: General, unless a sign-in or a setup link sends it to Connectors or an integration's page. */
let settingsStart = "general";
/** Each style's page colour in dark and light (style.css), for the browser's own bar. */
const STYLE_COLORS = {
	"pi-term": { dark: "#0b1424", light: "#edf1f6" },
	chatgpt: { dark: "#212121", light: "#ffffff" },
	vercel: { dark: "#000000", light: "#ffffff" },
	claude: { dark: "#262624", light: "#faf9f5" },
	macos: { dark: "#1e1e1e", light: "#f5f5f7" },
};
/** Fonts a style needs beyond the page's own (the others use the system's). */
const STYLE_FONTS = { vercel: "https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&display=swap" };

function applyTheme(theme) {
	if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
	else delete document.documentElement.dataset.theme;
	const colors = STYLE_COLORS[readStyle()];
	for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
		meta.content = colors[theme] ?? (meta.media.includes("dark") ? colors.dark : colors.light);
	}
	for (const input of settingsUi.theme.querySelectorAll("input")) input.checked = input.value === theme;
}

function readStyle() {
	try {
		const style = localStorage.getItem(STYLE_KEY);
		return style in STYLE_COLORS ? style : "pi-term";
	} catch {
		return document.documentElement.dataset.palette ?? "pi-term";
	}
}

function applyStyle(style) {
	if (style === "pi-term") delete document.documentElement.dataset.palette;
	else document.documentElement.dataset.palette = style;
	const href = STYLE_FONTS[style];
	if (href && !document.querySelector(`link[href="${href}"]`)) document.head.append(Object.assign(document.createElement("link"), { rel: "stylesheet", href }));
	applyTheme(readTheme());
	fitModel();
	void document.fonts?.ready.then(fitModel);
}

function readTheme() {
	try {
		const theme = localStorage.getItem(THEME_KEY);
		return THEMES.includes(theme) ? theme : "system";
	} catch {
		return "system";
	}
}

/**
 * Shows one page of Settings (style.css hides the others). An integration's page is one of Connectors': Connectors
 * stays picked in the list, and the bar names the integration.
 */
function showSettingsPage(page) {
	settingsUi.dialog.dataset.page = page;
	const listed = page === "integration" ? "connectors" : page;
	for (const button of settingsUi.nav.querySelectorAll("button")) {
		if (button.dataset.page === listed) button.setAttribute("aria-current", "page");
		else button.removeAttribute("aria-current");
	}
	settingsUi.title.textContent = "Settings";
	if (page === "integration") renderIntegrationPage();
	else integrationNotice = undefined;
}

function openSettings() {
	showSettingsPage(settingsStart);
	const style = readStyle();
	for (const input of settingsUi.style.querySelectorAll("input")) input.checked = input.value === style;
	// The cards show their own fonts: Geist only arrives once asked for.
	if (!document.querySelector(`link[href="${STYLE_FONTS.vercel}"]`)) document.head.append(Object.assign(document.createElement("link"), { rel: "stylesheet", href: STYLE_FONTS.vercel }));
	settingsUi.token.hidden = !memoryToken;
	settingsUi.tokenRow.hidden = !memoryToken;
	settingsUi.dialog.showModal();
	settingsStart = "general";
	void loadConnectors();
	void loadIntegrations();
	void loadGrants();
	void loadBranchRules();
}
settingsUi.open.addEventListener("click", () => {
	closeDrawer();
	goTo("#settings");
});
// Switched in place, never in the URL: #settings stays, or route() would close the dialog.
for (const list of [settingsUi.nav, settingsUi.agent]) {
	list.addEventListener("click", (event) => {
		const button = event.target.closest("button");
		if (button) showSettingsPage(button.dataset.page);
	});
}
settingsUi.back.addEventListener("click", () => showSettingsPage(settingsUi.dialog.dataset.page === "integration" ? "connectors" : "general"));
// Back from the terminal or a provider's console: what was set up meanwhile ticks its step.
document.addEventListener("visibilitychange", () => {
	if (document.visibilityState !== "visible" || !settingsUi.dialog.open) return;
	const page = settingsUi.dialog.dataset.page;
	if (page === "connectors") void loadConnectors();
	if (page === "connectors" || page === "integration") void loadIntegrations();
});
// The token is a page only on a phone; widened, it is back on General.
settingsWide.addEventListener("change", () => settingsWide.matches && settingsUi.dialog.dataset.page === "token" && showSettingsPage("general"));
settingsUi.close.addEventListener("click", () => settingsUi.dialog.close());
/**
 * A tap on a modal's dimmed backdrop closes it; one on its own blank space doesn't (on a phone a modal is the whole
 * screen, with no backdrop to tap). A tap on the backdrop is a click on the dialog, outside its box.
 */
function closeOnBackdrop(dialog) {
	dialog.addEventListener("click", (event) => {
		if (event.target !== dialog) return;
		const box = dialog.getBoundingClientRect();
		if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
	});
}
closeOnBackdrop(settingsUi.dialog);
settingsUi.theme.addEventListener("change", (event) => {
	const theme = event.target.value;
	try {
		if (theme === "system") localStorage.removeItem(THEME_KEY);
		else localStorage.setItem(THEME_KEY, theme);
	} catch {
		// Private mode: the choice lasts for this page only.
	}
	applyTheme(theme);
});
settingsUi.style.addEventListener("change", (event) => {
	const style = event.target.value;
	try {
		if (style === "pi-term") localStorage.removeItem(STYLE_KEY);
		else localStorage.setItem(STYLE_KEY, style);
	} catch {
		// Private mode: the choice lasts for this page only.
	}
	applyStyle(style);
});
// Forgetting the token asks for it again, as on a browser that never had it.
settingsUi.forget.addEventListener("click", () => {
	writeToken(undefined);
	location.reload();
});
applyStyle(readStyle());

/* ---------- Settings → Approvals: what the user chose to always allow (src/approvals/) ---------- */

const grantsUi = { none: $("grants-none"), push: $("grant-push"), since: $("grant-push-since"), revoke: $("grant-push-revoke") };

async function loadGrants() {
	const { grants = [] } = await api("/approval-grants").catch(() => ({}));
	const push = grants.find((grant) => grant.kind === "push");
	grantsUi.push.hidden = !push;
	grantsUi.none.hidden = Boolean(push);
	if (push) grantsUi.since.textContent = `Since ${new Date(push.at).toLocaleDateString()}, on your computer and the cloud machine. A force push, a delete, or a push beside other outward commands still asks.`;
}
grantsUi.revoke.addEventListener("click", async () => {
	grantsUi.revoke.disabled = true;
	await api("/approval-grants?kind=push", { method: "DELETE" }).catch(() => undefined);
	grantsUi.revoke.disabled = false;
	await loadGrants();
});

/* ---------- Settings → Approvals → Protected branches: what the agent may not push, per repo (src/github/branches.ts) ---------- */

const branchRulesUi = { defaults: $("branch-rules-defaults"), note: $("branch-rules-note"), list: $("branch-rules-list"), add: $("branch-rules-add"), form: $("branch-rules-form"), error: $("branch-rules-error") };
/** The patterns every repo without its own rules uses, as the server last said. */
let branchDefaults = ["main", "master", "dev", "develop", "release/*"];
const patternList = (text) => text.split(",").map((pattern) => pattern.trim()).filter(Boolean);

async function loadBranchRules() {
	try {
		renderBranchRules(await api("/branch-rules"));
		branchRulesUi.note.hidden = true;
	} catch (error) {
		branchRulesUi.note.hidden = false;
		branchRulesUi.note.textContent = `Could not load protected branches: ${error.message}`;
	}
}

function renderBranchRules({ defaults, repos }) {
	branchDefaults = defaults;
	branchRulesUi.defaults.textContent = `Every repo: its default branch, ${defaults.join(", ")}. Tags and deletes are always refused.`;
	branchRulesUi.list.replaceChildren(
		...repos.map(({ repo, protect }) => {
			const item = tag("li", "branch-rule");
			const input = Object.assign(tag("input", ""), { value: protect.join(", "), autocomplete: "off", spellcheck: false });
			input.setAttribute("aria-label", `Protected branches in ${repo}`);
			input.setAttribute("autocapitalize", "off");
			const save = Object.assign(tag("button", "", "Save"), { type: "button" });
			const reset = Object.assign(tag("button", "", "Reset to defaults"), { type: "button" });
			const error = Object.assign(tag("p", "connector-error"), { hidden: true, role: "alert" });
			const run = async (button, init) => {
				button.disabled = true;
				error.hidden = true;
				try {
					renderBranchRules(await api(init.method === "DELETE" ? `/branch-rules?repo=${encodeURIComponent(repo)}` : "/branch-rules", init));
				} catch (failure) {
					error.hidden = false;
					error.textContent = failure.message;
					button.disabled = false;
				}
			};
			save.addEventListener("click", () => run(save, { method: "PUT", body: JSON.stringify({ repo, protect: patternList(input.value) }) }));
			reset.addEventListener("click", () => run(reset, { method: "DELETE" }));
			item.append(tag("span", "branch-rule-repo", repo), input, save, reset, error);
			return item;
		}),
	);
}

branchRulesUi.form.addEventListener("submit", async (event) => {
	event.preventDefault();
	const submit = branchRulesUi.form.querySelector('button[type="submit"]');
	const field = (name) => branchRulesUi.form.elements.namedItem(name);
	submit.disabled = true;
	branchRulesUi.error.hidden = true;
	try {
		const rules = await api("/branch-rules", { method: "PUT", body: JSON.stringify({ repo: field("repo").value.trim(), protect: patternList(field("protect").value) }) });
		branchRulesUi.form.reset();
		branchRulesUi.add.open = false;
		renderBranchRules(rules);
	} catch (error) {
		branchRulesUi.error.hidden = false;
		branchRulesUi.error.textContent = error.message;
	} finally {
		submit.disabled = false;
	}
});
// A new repo starts from the defaults, to edit from there.
branchRulesUi.add.addEventListener("toggle", () => {
	if (branchRulesUi.add.open && !branchRulesUi.form.elements.namedItem("protect").value) branchRulesUi.form.elements.namedItem("protect").value = branchDefaults.join(", ");
});

/* ---------- Settings → Connectors: the MCP servers the agent may use (src/mcp/) ---------- */

const connectorsUi = { list: $("connectors-list"), note: $("connectors-note"), add: $("connector-add"), form: $("connector-form"), error: $("connector-error"), tokenNote: $("connector-token-note") };
const connectorField = (name) => connectorsUi.form.elements.namedItem(name);
const TOKEN_NOTE = connectorsUi.tokenNote.textContent;
/** Which servers' tool lists are open, kept across refreshes. */
const connectorsOpen = new Set();
/** Whether the user typed a name, so a URL no longer suggests one. */
let connectorNameTyped = false;
/** What a finished sign-in left to say, shown once the list has loaded. */
let connectorNotice;

const tag = (name, className, textContent) => Object.assign(document.createElement(name), { className, ...(textContent !== undefined && { textContent }) });

async function loadConnectors() {
	try {
		renderConnectors(await api("/connectors"));
	} catch (error) {
		connectorsUi.note.hidden = false;
		connectorsUi.note.textContent = `Could not load connectors: ${error.message}`;
	}
}

function renderConnectors({ enabled, canStoreTokens, servers }) {
	const notice = connectorNotice ?? (enabled ? undefined : { text: 'Connectors are off while approvals are off (APPROVALS = "off"): the agent can\'t use these.' });
	connectorNotice = undefined;
	connectorsUi.note.hidden = notice === undefined;
	connectorsUi.note.classList.toggle("connectors-ok", notice?.ok === true);
	connectorsUi.note.textContent = notice?.text ?? "";
	connectorField("token").disabled = !canStoreTokens;
	connectorsUi.tokenNote.textContent = canStoreTokens
		? TOKEN_NOTE
		: "Tokens and sign-ins need an encryption key first. Run this once: openssl rand -base64 32 | npx wrangler secret put CONNECTORS_KEY. Servers that need neither work now.";
	connectorsUi.list.replaceChildren(...(servers.length > 0 ? servers.map(connectorRow) : [tag("li", "connector-empty", "None yet.")]));
	settingsUi.connectors.textContent = servers.length > 0 ? String(servers.length) : "";
}

/** A button in a connector's row; a failure shows under the add form's error line, then the list reloads. */
function connectorButton(label, run, className = "") {
	const button = tag("button", className, label);
	button.type = "button";
	button.addEventListener("click", async () => {
		button.disabled = true;
		try {
			// false: nothing changed (a first tap on Remove), so no reload.
			if ((await run(button)) === false) return;
		} catch (error) {
			connectorsUi.note.hidden = false;
			connectorsUi.note.textContent = error.message;
			return;
		} finally {
			button.disabled = false;
		}
		await loadConnectors();
	});
	return button;
}

/** A button that acts on a second tap within a few seconds, so a stray tap doesn't. */
function confirmingButton(label, run, className = "") {
	let armed;
	return connectorButton(
		label,
		async (button) => {
			if (!armed) {
				button.textContent = `${label}?`;
				armed = setTimeout(() => {
					armed = undefined;
					button.textContent = label;
				}, 4000);
				return false;
			}
			clearTimeout(armed);
			await run();
		},
		className,
	);
}

function connectorRow(server) {
	const li = tag("li", "connector");
	const head = tag("div", "setting");
	const text = tag("span", "setting-text");
	let where = server.url;
	try {
		where = new URL(server.url).host;
	} catch {}
	const path = `/connectors/${encodeURIComponent(server.name)}`;
	const signsIn = server.credential === "oauth";
	const credential = server.signedOut ? "signed out" : server.signInNeeded ? "sign-in expired" : signsIn ? "signed in" : server.hasToken ? "token saved" : "";
	const facts = [where, [server.source === "config" ? "from MCP_SERVERS" : "", credential].filter(Boolean).join(" · ")].filter(Boolean).join("\n");
	text.append(tag("span", "", server.name), tag("small", server.signInNeeded && !server.signedOut ? "connector-expired" : "", facts));
	text.title = server.url;
	head.append(text);
	if (signsIn && (server.signedOut || server.signInNeeded)) head.append(connectorButton("Sign in", () => signIn(api(`${path}/sign-in`, { method: "POST" })), "primary"));
	else head.append(connectorButton("Refresh", () => api(`${path}/refresh`, { method: "POST" })));
	if (signsIn && !server.signedOut) head.append(confirmingButton("Sign out", () => api(`${path}/sign-out`, { method: "POST" })));
	if (server.source === "settings") head.append(confirmingButton("Remove", () => api(path, { method: "DELETE" }), "danger"));
	li.append(head);
	if (server.tools === null) {
		li.append(tag("p", "sheet-note", "Tools not listed yet: tap Refresh."));
		return li;
	}
	const asking = server.tools.filter((tool) => tool.ask).length;
	const details = tag("details", "connector-tools");
	details.open = connectorsOpen.has(server.name);
	details.addEventListener("toggle", () => (details.open ? connectorsOpen.add(server.name) : connectorsOpen.delete(server.name)));
	details.append(tag("summary", "", `${server.tools.length} ${server.tools.length === 1 ? "tool" : "tools"} · ${asking} ask first`));
	const tools = tag("ul", "connector-tool-list");
	for (const tool of server.tools) {
		const row = tag("li");
		const label = tag("label", "connector-tool");
		const words = tag("span", "setting-text");
		words.append(tag("span", "", tool.name), tag("small", "", [tool.readOnly ? "read-only" : "not marked read-only", tool.chosen ? "your choice" : "", tool.description ?? ""].filter(Boolean).join(" · ")));
		const box = tag("input");
		box.type = "checkbox";
		box.checked = tool.ask;
		box.addEventListener("change", async () => {
			box.disabled = true;
			// Back to the server's default when it matches, so a later change of the server's hint applies.
			const ask = box.checked === !tool.readOnly ? null : box.checked;
			try {
				await api(`/connectors/${encodeURIComponent(server.name)}/tools/${encodeURIComponent(tool.name)}`, { method: "PUT", body: JSON.stringify({ ask }) });
			} catch (error) {
				box.checked = !box.checked;
				connectorsUi.note.hidden = false;
				connectorsUi.note.textContent = error.message;
			}
			await loadConnectors();
		});
		label.append(words, tag("span", "connector-ask", "Ask first"), box);
		row.append(label);
		tools.append(row);
	}
	details.append(tools);
	li.append(details);
	return li;
}

/** Off to the server's sign-in page, when the answer has one; it comes back to /connector-callback, then here. */
async function signIn(answer) {
	const { signIn: page } = await answer;
	if (!page) return;
	location.assign(page);
	return false;
}

/** Back from a sign-in: open Settings on the connector, or the integration, with what happened. */
function signInReturn() {
	const params = new URLSearchParams(location.search);
	if (params.has("plugin") || params.has("plugin-error")) {
		const error = params.get("plugin-error");
		const id = params.get("plugin");
		const result = params.get("plugin-result");
		history.replaceState(null, "", location.pathname);
		// On the integration's own page, in its words: cancelled and a Client Secret refused each have theirs.
		if (id) {
			integrationShown = id;
			integrationNotice = { plugin: id, kind: result === "cancelled" || result === "invalid-client" ? result : error ? "fault" : "signed-in", text: error ?? "" };
			settingsStart = "integration";
		} else {
			integrationsListNote = error ?? undefined;
			settingsStart = "connectors";
		}
		goTo("#settings");
		return;
	}
	if (!params.has("connector") && !params.has("connector-error")) return;
	const error = params.get("connector-error");
	const name = params.get("connector");
	history.replaceState(null, "", location.pathname);
	if (name) connectorsOpen.add(name);
	connectorNotice = error ? { text: `${name ? `${name}: ` : ""}${error}` } : { text: `Signed in to ${name}.`, ok: true };
	settingsStart = "connectors";
	goTo("#settings");
}

/** A name from the server's host: mcp.linear.app → linear. */
function suggestedName(url) {
	try {
		const parts = new URL(url).hostname.split(".").filter((part) => !["mcp", "www", "api", "app"].includes(part));
		return (parts.length > 1 ? parts[parts.length - 2] : parts[0] ?? "").toLowerCase().replace(/[^a-z0-9_-]/g, "").replace(/^[^a-z]+/, "").slice(0, 32);
	} catch {
		return "";
	}
}

connectorField("url").addEventListener("input", () => {
	if (!connectorNameTyped) connectorField("name").value = suggestedName(connectorField("url").value.trim());
});
connectorField("name").addEventListener("input", () => {
	connectorNameTyped = connectorField("name").value !== "";
});
connectorsUi.form.addEventListener("submit", async (event) => {
	event.preventDefault();
	const submit = connectorsUi.form.querySelector('button[type="submit"]');
	let leaving = false;
	submit.disabled = true;
	submit.textContent = "Connecting…";
	connectorsUi.error.hidden = true;
	try {
		const token = connectorField("token");
		const answer = await api("/connectors", {
			method: "POST",
			body: JSON.stringify({ name: connectorField("name").value.trim(), url: connectorField("url").value.trim(), ...(token.disabled || !token.value ? {} : { token: token.value }) }),
		});
		// The server wants a sign-in: its page, then back here.
		if (answer.signIn) {
			leaving = true;
			submit.textContent = "Opening sign-in…";
			location.assign(answer.signIn);
			return;
		}
		connectorsUi.form.reset();
		connectorNameTyped = false;
		connectorsUi.add.open = false;
		await loadConnectors();
	} catch (error) {
		connectorsUi.error.hidden = false;
		connectorsUi.error.textContent = error.message;
	} finally {
		if (!leaving) {
			submit.disabled = false;
			submit.textContent = "Connect";
		}
	}
});

/*
 * ---------- Settings → Connectors, built in: services built into pi-term (src/plugins/), a row each drawn from
 * GET /plugins, and a page of its own: the setup checklist until it is signed in, then who uses it and how ----------
 */

// Imported here, next to its use, so this change stays apart from others to the import line above.
import { dollars, integrationsView } from "./state.js";

const integrationsUi = { group: $("integrations-group"), list: $("integrations-list"), note: $("integrations-note"), intro: $("integrations-intro"), page: $("integration-page") };
/** What GET /plugins said last, drawn again as pages change. */
let integrations;
/** The integration whose page is open, or opens next with Settings. */
let integrationShown;
/**
 * What happened last on an integration's page, shown there until another page opens: `{plugin, kind, text}`, kind
 * "signed-in", "cancelled", "invalid-client" or "fault".
 */
let integrationNotice;
/** A failure that names no integration (a sign-in's state expired), shown over the list once. */
let integrationsListNote;
/** Why the last GET /plugins failed, until one answers. */
let integrationsFailure;
/** Which integrations' tool lists are open, kept across refreshes. */
const integrationsOpen = new Set();
/** How a tool may run, in the user's words: a read runs unasked unless set to ask; a write always asks. */
const TOOL_SETTING_WORDS = { auto: "Runs unasked", ask: "Asks first", off: "Off" };
const ENCRYPTION_COMMAND = "openssl rand -base64 32 | npx wrangler secret put CONNECTORS_KEY";
const ROW_CHEVRON = '<svg class="icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M8 5l5 5-5 5" /></svg>';
const STEP_TICK = '<svg class="icon" viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M4.5 10.5l3.5 3.5L15.5 6" /></svg>';

async function loadIntegrations() {
	try {
		integrations = await api("/plugins");
		integrationsFailure = undefined;
	} catch (error) {
		integrationsFailure = error.message;
		integrationsUi.note.hidden = false;
		integrationsUi.note.textContent = `Could not load the built-in connectors: ${error.message}`;
		integrationsUi.intro.hidden = !integrationsView(integrations, integrationsFailure).intro;
		integrationsUi.group.hidden = !integrationsView(integrations, integrationsFailure).group;
		// An integration's page opened before any list came says why, rather than "Loading…" for good.
		if (settingsUi.dialog.dataset.page === "integration") renderIntegrationPage();
		return;
	}
	renderIntegrations();
}

function renderIntegrations() {
	if (integrations === undefined) return;
	const note = integrationsListNote;
	integrationsListNote = undefined;
	integrationsUi.note.hidden = note === undefined;
	integrationsUi.note.textContent = note ?? "";
	integrationsUi.intro.hidden = !integrationsView(integrations, integrationsFailure).intro;
	// A build with none (src/plugins/registry.ts) has no Built in group at all, as before there were any.
	integrationsUi.group.hidden = !integrationsView(integrations, integrationsFailure).group;
	integrationsUi.list.replaceChildren(...integrations.plugins.map(integrationRow));
	if (settingsUi.dialog.dataset.page === "integration") renderIntegrationPage();
}

/** Its tile: the name's first letter on a square, as Claude's and ChatGPT's connector lists show an app's icon. */
function integrationTile(plugin) {
	const tile = tag("span", "integration-tile", plugin.label.slice(0, 1));
	tile.dataset.plugin = plugin.id;
	tile.setAttribute("aria-hidden", "true");
	return tile;
}

/** Where it stands, at the row's far end: ready, a button to set it up, or the account it is signed in as. */
function integrationStatus(plugin) {
	if (!plugin.added) return tag("span", "setting-value", "Not added");
	if (plugin.draftOnly) return tag("span", "setting-value", "Drafts only");
	if (plugin.auth === "none") return tag("span", "setting-value", "Ready");
	if (!plugin.supported) return tag("span", "setting-value", "Not available");
	if (plugin.signInNeeded) return tag("span", "setting-value integration-fault", "Sign in again");
	if (plugin.connected) return tag("span", "setting-value", plugin.account?.handle ?? "Connected");
	return tag("span", "integration-setup", "Set up");
}

function integrationRow(plugin) {
	const li = tag("li");
	const row = tag("button", "setting setting-link integration-row");
	row.type = "button";
	row.dataset.plugin = plugin.id;
	const text = tag("span", "setting-text");
	text.append(tag("span", "", plugin.label), tag("small", "", plugin.tagline ?? plugin.summary));
	row.addEventListener("click", () => openIntegration(plugin.id));
	li.append(row);
	// Not added: its row still opens its page, and its + sits at its end, a button of its own.
	if (!plugin.added) {
		li.className = "integration-unadded";
		row.append(integrationTile(plugin), text);
		li.append(addButton(plugin));
		return li;
	}
	row.append(integrationTile(plugin), text, integrationStatus(plugin));
	row.insertAdjacentHTML("beforeend", ROW_CHEVRON);
	return li;
}

/**
 * Add, a + as the sidebar's are, named for the integration: on, and Main's or an agent's to use from now on (its row,
 * or its page). A failure shows where it was tapped.
 */
function addButton(plugin) {
	const button = tag("button", "icon-button integration-add");
	button.type = "button";
	button.setAttribute("aria-label", `Add ${plugin.label}`);
	button.title = `Add ${plugin.label}`;
	button.innerHTML = `<svg class="icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M10 4.5v11M4.5 10h11" /></svg>`;
	button.addEventListener("click", async () => {
		button.disabled = true;
		try {
			await api(`${pluginPath(plugin)}/add`, { method: "POST" });
		} catch (error) {
			if (integrationShown === plugin.id && settingsUi.dialog.dataset.page === "integration") integrationNotice = { plugin: plugin.id, kind: "fault", text: error.message };
			else integrationsListNote = `Could not add ${plugin.label}: ${error.message}`;
		} finally {
			button.disabled = false;
		}
		// The agent form asks again what it can offer, as after any change here (`integrationButton`).
		agentOffered = undefined;
		await loadIntegrations();
	});
	return button;
}

/** Not added yet: what it would give an agent, and Add. Nothing of it reaches an agent until then. */
function integrationIntro(plugin) {
	const card = tag("div", "settings-card");
	const row = tag("div", "setting");
	const text = tag("span", "setting-text");
	const posts = plugin.tools.some((tool) => tool.effect === "write");
	text.append(tag("span", "", `What it gives: ${plugin.summary}.`), tag("small", "", `Not added. Nothing uses it, and Main doesn't hear of it, until you add it. Then Main can use it directly, or hand it to a scout.${posts ? " Anything it posts asks you first, every time." : ""}`));
	row.append(text, addButton(plugin));
	card.append(row);
	return card;
}

/** Remove: signed out, off every agent and off the Scout; its keys and settings stay, for adding it again. */
function removeButton(plugin) {
	return integrationButton("Remove", () => api(`${pluginPath(plugin)}/remove`, { method: "POST" }), "danger", true);
}

/** Open an integration's page, over Connectors (Back returns there). */
function openIntegration(id) {
	if (integrationNotice?.plugin !== id) integrationNotice = undefined;
	integrationShown = id;
	showSettingsPage("integration");
	settingsUi.body.scrollTop = 0;
	void loadIntegrations();
}

/** The page of the integration shown, drawn from the last list; text typed and not yet saved stays. */
function renderIntegrationPage() {
	const page = integrationsUi.page;
	if (integrations === undefined) {
		const failed = integrationsFailure !== undefined;
		page.replaceChildren(tag("p", failed ? "sheet-note connectors-warn" : "sheet-note", integrationsView(integrations, integrationsFailure).wait));
		return;
	}
	const plugin = integrations.plugins.find((each) => each.id === integrationShown);
	if (plugin === undefined) {
		showSettingsPage("connectors");
		return;
	}
	settingsUi.title.textContent = plugin.label;
	const typed = [...page.querySelectorAll("input[data-key]")].filter((input) => input.value !== "").map((input) => [input.dataset.key, input.value]);
	// The bar names it; under it, its tile and what it does.
	const head = tag("div", "integration-head");
	head.append(integrationTile(plugin), tag("p", "", plugin.tagline ?? plugin.summary));
	const notice = integrationNoticeLine(plugin);
	const signsIn = plugin.auth === "oauth2" && plugin.supported;
	const body = !plugin.added ? [integrationIntro(plugin)] : signsIn && !plugin.connected ? [setupChecklist(plugin), removeCard(plugin)] : integrationSettings(plugin);
	page.replaceChildren(head, ...(notice ? [notice] : []), ...body);
	for (const [key, value] of typed) {
		const input = page.querySelector(`input[data-key="${CSS.escape(key)}"]`);
		if (input) input.value = value;
	}
}

/** What its last sign-in or tap came to, in a line: red only for a fault, plain for a sign-in cancelled. */
function integrationNoticeLine(plugin) {
	const notice = integrationNotice?.plugin === plugin.id ? integrationNotice : undefined;
	if (notice === undefined) return undefined;
	const as = plugin.account?.handle ?? plugin.account?.id;
	const words = {
		"signed-in": `Signed in to ${plugin.label}${as ? ` as ${as}` : ""}.`,
		cancelled: `You cancelled the ${plugin.label} sign-in. Nothing was saved.`,
		// Set as a Worker secret, there is nothing in step 3 to paste it into.
		"invalid-client": `${plugin.label} didn't accept the Client Secret. ${plugin.setup?.keys === "env" ? "Check the Worker secret it is set as." : "Paste it again in step 3."}`,
	};
	const tone = notice.kind === "signed-in" ? "ok" : notice.kind === "cancelled" ? "plain" : "fault";
	const line = tag("div", `integration-notice ${tone}`);
	line.setAttribute("role", tone === "fault" ? "alert" : "status");
	line.append(tag("span", "", words[notice.kind] ?? notice.text));
	if (notice.kind === "cancelled" && canSignIn(plugin)) line.append(signInButton(plugin, "Sign in again"));
	return line;
}

/** A button on an integration's page or row; a failure shows on its page, then the list reloads. */
function integrationButton(label, run, className = "", confirm = false) {
	const button = tag("button", className, label);
	button.type = "button";
	let armed;
	button.addEventListener("click", async () => {
		// A second tap within a few seconds acts, so a stray one doesn't.
		if (confirm && !armed) {
			button.textContent = `${label}?`;
			armed = setTimeout(() => {
				armed = undefined;
				button.textContent = label;
			}, 4000);
			return;
		}
		clearTimeout(armed);
		armed = undefined;
		button.disabled = true;
		try {
			// false: leaving for a sign-in page, so no reload.
			if ((await run()) === false) return;
		} catch (error) {
			integrationNotice = { plugin: integrationShown, kind: "fault", text: error.message };
		} finally {
			button.disabled = false;
		}
		// What agents are offered may have changed (added, removed, signed in or out): the agent form asks again.
		agentOffered = undefined;
		await loadIntegrations();
	});
	return button;
}

const pluginPath = (plugin) => `/plugins/${encodeURIComponent(plugin.id)}`;

/** Whether it can be signed in to now: the encryption key and its keys are set. */
const canSignIn = (plugin) => integrations.canStoreSecrets && plugin.missing.length === 0 && (plugin.setup === null || plugin.setup.keys !== null);

/** Off to the provider's sign-in page; it comes back to /plugins/<id>/oauth/callback, then to this page. */
function signInButton(plugin, label, className = "primary") {
	return integrationButton(label, () => signIn(api(`${pluginPath(plugin)}/connect`, { method: "POST" })), className);
}

/** A value to paste somewhere else: its name, the value whole, and Copy. */
function copyRow(label, value) {
	const row = tag("div", "copy-row");
	const text = tag("span", "copy-text");
	text.append(tag("small", "", label), tag("code", "", value));
	const button = tag("button", "", "Copy");
	button.type = "button";
	button.setAttribute("aria-label", `Copy ${label}`);
	button.addEventListener("click", async () => {
		try {
			await navigator.clipboard.writeText(value);
			button.textContent = "Copied";
		} catch {
			getSelection()?.selectAllChildren(text.lastChild);
			button.textContent = "Select and copy";
		}
		setTimeout(() => (button.textContent = "Copy"), 2000);
	});
	row.append(text, button);
	return row;
}

/** A link out of the app, to the provider's own page. */
function outLink(label, href) {
	return Object.assign(tag("a", "integration-out", `${label} ↗`), { href, target: "_blank", rel: "noopener noreferrer" });
}

/**
 * Setting up one that signs in with the user's own app, until it is signed in: numbered steps, each ticked from what
 * the server says now (the encryption key, its keys); the page reloads when the user comes back from the terminal or
 * the provider's console.
 */
function setupChecklist(plugin) {
	const { canStoreSecrets, publicUrl } = integrations;
	const setup = plugin.setup ?? {};
	const keysSet = setup.keys != null;
	const list = tag("ol", "setup-steps");
	const step = (number, title, done, ...body) => {
		const li = tag("li", `setup-step${done ? " done" : ""}`);
		const mark = tag("span", "setup-mark");
		if (done) mark.innerHTML = STEP_TICK;
		else mark.textContent = String(number);
		mark.setAttribute("aria-label", done ? "Done" : `Step ${number}`);
		const content = tag("div", "setup-body");
		content.append(tag("h4", "", title), ...body.filter(Boolean));
		li.append(mark, content);
		list.append(li);
	};
	if (!canStoreSecrets) {
		const again = integrationButton("Check again", () => undefined);
		step(0, "Encryption key", false, tag("p", "", "pi-term encrypts sign-ins with a key only your Worker has. Run this once in your pi-term folder:"), copyRow("Command", ENCRYPTION_COMMAND), again);
	}
	const an = /^([aeio]|[fhlmnrsx]\b)/i.test(plugin.label) ? "an" : "a";
	step(1, `Create ${an} ${plugin.label} app`, keysSet, setup.create && tag("p", "", setup.create), setup.console && outLink(`Open ${plugin.label} developer console`, setup.console));
	const origin = location.origin;
	const where =
		publicUrl && publicUrl !== origin
			? (() => {
					const line = tag("p", "integration-warn", `You opened pi-term at ${origin}, but ${plugin.label} will send you back to ${publicUrl}. Open pi-term there before you sign in. `);
					line.append(Object.assign(tag("a", "", "Open there"), { href: `${publicUrl}/#settings/connectors/${plugin.id}` }));
					return line;
				})()
			: publicUrl
				? undefined
				: tag("p", "integration-hint", `Always sign in to ${plugin.label} from this same address.`);
	step(2, "Turn on sign-in for the app", false, setup.signIn && tag("p", "", setup.signIn), setup.callback && copyRow("Callback URI", setup.callback), setup.website && copyRow("Website URL", setup.website), where);
	step(3, "Paste its keys", keysSet, setup.keys === "env" ? tag("p", "", "Set as Worker secrets.") : keysForm(plugin, canStoreSecrets));
	const writes = plugin.settings.find((field) => field.key === "writes" && field.type === "boolean");
	const posting = writes && tag("label", "setup-check");
	if (posting) {
		const box = Object.assign(tag("input"), { type: "checkbox", checked: writes.value === true });
		box.addEventListener("change", () => saveSetting(plugin, "writes", box.checked, box));
		posting.append(box, tag("span", "", "Let pi-term post for me (every post asks you first)"));
	}
	const go = signInButton(plugin, `Sign in with ${plugin.label}`);
	go.disabled = !canSignIn(plugin);
	step(4, "Sign in", false, posting, go, tag("p", "integration-hint", `You'll go to ${plugin.label} and come back here.`));
	return list;
}

/** Its app's keys to paste (those not set as Worker secrets): sealed once saved, and never shown again. */
function keysForm(plugin, canStoreSecrets) {
	const form = tag("form", "setup-keys");
	form.noValidate = true;
	const fields = plugin.settings.filter((field) => field.type === "secret" && field.signIn && !field.fromEnv);
	for (const field of fields) {
		const label = tag("label");
		const name = tag("span", "", field.label);
		if (field.set) name.append(tag("small", "", "Saved"));
		const input = Object.assign(tag("input"), { type: "password", autocomplete: "off", spellcheck: false, placeholder: field.set ? "Saved" : "", disabled: !canStoreSecrets });
		input.dataset.key = field.key;
		label.append(name, input);
		form.append(label);
	}
	const save = Object.assign(tag("button", "", "Save"), { type: "submit", disabled: !canStoreSecrets });
	form.append(save);
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const values = Object.fromEntries([...form.querySelectorAll("input[data-key]")].filter((input) => input.value.trim()).map((input) => [input.dataset.key, input.value.trim()]));
		if (Object.keys(values).length === 0) return;
		save.disabled = true;
		try {
			await api(`${pluginPath(plugin)}/settings`, { method: "PUT", body: JSON.stringify({ values }) });
			for (const input of form.querySelectorAll("input[data-key]")) input.value = "";
		} catch (error) {
			integrationNotice = { plugin: plugin.id, kind: "fault", text: error.message };
		}
		await loadIntegrations();
	});
	return form;
}

/** Save one setting, then draw the page again; a refusal shows on the page. */
async function saveSetting(plugin, key, value, input) {
	if (input) input.disabled = true;
	try {
		await api(`${pluginPath(plugin)}/settings`, { method: "PUT", body: JSON.stringify({ values: { [key]: value } }) });
	} catch (error) {
		integrationNotice = { plugin: plugin.id, kind: "fault", text: error.message };
	}
	await loadIntegrations();
}

/** How it stands, in a line: signed in as whom and what it may do, or what it needs. */
function integrationState(plugin) {
	if (plugin.draftOnly) return `Drafts only: pi-term doesn't read or post on ${plugin.label}.`;
	if (plugin.auth === "none") return "Ready. No sign-in needed.";
	if (!plugin.supported) return `Its sign-in (${plugin.auth}) isn't supported yet.`;
	const as = plugin.account?.handle ?? plugin.account?.id;
	const can = plugin.settings.some((field) => field.key === "writes") ? ` · can read${plugin.writes ? " and post" : ""}` : "";
	if (plugin.connected) return `${plugin.auth === "oauth2" ? "Signed in" : "Connected"}${as ? ` as ${as}` : ""}${can}`;
	return plugin.auth === "oauth2" ? "Not signed in" : "Not connected";
}

/**
 * Once it is set up (or needs nothing): how it stands, the questions its sign-in asks, who uses it, its settings, its
 * tools, what it cost today, then signing out, last.
 */
function integrationSettings(plugin) {
	const path = pluginPath(plugin);
	const parts = [];
	const state = tag("div", "settings-card");
	const head = tag("div", "setting");
	const text = tag("span", "setting-text");
	text.append(tag("span", "", integrationState(plugin)));
	head.append(text);
	state.append(head);
	const line = (words, tone, ...actions) => {
		const row = tag("div", `setting integration-line ${tone}`);
		row.append(tag("span", "setting-text", words), ...actions);
		state.append(row);
	};
	if (plugin.signInNeeded) line(`${plugin.label}'s sign-in ran out.`, "fault", signInButton(plugin, "Sign in again"));
	else if (plugin.writesNeedSignIn) line("Posting is allowed, but this sign-in can't post yet.", "warn", signInButton(plugin, "Sign in again"));
	if (plugin.auth === "api-key" && plugin.supported && !plugin.connected) {
		if (!integrations.canStoreSecrets) line(`Keys need an encryption key first. Run this once: ${ENCRYPTION_COMMAND}`, "warn");
		else if (plugin.missing.length > 0) line(`Set ${plugin.missing.join(" and ")} first: npx wrangler secret put ${plugin.missing[0]}`, "warn");
		else head.append(integrationButton("Connect", () => api(`${path}/connect`, { method: "POST" }), "primary"));
	}
	// One that needs no sign-in says this of itself; what a provider said of a sign-in is its answer.
	if (!plugin.draftOnly && plugin.problem?.reason) line(plugin.auth === "none" ? plugin.problem.reason : `${plugin.label} said: ${plugin.problem.reason}`, plugin.auth === "none" ? "plain" : "fault");
	if (!plugin.draftOnly && plugin.problem?.sunset) line(`${plugin.label} ends this access: ${plugin.problem.sunset}.`, "plain");
	parts.push(state);
	const as = plugin.account?.handle ?? plugin.account?.id ?? "this account";
	for (const field of plugin.settings.filter((each) => each.ask && plugin.connected && !each.answered)) parts.push(integrationQuestion(plugin, field, as));
	if (plugin.usedBy) {
		const used = tag("div", "settings-card integration");
		used.append(integrationUsedBy(plugin, path));
		parts.push(used);
	}
	const fields = plugin.settings.filter((field) => !(field.type === "secret" && field.signIn) && !(field.ask && !field.answered));
	if (fields.length > 0) {
		const card = tag("div", "settings-card integration");
		for (const field of fields) card.append(integrationField(plugin, field, path, integrations.canStoreSecrets));
		parts.push(card);
	}
	if (plugin.tools.length > 0) {
		const card = tag("div", "settings-card integration");
		card.append(integrationTools(plugin, path, integrations.approvals));
		parts.push(card);
	}
	// What it cost today, as pi-term estimates it (the provider's bill is the real count), against its daily stop.
	const { today = 0, limit = null } = plugin.spend ?? {};
	if (limit !== null || today > 0) {
		const card = tag("div", "settings-card");
		const row = tag("div", "setting");
		const words = tag("span", "setting-text");
		const reached = limit !== null && today >= limit;
		words.append(tag("span", "", `Spending today: ${dollars(today)}${limit === null ? "" : ` of ${dollars(limit)}`}`));
		const help = tag("small", reached ? "connector-expired" : "", reached ? `The daily stop is reached: nothing more goes to ${plugin.label} until midnight UTC. ` : "Estimated; resets at midnight UTC. ");
		if (plugin.setup?.spendLimit) help.append(outLink(`Set a hard limit in ${plugin.label}'s console`, plugin.setup.spendLimit));
		words.append(help);
		row.append(words);
		card.append(row);
		parts.push(card);
	}
	if (plugin.supported && plugin.auth !== "none" && plugin.connected) {
		const card = tag("div", "settings-card");
		const row = tag("div", "setting integration-actions");
		row.append(integrationButton("Check", () => api(`${path}/check`, { method: "POST" })), integrationButton(plugin.auth === "oauth2" ? "Sign out" : "Disconnect", () => api(`${path}/sign-out`, { method: "POST" }), "danger", true), removeButton(plugin));
		card.append(row);
		parts.push(card);
	} else parts.push(removeCard(plugin));
	return parts;
}

/** Remove, last on an added one's page, with what it does. */
function removeCard(plugin) {
	const card = tag("div", "settings-card");
	const row = tag("div", "setting");
	const text = tag("span", "setting-text");
	text.append(tag("span", "", `Remove ${plugin.label}`), tag("small", "", plugin.auth === "none" ? "Takes it off every agent. Its settings stay for next time." : "Signs out and takes it off every agent. Its keys and settings stay for next time."));
	row.append(text, removeButton(plugin));
	card.append(row);
	return card;
}

/** A setting asked once, of the account signed in ("Did you create this X app with @handle?"): Yes or No. */
function integrationQuestion(plugin, field, as) {
	const card = tag("div", "settings-card");
	const row = tag("div", "setting");
	const text = tag("span", "setting-text");
	text.append(tag("span", "", field.ask.replace("{handle}", as)), ...(field.help ? [tag("small", "", field.help)] : []));
	const choices = tag("div", "integration-actions");
	for (const [label, value] of [
		["Yes", true],
		["No", false],
	]) {
		const button = tag("button", "", label);
		button.type = "button";
		button.addEventListener("click", () => saveSetting(plugin, field.key, value, button));
		choices.append(button);
	}
	row.append(text, choices);
	card.append(row);
	return card;
}

/**
 * Who uses it (src/agents/scouts.ts): Main itself, or a scout Main's requests for it go to, the shared Scout or an agent
 * of its own, which pi-term makes the first time Main asks.
 */
function integrationUsedBy(plugin, path) {
	const { use, agent } = plugin.usedBy;
	const row = tag("div", "setting");
	const text = tag("span", "setting-text");
	const named = agent?.name ?? (use === "own" ? `${plugin.label} scout` : "Scout");
	const said =
		use === "main"
			? "Main uses it directly. What it reads makes the rest of that turn ask before anything goes out."
			: agent
				? `Main hands its requests to ${named}.`
				: `pi-term makes ${named} the first time Main asks.`;
	text.append(tag("span", "", "Used by"), tag("small", "", said));
	const choices = tag("div", "segmented");
	choices.setAttribute("role", "group");
	choices.setAttribute("aria-label", `Who uses ${plugin.label}`);
	for (const [value, label] of [
		["main", "Main"],
		["shared", "Scout (shared)"],
		["own", "Its own agent"],
	]) {
		const button = tag("button", "", label);
		button.type = "button";
		button.setAttribute("aria-pressed", String(use === value));
		button.addEventListener("click", async () => {
			if (use === value) return;
			for (const each of choices.querySelectorAll("button")) each.disabled = true;
			try {
				await api(`${path}/use`, { method: "PUT", body: JSON.stringify({ use: value }) });
			} catch (error) {
				integrationNotice = { plugin: plugin.id, kind: "fault", text: error.message };
			}
			await loadIntegrations();
		});
		choices.append(button);
	}
	row.append(text, choices);
	return row;
}

/** A setting's row: its name, then a control by its type. A secret is never shown, only whether it is set. */
function integrationField(plugin, field, path, canStoreSecrets) {
	const row = tag("label", "setting");
	const text = tag("span", "setting-text");
	text.append(tag("span", "", field.label));
	let input;
	const save = async (value) => {
		input.disabled = true;
		try {
			await api(`${path}/settings`, { method: "PUT", body: JSON.stringify({ values: { [field.key]: value } }) });
		} catch (error) {
			integrationNotice = { plugin: plugin.id, kind: "fault", text: error.message };
		}
		await loadIntegrations();
	};
	if (field.type === "boolean") {
		input = Object.assign(tag("input", "switch"), { type: "checkbox", checked: field.value === true });
		input.setAttribute("role", "switch");
		input.addEventListener("change", () => save(input.checked));
	} else if (field.type === "enum") {
		input = tag("select");
		for (const option of field.options ?? []) input.append(Object.assign(tag("option", "", option), { value: option, selected: option === field.value }));
		input.addEventListener("change", () => save(input.value));
	} else if (field.type === "secret") {
		// Set while signed in, it is what the sign-in uses: sign out to change it.
		const locked = field.signIn === true && plugin.connected;
		input = Object.assign(tag("input"), { type: "password", autocomplete: "off", placeholder: field.set ? "Saved" : "Not set", disabled: !canStoreSecrets || locked });
		input.addEventListener("change", () => input.value.trim() && save(input.value.trim()));
		if (locked) field = { ...field, help: [field.help, "Sign out to change it"].filter(Boolean).join(". ") };
	} else {
		const shown = field.type === "list" ? (field.value ?? []).join(", ") : (field.value ?? "");
		input = Object.assign(tag("input"), { type: field.type === "number" ? "number" : "text", value: String(shown), autocomplete: "off", spellcheck: false });
		input.addEventListener("change", () => {
			const value = input.value.trim();
			save(value === "" ? null : field.type === "number" ? Number(value) : field.type === "list" ? patternList(value) : value);
		});
	}
	if (field.help) text.append(tag("small", "", field.help));
	input.setAttribute("aria-label", field.label);
	row.append(text, input);
	return row;
}

/** Its tools, folded: each with how it may run, only tighter than its default (a write always asks). */
function integrationTools(plugin, path, approvals) {
	const details = tag("details", "connector-tools");
	details.open = integrationsOpen.has(plugin.id);
	details.addEventListener("toggle", () => (details.open ? integrationsOpen.add(plugin.id) : integrationsOpen.delete(plugin.id)));
	const asking = plugin.tools.filter((tool) => tool.setting === "ask").length;
	const off = plugin.tools.filter((tool) => tool.setting === "off").length;
	details.append(tag("summary", "", [`${plugin.tools.length} ${plugin.tools.length === 1 ? "tool" : "tools"}`, `${asking} ask first`, off > 0 ? `${off} off` : ""].filter(Boolean).join(" · ")));
	const list = tag("ul", "connector-tool-list");
	for (const tool of plugin.tools) {
		const row = tag("li");
		const label = tag("label", "connector-tool");
		const words = tag("span", "setting-text");
		const facts = [tool.effect === "read" ? "reads" : "posts or changes something", tool.offered ? "" : "not offered while approvals are off", tool.description];
		words.append(tag("span", "", tool.name), tag("small", "", facts.filter(Boolean).join(" · ")));
		const select = tag("select");
		select.setAttribute("aria-label", `How ${tool.name} may run`);
		for (const choice of tool.choices) select.append(Object.assign(tag("option", "", TOOL_SETTING_WORDS[choice] ?? choice), { value: choice, selected: choice === tool.setting }));
		select.addEventListener("change", async () => {
			select.disabled = true;
			try {
				await api(`${path}/tools/${encodeURIComponent(tool.name)}`, { method: "PUT", body: JSON.stringify({ setting: select.value }) });
			} catch (error) {
				integrationNotice = { plugin: plugin.id, kind: "fault", text: error.message };
			}
			await loadIntegrations();
		});
		label.append(words, select);
		row.append(label);
		list.append(row);
	}
	details.append(list);
	return details;
}

/*
 * ---------- Projects: the git state of the agent's folders, and its pull requests, in the sidebar; and the projects the
 * user added (a GitHub repo or a folder of files), one of which the chat can work in ----------
 */

// Imported here, next to its use, so this change stays apart from others to the import line above.
import { endSavedEdit, projectHash, projectRows, projectWhere, settleRestore, trashSession } from "./state.js";

/** Tools whose end may have changed a repo. */
const GIT_TOOLS = new Set(["bash", "write", "edit", "github_pr"]);
/** Tools whose end may have changed a project's notes or files. */
const PROJECT_TOOLS = new Set(["project_notes", "project_files", "coding_session"]);
const gitBar = document.getElementById("git");
const gitEmpty = document.getElementById("git-empty");
let gitTimer;
let gitLoading = false;
/** A refresh asked for while one was loading: it runs once that one is done. */
let gitAgain = false;
/** The online runners when the bar was last refreshed for them. */
let gitMachines = "";
/** Which repos' file lists are open, kept across refreshes. */
const gitOpen = new Set();

function refreshGitSoon() {
	clearTimeout(gitTimer);
	gitTimer = setTimeout(refreshGit, 800);
}

async function refreshGit() {
	if (document.visibilityState !== "visible") return;
	if (gitLoading) return void (gitAgain = true);
	gitLoading = true;
	try {
		const headers = memoryToken ? { authorization: `Bearer ${memoryToken}` } : {};
		const [git] = await Promise.all([
			fetch("/git", { headers })
				.then((response) => (response.ok ? response.json() : undefined))
				.catch(() => undefined),
			loadProjects(),
		]);
		// No /git (offline, or no machine answered) but the added projects loaded: those show with the repos last seen.
		if (git) renderGit(git);
		else if (projects.available) renderGit(lastGit ?? { repos: [], github: [] });
		// A project's page waiting on the list: shown now, or left if this server has none.
		else renderProjectPage();
		await refreshSideLists(headers);
	} catch {
		// Offline: the bar keeps its last state.
	} finally {
		gitLoading = false;
		if (gitAgain) {
			gitAgain = false;
			refreshGitSoon();
		}
	}
}

/** The repos last listed, for the diff view's file list and to draw the bar again without asking. */
let lastGit;

function renderGit({ machine, repos = [], github = [] } = lastGit ?? {}) {
	lastGit = { machine, repos, github };
	if (diffDialog.open) renderDiffFiles();
	renderProjectChip();
	renderProjectPage();
	const added = projects.available === true;
	// Add project only where the sheet has something to offer: the GitHub App, or file storage for folders.
	const canAdd = added && (projects.github || projects.folders);
	gitBar.hidden = !repos.length && !github.length && !(added && projects.list.length) && !canAdd;
	gitEmpty.hidden = !gitBar.hidden;
	if (gitBar.hidden) return gitBar.replaceChildren();
	gitBar.replaceChildren(
		Object.assign(document.createElement("h2"), { className: "sidebar-heading", textContent: "Projects" }),
		// The added projects first, each with its clone and its PRs folded in; then the repos no project has.
		...projectRows(added ? projects.list : [], repos, github).flatMap((row) => (row.project ? [addedProjectRow(row), ...sessionRows(row.project)] : [row.repo ? repoRow(row.repo, machine) : githubRow(row.ghProject)])),
		...(canAdd ? [addProjectRow()] : []),
	);
	for (const [path, files] of gitTrees) {
		if (repos.some((repo) => repo.path === path && repo.changes.length)) continue;
		files.cleanUp();
		gitTrees.delete(path);
	}
}

/** A repo's state at the row's far edge: its changes, else its open PRs, else clean. */
function repoState(repo) {
	const count = repo.changes.length + (repo.more ? "+" : "");
	return repo.changes.length ? ["git-dirty", `${count} changed`] : openCount(repo.prs) ? ["git-clean", openCount(repo.prs)] : ["git-clean", "clean"];
}

/** A clone on a machine: its row, opening on its branch, its changed files and the agent's PRs. */
function repoRow(repo, machine) {
	const where = machine === "cloud" ? "cloud" : "Mac";
	const details = projectRow(repo.path, repo.path.split("/").at(-1), where, repoState(repo), `${repo.path} on ${machine}`);
	repoDetails(repo, details);
	return details;
}

/** A repo with the agent's PRs that no machine here has a clone of. */
function githubRow(project) {
	const details = projectRow(`github:${project.repo}`, project.repo.split("/").at(-1), "GitHub", ["git-clean", openCount(project.prs) || "no open PRs"], project.repo);
	details.append(...pullRequestList(project.repo, project.prs));
	return details;
}

/** A clone's branch, its changed files and the agent's PRs, under its row (its own, or an added project's). */
function repoDetails(repo, details) {
	const sync = [repo.ahead ? `↑${repo.ahead}` : "", repo.behind ? `↓${repo.behind}` : ""].filter(Boolean).join(" ");
	const count = repo.changes.length + (repo.more ? "+" : "");
	const branch = Object.assign(document.createElement("p"), { className: "project-branch" });
	branch.append(Object.assign(document.createElement("span"), { className: "git-branch", textContent: repo.branch ?? "detached" }));
	if (sync) branch.append(` ${sync}`);
	if (repo.changes.length) branch.append(` · ${count} changed file${repo.changes.length === 1 && !repo.more ? "" : "s"}`);
	details.append(branch);
	if (repo.changes.length) {
		// The same tree each time, moved into the new row: rebuilt, it would lose its folders' state and flicker.
		let files = gitTrees.get(repo.path);
		if (!files) {
			files = changedFilesTree((path) => {
				closeDrawer();
				goTo(diffHash(repo.path, path));
			});
			gitTrees.set(repo.path, files);
		}
		files.update(repo.changes);
		details.append(files.mount);
		if (repo.more) details.append(Object.assign(document.createElement("p"), { className: "git-more", textContent: "… more not shown" }));
	}
	if (repo.github) details.append(...pullRequestList(repo.github, repo.prs ?? []));
}

/** A project's row: its name, where it lives, a rule out to its state; it opens on its branch and the agent's PRs. */
function projectRow(key, name, where, [stateClass, stateText], title) {
	const details = document.createElement("details");
	details.className = "git-repo";
	details.dataset.key = key;
	details.open = gitOpen.has(key);
	details.addEventListener("toggle", () => (details.open ? gitOpen.add(key) : gitOpen.delete(key)));
	const summary = document.createElement("summary");
	summary.title = title;
	const span = (className, text) => Object.assign(document.createElement("span"), { className, textContent: text });
	const icon = document.createElement("span");
	icon.className = "git-icon";
	icon.innerHTML = `<svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 6a1.5 1.5 0 0 1 1.5-1.5h3.2l1.6 1.8h6.2A1.5 1.5 0 0 1 17 7.8v6.7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5Z" /></svg>`;
	summary.append(icon, span("git-name", name), span("project-where", where), span("git-leader", ""), span(stateClass, stateText));
	details.append(summary);
	return details;
}

function openCount(prs = []) {
	const open = prs.filter((pr) => pr.state === "open").length;
	return open ? `${open} open PR${open === 1 ? "" : "s"}` : "";
}

/** Pull requests shown under a project: the open ones first, then the latest merged or closed. */
const PRS_SHOWN = 5;
const PR_OPEN_ICON = "M6 6.75v6.5M14 13.25V8.5a2 2 0 0 0-2-2H9.5M11 5l-1.5 1.5L11 8";
const PR_MERGED_ICON = "M6 6.75v6.5M7.2 6.3c1.2 2.4 3 3.7 5.05 3.7";

/** What a PR is waiting on, in a few words, and its tone: failed, ready, waiting, merged or done. */
function prStatus(pr) {
	if (pr.state === "merged") return ["merged", `merged ${ago(pr.updatedAt)}`];
	if (pr.state === "closed") return ["done", "closed"];
	if (pr.failing.length) return ["failed", "checks failed"];
	if (pr.review === "changes_requested") return ["waiting", "changes requested"];
	if (pr.review === "approved") return ["ready", pr.passed ? "approved, checks passed" : "approved"];
	if (pr.passed) return ["ready", "checks passed"];
	return ["done", "open"];
}

function pullRequestList(repo, prs) {
	const all = `https://github.com/${repo}/pulls`;
	if (!prs.length) return [Object.assign(document.createElement("p"), { className: "project-note", textContent: "No pull requests from the agent yet." })];
	// The server lists them newest first.
	const shown = [...prs.filter((pr) => pr.state === "open"), ...prs.filter((pr) => pr.state !== "open")].slice(0, PRS_SHOWN);
	const list = document.createElement("ul");
	list.className = "pr-list";
	list.setAttribute("aria-label", `Pull requests in ${repo}`);
	for (const pr of shown) {
		const [tone, text] = prStatus(pr);
		const item = document.createElement("li");
		const link = Object.assign(document.createElement("a"), { className: `pr-row pr-${tone}`, href: pr.url, target: "_blank", rel: "noopener noreferrer" });
		const icon = `<svg class="icon pr-icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="6" cy="5" r="1.75" /><circle cx="6" cy="15" r="1.75" /><circle cx="14" cy="${pr.state === "merged" ? 10 : 15}" r="1.75" /><path d="${pr.state === "merged" ? PR_MERGED_ICON : PR_OPEN_ICON}" /></svg>`;
		link.innerHTML = icon;
		const body = Object.assign(document.createElement("span"), { className: "pr-text" });
		const meta = Object.assign(document.createElement("span"), { className: "pr-meta" });
		meta.append(Object.assign(document.createElement("span"), { className: "pr-number", textContent: `#${pr.number}` }), " · ", Object.assign(document.createElement("span"), { className: "pr-state", textContent: text }));
		body.append(Object.assign(document.createElement("span"), { className: "pr-title", textContent: pr.title }), meta);
		link.append(body);
		link.title = `${pr.title} (#${pr.number}, ${text}): opens on GitHub`;
		item.append(link);
		list.append(item);
	}
	const more = Object.assign(document.createElement("a"), { className: "project-more", href: all, target: "_blank", rel: "noopener noreferrer", textContent: "All on GitHub" });
	return [list, more];
}

/*
 * Added projects (GET /projects): a GitHub repo or a folder of the user's files. Opening one puts the chat in it: each
 * turn then carries its instructions and the agent's notes on it, and the chat stays on the cloud machine. A server
 * from before projects answers 404 here, and the bar then shows only the agent's repos, as it always has.
 */

/** User-added projects (GET /projects); available is false when the server has no /projects (an older deploy). */
let projects = { available: undefined, list: [], open: null, github: false, folders: false, limits: {} };
/** id → { files, bytes } (or { error }), for the folder whose page is shown. */
const projectFiles = new Map();
/** id → trash list (or { error }), for the folder whose page is shown (its count is on the page). */
const projectTrash = new Map();
/** id → instructions being edited (kept across refreshes). */
const projectDrafts = new Map();
/** id → "Uploading 2 of 5…", while its files go up. */
const projectUploads = new Map();

/** Each GitHub project's full list of sessions (GET /projects/:id/sessions): /projects carries only the latest 20. */
const projectSessions = new Map();

async function fetchProjectSessions(id) {
	try {
		projectSessions.set(id, (await api(`/projects/${id}/sessions`)).sessions ?? []);
	} catch {
		// The capped list from /projects stands in.
	}
}

/** A project's sessions: the full list once fetched, else the latest that /projects carried. */
const sessionsOf = (project) => projectSessions.get(project.id) ?? project.sessions ?? [];
/** When available last came back false; asked again after 5 minutes. */
let projectsCheckedAt = 0;
const PROJECTS_RECHECK_MS = 5 * 60_000;

async function loadProjects() {
	if (projects.available === false && Date.now() - projectsCheckedAt < PROJECTS_RECHECK_MS) return;
	try {
		// api() reads a page that isn't JSON (the app's own 404) as {}: only a list of projects says the server has them.
		const body = await api("/projects");
		if (!Array.isArray(body.projects)) throw new Error("no projects here");
		const { projects: list, ...rest } = body;
		projects = { available: true, github: false, folders: false, limits: {}, ...rest, list, open: body.open ?? null };
	} catch (error) {
		// Offline (fetch's TypeError): the projects last listed stay. Anything else: this server has none.
		if (projects.available && error instanceof TypeError) return;
		projects = { ...projects, available: false, list: [], open: null };
		projectsCheckedAt = Date.now();
	}
	// The shown page's files and trash are listed afresh (the agent or the cloud machine may have changed them); any
	// other folder's are forgotten, and listed again when its page next opens.
	for (const map of [projectFiles, projectTrash]) for (const id of map.keys()) if (id !== projectShown) map.delete(id);
	const shown = projects.list.find((p) => p.id === projectShown && p.kind === "folder");
	if (shown) await Promise.all([fetchProjectFiles(shown.id), fetchProjectTrash(shown.id)]);
	// A GitHub project's page lists all its sessions, fetched afresh with each listing; other projects' full lists go.
	// (The list holding the session on screen stays too: its chip reads it.)
	for (const [id, list] of projectSessions) if (id !== projectShown && !list.some((each) => each.conversationId === state.focusId)) projectSessions.delete(id);
	// Every list kept (the shown project's, and the one with the session on screen) is fetched afresh, so a session's
	// title, PR and state reach its chip and the page as they reach the sidebar.
	const kept = new Set(projectSessions.keys());
	if (projects.list.some((p) => p.id === projectShown && p.kind === "github")) kept.add(projectShown);
	await Promise.all([...kept].map(fetchProjectSessions));
}

/** Lists a folder's files (or its trash) once, for a page that opened without them, then draws it again. */
const projectLoading = new Set();
function loadOnce(map, load, id) {
	const key = `${map === projectTrash ? "trash" : map === projectSessions ? "sessions" : "files"}:${id}`;
	if (map.has(id) || projectLoading.has(key)) return;
	projectLoading.add(key);
	load(id).finally(() => {
		projectLoading.delete(key);
		renderGit();
	});
}

async function fetchProjectFiles(id) {
	try {
		projectFiles.set(id, await api(`/projects/${id}/files`));
	} catch (error) {
		projectFiles.set(id, { error: error.message });
	}
}

async function fetchProjectTrash(id) {
	try {
		projectTrash.set(id, (await api(`/projects/${id}/trash`)).files ?? []);
	} catch (error) {
		projectTrash.set(id, { error: error.message });
	}
}

const projectFileUrl = (id, path) => `/projects/${id}/file?path=${encodeURIComponent(path)}`;

function plural(n, word) {
	return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** A size against a limit: "1 GB", not "1024.0 MB". */
function limitLabel(bytes) {
	return bytes >= 1024 ** 3 ? `${Math.round((bytes / 1024 ** 3) * 10) / 10} GB` : sizeLabel(bytes);
}

const FOLDER_ICON = "M3 6a1.5 1.5 0 0 1 1.5-1.5h3.2l1.6 1.8h6.2A1.5 1.5 0 0 1 17 7.8v6.7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5Z";
/** A repo: GitHub's book with its bookmark. */
const REPO_ICON = "M5 3.5h10v13H5A1.5 1.5 0 0 1 3.5 15V5A1.5 1.5 0 0 1 5 3.5ZM3.5 15A1.5 1.5 0 0 1 5 13.5h10M7 3.5v6l1.5-1 1.5 1v-6";
const FILE_ICON = "M5.5 3h6l3.5 3.5v9a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15.5v-11A1.5 1.5 0 0 1 5.5 3ZM11 3v4h4";
const DOWNLOAD_ICON = "M10 3.5V13M6 9l4 4 4-4M4 16.5h12";
const UPLOAD_ICON = "M10 13V3.5M6 7.5l4-4 4 4M4 16.5h12";
const NEXT_ICON = "M8 5l5 5-5 5";

/** An added project's row: a link to its page (#p/<id>), marked while that page is shown; its state at the far edge. */
function addedProjectRow({ project, repo, ghProject }) {
	const { id } = project;
	const [stateClass, stateText] = project.open
		? ["project-open", "open"]
		: project.kind === "github"
			? repo
				? repoState(repo)
				: ["git-clean", openCount(ghProject?.prs) || "no open PRs"]
			: ["git-clean", plural(project.files ?? 0, "file")];
	const row = Object.assign(document.createElement("a"), { className: "side-row project-link", href: projectHash(id) });
	row.dataset.id = id;
	row.title = `${project.name}: ${project.repo ? `${project.repo} at ${project.path}` : project.path}`;
	if (id === projectShown) row.setAttribute("aria-current", "page");
	const icon = tag("span", "git-icon");
	icon.innerHTML = iconSvg(project.kind === "github" ? REPO_ICON : FOLDER_ICON);
	row.append(icon, tag("span", "git-name", project.name), tag("span", "project-where", project.kind === "github" ? "GitHub" : "Folder"), tag("span", "git-leader", ""), tag("span", stateClass, stateText));
	// Through the URL (pushed, so Back returns), as a chat's row; the drawer closes as it does for a view.
	row.addEventListener("click", (event) => {
		// A click to open it in another tab or window is the browser's.
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		closeDrawer();
		goToProject(id);
	});
	return row;
}

/** Sessions a GitHub project's row lists under it, the most recent first; its page lists them all. */
const SIDEBAR_SESSIONS = 3;

/** A GitHub project's latest coding sessions, under its row: each to its chat, marked while it is on screen. */
function sessionRows(project) {
	return (project.sessions ?? []).slice(0, SIDEBAR_SESSIONS).map((session) => {
		const row = Object.assign(document.createElement("a"), { className: "side-row session-link", href: sessionHash(session.conversationId) });
		row.title = `${session.title || "Untitled session"}: ${session.branch}${session.pr ? `, PR #${session.pr}${session.prState ? ` ${session.prState}` : ""}` : ""}`;
		if (state.focus?.kind === "session" && state.focusId === session.conversationId) row.setAttribute("aria-current", "page");
		row.append(tag("span", "git-name", session.title || "Untitled session"), tag("span", "git-leader", ""), tag("span", "git-clean", session.pr ? `#${session.pr}${session.prState && session.prState !== "open" ? ` ${session.prState}` : ""}` : ago(session.updatedAt)));
		row.addEventListener("click", (event) => {
			if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
			closeDrawer();
		});
		return row;
	});
}

/** Marks the row of the project whose page is shown, and only that one. */
function markProjectRows() {
	for (const row of gitBar.querySelectorAll("a.project-link")) {
		if (row.dataset.id === projectShown) row.setAttribute("aria-current", "page");
		else row.removeAttribute("aria-current");
	}
}

/** "Add project": the sheet with From GitHub and New folder. */
function addProjectRow() {
	const row = sideRow("button", "M10 4.5v11M4.5 10h11", "Add project");
	row.type = "button";
	row.classList.add("project-add");
	row.addEventListener("click", () => {
		// On a phone the sheet comes up over the chat, as the ChatGPT and Claude apps' New project does.
		closeDrawer();
		openProjectSheet();
	});
	return row;
}

/** Runs a project's action from its button: it waits while it runs, a failure becomes a notice, then the bar is listed afresh. */
async function runProjectAction(button, run) {
	button.disabled = true;
	try {
		// false: nothing changed (a download, a view), so no refresh.
		if ((await run(button)) === false) return;
	} catch (error) {
		state.notices.push({ level: "error", text: error.message ?? String(error), at: Date.now() });
		render();
	} finally {
		button.disabled = false;
	}
	await refreshGit();
}

function projectButton(label, run, className = "") {
	const button = tag("button", className, label);
	button.type = "button";
	button.addEventListener("click", () => runProjectAction(button, run));
	return button;
}

/**
 * A ⋯ menu's destructive row (Remove, Delete): the first tap arms it (it turns red and says so), a second within a few
 * seconds runs it, as an artifact's Delete does.
 */
function armedMenuRow(label, armedLabel, run) {
	const row = artifactMenuRow(TRASH_ICON, label);
	row.classList.add("danger");
	let armed;
	row.addEventListener("click", async () => {
		if (!armed) {
			row.dataset.armed = "true";
			row.querySelector("span").textContent = armedLabel;
			armed = setTimeout(() => {
				armed = undefined;
				delete row.dataset.armed;
				row.querySelector("span").textContent = label;
			}, 4000);
			return;
		}
		clearTimeout(armed);
		messageMenu.hidePopover();
		try {
			await run();
		} catch (error) {
			state.notices.push({ level: "error", text: error.message ?? String(error), at: Date.now() });
			render();
		}
		await refreshGit();
	});
	return row;
}

function openMenu(rows, at) {
	messageMenu.replaceChildren(...rows);
	if (!messageMenu.matches(":popover-open")) messageMenu.showPopover();
	place(at);
	rows[0].focus();
}

/*
 * ---------- An added project's page (#p/<id>), in the chat's place ----------
 * Its name and where it lives, Open in chat and a ⋯ menu (Upload, Remove); then the user's instructions (read, with an
 * Edit link) and its files, or a GitHub project's repo and PRs, beside the agent's notes. On a phone it is one column:
 * Open in chat across it, the instructions, then Files, the notes and Recently deleted as rows that unfold. Each refresh
 * of the bar (loadProjects) draws it again in place: the scroll stays, and so does an edit in progress.
 */
const projectUi = {
	panel: $("project"),
	icon: $("project-icon"),
	name: $("project-name"),
	where: $("project-where"),
	open: $("project-open"),
	more: $("project-more"),
	barMore: $("bar-project-more"),
	status: $("project-status"),
	grid: $("project-grid"),
	sessions: $("project-sessions"),
	instructions: $("project-instructions"),
	files: $("project-files"),
	notes: $("project-notes"),
	trashRow: $("project-trash-row"),
	trash: $("project-trash"),
	trashNote: $("project-trash-note"),
	trashList: $("project-trash-list"),
	trashClose: $("project-trash-close"),
};
/** The added project whose page is on screen, while one is. */
let projectShown;
/** The project last asked for afresh because the list didn't have it ({ id, pending }): asked once, then the page is left. */
let projectAsked;
/** id → the editing of its instructions (a session, new each time Edit is tapped); what is typed is in projectDrafts. */
const projectEditing = new Map();
let editSessions = 0;
/** ids whose notes show in full (on this visit to the page). */
const notesShownAll = new Set();
/** On a phone: the page's cards unfolded ("files", "notes"). */
const projectFolds = new Set();
/** What each card was last drawn from: one drawn from the same is left as it is (its notes' images, a tree's folders). */
const cardDrawn = new WeakMap();

/** Show a project's page through the URL (pushed, so Back returns): route() shows it. */
function goToProject(id) {
	if (location.hash === projectHash(id)) route();
	else location.hash = projectHash(id);
}

/** Back to the main chat in the page's place (its project gone, or never known): replaced, so Back doesn't return to it. */
function leaveProject() {
	history.replaceState(null, "", location.pathname + location.search);
	route();
}

/** Shows the URL's project (route()): a folder's files and trash are listed as it opens. */
function showProject(id) {
	if (projectShown !== id) {
		projectShown = id;
		projectFolds.clear();
		notesShownAll.clear();
		projectUi.panel.scrollTop = 0;
		for (const card of [projectUi.instructions, projectUi.files, projectUi.notes]) cardDrawn.delete(card);
		if (projectUi.trash.open) projectUi.trash.close();
	}
	if (document.body.dataset.tab !== "project") showTab("project");
	markProjectRows();
	renderProjectPage();
}

const shownProject = () => (projectShown === undefined ? undefined : projects.list.find((p) => p.id === projectShown));

/** Fills a card from `build()`, unless it was last drawn from the same `from`. */
function drawCard(card, from, build) {
	const signature = JSON.stringify(from);
	if (cardDrawn.get(card) === signature) return;
	cardDrawn.set(card, signature);
	card.replaceChildren(...build());
}

/** A card's head: its name, then what sits at its far end (a link, a button, a time). */
function cardHead(title, ...end) {
	const head = tag("div", "project-card-head");
	head.append(tag("h2", "", title), ...end);
	return head;
}

/** On a phone, a folded card's row: its name, a summary and a chevron; a tap unfolds the card under it. */
function foldToggle(fold, title, summary) {
	const toggle = tag("button", "project-fold-toggle");
	toggle.type = "button";
	toggle.setAttribute("aria-expanded", String(projectFolds.has(fold)));
	toggle.innerHTML = iconSvg(NEXT_ICON);
	toggle.prepend(tag("span", "project-fold-name", title), tag("span", "project-fold-summary", summary));
	toggle.addEventListener("click", () => {
		if (projectFolds.has(fold)) projectFolds.delete(fold);
		else projectFolds.add(fold);
		renderProjectPage();
	});
	return toggle;
}

function textButton(label, run) {
	const button = tag("button", "text-button", label);
	button.type = "button";
	button.addEventListener("click", run);
	return button;
}

function renderProjectPage() {
	if (projectShown === undefined) return;
	const project = shownProject();
	if (!project) {
		// Not listed yet (the page was reloaded on it, or it was added elsewhere since the list came): wait for the list,
		// asked for afresh once. Gone, or no projects on this server: the main chat.
		const ask = projects.available === true && projectAsked?.id !== projectShown;
		if (projects.available === undefined || ask || projectAsked?.pending) {
			projectUi.status.hidden = false;
			projectUi.status.textContent = "Loading…";
			projectUi.grid.hidden = true;
			projectUi.panel.querySelector(".project-head").hidden = true;
			if (ask) {
				const asked = (projectAsked = { id: projectShown, pending: true });
				void loadProjects().finally(() => {
					asked.pending = false;
					renderGit();
				});
			}
			return;
		}
		return leaveProject();
	}
	projectAsked = undefined;
	const { id } = project;
	const folder = project.kind === "folder";
	if (folder) {
		loadOnce(projectFiles, fetchProjectFiles, id);
		loadOnce(projectTrash, fetchProjectTrash, id);
	}
	const top = projectUi.panel.scrollTop;
	projectUi.status.hidden = true;
	projectUi.grid.hidden = false;
	projectUi.panel.querySelector(".project-head").hidden = false;
	projectUi.panel.dataset.kind = project.kind;
	viewTitle.textContent = project.name;
	projectUi.icon.innerHTML = iconSvg(folder ? FOLDER_ICON : REPO_ICON);
	projectUi.name.textContent = project.name;
	projectUi.where.textContent = projectWhere(project, projectUploads.get(id));
	projectUi.where.title = projectUi.where.textContent;
	// A GitHub project's work goes into coding sessions (the card below), not the chat: no Open for one.
	projectUi.open.hidden = !folder;
	projectUi.sessions.hidden = folder;
	if (!folder) {
		loadOnce(projectSessions, fetchProjectSessions, id);
		drawSessions(project);
	}
	// Open: the dot, and a tap closes it (the chat leaves the project); closed, a tap opens it.
	projectUi.open.classList.toggle("is-open", project.open);
	projectUi.open.replaceChildren(...(project.open ? [tag("span", "project-open-dot"), "Open in chat · Close"] : ["Open in chat"]));
	projectUi.open.title = project.open ? `The chat works in ${project.name}: tap to close it` : `Work in ${project.name} in the chat`;
	projectUi.open.setAttribute("aria-label", project.open ? `Open in chat. Close ${project.name}` : `Open ${project.name} in chat`);

	drawInstructions(project);
	// The minute too, so the files' "5m ago" moves on.
	drawCard(projectUi.files, ["files", id, project, projectFiles.get(id), projectTrash.get(id), projectFolds.has("files"), folder ? null : lastGitFor(project), projects.limits, Math.floor(Date.now() / 60_000)], () =>
		folder ? folderCard(project) : repoCard(project),
	);
	drawNotes(project);
	const trashed = projectTrash.get(id);
	projectUi.trashRow.hidden = !folder || !trashed || (Array.isArray(trashed) && !trashed.length);
	if (folder) {
		projectUi.trashRow.innerHTML = iconSvg(NEXT_ICON);
		projectUi.trashRow.prepend(tag("span", "project-fold-name", "Recently deleted"), tag("span", "project-fold-summary", Array.isArray(trashed) ? String(trashed.length) : ""));
	}
	if (projectUi.trash.open) renderProjectTrash(project);
	projectUi.panel.scrollTop = top;
}

/** What is typed in each project's New session box, kept across redraws (the list refreshes under it). */
const sessionDrafts = new Map();
/** Projects whose New session is on its way. */
const sessionStarting = new Set();
/**
 * Each project's New session not yet confirmed: its task and requestId. A retry of the same task after a failure (its
 * answer lost, say) sends the same requestId, so the server gives back the session it made rather than a second one.
 */
const sessionRequests = new Map();

/**
 * A GitHub project's coding sessions (docs/coding-sessions.md §6): each a row to its chat, with its branch, PR and when it
 * was last active, then New session: a task box and Start, which opens the new session's chat.
 */
function drawSessions(project) {
	const { id } = project;
	const card = projectUi.sessions;
	const field = card.querySelector(".session-task");
	// Not redrawn while the box has focus: the list would take the words being typed.
	if (field && field.dataset.id === id && document.activeElement === field) return;
	const sessions = sessionsOf(project);
	drawCard(card, ["sessions", id, sessions, sessionStarting.has(id), Math.floor(Date.now() / 60_000)], () => {
		const list = tag("ul", "session-list");
		for (const session of sessions) {
			const row = Object.assign(document.createElement("a"), { className: "session-row", href: sessionHash(session.conversationId) });
			const pr = session.pr ? ` · PR #${session.pr}${session.prState ? ` ${session.prState}` : ""}` : "";
			row.append(tag("span", "session-title", session.title || "Untitled session"), tag("span", "session-meta", `${session.branch}${pr} · ${ago(session.updatedAt)}`));
			const item = document.createElement("li");
			item.append(row);
			list.append(item);
		}
		const empty = tag("p", "project-note", "No sessions yet. Each piece of work gets one: its own chat and branch, then its pull request.");
		const task = Object.assign(document.createElement("textarea"), { className: "session-task", rows: 2, placeholder: "What should this session do?" });
		task.dataset.id = id;
		task.value = sessionDrafts.get(id) ?? "";
		task.setAttribute("aria-label", `New coding session in ${project.name}`);
		task.addEventListener("input", () => sessionDrafts.set(id, task.value));
		const start = tag("button", "primary session-start", sessionStarting.has(id) ? "Starting…" : "Start");
		start.type = "button";
		start.disabled = sessionStarting.has(id);
		start.addEventListener("click", () => void startSession(project, task.value));
		const form = tag("div", "session-new");
		form.append(task, start);
		return [cardHead("Coding sessions"), ...(sessions.length ? [list] : [empty]), form];
	});
}

/** Start a session with the box's task (or none), then show its chat. */
async function startSession(project, task) {
	if (sessionStarting.has(project.id)) return;
	sessionStarting.add(project.id);
	renderProjectPage();
	// The same task tried again keeps its requestId; a changed one is a new start.
	const pending = sessionRequests.get(project.id);
	const request = pending?.task === task ? pending : { task, requestId: crypto.randomUUID() };
	sessionRequests.set(project.id, request);
	const hash = projectHash(project.id);
	try {
		const body = await api(`/projects/${project.id}/sessions`, { method: "POST", body: JSON.stringify({ task, requestId: request.requestId }) });
		sessionRequests.delete(project.id);
		sessionDrafts.delete(project.id);
		await Promise.all([loadProjects(), fetchProjectSessions(project.id)]);
		// Its chat, unless the user went elsewhere meanwhile: then it is only listed.
		if (location.hash === hash) location.hash = sessionHash(body.session.conversationId);
	} catch (error) {
		toast("error", `The session didn't start: ${error.message}`);
	} finally {
		sessionStarting.delete(project.id);
		renderGit();
	}
}

/** The repo and PRs an added GitHub project took in (projectRows), from the bar's last listing. */
function lastGitFor(project) {
	const { repos = [], github = [] } = lastGit ?? {};
	return projectRows(projects.list, repos, github).find((row) => row.project?.id === project.id) ?? {};
}

/** The user's instructions, read, with Edit; editing, the field with Save and Cancel. Not redrawn while being edited. */
function drawInstructions(project) {
	const { id } = project;
	const card = projectUi.instructions;
	const saved = project.instructions ?? "";
	if (projectEditing.has(id)) {
		const field = card.querySelector("textarea");
		// Drawn already: left as it is (the text cursor, what is typed), only Save follows the text saved elsewhere.
		if (field && field.dataset.id === id) {
			card.querySelector(".project-save").disabled = field.value === saved;
			return;
		}
	}
	drawCard(card, ["instructions", id, saved, projectEditing.has(id)], () => {
		const head = cardHead("Instructions");
		const hint = tag("p", "project-hint", project.kind === "github" ? "Sent with every turn of its coding sessions" : "Sent with every turn while the project is open");
		if (!projectEditing.has(id)) {
			head.append(
				textButton(saved ? "Edit" : "Add", () => {
					projectEditing.set(id, ++editSessions);
					renderProjectPage();
					card.querySelector("textarea")?.focus();
				}),
			);
			const text = saved ? tag("p", "project-instructions-text", saved) : tag("p", "project-hint", "None yet: how the agent should work in this project.");
			return [head, text, hint];
		}
		const field = tag("textarea", "project-instructions");
		field.id = `project-instructions-${id}`;
		field.dataset.id = id;
		field.rows = 5;
		field.maxLength = projects.limits.instructions ?? 4000;
		field.placeholder = "How the agent should work in this project";
		field.value = projectDrafts.get(id) ?? saved;
		field.setAttribute("aria-label", `Instructions for ${project.name}`);
		const session = projectEditing.get(id);
		const done = () => {
			projectDrafts.delete(id);
			projectEditing.delete(id);
			renderProjectPage();
		};
		const save = projectButton(
			"Save",
			async () => {
				const sent = field.value;
				// Kept as the draft while it saves (none when the listed text changed under it), so what was sent is known.
				projectDrafts.set(id, sent);
				await api(`/projects/${id}`, { method: "PUT", body: JSON.stringify({ instructions: sent }) });
				// Typed on while it saved, or Cancel then Edit: that editing is left as it is, its draft kept (Save follows it once listed).
				if (endSavedEdit(projectEditing, projectDrafts, id, session, sent, projects.list.find((p) => p.id === id)?.instructions ?? "")) renderProjectPage();
			},
			"primary project-save",
		);
		save.disabled = field.value === saved;
		field.addEventListener("input", () => {
			// The draft is what the editor holds while it is open, even typed back to the listed text: a Save that ends
			// then compares with it, never with a list refreshed meanwhile.
			projectDrafts.set(id, field.value);
			save.disabled = field.value === (shownProject()?.instructions ?? "");
		});
		field.addEventListener("keydown", (event) => event.key === "Escape" && done());
		const cancel = tag("button", "", "Cancel");
		cancel.type = "button";
		cancel.addEventListener("click", done);
		const actions = tag("div", "project-edit-actions");
		actions.append(save, cancel);
		return [head, field, actions, hint];
	});
}

/** A folder's files, each to view, download or delete (its ⋯); how much of the folder's room they take; its trash. */
function folderCard(project) {
	const { id } = project;
	const listed = projectFiles.get(id);
	const trashed = projectTrash.get(id);
	const upload = tag("button", "", "Upload");
	upload.type = "button";
	upload.addEventListener("click", () => pickProjectFiles(id));
	const bytes = listed?.bytes ?? project.bytes ?? 0;
	const count = listed?.files?.length ?? project.files ?? 0;
	const body = tag("div", "project-card-body");
	if (!listed) body.append(tag("p", "project-hint", "Loading files…"));
	else if (listed.error) body.append(tag("p", "project-hint", `Could not list the files: ${listed.error}`));
	else if (!listed.files?.length) body.append(tag("p", "project-hint", "No files yet: upload some, or ask the agent to make them."));
	else {
		const by = { user: "you", agent: "agent", machine: "cloud machine" };
		const list = tag("ul", "project-files");
		list.setAttribute("aria-label", `Files in ${project.name}`);
		for (const file of listed.files) {
			const item = tag("li", "project-file");
			const icon = tag("span", "project-file-icon");
			icon.innerHTML = iconSvg(FILE_ICON);
			const name = projectButton(file.path, () => viewProjectFile(id, file.path).then(() => false), "project-file-name");
			name.title = `View ${file.path}`;
			const text = tag("span", "project-file-text");
			text.append(name, tag("small", "", [sizeLabel(file.size), `by ${by[file.by] ?? file.by}`, file.updatedAt ? ago(file.updatedAt) : ""].filter(Boolean).join(" · ")));
			const download = projectButton("", () => downloadProjectFile(id, file.path).then(() => false), "icon-button");
			download.innerHTML = iconSvg(DOWNLOAD_ICON);
			download.setAttribute("aria-label", `Download ${file.path}`);
			download.title = "Download";
			const more = tag("button", "icon-button project-file-more");
			more.type = "button";
			more.innerHTML = iconSvg(MORE_ICON);
			more.setAttribute("aria-label", `More for ${file.path}`);
			more.setAttribute("aria-haspopup", "menu");
			more.title = "Delete";
			more.addEventListener("click", () =>
				openMenu([armedMenuRow("Delete", "Tap again to delete", () => api(projectFileUrl(id, file.path), { method: "DELETE" }))], more.getBoundingClientRect()),
			);
			item.append(icon, text, download, more);
			list.append(item);
		}
		body.append(list);
	}
	const room = projects.limits.folderBytes ? ` of ${limitLabel(projects.limits.folderBytes)}` : "";
	const foot = tag("div", "project-card-foot");
	foot.append(tag("span", "", `${plural(count, "file")} · ${sizeLabel(bytes)}${room}`));
	// Only with something to restore (an error listing it too, to say so).
	if (trashed && !(Array.isArray(trashed) && !trashed.length)) foot.append(textButton(Array.isArray(trashed) ? `Recently deleted (${trashed.length})` : "Recently deleted", () => openProjectTrash()));
	body.append(foot);
	projectUi.files.dataset.open = String(projectFolds.has("files"));
	return [foldToggle("files", "Files", `${count} · ${sizeLabel(bytes)}`), cardHead("Files", upload), body];
}

/** A GitHub project's repo: where its context came from, then its clone's branch and changes and the agent's PRs. */
function repoCard(project) {
	const { repo, ghProject } = lastGitFor(project);
	const context = project.context;
	const body = tag("div", "project-card-body");
	body.append(
		tag(
			"p",
			"project-note",
			!context
				? "Context is fetched when its first session starts."
				: context.error
					? `Context could not be read: ${context.error}`
					: `Context: ${context.files?.length ? context.files.join(", ") : "no CLAUDE.md, AGENTS.md or README"} (cached ${ago(context.cachedAt)})`,
		),
	);
	if (repo) repoDetails(repo, body);
	else if (ghProject) body.append(...pullRequestList(project.repo, ghProject.prs));
	else body.append(tag("p", "project-note", "No machine has a clone of it yet, and the agent has no pull requests in it."));
	const summary = repo ? repoState(repo)[1] : openCount(ghProject?.prs) || "no open PRs";
	projectUi.files.dataset.open = String(projectFolds.has("files"));
	return [foldToggle("files", "Repository", summary), cardHead("Repository"), body];
}

/** The agent's notes (project_notes), as the chat renders a reply (sanitized markdown), cut with Show all when long. */
function drawNotes(project) {
	const { id, notes } = project;
	const all = notesShownAll.has(id);
	const unfolded = projectFolds.has("notes");
	const updated = project.notesUpdatedAt ? `updated ${ago(project.notesUpdatedAt)}` : "";
	drawCard(projectUi.notes, ["notes", id, notes, updated, all, unfolded], () => {
		projectUi.notes.dataset.open = String(unfolded);
		const body = tag("div", "project-card-body");
		if (!notes) body.append(tag("p", "project-hint", "The agent keeps notes here as it works."));
		else {
			const text = tag("div", "body project-notes");
			text.innerHTML = notesMarkdown(notes);
			text.classList.toggle("clamped", !all);
			const more = textButton(all ? "Show less" : "Show all", () => {
				if (all) notesShownAll.delete(id);
				else notesShownAll.add(id);
				renderProjectPage();
			});
			more.classList.add("project-notes-more");
			body.append(text, more);
		}
		return [foldToggle("notes", "Agent's notes", updated ? updated.replace("updated ", "") : notes ? "" : "none yet"), cardHead("Agent's notes", tag("span", "project-hint", updated)), body];
	});
	// Show all only where something is cut (measured once drawn; a folded card measures when it unfolds).
	const text = projectUi.notes.querySelector(".project-notes");
	const more = projectUi.notes.querySelector(".project-notes-more");
	if (text && more) more.hidden = !all && text.scrollHeight <= text.clientHeight + 1;
}

function pickProjectFiles(id) {
	projectFilesInput.dataset.project = id;
	projectFilesInput.click();
}

function openProjectMenu(at) {
	const project = shownProject();
	if (!project) return;
	const rows = [];
	if (project.kind === "folder") {
		const upload = artifactMenuRow(UPLOAD_ICON, "Upload files");
		upload.addEventListener("click", () => {
			messageMenu.hidePopover();
			pickProjectFiles(project.id);
		});
		rows.push(upload);
	}
	rows.push(
		armedMenuRow("Remove project", "Tap again to remove", async () => {
			await api(`/projects/${project.id}`, { method: "DELETE" });
			projectDrafts.delete(project.id);
			projectEditing.delete(project.id);
			if (projectShown === project.id) leaveProject();
		}),
	);
	openMenu(rows, at.getBoundingClientRect());
}

projectUi.open.addEventListener("click", () => {
	const project = shownProject();
	if (project) void runProjectAction(projectUi.open, () => api(`/projects/${project.id}/${project.open ? "close" : "open"}`, { method: "POST" }));
});
projectUi.more.addEventListener("click", () => openProjectMenu(projectUi.more));
projectUi.barMore.addEventListener("click", () => openProjectMenu(projectUi.barMore));
projectUi.trashRow.addEventListener("click", () => openProjectTrash());

/* Recently deleted: a folder's replaced and deleted files, kept 30 days, each to restore. */

/** The dialog's opening (trashSession) while it is open: a Restore's failure is said in it (its notice would be behind it). */
let trashShown;

function openProjectTrash() {
	const project = shownProject();
	if (!project) return;
	trashShown = trashSession(project.id);
	renderProjectTrash(project);
	if (!projectUi.trash.open) projectUi.trash.showModal();
	// Listed afresh on opening: the agent may have deleted something since the page was drawn.
	void fetchProjectTrash(project.id).then(renderProjectPage);
}

function renderProjectTrash(project) {
	const { id } = project;
	const deleted = projectTrash.get(id);
	projectUi.trashNote.textContent = `Files deleted or overwritten in ${project.name}. Kept 30 days.`;
	projectUi.trashNote.hidden = false;
	const shown = trashShown?.id === id ? trashShown : undefined;
	if (shown?.error) {
		const said = tag("span", "project-trash-error", shown.error);
		said.setAttribute("role", "alert");
		projectUi.trashNote.append(said);
	}
	if (!deleted) return projectUi.trashList.replaceChildren(tag("p", "sheet-note", "Loading…"));
	if (deleted.error) return projectUi.trashList.replaceChildren(tag("p", "sheet-note", `Could not list them: ${deleted.error}`));
	if (!deleted.length) {
		// The page's middle, not two grey lines at its top: what would be here, and for how long.
		projectUi.trashNote.hidden = !shown?.error;
		const empty = tag("div", "modal-empty");
		empty.innerHTML = iconSvg(TRASH_ICON);
		empty.append(tag("p", "modal-empty-title", "Nothing deleted"), tag("p", "", `Files deleted or replaced in ${project.name} wait here for 30 days, each to restore.`));
		return projectUi.trashList.replaceChildren(empty);
	}
	// A card each, with room between them.
	const list = tag("ul", "project-files trash-cards");
	for (const file of deleted) {
		const item = tag("li", "project-file");
		const text = tag("span", "project-file-text");
		const what = file.reason === "replaced" ? `older version, replaced ${ago(file.deletedAt)}` : `deleted ${ago(file.deletedAt)}`;
		text.append(tag("span", "project-file-path", file.path), tag("small", "", `${sizeLabel(file.size)} · ${what}`));
		const restore = projectButton("Restore", async () => {
			// This opening's: closed, or another opened since (this project's or another's), it no longer speaks there.
			const from = trashShown?.id === id ? trashShown : trashSession(id);
			from.error = undefined;
			from.restoring.add(file.key);
			try {
				await api(`/projects/${id}/trash/restore`, { method: "POST", body: JSON.stringify({ key: file.key }) });
				settleRestore(trashShown, from, file.key);
			} catch (error) {
				if (settleRestore(trashShown, from, file.key, `Could not restore ${file.path}: ${error.message ?? String(error)}`)) renderProjectTrash(project);
				throw error;
			}
		});
		restore.setAttribute("aria-label", `Restore ${file.path}`);
		// Redrawn while it restores: still going.
		if (shown?.restoring.has(file.key)) restore.disabled = true;
		item.append(text, restore);
		list.append(item);
	}
	projectUi.trashList.replaceChildren(list);
}

projectUi.trashClose.addEventListener("click", () => projectUi.trash.close());
projectUi.trash.addEventListener("close", () => (trashShown = undefined));
closeOnBackdrop(projectUi.trash);

/** The top bar's chip: the open project's name; a tap shows its page. */
const projectChip = { button: $("project-chip"), name: $("project-chip-name") };

/** The coding session on screen, with its project, from the projects' last listing. */
function shownSession() {
	if (state.focus?.kind !== "session" || projects.available !== true) return undefined;
	for (const project of projects.list) {
		const session = sessionsOf(project).find((each) => each.conversationId === state.focusId);
		if (session) return { project, session };
	}
	return undefined;
}

/**
 * A session the lists don't have (older than the latest 20, or started since): each GitHub project's full list is
 * fetched, once per session asked for, and the chip drawn again.
 */
const sessionsAsked = new Set();
async function findSession(id) {
	if (sessionsAsked.has(id) || projects.available !== true) return;
	sessionsAsked.add(id);
	await loadProjects();
	if (!shownSession()) await Promise.all(projects.list.filter((project) => project.kind === "github").map((project) => fetchProjectSessions(project.id)));
	renderProjectChip();
	renderGit();
}

function renderProjectChip() {
	// A coding session's chat: its project, branch and PR; a tap shows its project.
	const inSession = shownSession();
	if (inSession) {
		const { project, session } = inSession;
		projectChip.button.hidden = false;
		projectChip.name.textContent = `${project.name} · ${session.branch}${session.pr ? ` · #${session.pr}` : ""}`;
		projectChip.button.title = `A coding session in ${project.repo}, on ${session.branch}${session.pr ? `, PR #${session.pr}${session.prState ? ` (${session.prState})` : ""}` : ""}`;
		projectChip.button.dataset.project = project.id;
		return;
	}
	const open = projects.available === true ? projects.list.find((p) => p.id === projects.open) : undefined;
	projectChip.button.hidden = !open;
	if (!open) return;
	projectChip.name.textContent = open.name;
	projectChip.button.title = `This chat works in ${open.name} (${open.path})`;
	projectChip.button.dataset.project = open.id;
}

projectChip.button.addEventListener("click", () => projectChip.button.dataset.project && goToProject(projectChip.button.dataset.project));

/* A folder's files: uploaded one at a time from the picker, downloaded and viewed as blobs (a plain link would carry no token before Access). */

const projectFilesInput = $("project-files-input");

projectFilesInput.addEventListener("change", async () => {
	const files = [...projectFilesInput.files];
	projectFilesInput.value = "";
	const id = projectFilesInput.dataset.project;
	if (!id || !files.length) return;
	const limit = projects.limits.fileBytes ?? MAX_ATTACHMENT_BYTES;
	for (const [i, file] of files.entries()) {
		// On its page, in the line under its name.
		projectUploads.set(id, `Uploading ${i + 1} of ${files.length}…`);
		renderProjectPage();
		try {
			if (file.size > limit) throw new Error(`${file.name} is over ${sizeLabel(limit)}`);
			// v1: into the folder's top level, under the file's own name.
			const response = await fetch(projectFileUrl(id, file.name), { method: "PUT", headers: authHeaders({ "content-type": "application/octet-stream" }), body: file });
			const result = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(result.error ?? `${file.name}: upload failed (${response.status})`);
		} catch (error) {
			state.notices.push({ level: "error", text: error.message ?? String(error), at: Date.now() });
			render();
		}
	}
	projectUploads.delete(id);
	await fetchProjectFiles(id);
	await refreshGit();
});

async function projectFileBlob(id, path) {
	const response = await fetch(projectFileUrl(id, path), { headers: authHeaders() });
	if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? `${path}: ${response.status}`);
	return response.blob();
}

async function downloadProjectFile(id, path) {
	const url = URL.createObjectURL(await projectFileBlob(id, path));
	const link = Object.assign(document.createElement("a"), { href: url, download: path.split("/").at(-1) });
	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** A file the viewer can show (a picture, video, audio, a PDF, text) opens there; any other downloads. An SVG downloads
 *  too: the agent or the machine may have written it, and on a blob URL of the app's own origin, opened as a page
 *  ("Open image in new tab"), its scripts would run beside the token. */
async function viewProjectFile(id, path) {
	const name = path.split("/").at(-1);
	const type = FILE_TYPES[name.split(".").at(-1)?.toLowerCase() ?? ""] ?? "";
	if (!viewerKind(type) || type === "image/svg+xml") return downloadProjectFile(id, path);
	const blob = await projectFileBlob(id, path);
	const url = URL.createObjectURL(blob.slice(0, blob.size, type));
	viewerUi.dialog.addEventListener("close", () => URL.revokeObjectURL(url), { once: true });
	openViewer(url, name, type);
}

/* Add project: a sheet, From GitHub (the repos the App can reach) or New folder (a name). */

const projectSheet = {
	dialog: $("project-sheet"),
	title: $("project-sheet-title"),
	back: $("project-sheet-back"),
	close: $("project-sheet-close"),
	pick: $("project-sheet-pick"),
	pickGithub: $("project-pick-github"),
	pickFolder: $("project-pick-folder"),
	github: $("project-sheet-github"),
	filter: $("project-repo-filter"),
	note: $("project-repo-note"),
	list: $("project-repo-list"),
	form: $("project-folder-form"),
	error: $("project-folder-error"),
};
/** The repos the App can reach, listed once per opening of the sheet: { repos, truncated } or { error }. */
let sheetRepos;
/** Bumped at each opening, so a list that comes back after the sheet was closed and opened again is dropped. */
let sheetOpening = 0;

function projectSheetPane(pane) {
	projectSheet.pick.hidden = pane !== "pick";
	projectSheet.github.hidden = pane !== "github";
	projectSheet.form.hidden = pane !== "folder";
	projectSheet.back.hidden = pane === "pick";
	projectSheet.title.textContent = pane === "github" ? "From GitHub" : pane === "folder" ? "New folder" : "New project";
}

function openProjectSheet() {
	sheetOpening += 1;
	sheetRepos = undefined;
	projectSheet.pickGithub.hidden = !projects.github;
	projectSheet.pickFolder.hidden = !projects.folders;
	projectSheet.form.reset();
	projectSheet.error.hidden = true;
	projectSheet.filter.value = "";
	projectSheet.list.replaceChildren();
	projectSheetPane("pick");
	projectSheet.dialog.showModal();
}

async function loadSheetRepos() {
	const opening = sheetOpening;
	projectSheet.note.textContent = "Loading…";
	projectSheet.list.replaceChildren();
	let answer;
	try {
		answer = await api("/projects/github-repos");
	} catch (error) {
		answer = { error: error.message };
	}
	if (opening !== sheetOpening) return;
	sheetRepos = answer;
	renderSheetRepos();
}

function renderSheetRepos() {
	if (!sheetRepos) return;
	if (sheetRepos.error) {
		projectSheet.note.textContent = sheetRepos.error;
		return projectSheet.list.replaceChildren();
	}
	const repos = sheetRepos.repos ?? [];
	const query = projectSheet.filter.value.trim().toLowerCase();
	const shown = query ? repos.filter((r) => r.repo.toLowerCase().includes(query) || (r.description ?? "").toLowerCase().includes(query)) : repos;
	// While searching, how many of them match ("2 of 19 repos").
	const count = query ? `${shown.length} of ${plural(repos.length, "repo")}` : plural(repos.length, "repo");
	projectSheet.note.textContent = `${count} the App can reach${sheetRepos.truncated ? ", more not shown" : ""}`;
	projectSheet.list.replaceChildren(...(shown.length ? shown.map(sheetRepoRow) : [tag("li", "today-empty", query ? "No repo matches." : "The pi-term App isn't on any repo yet.")]));
}

function sheetRepoRow(r) {
	const item = tag("li", "");
	const text = tag("span", "setting-text");
	// The owner muted before the repo's name, as GitHub lists them.
	const slash = r.repo.indexOf("/");
	const name = tag("span", "repo-name");
	name.append(tag("span", "repo-owner", r.repo.slice(0, slash + 1)), r.repo.slice(slash + 1));
	const about = [r.description, r.pushedAt && `pushed ${ago(Date.parse(r.pushedAt))}`].filter(Boolean).join(" · ");
	const badges = [r.private && "Private", r.archived && "Archived"].filter(Boolean).map((word) => tag("span", "repo-badge", word));
	const meta = tag("small", "repo-meta");
	meta.append(...badges, ...(about ? [tag("span", "", about)] : []));
	text.append(name, ...(badges.length || about ? [meta] : []));
	const button = tag("button", r.added ? "repo-add repo-added" : "repo-add", r.added ? "Added" : "Add");
	button.type = "button";
	button.disabled = r.added;
	button.setAttribute("aria-label", r.added ? `${r.repo} is added` : `Add ${r.repo}`);
	button.addEventListener("click", async () => {
		button.disabled = true;
		button.textContent = "Adding…";
		try {
			const { project } = await api("/projects", { method: "POST", body: JSON.stringify({ kind: "github", repo: r.repo, open: true }) });
			projectSheet.dialog.close();
			await refreshGit();
			if (project?.id) goToProject(project.id);
		} catch (error) {
			projectSheet.note.textContent = error.message;
			button.disabled = false;
			button.textContent = "Add";
		}
	});
	item.append(text, button);
	return item;
}

projectSheet.pickGithub.addEventListener("click", () => {
	projectSheetPane("github");
	if (!sheetRepos) void loadSheetRepos();
	// Straight to typing on a computer; a phone's keyboard would cover the list before it's seen.
	if (matchMedia("(min-width: 720px)").matches) projectSheet.filter.focus();
});
projectSheet.pickFolder.addEventListener("click", () => {
	projectSheetPane("folder");
	projectSheet.form.elements.name.focus();
});
projectSheet.filter.addEventListener("input", renderSheetRepos);
projectSheet.back.addEventListener("click", () => projectSheetPane("pick"));
projectSheet.close.addEventListener("click", () => projectSheet.dialog.close());
closeOnBackdrop(projectSheet.dialog);
projectSheet.form.addEventListener("submit", async (event) => {
	event.preventDefault();
	const name = projectSheet.form.elements.name.value.trim();
	projectSheet.error.hidden = true;
	if (!name) {
		projectSheet.error.hidden = false;
		projectSheet.error.textContent = "Give the folder a name.";
		return;
	}
	const submit = projectSheet.form.querySelector('button[type="submit"]');
	submit.disabled = true;
	try {
		const { project } = await api("/projects", { method: "POST", body: JSON.stringify({ kind: "folder", name, open: true }) });
		projectSheet.dialog.close();
		await refreshGit();
		if (project?.id) goToProject(project.id);
	} catch (error) {
		projectSheet.error.hidden = false;
		projectSheet.error.textContent = error.message;
	} finally {
		submit.disabled = false;
	}
});

/* Changed files as a tree (@pierre/trees): in the repos above, and down the diff view's left. */

/** Each repo's tree in the sidebar, kept across refreshes. */
const gitTrees = new Map();
/** Loaded on first use, a chunk of its own: the sidebar can show before it, and a repo with no changes never needs it. */
let treesLib;
/**
 * Inside the tree's shadow root: a long name scrolls the tree sideways rather than being cut short, the git letters
 * staying at the visible edge; the page's corners and type. The tree splits a name in two to cut it in the middle; each
 * half's grid is laid out as a block, or its columns stay 0px wide and the half after them draws over what follows.
 */
const TREE_CSS = `
[data-file-tree-virtualized-list], [data-file-tree-virtualized-sticky] { min-width: 100%; width: max-content; }
[data-type="item"] { min-width: 100%; width: max-content; }
[data-item-section="content"], [data-item-section="content"] * { overflow: visible !important; flex-shrink: 0 !important; min-width: max-content !important; }
[data-truncate-marker-cell], [data-truncate-content="overflow"] { display: none !important; }
[data-item-section="content"] [data-truncate-grid] { display: block !important; }
[data-item-section="git"] { position: sticky; right: 0; z-index: 1; padding-left: 6px; background: var(--surface); }
`;

/** A porcelain code ("M", "AM", "R", "?", "UU"…) as the tree's git status. */
function treeStatus(code) {
	if (code.startsWith("?")) return "untracked";
	if (code.includes("D")) return "deleted";
	if (code.includes("R")) return "renamed";
	if (code.startsWith("A")) return "added";
	return "modified";
}

/** A tree of changed files, made once and updated in place; `onPick(path)` when a file is clicked or Entered. */
function changedFilesTree(onPick) {
	const mount = document.createElement("div");
	mount.className = "changed-tree";
	let tree;
	let changes = [];
	let shown = "";
	let selected;
	const fit = () => (mount.style.height = `${tree.getVisibleCount() * tree.getItemHeight()}px`);
	const sync = () => {
		if (!tree) return;
		const signature = changes.map((c) => `${c.code} ${c.path}`).join("\n");
		if (signature !== shown) {
			shown = signature;
			tree.resetPaths(changes.map((c) => c.path));
			tree.setGitStatus(changes.map((c) => ({ path: c.path, status: treeStatus(c.code) })));
			fit();
		}
		for (const path of tree.getSelectedPaths()) if (path !== selected) tree.getItem(path)?.deselect();
		if (selected && !tree.getItem(selected)?.isSelected()) tree.getItem(selected)?.select();
	};
	// A click, not a selection change: picking the file already selected (the diff closed since) opens it again.
	mount.addEventListener("click", (event) => {
		const row = event.composedPath().find((el) => el instanceof HTMLElement && el.dataset.itemType === "file");
		if (row) onPick(row.dataset.itemPath);
	});
	(treesLib ??= import("@pierre/trees")).then(({ FileTree }) => {
		tree = new FileTree({ paths: [], flattenEmptyDirectories: true, initialExpansion: "open", density: "compact", unsafeCSS: TREE_CSS });
		tree.render({ containerWrapper: mount });
		tree.subscribe(fit);
		sync();
	});
	return {
		mount,
		/** The files to show, and the one to mark as open (none in the sidebar). */
		update(next, current) {
			changes = next;
			selected = current;
			sync();
		},
		cleanUp: () => tree?.cleanUp(),
	};
}

/* ---------- Background and Artifacts: what the agent is doing now in the sidebar, and what it has made on a page ---------- */

const runsSection = $("background");
/** The background runs last listed, kept to tick their elapsed time. */
let runs = [];
/** Which runs' tasks are open, kept across refreshes. */
const runOpen = new Set();

async function refreshSideLists(headers) {
	const [helpers, gallery] = await Promise.all(["/helpers", "/gallery"].map((path) => fetch(path, { headers }).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined)));
	if (helpers) renderRuns(helpers.runs ?? []);
	if (gallery) renderArtifacts(gallery.items ?? []);
}

/** One sidebar row in the repos' shape: an icon, the name, a rule out to the details at the far edge. */
function sideRow(tag, iconPath, name, ...details) {
	const row = document.createElement(tag);
	row.className = "side-row";
	const icon = document.createElement("span");
	icon.className = "git-icon";
	icon.innerHTML = `<svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><path d="${iconPath}" /></svg>`;
	const span = (className, text) => Object.assign(document.createElement("span"), { className, textContent: text });
	row.append(icon, span("git-name", name), span("git-leader", ""), ...details.filter(Boolean).map(([className, text]) => span(className, text)));
	return row;
}

function sideHeading(text, count) {
	const h2 = Object.assign(document.createElement("h2"), { className: "sidebar-heading", textContent: text });
	if (count) h2.append(Object.assign(document.createElement("span"), { className: "sidebar-count", textContent: count }));
	return h2;
}

function elapsed(since) {
	const minutes = Math.max(0, Math.floor((Date.now() - since) / 60_000));
	return minutes < 1 ? "just now" : minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function renderRuns(list) {
	runs = list;
	runsSection.hidden = !runs.length;
	if (!runs.length) return runsSection.replaceChildren();
	runsSection.replaceChildren(
		sideHeading("Background", `${runs.length} running`),
		...runs.map((run) => {
			const details = document.createElement("details");
			details.className = "git-repo run";
			details.open = runOpen.has(run.id);
			details.addEventListener("toggle", () => (details.open ? runOpen.add(run.id) : runOpen.delete(run.id)));
			const summary = sideRow("summary", "M10 4v6l3.5 2", run.title, ["run-where", run.machine ? "Mac" : "cloud"], ["run-time", elapsed(run.startedAt)]);
			summary.prepend(Object.assign(document.createElement("span"), { className: "run-pulse" }));
			summary.querySelector(".git-icon").remove();
			summary.title = run.task;
			details.append(summary, Object.assign(document.createElement("p"), { className: "run-task", textContent: run.task }));
			return details;
		}),
	);
}

/* Artifacts: the apps the agent built and the files it shared (src/gallery.ts), counted in the sidebar, all on a page. */

/** The artifacts last listed, newest first. */
let artifacts = [];
const artifactsUi = { panel: $("artifacts"), count: $("artifacts-count"), filter: $("artifacts-filter"), empty: $("artifacts-empty"), grid: $("artifacts-grid") };
/** The page's filter: all, app, page, or file. */
let artifactKind = "all";
const ARTIFACT_KINDS = [
	["all", "All"],
	["app", "Apps"],
	["page", "Pages"],
	["file", "Files"],
];
const ARTIFACT_ICONS = {
	app: "M4.5 4.5h4v4h-4zM11.5 4.5h4v4h-4zM4.5 11.5h4v4h-4zM11.5 11.5h4v4h-4z",
	page: "M5.5 3h6l3.5 3.5v9a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15.5v-11A1.5 1.5 0 0 1 5.5 3ZM11 3v4h4M7 10.5h6M7 13h4",
	file: "M7.5 10.5l5-5a2.1 2.1 0 0 1 3 3l-6 6a3.5 3.5 0 0 1-5-5l5.5-5.5",
};
const TRASH_ICON = "M4 6h12M8.5 6V4.5h3V6M5.5 6l.7 10a1 1 0 0 0 1 .9h5.6a1 1 0 0 0 1-.9l.7-10M8.5 9v5M11.5 9v5";
const LINK_ICON = "M8.5 11.5a3 3 0 0 0 4.2 0l2.5-2.5a3 3 0 0 0-4.2-4.2l-.8.8M11.5 8.5a3 3 0 0 0-4.2 0L4.8 11a3 3 0 0 0 4.2 4.2l.8-.8";

const iconSvg = (path) => `<svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><path d="${path}" /></svg>`;

function sinceText(at) {
	const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h ago`;
	return `${Math.round(minutes / 1440)}d ago`;
}

/** "App · v4 · 2h ago", "Shared file · 5d ago". */
function artifactMeta(item) {
	const kind = item.kind === "file" ? "Shared file" : item.kind === "page" ? "Page" : "App";
	return [kind, item.kind === "file" ? "" : `v${item.version}`, sinceText(item.updatedAt)].filter(Boolean).join(" · ");
}

const MORE_ICON = "M5 10h.01M10 10h.01M15 10h.01";

/** A menu row: an icon and its words. */
function artifactMenuRow(icon, label) {
	const row = Object.assign(document.createElement("button"), { type: "button", className: "menu-row" });
	row.setAttribute("role", "menuitem");
	row.innerHTML = `${iconSvg(icon)}<span></span>`;
	row.querySelector("span").textContent = label;
	return row;
}

/**
 * An artifact's ⋯ button, at its card's foot: its menu copies the public link when there is one (else the private one),
 * and deletes it for good. Delete's first tap arms it (it turns red and says so), a second within a few seconds deletes.
 * An app goes with every version and its public link; a file with its public link.
 */
function artifactMenuButton(item) {
	const button = Object.assign(document.createElement("button"), { type: "button", className: "icon-button artifact-more" });
	button.setAttribute("aria-label", `More for ${item.name}`);
	button.setAttribute("aria-haspopup", "menu");
	button.title = "Copy link, delete";
	button.innerHTML = iconSvg(MORE_ICON);
	let deleting = false;
	button.addEventListener("click", () => {
		const copy = artifactMenuRow(LINK_ICON, item.publicUrl ? "Copy public link" : "Copy link");
		copy.addEventListener("click", async () => {
			messageMenu.hidePopover();
			try {
				await navigator.clipboard.writeText(item.publicUrl ?? item.url);
				toast("info", item.publicUrl ? "Public link copied." : "Link copied.");
			} catch {
				toast("error", "Could not copy the link.");
			}
		});
		const remove = artifactMenuRow(TRASH_ICON, "Delete");
		remove.classList.add("danger");
		let armed;
		remove.addEventListener("click", async () => {
			if (deleting) return;
			if (!armed) {
				remove.dataset.armed = "true";
				remove.querySelector("span").textContent = "Tap again to delete";
				toast("info", `Tap Delete again to delete ${item.name}.`);
				armed = setTimeout(() => {
					armed = undefined;
					delete remove.dataset.armed;
					remove.querySelector("span").textContent = "Delete";
				}, 4000);
				return;
			}
			clearTimeout(armed);
			messageMenu.hidePopover();
			deleting = true;
			button.disabled = true;
			const path = item.kind === "file" ? `/files/${item.id}` : `/apps/${encodeURIComponent(item.name)}`;
			const response = await fetch(path, { method: "DELETE", headers: authHeaders() }).catch(() => undefined);
			// Gone already (deleted elsewhere, or by the agent) counts as deleted.
			deleting = false;
			button.disabled = false;
			// By what the delete named (a file's id, an app's name), not by object: the list may have been fetched afresh
			// while the menu was open.
			if (response?.ok || response?.status === 404) {
				const same = (other) => (item.kind === "file" ? other.kind === "file" && other.id === item.id : other.kind !== "file" && other.name === item.name);
				renderArtifacts(artifacts.filter((other) => !same(other)));
				toast("info", `Deleted ${item.name}.`);
			} else toast("error", `Could not delete ${item.name}.`);
		});
		messageMenu.replaceChildren(copy, remove);
		if (!messageMenu.matches(":popover-open")) messageMenu.showPopover();
		place(button.getBoundingClientRect());
		copy.focus();
	});
	return button;
}

function artifactLink(item, className) {
	const link = Object.assign(document.createElement("a"), { className, href: item.url, target: "_blank", rel: "noopener" });
	if (item.kind === "file") link.dataset.type = item.contentType;
	link.title = `${item.name}, ${artifactMeta(item)}${item.publicUrl ? ", public" : ", private"}`;
	return link;
}

const publicBadge = () => Object.assign(document.createElement("span"), { className: "artifact-public", textContent: "public" });

function renderArtifacts(list) {
	artifacts = list;
	if (!artifactsUi.panel.hidden) renderArtifactsPage();
	artifactsUi.count.textContent = list.length ? String(list.length) : "";
}

function renderArtifactsPage() {
	const count = (kind) => (kind === "all" ? artifacts.length : artifacts.filter((item) => item.kind === kind).length);
	artifactsUi.filter.replaceChildren(
		...ARTIFACT_KINDS.filter(([kind]) => kind === "all" || count(kind) > 0).map(([kind, label]) => {
			const button = Object.assign(document.createElement("button"), { type: "button", textContent: `${label} ${count(kind)}` });
			button.setAttribute("aria-pressed", String(artifactKind === kind));
			button.addEventListener("click", () => {
				artifactKind = kind;
				renderArtifactsPage();
			});
			return button;
		}),
	);
	const shown = artifacts.filter((item) => artifactKind === "all" || item.kind === artifactKind);
	artifactsUi.empty.hidden = artifacts.length > 0;
	artifactsUi.grid.replaceChildren(
		...shown.map((item) => {
			const card = document.createElement("li");
			card.className = "artifact-card";
			const link = artifactLink(item, "artifact-card-link");
			const preview = Object.assign(document.createElement("span"), { className: "artifact-preview" });
			preview.innerHTML = iconSvg(ARTIFACT_ICONS[item.kind]);
			// A shared picture shows itself; anything else, or a picture that won't load, keeps its kind's icon.
			if (item.kind === "file" && item.contentType.startsWith("image/")) {
				const image = Object.assign(document.createElement("img"), { src: item.url, alt: "", loading: "lazy", decoding: "async" });
				image.addEventListener("load", () => preview.replaceChildren(image, ...preview.querySelectorAll(".artifact-public")));
				image.addEventListener("error", () => image.remove());
			}
			if (item.publicUrl) preview.append(publicBadge());
			const text = Object.assign(document.createElement("span"), { className: "artifact-text" });
			text.append(Object.assign(document.createElement("span"), { className: "artifact-name", textContent: item.name }), Object.assign(document.createElement("span"), { className: "artifact-meta", textContent: artifactMeta(item) }));
			link.append(preview, text);
			card.append(link, artifactMenuButton(item));
			return card;
		}),
	);
}

async function loadArtifacts() {
	renderArtifactsPage();
	const gallery = await fetch("/gallery", { headers: authHeaders() })
		.then((r) => (r.ok ? r.json() : undefined))
		.catch(() => undefined);
	if (gallery) renderArtifacts(gallery.items ?? []);
}

/*
 * A shared file opens in the app, over whatever was showing, with a close button: followed as a link, it would replace
 * the app (an app added to the Home Screen has no back button). Pictures, video, audio, PDFs and text show here; other
 * files download as before.
 */
const viewerUi = { dialog: $("viewer"), title: $("viewer-title"), body: $("viewer-body"), download: $("viewer-download"), close: $("viewer-close") };
const FILE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", svg: "image/svg+xml", mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac", pdf: "application/pdf", txt: "text/plain", md: "text/plain", csv: "text/plain", log: "text/plain" };

/** How the viewer shows a type, or undefined for a file it leaves to the browser (a download). */
function viewerKind(type) {
	if (/^(image|video|audio)\//.test(type)) return type.split("/")[0];
	if (type === "application/pdf") return "frame";
	if (type.startsWith("text/plain")) return "text";
	return undefined;
}

function openViewer(url, name, type) {
	const kind = viewerKind(type);
	const media =
		kind === "image"
			? Object.assign(document.createElement("img"), { src: url, alt: name })
			: kind === "video" || kind === "audio"
				? Object.assign(document.createElement(kind), { src: url, controls: true, playsInline: true })
				: kind === "text"
					? Object.assign(document.createElement("pre"), { className: "viewer-text", textContent: "Loading…" })
					: Object.assign(document.createElement("iframe"), { src: url, title: name });
	// Text is read here and shown as text, in the app's own type, whatever the browser would do with the file.
	if (kind === "text") {
		fetch(url, { headers: authHeaders() })
			.then((response) => (response.ok ? response.text() : Promise.reject(new Error(`HTTP ${response.status}`))))
			.then((text) => (media.textContent = text))
			.catch((error) => (media.textContent = `Could not load ${name} (${error.message}).`));
	}
	viewerUi.title.textContent = name;
	viewerUi.download.href = url;
	viewerUi.download.download = name;
	viewerUi.body.dataset.kind = kind;
	viewerUi.body.replaceChildren(media);
	viewerUi.dialog.showModal();
}
viewerUi.close.addEventListener("click", () => viewerUi.dialog.close());
// Closed, it lets go of the file, so a video stops playing.
viewerUi.dialog.addEventListener("close", () => viewerUi.body.replaceChildren());

// Any link to a shared file, on the Artifacts page or in the chat (/files/<id>/<name>, or its public /s/ link).
document.addEventListener("click", (event) => {
	const link = event.target.closest?.("a[href]");
	if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || link.hasAttribute("download")) return;
	const url = new URL(link.href, location.href);
	const match = url.origin === location.origin && /^\/(?:files|s)\/[A-Za-z0-9_-]+\/([^/]+)$/.exec(url.pathname);
	if (!match) return;
	let name;
	try {
		name = decodeURIComponent(match[1]);
	} catch {
		return;
	}
	const type = link.dataset.type || FILE_TYPES[name.split(".").at(-1)?.toLowerCase() ?? ""] || "";
	if (!viewerKind(type)) return;
	event.preventDefault();
	openViewer(url.href, name, type);
});

// The elapsed times move on while the sidebar is open.
setInterval(() => runs.length && renderRuns(runs), 30_000);

/*
 * The diff view, full screen: the repo's changed files down the left, as in an editor, and the chosen one's diff against
 * HEAD beside them (@pierre/diffs, highlighted by Shiki). On a phone the two take turns, like the Files view.
 */
const diffDialog = document.getElementById("diff");
const diffUi = {
	title: diffDialog.querySelector(".diff-title"),
	repo: diffDialog.querySelector(".diff-repo"),
	files: diffDialog.querySelector(".diff-files"),
	more: diffDialog.querySelector(".diff-more"),
	body: diffDialog.querySelector(".diff-body"),
	back: diffDialog.querySelector(".diff-back"),
};
/** Side by side where there is room for two columns of code; one column on a phone. */
const wideDiff = matchMedia("(min-width: 1000px)");
/** Loaded on first use (a chunk of its own in the build): most visits never open a diff. */
let diffLib;
/** The diffs on screen, cleaned up before the next file's replace them. */
let shownDiffs = [];
/** Counts requests, so a slow diff doesn't land over the file picked after it. */
let diffRequest = 0;
/** The diff view's colors, type and corners, inside its shadow root; the page's variables reach in. */
const DIFF_CSS = `:host { --diffs-dark-bg: var(--bg); --diffs-light-bg: var(--bg); --diffs-font-family: var(--mono); --diffs-font-size: 12px; }
[data-separator-content], [data-diff-span] { border-radius: var(--radius); }`;

/** The repo and file on screen. */
let diffShown;

function showDiff(repo, path) {
	diffShown = { repo, path };
	renderDiffFiles();
	if (!diffDialog.open) diffDialog.showModal();
	void openDiffFile(repo, path);
}

/** The changed files down the left; again when the repos are listed afresh (after a reload, they come in later). */
function renderDiffFiles() {
	const { repo: repoPath, path } = diffShown;
	const repo = lastGit?.repos?.find((r) => r.path === repoPath);
	diffUi.repo.textContent = repoPath.split("/").at(-1);
	diffUi.repo.title = lastGit?.machine ? `${repoPath} on ${lastGit.machine}` : repoPath;
	diffTree.update(repo?.changes ?? [{ code: "", path }], path);
	diffUi.more.hidden = !repo?.more;
}

/** The diff view's tree: another file of the same page, the URL following without a step for Back. */
const diffTree = changedFilesTree((path) => {
	diffShown = { ...diffShown, path };
	history.replaceState(null, "", diffHash(diffShown.repo, path));
	renderDiffFiles();
	void openDiffFile(diffShown.repo, path);
});
diffUi.repo.after(diffTree.mount);

function diffHash(repo, path) {
	return `#diff?${new URLSearchParams({ repo, path })}`;
}

function clearDiffs() {
	for (const diff of shownDiffs) diff.cleanUp();
	shownDiffs = [];
}

function diffMessage(text) {
	clearDiffs();
	diffUi.body.replaceChildren(Object.assign(document.createElement("p"), { className: "diff-note", textContent: text }));
}

async function openDiffFile(repo, path) {
	const request = ++diffRequest;
	diffDialog.dataset.view = "diff";
	diffUi.title.textContent = path;
	diffMessage("Loading…");
	try {
		const headers = memoryToken ? { authorization: `Bearer ${memoryToken}` } : {};
		const response = await fetch(`/git?${new URLSearchParams({ repo, path })}`, { headers });
		const result = await response.json();
		if (!response.ok) throw new Error(result.error ?? response.status);
		if (request !== diffRequest) return;
		if (!result.diff) return diffMessage("No changes against HEAD.");
		await renderPatch(result.diff, request);
		if (request === diffRequest && result.cut) diffUi.body.append(Object.assign(document.createElement("p"), { className: "diff-note", textContent: "The diff is longer; this is its start." }));
	} catch (error) {
		if (request === diffRequest) diffMessage(`Can't show this diff: ${error.message ?? error}`);
	}
}

async function renderPatch(patch, request) {
	let files;
	try {
		diffLib ??= import("@pierre/diffs");
		const { FileDiff, parsePatchFiles } = await diffLib;
		files = parsePatchFiles(patch).flatMap((parsed) => parsed.files);
		if (request !== diffRequest) return;
		clearDiffs();
		diffUi.body.replaceChildren();
		// The page's theme, which Settings may set apart from the system's.
		const themeType = document.documentElement.dataset.theme ?? "system";
		for (const fileDiff of files) {
			const diff = new FileDiff({ theme: { dark: "pierre-dark", light: "pierre-light" }, themeType, diffStyle: wideDiff.matches ? "split" : "unified", overflow: "wrap", disableFileHeader: true, unsafeCSS: DIFF_CSS });
			diff.render({ fileDiff, containerWrapper: diffUi.body });
			shownDiffs.push(diff);
		}
		if (files.length) return;
	} catch (error) {
		console.warn("diff view:", error);
	}
	// The renderer didn't load, or couldn't read the patch (a cut one can end mid-hunk): the patch as text, colored.
	const pre = document.createElement("pre");
	pre.className = "diff-text";
	pre.append(
		...patch.split("\n").map((line) => {
			const kind = /^(\+\+\+|---|diff |index )/.test(line) ? "meta" : line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
			return Object.assign(document.createElement("span"), { className: `diff-${kind}`, textContent: `${line}\n` });
		}),
	);
	clearDiffs();
	diffUi.body.replaceChildren(pre);
}

diffUi.back.addEventListener("click", () => (diffDialog.dataset.view = "files"));
diffDialog.querySelector(".diff-close").addEventListener("click", () => diffDialog.close());
diffDialog.addEventListener("close", () => {
	diffRequest++;
	clearDiffs();
	diffUi.body.replaceChildren();
});

/* A sleeping Mac sends no event, so ask for fresh runner status while the app is on screen. */
function refreshStatus() {
	if (connected && document.visibilityState === "visible") socket.send(JSON.stringify({ type: "status" }));
}
setInterval(refreshStatus, 30000);
document.addEventListener("visibilitychange", refreshStatus);
document.addEventListener("visibilitychange", refreshGitSoon);

/* ---------- Notifications ---------- */

/* Web Push: on a phone, only the app added to the Home Screen gets PushManager (iOS 16.4+). */
const pushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
let pushRegistration;

function authHeaders(extra = {}) {
	return { ...extra, ...(memoryToken ? { authorization: `Bearer ${memoryToken}` } : {}) };
}

async function postJSON(path, body) {
	const response = await fetch(path, { method: "POST", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify(body) });
	if (!response.ok) throw new Error(`${path}: ${response.status}`);
	return response.json();
}

async function setupPush() {
	if (!pushSupported) return;
	pushRegistration = await navigator.serviceWorker.register("/sw.js").catch(() => undefined);
	if (!pushRegistration) return;
	els.alerts.hidden = false;
	const subscription = await pushRegistration.pushManager.getSubscription();
	// Tell the agent again on each start: it drops devices the push service reports gone, and this one may be back.
	if (subscription && Notification.permission === "granted") postJSON("/push/subscribe", { subscription: subscription.toJSON(), label: deviceLabel() }).catch(() => {});
	renderAlerts(Boolean(subscription));
}

function fromBase64Url(text) {
	const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (text.length % 4)) % 4));
	return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function deviceLabel() {
	const ua = navigator.userAgent;
	return /iPhone|iPad/.test(ua) ? "iPhone/iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : "Browser";
}

/** The switch follows the subscription, not the tap: the browser flips it before anything is known. */
function renderAlerts(on) {
	const denied = Notification.permission === "denied";
	els.notify.checked = on && !denied;
	els.notifyNote.textContent = denied ? "Blocked in this browser's settings" : "Approvals, reminders, finished tasks";
	els.notifyNote.classList.toggle("setting-blocked", denied);
}

let toastTimer;

/** A passing word about something just done: floats over the page and goes, where a notice would sit in the strip. */
function toast(level, text) {
	clearTimeout(toastTimer);
	// Just above the composer while it shows, so it covers neither the message being typed nor the header.
	const composerTop = els.composer.offsetParent ? els.composer.getBoundingClientRect().top : innerHeight;
	els.toast.style.bottom = `${Math.max(16, innerHeight - composerTop + 8)}px`;
	els.toast.dataset.level = level;
	els.toast.textContent = text;
	els.toast.hidden = false;
	// A popover, so it shows over an open page (Settings, a diff) too: those sit above everything else on the page.
	els.toast.hidePopover?.();
	els.toast.showPopover?.();
	toastTimer = setTimeout(hideToast, level === "error" ? 8000 : 4000);
}

function hideToast() {
	clearTimeout(toastTimer);
	els.toast.hidePopover?.();
	els.toast.hidden = true;
}

els.toast.addEventListener("click", hideToast);

els.notify.addEventListener("click", async () => {
	// Safari shows the permission prompt only inside the tap itself, so ask before anything is awaited: asked after the
	// subscription lookup, it was refused without a prompt and the switch did nothing.
	const permission = Notification.permission === "default" ? Notification.requestPermission() : Promise.resolve(Notification.permission);
	els.notify.disabled = true;
	try {
		const current = await pushRegistration.pushManager.getSubscription();
		if (current) {
			await postJSON("/push/unsubscribe", { endpoint: current.endpoint }).catch(() => {});
			await current.unsubscribe();
			toast("info", "Notifications off on this device.");
			return renderAlerts(false);
		}
		const answer = await permission;
		if (answer !== "granted") {
			toast("error", answer === "denied" ? "Notifications are blocked for this site: allow them in the browser's settings, then turn Alerts on again." : "Notifications weren't allowed.");
			return renderAlerts(false);
		}
		const response = await fetch("/push", { headers: authHeaders() });
		if (!response.ok) throw new Error(`/push: ${response.status}`);
		const { publicKey } = await response.json();
		const subscription = await pushRegistration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64Url(publicKey) });
		await postJSON("/push/subscribe", { subscription: subscription.toJSON(), label: deviceLabel() });
		toast("info", "Notifications on: you'll get one when your agent has news.");
		renderAlerts(true);
	} catch (error) {
		console.warn("notifications:", error);
		toast("error", `Could not change notifications: ${error.message ?? error}`);
		renderAlerts(Boolean(await pushRegistration.pushManager.getSubscription().catch(() => null)));
	} finally {
		els.notify.disabled = false;
	}
});

/* ---------- Today: reminders, scheduled jobs, notes waiting for the Mac ---------- */

const today = {
	panel: $("today"),
	reminders: $("today-reminders"),
	jobs: $("today-jobs"),
	inbox: $("today-inbox"),
};

async function api(path, init = {}) {
	const response = await fetch(path, { ...init, headers: { ...(init.body ? { "content-type": "application/json" } : {}), ...(memoryToken ? { authorization: `Bearer ${memoryToken}` } : {}) } });
	const body = await response.json().catch(() => ({}));
	if (!response.ok) throw Object.assign(new Error(body.error ?? `${path}: ${response.status}`), { status: response.status });
	return body;
}

function localWhen(at, timeZone) {
	const date = new Date(at);
	const sameDay = date.toDateString() === new Date().toDateString();
	return date.toLocaleString([], { timeZone, ...(sameDay ? {} : { weekday: "short", day: "numeric", month: "short" }), hour: "2-digit", minute: "2-digit" });
}

function row(main, sub, actions = []) {
	const li = document.createElement("li");
	const text = document.createElement("div");
	text.className = "today-text";
	text.append(Object.assign(document.createElement("span"), { textContent: main }));
	if (sub) text.append(Object.assign(document.createElement("small"), { textContent: sub }));
	li.append(text, ...actions);
	return li;
}

function action(label, run) {
	const button = Object.assign(document.createElement("button"), { type: "button", className: "ghost", textContent: label });
	button.addEventListener("click", async () => {
		button.disabled = true;
		try {
			await run();
		} catch (error) {
			state.notices.push({ level: "error", text: error.message ?? String(error), at: Date.now() });
			render();
		}
		await refreshToday();
	});
	return button;
}

function empty(text) {
	return Object.assign(document.createElement("li"), { className: "today-empty", textContent: text });
}

async function refreshToday() {
	const [reminders, jobs, inbox] = await Promise.all([api("/reminders").catch(() => undefined), api("/jobs").catch(() => undefined), api("/capture").catch(() => undefined)]);
	const zone = reminders?.timeZone ?? jobs?.timeZone;
	const pending = reminders?.reminders ?? [];
	today.reminders.replaceChildren(
		...(!reminders ? [empty("Couldn't load reminders.")] : pending.length ? pending.map((r) => row(r.text, localWhen(r.at, zone), [action("Cancel", () => api(`/reminders/${r.id}`, { method: "DELETE" }))])) : [empty("Nothing pending. Ask: remind me at 5 to…")]),
	);
	const list = jobs?.jobs ?? [];
	today.jobs.replaceChildren(
		...(!jobs
			? [empty("Couldn't load scheduled jobs.")]
			: list.length
			? list.map((job) => {
					const paused = job.status === "paused";
					const toggle = action(paused ? "Resume" : "Pause", () => api(`/jobs/${job.id}/${paused ? "resume" : "pause"}`, { method: "POST" }));
					const run = action("Run", () => api(`/jobs/${job.id}/run`, { method: "POST" }));
					return row(job.title, job.summary.slice(job.summary.indexOf(":") + 1).trim(), paused ? [toggle] : [run, toggle]);
				})
			: [empty("No scheduled jobs. Ask for a morning brief or a page watch.")]),
	);
	const queued = inbox?.queued ?? [];
	today.inbox.replaceChildren(...(!inbox ? [empty("Couldn't load the inbox.")] : queued.length ? queued.map((c) => row(c.text, localWhen(c.at, zone))) : [empty("Notes you save with + → Save as note, or as a voice note, land in workspace/inbox.md.")]));
}

/* ---------- Chats: the main chat and the user's threads (docs/threads.md §5), listed in the sidebar ---------- */

/** The focus while a new chat is being made: no conversation has this id, so every frame naming one is dropped. */
const PENDING_CHAT = 0;
/** The `open` sent last and not yet answered by `opened` (asked for again on reconnecting, for a new chat). */
let pendingOpen;
/** When `pendingOpen` was first sent (a new chat's isn't replayed once the server has forgotten its requestId). */
let pendingOpenAt;
/** The requestId of the last `open` sent: its `opened` is the one that counts. */
let lastOpen;
/** The requestId of a New chat's `open`, whose `opened` pushes the chat's URL (so Back goes to the chat before). */
let newChatRequest;
/**
 * What was sent to a new chat before it was made (a message typed at once), by its `open`'s requestId: sent to the chat
 * when that `opened` names it, even if another chat is shown by then; back in a draft if it wasn't made.
 */
const heldForChat = new Map();
/** The chat whose snapshot is shown (not one still loading after openChat). */
let loadedFocus;
/**
 * Each chat's unsent draft (text, photos, files), by chat id, kept while another is shown, as ChatGPT and Claude do.
 * The one in the composer is `composerDraft` (its arrays are `photos` and `attachments` while it shows), not in the map.
 */
const drafts = new Map();
let composerDraft = { text: "", photos: [], attachments: [] };

/** Put the composer's draft away under the chat shown, and bring out the one for chat `id`. */
function swapDraft(id) {
	composerDraft.text = els.input.value;
	composerDraft.photos = photos;
	composerDraft.attachments = attachments;
	const empty = !composerDraft.text.trim() && photos.length === 0 && attachments.length === 0;
	// A new chat's names the `open` making it, so it follows the thread made when that `opened` comes late
	// (adoptPendingDraft), not into the next new chat.
	if (state.focusId === PENDING_CHAT) composerDraft.request = lastOpen;
	else delete composerDraft.request;
	// One still uploading or shrinking a file is kept: the file lands in it (addFiles). A temporary chat just ended takes
	// its draft with it.
	const ended = state.focus.kind === "temp" && temp === undefined;
	if ((!empty || composerDraft.busy) && !ended) drafts.set(state.focusId, composerDraft);
	composerDraft = drafts.get(id) ?? { text: "", photos: [], attachments: [] };
	// The map holds drafts not shown: a new chat's becomes the thread's it turns into, not the next new chat's too.
	drafts.delete(id);
	els.input.value = composerDraft.text;
	photos = composerDraft.photos;
	attachments = composerDraft.attachments;
	renderTray();
	autosize();
	renderSend();
}

/**
 * Show chat `id`'s draft with what the composer holds added to it: for a thread gone, whose own draft would be kept
 * under an id nothing opens again. One still uploading a file is put away as usual (the file lands in it).
 */
function carryDraft(id) {
	if (composerDraft.busy) return swapDraft(id);
	const carried = { text: els.input.value.trim(), photos, attachments };
	els.input.value = "";
	photos = [];
	attachments = [];
	swapDraft(id);
	if (carried.text) els.input.value = [els.input.value.trim(), carried.text].filter(Boolean).join("\n\n");
	photos.push(...carried.photos);
	attachments.push(...carried.attachments);
	renderTray();
	autosize();
	renderSend();
}

/** Send what waited for a new chat to the thread made for it; one that wasn't made gets its messages back. */
function releaseHeld(message) {
	// A temporary chat not made: what was typed for it goes nowhere else (not into New chat, kept in your chats).
	if (message.requestId === temp?.request && message.kind !== "temp") {
		const held = heldForChat.get(message.requestId) ?? [];
		heldForChat.delete(message.requestId);
		if (held.length > 0) toast("error", "The temporary chat couldn't be made, so your message wasn't sent.");
		return;
	}
	const held = heldForChat.get(message.requestId) ?? [];
	if (message.kind !== "thread" && message.kind !== "temp") return returnHeld(message.requestId);
	heldForChat.delete(message.requestId);
	for (const m of held) send({ ...m, conversationId: message.conversationId });
}

/**
 * What waited for a new chat that wasn't made (or whose answer went with a closed socket): nothing of it is sent
 * anywhere else. It goes back to New chat's draft: the composer if a new chat is shown, else kept for the next one.
 */
function returnHeld(requestId) {
	const held = heldForChat.get(requestId) ?? [];
	heldForChat.delete(requestId);
	const back = heldToDraft(held);
	if (!back.text && back.photos.length === 0) return;
	const here = state.focusId === PENDING_CHAT;
	const into = here ? composerDraft : (drafts.get(PENDING_CHAT) ?? { text: "", photos: [], attachments: [] });
	const text = [(here ? els.input.value : into.text).trim(), back.text].filter(Boolean).join("\n\n");
	if (here) {
		els.input.value = text;
		photos.push(...back.photos);
		renderTray();
		autosize();
		renderSend();
	} else {
		into.text = text;
		into.photos.push(...back.photos);
		// Kept for New chat, as the toast says: not moved to a thread a late `opened` names.
		delete into.request;
		drafts.set(PENDING_CHAT, into);
	}
	toast("error", "The new chat couldn't be made, so your message wasn't sent. It's kept in New chat.");
}

const chatsUi = {
	section: $("chats"),
	list: $("chat-list"),
	search: $("chat-search"),
	newChat: $("new-chat"),
	main: $("nav-agent"),
	title: $("chat-title"),
	dialog: $("chat-delete"),
	dialogText: $("chat-delete-text"),
};
/** The search typed, its hits once they came, and which reply is current. */
const chatSearch = { query: "", hits: undefined, asked: 0, timer: undefined };
/** The chat being renamed in its row, while the field is open. */
let renaming;
let chatsSignature = "";

const PENCIL_ICON = "M13.5 4l2.5 2.5L7.5 15H5v-2.5Z";
const PIN_ICON = "M7.5 3.5h5l-.6 4.3 2.6 2.7h-9l2.6-2.7ZM10 10.5v6";

/** A chat's name as the list shows it: an untitled one is a new chat. */
const chatName = (chat) => chat?.title || "New chat";

/**
 * Watch another chat: the main chat, a thread by id, or a new thread or temporary chat (`{new: "thread" | "temp",
 * model}`). The chat shown is forgotten first (transcript, live reply, reactions not yet recorded, the scroll), so
 * nothing of it lingers while the next one's snapshot comes; frames still in flight for it are dropped by their
 * conversationId (state.js `inFocus`). Leaving a temporary chat ends it, asked first when it has messages (leaveTemp).
 */
function openChat(target) {
	const id = typeof target === "number" ? target : PENDING_CHAT;
	if (id !== PENDING_CHAT && id === state.focusId) return;
	if (temp !== undefined && id !== temp.id) return leaveTemp(() => openChat(target));
	const temporary = typeof target === "object" && target.new === "temp";
	// A temporary chat starts with an empty composer, not New chat's kept draft.
	const newChatDraft = temporary ? drafts.get(PENDING_CHAT) : undefined;
	if (newChatDraft) drafts.delete(PENDING_CHAT);
	swapDraft(id);
	if (newChatDraft) drafts.set(PENDING_CHAT, newChatDraft);
	state.focusId = id;
	const known = state.conversations.find((c) => c.id === id);
	// An agent's chat is named as its row is until its `opened` says so (a new one may not be listed yet: its record is).
	const agent = agentByConversation(id);
	state.focus =
		id === MAIN_CONVERSATION
			? { kind: "main", title: "" }
			: temporary
				? { kind: "temp", title: "" }
				: agent
					? { kind: "agent", title: agent.name, agentId: agent.id }
					: { kind: "thread", title: known?.title ?? "" };
	resetConversation(state);
	loadedFocus = undefined;
	rendered.clear();
	els.log.replaceChildren();
	stickToBottom = true;
	stuckBeforeFiles = true;
	lastOpen = crypto.randomUUID();
	pendingOpen = { type: "open", conversation: id === PENDING_CHAT ? target : id === MAIN_CONVERSATION ? "main" : id, requestId: lastOpen };
	pendingOpenAt = Date.now();
	if (connected) socket.send(JSON.stringify(pendingOpen));
	render();
}

/** Go to a chat through the URL (pushed, so Back returns): route() opens it. */
function goToChat(id) {
	// Leaving the temporary chat ends it (asked first), before the URL moves.
	if (temp !== undefined && id !== temp.id) return leaveTemp(() => goToChat(id));
	const how = chatNavigation(id, location.hash);
	if (how === "assign") location.hash = chatHash(id);
	else {
		if (how === "push") history.pushState(null, "", location.pathname + location.search);
		route();
	}
}

/** The server watches this chat for this page now: keep the URL on it. */
function opened(message) {
	if (message.requestId === undefined || message.requestId === pendingOpen?.requestId) pendingOpen = undefined;
	const id = message.conversationId;
	trackTemp(message);
	// A coding session's chip names its project and branch; one started since the projects were listed lists them again.
	renderProjectChip();
	if (message.kind === "session" && !shownSession()) void findSession(id);
	// A thread's link (`#c/<id>`, opened as it may be an agent's) while the thread UI is off: the main chat instead.
	if (openedFallsBack(message, threadsOn)) {
		history.replaceState(null, "", location.pathname + location.search);
		return openChat(MAIN_CONVERSATION);
	}
	const hash = focusHash(state);
	const named = parseRoute(location.hash, { views: Object.keys(views), pages: Object.keys(pages) });
	const onChat = named.kind === "main" || named.kind === "thread" || named.kind === "session" || named.kind === "temp";
	// The temporary chat is #temp, never its id; it gets no entry in the history of its own.
	if (message.kind === "temp") {
		if (onChat && named.kind !== "temp") history.replaceState(null, "", location.pathname + location.search + hash);
		return;
	}
	if (message.requestId !== undefined && message.requestId === newChatRequest) {
		newChatRequest = undefined;
		// A new chat gets its own entry in the history; on another view the URL keeps naming that view.
		// One that wasn't made (the main chat is shown instead) gets none: the URL follows below, replaced.
		if (onChat && message.kind === "thread") return history.pushState(null, "", location.pathname + location.search + hash);
	}
	if (onChat && (named.kind === "main" ? MAIN_CONVERSATION : named.kind === "thread" || named.kind === "session" ? named.id : undefined) !== id) {
		// The server showed another chat than the URL names (that one was deleted): the URL follows, replaced.
		history.replaceState(null, "", location.pathname + location.search + hash);
	}
}

chatsUi.newChat.addEventListener("click", () => {
	if (!threadsOn) return;
	closeDrawer();
	// From a temporary chat: ended first (asked when it has messages), then the new chat.
	newChat();
});

function newChat() {
	if (temp !== undefined) return leaveTemp(newChat);
	if (document.body.dataset.tab !== "agent") showTab("agent");
	// A chat with nothing in it yet is already a new chat; one on its way is too.
	const fresh = isFreshChat(state, { pendingChat: PENDING_CHAT, loaded: loadedFocus, opening: pendingOpen !== undefined });
	if (!fresh) {
		const model = pickerModel();
		openChat({ new: "thread", ...(model && { model }) });
		newChatRequest = lastOpen;
	}
	els.input.focus();
}

/** The model in the picker, which answers a new chat (docs/threads.md §16.4); none chosen yet, the server takes the main chat's. */
function pickerModel() {
	const [provider, ...rest] = els.model.value.split("/");
	return provider && rest.length ? { provider, modelId: rest.join("/") } : undefined;
}

/*
 * ---------- Temporary chats (docs/threads.md §7, §17) ----------
 * The bar's Temporary toggle opens one with the agent on screen (Main, until dedicated agents come): a dashed pill and
 * composer, listed nowhere, kept out of memory. Its id is held here only, never in the URL (#temp) or storage, so a
 * reload or a closed tab leaves it and the server ends it after a grace period (a dropped connection that comes back
 * within it reconnects to it). Going to another chat ends it, asked first when it has messages; a view in the chat's
 * place (Files, Artifacts, Settings) doesn't, and coming back returns to it.
 */
const tempUi = { toggle: $("temp-toggle"), banner: $("temp-banner"), dialog: $("temp-end"), keep: $("temp-end-keep"), keepOffline: $("temp-end-offline"), unlisted: $("temp-unlisted") };
/** The temporary chat: its `open`'s requestId, its id once made, and the chat it was started from (the toggle goes back there). */
let temp;
/**
 * Ends asked for and not yet answered, by the temporary chat's id (state.js queueEnd): sent again on each new socket, so
 * one asked offline still happens, even while another tab shows the chat (which keeps its grace period from starting).
 * Kept on this device too (ids only, a key each: state.js storedEnds), so a reload or a closed tab doesn't drop one, and
 * another tab sends it. One stays until the server answers it, however long another device keeps the chat going.
 */
const pendingEnds = new Map();

/** Queue the end of this temporary chat, here and on this device: the message to send. */
function askEnd(conversationId) {
	const end = queueEnd(pendingEnds, conversationId, crypto.randomUUID(), Date.now());
	try {
		storeEnd(localStorage, end);
	} catch {
		// Private mode, or storage full: asked again from this page only.
	}
	return end;
}

/** An end answered: no longer kept on this device. */
function settledEnd(conversationId) {
	try {
		forgetEnd(localStorage, conversationId);
	} catch {
		// Private mode: nothing was kept.
	}
}

/** Take in the ends kept on this device (asked in a tab since reloaded or closed, or in another). Returns those new to this page. */
function recallEnds() {
	let kept = [];
	try {
		kept = storedEnds(localStorage);
	} catch {
		// Private mode: this page's own only.
	}
	const added = [];
	for (const end of kept) if (!pendingEnds.has(end.conversationId)) added.push(queueEnd(pendingEnds, end.conversationId, end.requestId, end.at));
	return added;
}
recallEnds();
// An end asked in another tab (offline there): this one sends it if it is connected, so a tab still showing the chat
// doesn't keep it going.
addEventListener("storage", (event) => {
	if (!event.key?.startsWith(PENDING_END_PREFIX)) return;
	for (const end of recallEnds()) if (connected) socket.send(JSON.stringify(end));
});
/** A keep sent and not yet answered (`{id, requestId, proceed}`): the chat stays temporary on this page until its ack. */
let keeping;

function startTemp() {
	closeDrawer();
	if (document.body.dataset.tab !== "agent") showTab("agent");
	const from = state.focus.kind === "thread" && state.focusId !== PENDING_CHAT ? state.focusId : MAIN_CONVERSATION;
	const model = pickerModel();
	openChat({ new: "temp", ...(model && { model }) });
	temp = { request: lastOpen, from };
	// Replaced, not pushed: Back from it goes where Back went before, through leaving it.
	history.replaceState(null, "", location.pathname + location.search + "#temp");
	render();
	els.input.focus();
}

tempUi.toggle.addEventListener("click", () => {
	if (temp === undefined) return startTemp();
	const back = temp.from;
	leaveTemp(() => goToChat(back));
});

/**
 * Leave the temporary chat, then `proceed` (to the chat asked for): an empty one ends at once; one with messages asks
 * first, with Keep it as a chat where a kept chat would show (state.js tempLeave). Cancel stays, the URL back on it.
 */
function leaveTemp(proceed) {
	// Being kept: its ack goes on to where the keep was asked to go.
	if (keeping !== undefined) return stayInTemp();
	const leaving = temp;
	const choice = tempLeave({ messages: tempHasMessages(state, heldForChat.get(leaving.request)?.length ?? 0), threads: threadsOn, made: leaving.id !== undefined });
	if (!choice.ask) {
		endTemp();
		return proceed();
	}
	if (tempUi.dialog.open) return;
	tempUi.keep.hidden = !choice.keep;
	renderKeep();
	tempUi.dialog.returnValue = "";
	tempUi.dialog.onclose = () => {
		const answer = tempUi.dialog.returnValue;
		if (answer !== "end" && answer !== "keep") return stayInTemp();
		// Ended meanwhile (on another device, say): nothing left to end or keep, only to go.
		if (temp !== leaving) return proceed();
		// Kept: the chat stays until the server says so (keepAnswered goes on from there).
		if (answer === "keep") return keepTemp(proceed);
		endTemp();
		proceed();
	};
	tempUi.dialog.showModal();
}

/** Cancel: the URL names the temporary chat again (Back, or a link, may have moved it), or the view on screen. */
function stayInTemp() {
	if (temp === undefined) return;
	const tab = document.body.dataset.tab;
	const hash = tab && tab !== "agent" ? `#${tab}` : "#temp";
	if (location.hash !== hash) history.replaceState(null, "", location.pathname + location.search + hash);
}

/** End and delete: the server purges it (docs/threads.md §7). Its draft and anything waiting to be sent to it go too. */
function endTemp() {
	const ended = temp;
	temp = undefined;
	backToTempOrigin(chatHash(ended.from));
	if (ended.id === undefined) return heldForChat.delete(ended.request);
	drafts.delete(ended.id);
	// Messages sent offline would otherwise be replayed into it on reconnect, within its grace period.
	for (const [requestId, message] of outbox) if (message.conversationId === ended.id) outbox.delete(requestId);
	// Not the outbox, which those submissions just left: kept apart and sent until answered. Offline, the grace period
	// would end it, but only once no tab shows it; a replay of one already ended is refused, and that settles it too.
	const end = askEnd(ended.id);
	if (connected) socket.send(JSON.stringify(end));
}

/**
 * Keep it as a chat: asked of the server, and only on its ack a thread from now on, in the list under Main (its draft
 * stays with it, as a thread's), and `proceed` goes on. Refused or cut off, it stays a temporary chat on screen.
 */
function keepTemp(proceed) {
	if (!connected) {
		stayInTemp();
		return toast("error", "Reconnect to keep this chat.");
	}
	keeping = { id: temp.id, requestId: crypto.randomUUID(), proceed };
	socket.send(JSON.stringify({ type: "keep", conversationId: keeping.id, requestId: keeping.requestId }));
	stayInTemp();
	render();
}

/** The server's answer to the keep: "kept" ends the temporary chat as a thread; "failed" stays in it, saying why. */
function keepAnswered(answer, message) {
	const asked = keeping;
	keeping = undefined;
	if (answer === "failed") {
		stayInTemp();
		toast("error", keepFailedText(message.message));
		return render();
	}
	// Its `opened` as a thread may have come first, and already ended it here.
	if (temp?.id === asked.id) temp = undefined;
	backToTempOrigin(chatHash(asked.id));
	if (state.focusId === asked.id && state.focus.kind === "temp") state.focus = { ...state.focus, kind: "thread" };
	toast("info", "Kept in your chats.");
	asked.proceed();
	render();
}

/**
 * The connection went before the keep was answered: whether it was kept is told by the next socket (an `opened` as a
 * thread, trackTemp). Until then it stays temporary here, and Keep can be asked again once back.
 */
function keepCutOff() {
	if (keeping === undefined) return;
	keeping = undefined;
	toast("error", "The connection dropped before the chat was kept. Try again once you're back online.");
}

/**
 * A temporary chat over while it was shown (ended elsewhere, or past its grace period while offline): its draft, and
 * anything waiting to be sent to it, go with it. None of it goes to the chat shown instead (Main, where memory applies).
 */
function discardTempDraft(id) {
	els.input.value = "";
	photos = [];
	attachments = [];
	const was = state.focusId;
	swapDraft(id);
	drafts.delete(was);
	for (const [requestId, message] of outbox) if (message.conversationId === was) outbox.delete(requestId);
	if (temp !== undefined) heldForChat.delete(temp.request);
}

/**
 * The history entry the temporary chat took over (#temp replaced the chat it was started from) names a chat again once
 * it is over: the one it came from, or the kept chat. Otherwise going on from it pushes past a stale #temp, and Back
 * lands there and does nothing. Only while the URL still says #temp (Back or a link has already moved it otherwise).
 */
function backToTempOrigin(hash) {
	if (location.hash === "#temp") history.replaceState(null, "", location.pathname + location.search + hash);
}

/**
 * Follow the temporary chat through an `opened` the page took: the one made for it (its id, held here), or another chat
 * shown instead, so it is over: not made, kept on another device, or ended there or by the server (idle a day, or a
 * connection lost past its grace period).
 */
function trackTemp(message) {
	// Kept as asked: the keep's ack ends it here (keepAnswered), whichever comes first.
	if (keeping !== undefined && message.kind === "thread" && message.conversationId === keeping.id) return;
	if (message.kind === "temp") {
		temp = { from: MAIN_CONVERSATION, ...temp, id: message.conversationId };
		return;
	}
	if (temp === undefined) return;
	const was = temp;
	temp = undefined;
	if (message.requestId === undefined && was.id !== undefined) toast("info", message.kind === "thread" && message.conversationId === was.id ? "The temporary chat was kept as a chat." : "The temporary chat ended.");
}

/** The toggle pressed, the dashed pill over the chat, while a temporary chat is on screen. */
function renderTemp() {
	const on = state.focus.kind === "temp";
	// None on an agent's chat: the server makes temporary chats with Main only so far (an agent's own is a later PR).
	tempUi.toggle.hidden = state.focus.kind === "agent";
	tempUi.toggle.setAttribute("aria-pressed", String(on));
	tempUi.toggle.title = on ? "End the temporary chat" : "Temporary chat: not saved, not remembered";
	tempUi.banner.hidden = !on;
	// With the threads listed, say why it isn't among them.
	tempUi.unlisted.hidden = !on || !threadsOn;
	if (tempUi.dialog.open) renderKeep();
}

/** Keep it as a chat, while offered: pressed only with the server there to answer (state.js keepReady), else why not. */
function renderKeep() {
	const ready = keepReady({ keep: !tempUi.keep.hidden, connected });
	tempUi.keep.disabled = !tempUi.keep.hidden && !ready.enabled;
	tempUi.keepOffline.hidden = tempUi.keep.hidden || ready.enabled;
	tempUi.keepOffline.textContent = ready.reason ?? "";
}

/*
 * ---------- Agents (docs/threads.md §17): Main's row in the sidebar, and the agent in the bar ----------
 * One row per agent, as a messenger lists its conversations: an avatar, the name, the last thing said and when, a dot
 * while it works and a count of replies not yet seen. Main is the only agent until dedicated ones come (PR 5).
 */
const agentsUi = {
	section: $("agents"),
	toggle: $("agents-toggle"),
	list: $("agent-list"),
	time: $("agent-main-time"),
	preview: $("agent-main-preview"),
	busy: $("agent-main-busy"),
	unread: $("agent-main-unread"),
	bar: $("bar-agent"),
	flag: $("flag-threads"),
};
const AGENTS_OPEN_KEY = "pi-term.agents";
/** Whether this device shows the thread UI (Settings → Experimental → Multiple chats per agent). */
let threadsOn = threadsFlag(safeStorage());
/** The newest entry this page told the server it showed, by conversation (state.js seenToSend): one frame per new entry. */
const seenSent = new Map();
/**
 * Each conversation's unread mark (state.js markUnread: the newest entry seen and the replies counted since), from the
 * `summaries` frame. Kept on this device, so what came while the app was closed still shows after a reload.
 */
const SEEN_KEY = "pi-term.seen";
let marks = (() => {
	try {
		const kept = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "null");
		return kept && typeof kept === "object" ? kept : {};
	} catch {
		return {};
	}
})();
let marksSaved = JSON.stringify(marks);
/** How many threads the list shows before "Show all". */
const THREADS_SHOWN = 8;
let threadsAll = false;

function safeStorage() {
	try {
		return localStorage;
	} catch {
		return undefined;
	}
}

function setAgentsOpen(open, remember = true) {
	agentsUi.toggle.setAttribute("aria-expanded", String(open));
	agentsUi.list.hidden = !open;
	if (!remember) return;
	try {
		if (open) localStorage.removeItem(AGENTS_OPEN_KEY);
		else localStorage.setItem(AGENTS_OPEN_KEY, "closed");
	} catch {
		// Private mode: it opens as before next time.
	}
}
try {
	setAgentsOpen(localStorage.getItem(AGENTS_OPEN_KEY) !== "closed", false);
} catch {
	setAgentsOpen(true, false);
}
agentsUi.toggle.addEventListener("click", () => setAgentsOpen(agentsUi.toggle.getAttribute("aria-expanded") !== "true"));

/**
 * Turn the thread UI on or off for this device; off while a thread is shown goes back to the main chat. A temporary
 * chat isn't a thread: it stays.
 */
function setThreads(on) {
	threadsOn = on;
	try {
		if (on) localStorage.setItem(THREADS_FLAG_KEY, "on");
		else localStorage.removeItem(THREADS_FLAG_KEY);
	} catch {
		// Private mode: on for this page only.
	}
	agentsUi.flag.checked = on;
	chatsSignature = "";
	if (!on && state.focusId !== MAIN_CONVERSATION && state.focus.kind === "thread") {
		history.replaceState(null, "", location.pathname + location.search + (location.hash.startsWith("#c/") ? "" : location.hash));
		openChat(MAIN_CONVERSATION);
	}
	render();
}
agentsUi.flag.checked = threadsOn;
agentsUi.flag.addEventListener("change", () => setThreads(agentsUi.flag.checked));

/*
 * ---------- Dedicated agents (docs/threads.md §18.8) ----------
 * Each agent is a row under Main, as a messenger lists its conversations: its tile, name, the last thing said and when,
 * a count of replies not yet seen, and a small glyph while it waits on an approval, is paused or is over today's limit.
 * Its chat has its tile, name and day in the bar, which open its menu (Pin, Mark as unread, Edit profile, Pause or
 * Resume, Delete), and the model pill.
 * New agent opens the form (NewAgent.dc.html); Settings opens the same fields in a side sheet (Settings.dc.html). On a
 * phone both are bottom sheets. The form asks Main for a brief; settings shows it with "Ask Main to refresh", and the
 * notes the agent keeps (editable). Both have "When it runs": only when messaged, every so many hours or minutes, or
 * daily at a time on chosen days, optionally only when a page or a GitHub path changed (PR 12).
 */
const agentUi = {
	rows: $("agent-rows"),
	add: $("new-agent"),
	barAvatar: $("bar-agent-avatar"),
	barName: $("bar-agent-name"),
	barStatus: $("bar-agent-status"),
	next: $("agent-next"),
	sheet: $("agent-sheet"),
	sheetAvatar: $("agent-sheet-avatar"),
	sheetTitle: $("agent-sheet-title"),
	sheetEdit: $("agent-sheet-edit"),
	sheetClose: $("agent-sheet-close"),
	form: $("agent-form"),
	remove: $("agent-delete"),
	removeTitle: $("agent-delete-title"),
};
/** Agents' records as GET /agents gave them (purpose, tools, the Mac setting: what a summary row doesn't carry), by id. */
const agentRecords = new Map();
/** The tools this deployment offers an agent (GET /agents' `offered`, AGENT_EXTENSIONS it has), once asked. */
let agentOffered;
/** The connectors an agent may be given (GET /agents' `connectors`): the user's MCP servers, when connectors are on. */
let agentConnectors = [];
let agentRowsSignature = "";

const SLIDERS_ICON = "M4 6h12M4 14h12M7.5 4v4M12.5 12v4";
const PAUSE_ICON = "M7.5 5v10M12.5 5v10";
const RESUME_ICON = "M7 5l8 5-8 5Z";

/** The agent whose chat is shown, as its sidebar row has it (name, limits, day so far); none on any other chat. */
function shownAgent() {
	if (state.focus.kind !== "agent") return undefined;
	const row = state.summaries.find((r) => r.id === state.focusId && r.agent);
	return row ?? (state.focus.agentId ? { id: state.focusId, title: state.focus.title, agent: agentRecords.get(state.focus.agentId) } : undefined);
}

/** The agent whose chat this is: from its row, else a record just made (not listed yet). */
function agentByConversation(id) {
	const row = state.summaries.find((r) => r.id === id && r.agent);
	if (row) return row.agent;
	for (const record of agentRecords.values()) if (record.conversationId === id) return record;
	return undefined;
}

/** An agent's tile: its avatar (else its name's first letter) on its colour. */
function paintAvatar(tile, agent) {
	tile.textContent = avatarText(agent);
	if (agent?.color) tile.dataset.color = agent.color;
	else delete tile.dataset.color;
}

/** The agents' records and what this deployment offers them (GET /agents). */
async function loadAgents() {
	const { agents = [], offered = [], plugins = [], connectors = [] } = await api("/agents");
	// Integrations' names for their chips (src/plugins/): the form may open before any chat's snapshot named them.
	learnPluginLabels(plugins);
	agentOffered = offered;
	agentConnectors = connectors;
	agentRecords.clear();
	for (const record of agents) agentRecords.set(record.id, record);
	return agents;
}
void loadAgents().catch(() => {});

/** The agents' rows under Main, New agent after them, and the bar on an agent's chat. */
function renderAgents(tab) {
	renderBarAgent(tab);
	refreshBriefShown();
	refreshRunsShown();
	const shown = tab === "agent" ? state.focusId : undefined;
	const rows = agentRows(state.summaries, state.approvals ?? []).map((row) => ({ ...row, ...chatSummary(row.id, row), state: row.state }));
	const now = Date.now();
	// Pinned too: its menu says Pin or Unpin from the row it was drawn with.
	const signature = JSON.stringify([shown, rows.map((r) => [r.id, r.agent, r.state, r.busy, r.unread, r.pinned, r.last?.entryId, r.last?.text, r.last?.from, relativeTime(r.last?.at, now)])]);
	if (signature === agentRowsSignature) return;
	agentRowsSignature = signature;
	agentUi.rows.replaceChildren(...rows.map((row) => agentRow(row, shown)));
}

/** What a row's glyph says, for its label and title. */
const AGENT_STATE_WORDS = { approval: "Waiting on an approval", paused: "Paused", over: "Over today's limit" };

/** One agent's row: a link to its chat (#c/<id>), as a chat's row is. */
function agentRow(row, shown) {
	const item = Object.assign(document.createElement("div"), { className: "agent-item" });
	item.dataset.agent = row.agent.id;
	if (row.state) item.dataset.state = row.state;
	const link = Object.assign(document.createElement("a"), { className: "agent-row", href: `#c/${row.id}` });
	if (row.id === shown) link.setAttribute("aria-current", "page");
	const tile = Object.assign(document.createElement("span"), { className: "agent-avatar" });
	tile.setAttribute("aria-hidden", "true");
	paintAvatar(tile, row.agent);
	const text = Object.assign(document.createElement("span"), { className: "agent-text" });
	const top = Object.assign(document.createElement("span"), { className: "agent-line" });
	top.append(Object.assign(document.createElement("span"), { className: "agent-name", textContent: row.agent.name }));
	if (row.last?.at) top.append(Object.assign(document.createElement("span"), { className: "agent-time", textContent: relativeTime(row.last.at), title: new Date(row.last.at).toLocaleString() }));
	const bottom = Object.assign(document.createElement("span"), { className: "agent-line" });
	bottom.append(Object.assign(document.createElement("span"), { className: "agent-preview", textContent: agentPreview(row) }));
	if (row.busy) bottom.append(Object.assign(document.createElement("span"), { className: "agent-busy", title: "Working" }));
	else if (row.unread > 0) {
		const badge = Object.assign(document.createElement("span"), { className: "agent-unread" });
		setUnread(badge, row.unread, false);
		bottom.append(badge);
	}
	if (row.state) {
		const glyph = Object.assign(document.createElement("span"), { className: `agent-glyph agent-glyph-${row.state}`, title: AGENT_STATE_WORDS[row.state] });
		glyph.setAttribute("role", "img");
		glyph.setAttribute("aria-label", AGENT_STATE_WORDS[row.state]);
		if (row.state === "paused") glyph.innerHTML = iconSvg(PAUSE_ICON);
		else if (row.state === "over") glyph.textContent = "$";
		bottom.append(glyph);
	}
	text.append(top, bottom);
	link.append(tile, text);
	link.title = row.state ? `${row.agent.name}: ${AGENT_STATE_WORDS[row.state]}` : row.agent.name;
	// Through the URL (pushed, so Back returns), as a chat's row; a click to open another tab is the browser's.
	link.addEventListener("click", (event) => {
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		closeDrawer();
		goToChat(row.id);
	});
	item.append(link);
	// Its menu, from the row (as ChatGPT puts a chat's): shown on hover or focus, and on the row of the chat on screen.
	const more = Object.assign(document.createElement("button"), { type: "button", className: "icon-button agent-row-more" });
	more.innerHTML = iconSvg(MORE_ICON);
	more.setAttribute("aria-label", `${row.agent.name}: settings, pause, delete`);
	more.setAttribute("aria-haspopup", "menu");
	more.title = "Settings, pause, delete";
	more.addEventListener("click", (event) => {
		event.preventDefault();
		event.stopPropagation();
		openAgentMenu(row, more);
	});
	item.append(more);
	// A right-click (or a long press on Android) on the row opens the same menu where the pointer is.
	link.addEventListener("contextmenu", (event) => {
		event.preventDefault();
		openAgentMenu(row, pointRect(event.clientX, event.clientY));
	});
	return item;
}

// Imported here, next to its one use, so this change stays apart from others to the import line above.
import { agentNextLine } from "./state.js";

/**
 * The bar on an agent's chat: its tile, name and day ("Paused", "$0.12 of $0.50"), which open its menu (its sidebar
 * row's ⋯ is the other way in); Main's otherwise. A scheduled agent's next check is a muted line after its chat.
 */
function renderBarAgent(tab) {
	const agent = tab === "agent" ? shownAgent() : undefined;
	agentsUi.bar.toggleAttribute("data-agent", agent !== undefined);
	const next = agentNextLine(agent?.agent);
	agentUi.next.textContent = next;
	agentUi.next.hidden = !next;
	// On an agent's chat its name is a button that opens its menu; Main's is a plain name.
	if (agent === undefined) {
		agentsUi.bar.removeAttribute("role");
		agentsUi.bar.removeAttribute("tabindex");
		agentsUi.bar.removeAttribute("aria-haspopup");
		agentsUi.bar.removeAttribute("title");
	} else {
		agentsUi.bar.setAttribute("role", "button");
		agentsUi.bar.tabIndex = 0;
		agentsUi.bar.setAttribute("aria-haspopup", "menu");
		agentsUi.bar.title = "Settings, pause, delete";
	}
	if (agent === undefined) {
		agentUi.barAvatar.textContent = "M";
		delete agentUi.barAvatar.dataset.color;
		agentUi.barName.textContent = "Main";
		agentUi.barStatus.hidden = true;
		return;
	}
	paintAvatar(agentUi.barAvatar, agent.agent ?? { name: agent.title });
	agentUi.barName.textContent = agent.title;
	const line = agentStatusLine(agent.agent);
	agentUi.barStatus.textContent = line;
	agentUi.barStatus.hidden = !line;
	agentUi.barStatus.toggleAttribute("data-over", Boolean(agent.agent?.today?.overLimit) && !agent.agent?.paused);
}

agentUi.add.addEventListener("click", () => {
	closeDrawer();
	openAgentSheet("new");
});

const BELL_ICON = "M6 8a4 4 0 0 1 8 0v3l1.5 2.5h-11L6 11ZM8.5 15.5a1.5 1.5 0 0 0 3 0";

/** A rule between groups of a menu's rows. */
function menuSeparator() {
	const rule = Object.assign(document.createElement("hr"), { className: "menu-separator" });
	rule.setAttribute("role", "separator");
	return rule;
}

/**
 * An agent's menu, as ChatGPT and Slack put a chat's: Pin or Unpin and Mark as unread, then Edit profile and Pause or
 * Resume, then Delete (confirmed). `row` is its sidebar row (or the bar's: `shownAgent`); it opens from the ⋯ on that
 * row, a right-click on it, the ⋯ on its chat's bar, or a tap on its name there. `at`: an element, or a point's rect.
 */
function openAgentMenu(row, at) {
	const { id, name, paused } = row.agent;
	const rows = [];
	const pin = artifactMenuRow(PIN_ICON, row.pinned ? "Unpin" : "Pin");
	pin.addEventListener("click", () => {
		messageMenu.hidePopover();
		void patchAgentChat(row.id, { pinned: !row.pinned }, row.pinned ? "Not unpinned" : "Not pinned");
	});
	rows.push(pin);
	// Only a reply can be unread again, and only one not unread already.
	const reply = state.summaries.find((each) => each.id === row.id)?.last;
	if (reply?.from === "assistant" && Number.isSafeInteger(reply.entryId) && !(row.unread > 0)) {
		const unread = artifactMenuRow(BELL_ICON, "Mark as unread");
		unread.addEventListener("click", () => {
			messageMenu.hidePopover();
			void markAgentUnread(row);
		});
		rows.push(unread);
	}
	const settings = artifactMenuRow(PENCIL_ICON, "Edit profile");
	settings.addEventListener("click", () => {
		messageMenu.hidePopover();
		openAgentSheet("settings", id);
	});
	const pause = artifactMenuRow(paused ? RESUME_ICON : PAUSE_ICON, paused ? "Resume" : "Pause");
	pause.addEventListener("click", () => {
		messageMenu.hidePopover();
		void pauseAgent(id, !paused);
	});
	const remove = artifactMenuRow(TRASH_ICON, "Delete");
	remove.classList.add("danger");
	remove.addEventListener("click", () => {
		messageMenu.hidePopover();
		confirmAgentDelete(id, name);
	});
	openMenu([...rows, menuSeparator(), settings, pause, menuSeparator(), remove], at instanceof Element ? at.getBoundingClientRect() : at);
}

/** Pin or mark an agent's chat (PATCH /conversations/<id>): its row follows from the server's next rows. */
async function patchAgentChat(conversationId, change, failed) {
	try {
		await api(`/conversations/${conversationId}`, { method: "PATCH", body: JSON.stringify(change) });
	} catch (error) {
		toast("error", `${failed}: ${error.message}`);
		return false;
	}
	return true;
}

/**
 * Mark an agent's chat unread: the server's marker goes back before its last reply (every device's rows follow), and
 * this device's mark does too, once the server took it (a mark lowered first would be raised again by the rows in between).
 */
async function markAgentUnread(row) {
	// The server's row names the reply's entry: the one drawn for the chat on screen is made from its transcript, without it.
	const reply = state.summaries.find((each) => each.id === row.id)?.last;
	if (reply?.from !== "assistant" || !Number.isSafeInteger(reply.entryId)) return;
	// The chat on screen stays unread until the user leaves it and comes back (trackUnread), as Slack does; held before
	// the request, so the server's reset arriving ahead of its answer isn't read (and reported seen) at once.
	const held = !heldUnread.has(row.id);
	heldUnread.add(row.id);
	if (!(await patchAgentChat(row.id, { unread: true }, "Not marked unread"))) {
		if (held) heldUnread.delete(row.id);
		return;
	}
	marks = { ...marks, [row.id]: { seen: reply.entryId - 1, n: 1, counted: reply.entryId } };
	// Shown again later, the chat says so to the server afresh.
	seenSent.delete(row.id);
	scheduleRender();
}

// The agent's name in the bar opens its menu, as its sidebar row's ⋯ does.
agentsUi.bar.addEventListener("click", () => {
	const row = shownAgent();
	if (row?.agent) openAgentMenu(row, agentsUi.bar);
});
agentsUi.bar.addEventListener("keydown", (event) => {
	if (event.key !== "Enter" && event.key !== " ") return;
	const row = shownAgent();
	if (!row?.agent) return;
	event.preventDefault();
	openAgentMenu(row, agentsUi.bar);
});

/** Pause or resume (PATCH {paused}): the row and the bar follow from the server's next rows. */
async function pauseAgent(id, paused) {
	try {
		const record = await api(`/agents/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ paused }) });
		agentRecords.set(record.id, record);
		toast("info", paused ? `Paused ${record.name}. It still answers when you write to it.` : `Resumed ${record.name}.`);
		if (agentSheet?.id === id) {
			agentSheet.record = record;
			drawAgentForm();
		}
	} catch (error) {
		toast("error", `Could not ${paused ? "pause" : "resume"} the agent: ${error.message ?? error}`);
	}
}

/** Delete, once confirmed: then the main chat, if its chat was on screen. Gone already counts as deleted. */
function confirmAgentDelete(id, name) {
	agentUi.removeTitle.textContent = `Delete ${name}?`;
	agentUi.remove.returnValue = "";
	agentUi.remove.onclose = async () => {
		if (agentUi.remove.returnValue !== "delete") return;
		if (agentUi.sheet.open && agentSheet?.id === id) agentUi.sheet.close();
		const record = agentRecords.get(id);
		const conversationId = record?.conversationId ?? state.summaries.find((r) => r.agent?.id === id)?.id;
		if (conversationId !== undefined && state.focusId === conversationId) goToChat(MAIN_CONVERSATION);
		try {
			await api(`/agents/${encodeURIComponent(id)}`, { method: "DELETE" });
			agentRecords.delete(id);
			toast("info", `Deleted ${name}.`);
		} catch (error) {
			if (error.status === 404) return agentRecords.delete(id);
			toast("error", `Could not delete ${name}: ${error.message ?? error}`);
		}
	};
	agentUi.remove.showModal();
}

/*
 * The agent sheet: the New agent form ("new"), or an agent's settings ("settings", its record from GET /agents/<id>).
 * The fields are kept as typed (state.js agentFormFields), checked as the server will before sending (agentPayload), and
 * a refusal from the server shows by the field it is about (agentErrorField).
 */
/**
 * `editing`: settings shows the agent as a summary first (Settings.dc.html), its fields once Edit is tapped.
 * `notesEditing`: the summary's notes, as typed in place (their own Save), with the notes the edit started from
 * (`before`) and, once a save found the agent had written new ones, those (`theirs`). `reloading`: the record is read
 * again for a new brief.
 * `proposal`: the New agent form opened from Main's card (its Edit), whose Create answers that card.
 * @type {{ mode: "new" | "settings", id?: string, record?: any, proposal?: any, fields: any, errors: Record<string, string>, requestId?: string, busy: boolean, picking: boolean, limits: boolean, editing?: boolean, notesEditing?: { text: string, before: string, theirs?: string, error?: string }, reloading?: boolean, briefOpen?: boolean, notesOpen?: boolean, grants?: { kind: string, label?: string, at?: number }[], grantsFailed?: boolean } | undefined}
 */
let agentSheet;

async function openAgentSheet(mode, id, proposal) {
	if (mode === "proposal") {
		// Main's proposal, prefilled (agentFormFields reads it as a record); Create agent answers its card.
		const fields = agentFormFields(proposal.agent);
		agentSheet = { mode: "new", proposal, fields, errors: {}, busy: agentOffered === undefined, picking: false, limits: true };
		mode = "new";
	} else if (mode === "settings") {
		agentSheet = { mode, id, record: agentRecords.get(id), fields: agentFormFields(agentRecords.get(id)), errors: {}, busy: true, picking: false, limits: true, editing: false };
	} else {
		const fields = agentFormFields(undefined);
		// The picker's model, unless its sign-in on the Mac is broken (kept there as the current one): then the first offered.
		const picked = pickerModel() ? els.model.value : "";
		fields.model = picked && !pickerChoices(state.choices, picked).find((choice) => choice.value === picked)?.expired ? picked : (pickerChoices(state.choices, "")[0]?.value ?? "");
		// A start: the web, which most agents watch. Anything else is a tap away.
		fields.extensions = ["web"];
		// A tile of its own: a colour no other agent has yet (the plain one is a tap away).
		const colors = new Map([...agentRecords.values(), ...state.summaries.flatMap((r) => (r.agent ? [r.agent] : []))].map((a) => [a.id, a.color]));
		fields.color = nextAgentColor([...colors.values()]);
		// A new agent's form is the user's approval (docs/threads.md §18.2); one requestId per form, so a double tap or a
		// retry after a dropped reply makes one agent.
		agentSheet = { mode, fields, errors: {}, requestId: crypto.randomUUID(), busy: agentOffered === undefined, picking: false, limits: false };
	}
	const asked = agentSheet;
	drawAgentForm();
	if (!agentUi.sheet.open) agentUi.sheet.showModal();
	// One sheet for the form and settings: each opens at its top, not where the other was scrolled to.
	scrollSheetTop();
	try {
		if (mode === "settings") {
			const [record, grants] = await Promise.all([
				api(`/agents/${encodeURIComponent(id)}`),
				// A failed read says so in its section, not "Nothing yet." (which would hide a grant still in force).
				api(agentGrantsPath(id)).catch(() => ({ failed: true })),
				agentOffered === undefined ? loadAgents() : undefined,
			]);
			agentRecords.set(record.id, record);
			if (agentSheet !== asked) return;
			asked.record = record;
			asked.grants = grants.failed ? undefined : (grants.grants ?? []);
			asked.grantsFailed = grants.failed === true;
			asked.fields = agentFormFields(record);
		} else if (agentOffered === undefined) await loadAgents();
	} catch (error) {
		if (agentSheet === asked) asked.errors = { form: `Couldn't load the agent: ${error.message ?? error}` };
	}
	if (agentSheet !== asked) return;
	asked.busy = false;
	drawAgentForm();
}

/** The sheet back at its top (opened, or turned from the summary to its fields). */
function scrollSheetTop() {
	agentUi.sheet.scrollTop = 0;
	agentUi.form.scrollTop = 0;
}

agentUi.sheetClose.addEventListener("click", () => agentUi.sheet.close());
agentUi.sheetEdit.addEventListener("click", () => agentSheet && startAgentEdit(agentSheet));
// The summary's tile: its colour and letter, picked in the fields.
agentUi.sheetAvatar.addEventListener("click", () => agentSheet?.mode === "settings" && !agentSheet.editing && agentSheet.record && !agentSheet.busy && startAgentEdit(agentSheet, true));

/** Settings' Edit: the fields, from the record as it is now; `picking` opens the colour and letter picker too. */
function startAgentEdit(sheet, picking = false) {
	sheet.editing = true;
	sheet.fields = agentFormFields(sheet.record);
	sheet.errors = {};
	sheet.picking = picking;
	drawAgentForm();
	scrollSheetTop();
	agentUi.form.querySelector("input[type='text']")?.focus();
}
closeOnBackdrop(agentUi.sheet);
agentUi.sheet.addEventListener("close", () => {
	agentSheet = undefined;
	agentUi.form.replaceChildren();
});

/** A labelled field: its control, a hint under it, and the field's error when there is one. */
function agentField(label, control, key, hint) {
	const wrap = Object.assign(document.createElement("label"), { className: "agent-field" });
	wrap.append(Object.assign(document.createElement("span"), { className: "agent-field-label", textContent: label }), control);
	if (hint) wrap.append(Object.assign(document.createElement("small"), { textContent: hint }));
	const error = agentSheet.errors[key];
	if (error) {
		const line = Object.assign(document.createElement("small"), { className: "agent-error", textContent: error });
		line.setAttribute("role", "alert");
		control.setAttribute("aria-invalid", "true");
		wrap.append(line);
	}
	return wrap;
}

/** A text input bound to a field of the sheet's: what is typed is kept, and the tile follows the name and letter. */
function agentInput(key, attributes = {}) {
	const tag = attributes.rows ? "textarea" : "input";
	const input = Object.assign(document.createElement(tag), { value: agentSheet.fields[key] ?? "", ...attributes });
	if (tag === "input" && !attributes.type) input.type = "text";
	input.addEventListener("input", () => {
		agentSheet.fields[key] = input.value;
		if (key === "name" || key === "avatar") paintAvatar(agentUi.form.querySelector(".agent-tile"), agentSheet.fields);
	});
	return input;
}

/** A select bound to a field of the sheet's; an option may have a title (`[value, label, title]`). */
function agentSelect(key, options) {
	const select = document.createElement("select");
	select.dataset.field = key;
	fillSelect(select, options);
	select.value = agentSheet.fields[key];
	select.addEventListener("change", () => (agentSheet.fields[key] = select.value));
	return select;
}

function fillSelect(select, options) {
	select.replaceChildren(...options.map(([value, label, title]) => Object.assign(document.createElement("option"), { value, textContent: label, ...(title && { title }) })));
}

/** The models offered (the picker's list), the agent's own kept when it isn't on it or its sign-in on the Mac is broken. */
function agentModels() {
	const current = agentSheet.fields.model;
	const options = modelOptions(state.choices, current);
	// The agent's saved model stays offered while another is picked, so the pick can be taken back.
	const saved = agentSheet.record?.model ? `${agentSheet.record.model.provider}/${agentSheet.record.model.modelId}` : "";
	if (saved && !options.some((option) => option.value === saved)) options.push(...modelOptions(state.choices, saved).filter((option) => option.value === saved));
	const choices = options.map(({ value, label, title }) => [value, label, title]);
	if (!current) choices.unshift(["", "Pick a model"]);
	return choices;
}

/**
 * The open sheet's models follow the Mac's sign-ins as they change (a runners update), as the top bar's picker does:
 * the form's select gets the new options, its pick and every other field kept as typed; the settings summary, whose
 * model line says "sign-in expired", is drawn again.
 */
function refreshAgentModels() {
	const sheet = agentSheet;
	if (!sheet) return;
	const signature = JSON.stringify(agentModels());
	if (sheet.models === signature) return;
	sheet.models = signature;
	if (sheet.mode === "settings" && !sheet.editing) return drawAgentForm();
	const select = agentUi.form.querySelector('select[data-field="model"]');
	if (!select) return;
	fillSelect(select, agentModels());
	select.value = sheet.fields.model;
}

/** One of a limit's two fields (a day's dollars, runs a day), with its "No limit" box, which sends null. */
function agentLimit(label, key, noKey, attributes) {
	const input = agentInput(key, { inputMode: "decimal", ...attributes, disabled: agentSheet.fields[noKey] });
	const none = Object.assign(document.createElement("input"), { type: "checkbox", checked: agentSheet.fields[noKey] });
	none.addEventListener("change", () => {
		agentSheet.fields[noKey] = none.checked;
		input.disabled = none.checked;
		if (!none.checked && !input.value) input.focus();
	});
	const box = Object.assign(document.createElement("label"), { className: "agent-check agent-nolimit" });
	box.append(none, Object.assign(document.createElement("span"), { textContent: "No limit" }));
	const field = agentField(label, input, key);
	field.append(box);
	return field;
}

/** Draw the sheet's fields from what is kept: on opening, after a refusal, after loading the record. */
function drawAgentForm() {
	const sheet = agentSheet;
	if (!sheet) return;
	const settings = sheet.mode === "settings";
	const fields = sheet.fields;
	// What refreshAgentModels measures a runners update against.
	sheet.models = JSON.stringify(agentModels());
	agentUi.sheet.dataset.mode = sheet.mode;
	agentUi.sheetTitle.textContent = settings ? (sheet.record?.name ?? "Agent") : sheet.proposal ? "New agent from Main" : "New agent";
	// The summary's tile is in the head; the fields have their own (the colour and letter picker), so only one shows.
	agentUi.sheetAvatar.hidden = !settings || sheet.editing;
	// The way to the name, the tile and the rest, in reach whatever the summary's length (the summary's Edit is at its end).
	agentUi.sheetEdit.hidden = !settings || sheet.editing;
	agentUi.sheetEdit.disabled = sheet.busy || !sheet.record;
	if (settings) paintAvatar(agentUi.sheetAvatar, sheet.record ?? fields);
	const el = (tag, className, textContent) => Object.assign(document.createElement(tag), { className, ...(textContent === undefined ? {} : { textContent }) });
	if (settings && !sheet.editing) return drawAgentSummary(sheet, el);

	// The tile (its colour and letter, picked under it), then the name beside it.
	const tile = el("button", "agent-avatar agent-tile");
	tile.type = "button";
	tile.setAttribute("aria-label", "Pick a colour and letter");
	tile.setAttribute("aria-expanded", String(sheet.picking));
	paintAvatar(tile, fields);
	tile.addEventListener("click", () => {
		sheet.picking = !sheet.picking;
		drawAgentForm();
	});
	const head = el("div", "agent-head");
	head.append(tile, agentField("Name", agentInput("name", { maxLength: 60, placeholder: "Reddit scout", autocomplete: "off" }), "name"));
	const parts = [head];
	if (sheet.picking || sheet.errors.avatar) {
		const picker = el("div", "agent-picker");
		const swatches = el("div", "agent-swatches");
		swatches.setAttribute("role", "radiogroup");
		swatches.setAttribute("aria-label", "Colour");
		// A radio group: one tab stop (the colour picked), arrows move and pick, and picking repaints in place so focus
		// stays on the swatch.
		const pick = (color) => {
			fields.color = color;
			paintAvatar(tile, fields);
			for (const each of swatches.children) {
				const on = (each.dataset.color ?? "") === color;
				each.setAttribute("aria-checked", String(on));
				each.tabIndex = on ? 0 : -1;
			}
		};
		AGENT_COLORS.forEach((color, index) => {
			const swatch = el("button", "agent-avatar agent-swatch");
			swatch.type = "button";
			swatch.setAttribute("role", "radio");
			swatch.setAttribute("aria-checked", String((fields.color ?? "") === color));
			swatch.setAttribute("aria-label", color || "Plain");
			swatch.tabIndex = (fields.color ?? "") === color ? 0 : -1;
			if (color) swatch.dataset.color = color;
			swatch.addEventListener("click", () => pick(color));
			swatch.addEventListener("keydown", (event) => {
				const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
				const to = step ? (index + step + AGENT_COLORS.length) % AGENT_COLORS.length : event.key === "Home" ? 0 : event.key === "End" ? AGENT_COLORS.length - 1 : undefined;
				if (to === undefined) return;
				event.preventDefault();
				pick(AGENT_COLORS[to]);
				swatches.children[to].focus();
			});
			swatches.append(swatch);
		});
		// A colour not in the list (set elsewhere) leaves none checked: the first takes the tab stop.
		if (!AGENT_COLORS.includes(fields.color ?? "") && swatches.firstChild) swatches.firstChild.tabIndex = 0;
		picker.append(swatches, agentField("Letter or emoji", agentInput("avatar", { maxLength: 16, placeholder: avatarText({ name: fields.name }), autocomplete: "off" }), "avatar"));
		parts.push(picker);
	}
	parts.push(agentField("What it's for", agentInput("purpose", { rows: 3, maxLength: 2000, placeholder: "Watch r/SaaS and r/startups for problems people would pay to solve, and send me the best three each day." }), "purpose"));
	parts.push(agentField("Preferred model", agentSelect("model", agentModels()), "model", settings ? "Its chat's model pill changes it too." : undefined));

	// Tools: a chip per extension this deployment offers (GET /agents' `offered`).
	const tools = el("div", "agent-field");
	tools.append(el("span", "agent-field-label", "Tools"));
	const chips = el("div", "agent-chips");
	chips.setAttribute("role", "group");
	chips.setAttribute("aria-label", "Tools");
	const offered = [...new Set([...(agentOffered ?? []), ...fields.extensions])];
	if (offered.length === 0) chips.append(el("small", "", sheet.busy ? "Loading…" : "No tools are set up for agents here."));
	for (const name of offered) {
		const chip = el("button", "agent-chip", extensionLabel(name));
		chip.type = "button";
		chip.dataset.tool = name;
		const on = () => fields.extensions.includes(name);
		chip.setAttribute("aria-pressed", String(on()));
		chip.addEventListener("click", () => {
			const toggled = agentToolToggle(fields.extensions, name);
			fields.extensions = toggled.extensions;
			chip.setAttribute("aria-pressed", String(on()));
			// Connectors shows or hides the connectors to tick under the chips: drawn again, with focus kept on the chip.
			if (!toggled.redraw) return;
			drawAgentForm();
			agentUi.form.querySelector(`.agent-chip[data-tool="${name}"]`)?.focus();
		});
		chips.append(chip);
	}
	tools.append(chips);
	// Which connectors it may use, once Connectors is on (§18.3): none unless ticked here.
	const servers = [...new Set([...agentConnectors, ...(fields.connectors ?? [])])];
	if (fields.extensions.includes("connectors")) {
		const picked = el("div", "agent-connectors");
		picked.setAttribute("role", "group");
		picked.setAttribute("aria-label", "Connectors it may use");
		if (servers.length === 0) picked.append(el("small", "", "No connectors yet: add them in Settings → Connectors, then give them here."));
		for (const name of servers) {
			const box = Object.assign(document.createElement("input"), { type: "checkbox", checked: (fields.connectors ?? []).includes(name) });
			box.addEventListener("change", () => (fields.connectors = box.checked ? [...(fields.connectors ?? []), name] : (fields.connectors ?? []).filter((each) => each !== name)));
			const row = el("label", "agent-check");
			row.append(box, el("span", "", name));
			picked.append(row);
		}
		tools.append(picked);
	}
	tools.append(el("small", "", "Sending, posting or pushing asks you first."));
	const shellNote = agentShellNote(fields.extensions);
	if (shellNote) tools.append(el("small", "agent-warning", shellNote));
	// A narrower tool list set outside the form (by tool name) is cleared by a change here (state.js agentChanges).
	if (settings && Array.isArray(sheet.record?.tools)) tools.append(el("small", "", `Only ${sheet.record.tools.length} of these tools' functions are allowed; changing the tools here allows all of theirs.`));
	if (sheet.errors.extensions) {
		const line = el("small", "agent-error", sheet.errors.extensions);
		line.setAttribute("role", "alert");
		tools.append(line);
	}
	parts.push(tools);
	parts.push(agentRunsField(sheet, el));

	// Main's proposal comes with its brief, which the agent gets as it is made.
	if (sheet.proposal) {
		const brief = el("details", "agent-proposal-brief");
		brief.append(el("summary", "", "Brief from Main (what it will know)"), el("p", "", sheet.proposal.agent?.brief ?? ""));
		parts.push(brief);
	}
	// The New agent form only: Main is asked for a brief once the agent is made (docs/threads.md §18.4).
	else if (!settings) {
		const brief = Object.assign(document.createElement("input"), { type: "checkbox", checked: fields.briefFromMain !== false });
		brief.addEventListener("change", () => (fields.briefFromMain = brief.checked));
		const briefRow = el("label", "agent-check");
		briefRow.append(brief, el("span", "", "Main writes it a short brief of what it already knows about this"));
		parts.push(briefRow);
	}
	const share = Object.assign(document.createElement("input"), { type: "checkbox", checked: fields.shareUserMd });
	share.addEventListener("change", () => (fields.shareUserMd = share.checked));
	const shareRow = el("label", "agent-check");
	shareRow.append(share, el("span", "", "Share my preferences (USER.md)"));
	parts.push(shareRow);

	// Limits: behind a disclosure on the form (its defaults are fine to start); in settings, with the day so far.
	const limits = el(settings ? "section" : "details", "agent-limits");
	if (!settings) {
		limits.open = sheet.limits || Boolean(sheet.errors.dailyUsd || sheet.errors.runsPerDay || sheet.errors.whenMacSleeps);
		limits.addEventListener("toggle", () => (sheet.limits = limits.open));
		limits.append(el("summary", "", "Limits"));
	} else limits.append(el("h3", "agent-section", "Limits"));
	const grid = el("div", "agent-limit-grid");
	grid.append(
		agentLimit("A day, at most", "dailyUsd", "noDailyLimit", { placeholder: "$0.50", inputMode: "decimal" }),
		agentLimit("Runs a day", "runsPerDay", "noRunLimit", { placeholder: "24", inputMode: "numeric" }),
		agentField(
			"When the Mac sleeps",
			agentSelect("whenMacSleeps", [
				["fallback", "Use the paid model"],
				["wait", "Wait for the Mac"],
			]),
			"whenMacSleeps",
		),
	);
	limits.append(grid, el("small", "agent-limits-note", "Runs are the ones it starts on its own; your messages never count, and always get an answer."));
	if (settings && sheet.record) {
		const live = state.summaries.find((r) => r.agent?.id === sheet.id)?.agent ?? sheet.record;
		limits.append(el("p", "agent-today", `Today: ${agentTodayLine(live)}`));
	}
	parts.push(limits);

	if (sheet.errors.form) {
		const line = el("p", "agent-error agent-form-error", sheet.errors.form);
		line.setAttribute("role", "alert");
		parts.push(line);
	}

	const actions = el("div", "agent-actions");
	const cancel = el("button", "ghost", "Cancel");
	cancel.type = "button";
	// Settings' Cancel goes back to the summary, what was typed dropped; the form's closes it.
	cancel.addEventListener("click", () => (settings ? showAgentSummary(sheet) : agentUi.sheet.close()));
	actions.append(el("span", "actions-gap"), cancel);
	const save = el("button", "primary", settings ? "Save" : "Create agent");
	save.type = "submit";
	save.disabled = sheet.busy;
	actions.append(save);
	parts.push(actions);
	agentUi.form.replaceChildren(...parts);
}

/**
 * "When it runs": when you message it (the default: `schedule: null`), every N hours or minutes, or every day at a time
 * on the days ticked (all at first), and the watch that keeps a check from running when nothing changed. The radios are
 * one group; picking one draws the fields again, with focus kept on it.
 */
function agentRunsField(sheet, el) {
	const fields = sheet.fields;
	const group = el("fieldset", "agent-field agent-runs");
	group.append(el("legend", "agent-field-label", "When it runs"));
	const choice = (value, label, ...extra) => {
		const row = el("div", "agent-runs-choice");
		const radio = Object.assign(document.createElement("input"), { type: "radio", name: "agent-runs", value, checked: fields.runs === value });
		radio.id = `agent-runs-${value}`;
		radio.addEventListener("change", () => {
			fields.runs = value;
			drawAgentForm();
			agentUi.form.querySelector(`#agent-runs-${value}`)?.focus();
		});
		const text = Object.assign(document.createElement("label"), { htmlFor: radio.id, textContent: label });
		row.append(radio, text, ...extra);
		group.append(row);
	};
	const off = (value) => fields.runs !== value;
	const count = agentInput("everyCount", { inputMode: "numeric", maxLength: 5, disabled: off("every"), className: "agent-runs-count" });
	count.setAttribute("aria-label", "How often");
	const unit = agentSelect("everyUnit", [
		["hours", "hours"],
		["minutes", "minutes"],
	]);
	unit.disabled = off("every");
	unit.setAttribute("aria-label", "Hours or minutes");
	choice("message", "When you message it");
	choice("every", "Every", count, unit);
	const at = agentInput("dailyAt", { type: "time", disabled: off("daily"), className: "agent-runs-time" });
	at.setAttribute("aria-label", "Time of day");
	choice("daily", "Every day at", at);
	if (fields.runs === "daily") {
		const days = el("div", "agent-days");
		days.setAttribute("role", "group");
		days.setAttribute("aria-label", "Days");
		const names = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
		DAY_LETTERS.forEach((letter, day) => {
			const chip = el("button", "agent-chip agent-day", letter);
			chip.type = "button";
			chip.setAttribute("aria-label", names[day]);
			chip.setAttribute("aria-pressed", String(fields.days.includes(day)));
			chip.addEventListener("click", () => {
				fields.days = fields.days.includes(day) ? fields.days.filter((each) => each !== day) : [...fields.days, day].sort((a, b) => a - b);
				chip.setAttribute("aria-pressed", String(fields.days.includes(day)));
			});
			days.append(chip);
		});
		group.append(days);
	}
	if (sheet.errors.schedule) {
		const line = el("small", "agent-error", sheet.errors.schedule);
		line.setAttribute("role", "alert");
		group.append(line);
	}
	// The watch: only with a schedule (it is what lets a check run as often as every 15 minutes).
	if (fields.runs !== "message") {
		const watch = agentInput("watch", { placeholder: "https://… or /repos/o/r/issues", autocomplete: "off", inputMode: "url", spellcheck: false });
		// An integration's watch has no text to show: the field stays empty, says what it watches, and keeps it unless filled.
		const plugin = fields.watchPlugin;
		const help = plugin ? `Now when ${plugin.plugin}'s ${plugin.watch} watch finds something new; a page or path here replaces it.` : "A page, or a GitHub API path. At most every 15 min with a watch, every hour without.";
		group.append(agentField("Only run if this changes (optional)", watch, "gate", help));
	}
	return group;
}

/** Settings as the mockup has them (Settings.dc.html): what the agent is, Pause or Resume, Edit, and Delete. */
function drawAgentSummary(sheet, el) {
	const record = sheet.record;
	const parts = [];
	if (!record) parts.push(el("p", "agent-summary-note", sheet.busy ? "Loading…" : ""));
	else {
		const purpose = el("section", "agent-summary-purpose");
		purpose.append(el("h3", "agent-section", "What it's for"), el("p", "", record.purpose));
		const live = state.summaries.find((r) => r.agent?.id === sheet.id)?.agent ?? record;
		const model = record.model ? `${record.model.provider}/${record.model.modelId}` : "";
		const rows = [
			["Model", modelName(state.choices, model) || (record.model?.modelId ?? "")],
			["Tools", record.extensions.length > 0 ? record.extensions.map(extensionLabel).join(", ") : "None"],
			...(record.extensions.includes("connectors") ? [["Connectors", record.connectors?.length ? record.connectors.join(", ") : "None given"]] : []),
			["Today", agentTodayLine(live)],
			["When the Mac sleeps", record.whenMacSleeps === "wait" ? "Waits for the Mac" : "Uses the paid model"],
		];
		// When it runs, then its next check and how the last went (the live row's: the record's moves only on a read).
		const runs = agentRunsLine({ ...record, ...live });
		const runsCell = el("dd", "agent-runs-summary");
		runsCell.append(el("span", "", runs.text));
		for (const line of [runs.next, runs.last]) if (line) runsCell.append(el("small", "", line));
		rows.splice(1, 0, ["When it runs", runsCell]);
		const grid = el("dl", "agent-summary");
		for (const [term, value] of rows) grid.append(el("dt", "", term), typeof value === "string" ? el("dd", "", value) : value);
		// Preferences: a switch that saves at once (PATCH {shareUserMd}); off, the agent's prompt has no USER.md.
		const share = Object.assign(document.createElement("input"), { type: "checkbox", className: "switch", checked: record.shareUserMd, disabled: sheet.busy });
		share.setAttribute("role", "switch");
		share.setAttribute("aria-label", "Share my preferences (USER.md)");
		share.addEventListener("change", () => void saveAgentField(sheet, { shareUserMd: share.checked }, share.checked ? "It sees your USER.md from its next message." : "It no longer sees your USER.md."));
		const shareLine = el("label", "agent-switch");
		shareLine.append(el("span", "", record.shareUserMd ? "Shares your USER.md" : "Doesn't see your USER.md"), share);
		const shareCell = el("dd", "");
		shareCell.append(shareLine);
		grid.append(el("dt", "", "Preferences"), shareCell);
		parts.push(purpose, agentBriefSection(sheet, el), agentNotesSection(sheet, el), grid, agentGrantsSection(sheet, el));
	}
	if (sheet.errors.form) {
		const line = el("p", "agent-error agent-form-error", sheet.errors.form);
		line.setAttribute("role", "alert");
		parts.push(line);
	}
	const actions = el("div", "agent-actions");
	const paused = record?.status === "paused";
	const pause = el("button", "ghost", paused ? "Resume" : "Pause");
	pause.type = "button";
	pause.disabled = sheet.busy || !record;
	pause.addEventListener("click", () => void pauseAgent(sheet.id, !paused));
	const edit = el("button", "ghost", "Edit");
	edit.type = "button";
	edit.disabled = sheet.busy || !record;
	edit.addEventListener("click", () => startAgentEdit(sheet));
	const remove = el("button", "ghost agent-delete-button", "Delete agent");
	remove.type = "button";
	remove.disabled = !record;
	remove.addEventListener("click", () => confirmAgentDelete(sheet.id, record.name));
	actions.append(pause, edit, el("span", "actions-gap"), remove);
	parts.push(actions);
	agentUi.form.replaceChildren(...parts);
}

/**
 * Settings' "Always allowed for this agent" (Settings.dc.html, docs/threads.md §18.7): what its cards' "Always allow"
 * gave it, each with Revoke. Its own only: Main's grants and other agents' never reach it.
 */
function agentGrantsSection(sheet, el) {
	// Sized as the brief's and notes' sections are.
	const section = el("section", "agent-summary-purpose agent-memory agent-grants");
	section.append(el("h3", "agent-section", "Always allowed for this agent"));
	const rows = agentGrantRows(sheet.grants);
	const note = agentGrantsNote(sheet.grants, sheet.grantsFailed);
	if (note) section.append(el("p", sheet.grantsFailed ? "agent-error" : "agent-summary-note", note));
	for (const grant of rows) {
		const row = el("div", "agent-grant");
		const revoke = el("button", "ghost", "Revoke");
		revoke.type = "button";
		revoke.setAttribute("aria-label", `Revoke: ${grant.label}`);
		revoke.addEventListener("click", async () => {
			revoke.disabled = true;
			try {
				await api(agentGrantsPath(sheet.id, grant.kind), { method: "DELETE" });
				await reloadAgentGrants(sheet);
			} catch (error) {
				revoke.disabled = false;
				toast("error", `Couldn't revoke it: ${error.message ?? error}`);
			}
		});
		row.append(el("span", "", grant.label), revoke);
		section.append(row);
	}
	section.append(el("small", "agent-limits-note", "Anything else asks you first."));
	return section;
}

/** Read the agent's grants again (a revoke, or "Always allow" on one of its cards) and redraw its settings if open. */
async function reloadAgentGrants(sheet) {
	const { grants = [] } = await api(agentGrantsPath(sheet.id));
	if (agentSheet !== sheet) return;
	sheet.grants = grants;
	sheet.grantsFailed = false;
	if (!sheet.editing) drawAgentForm();
}

/** Settings' Brief (Settings.dc.html): Main's, read-only, with its date, and "Ask Main to refresh". */
function agentBriefSection(sheet, el) {
	const record = sheet.record;
	const head = agentBriefHead(record);
	const section = el("section", "agent-summary-purpose agent-memory");
	const top = el("div", "agent-memory-head");
	// One of pi-term's scouts (src/agents/scouts.ts): pi-term's brief, from its integrations, which Main doesn't write.
	if (record.fixedBrief) {
		top.append(el("h3", "agent-section", "Brief from pi-term"));
		section.append(top, ...agentMarkdown(record.fixedBrief, sheet.briefOpen, () => (sheet.briefOpen = !sheet.briefOpen), el));
		return section;
	}
	const refresh = el("button", "link-button", head.asked ? "Asked Main…" : record.brief ? "Ask Main to refresh" : "Ask Main for one");
	refresh.type = "button";
	refresh.disabled = sheet.busy || head.asked;
	refresh.addEventListener("click", async () => {
		refresh.disabled = true;
		try {
			const updated = await api(`/agents/${encodeURIComponent(sheet.id)}/brief`, { method: "POST", body: JSON.stringify({ requestId: crypto.randomUUID() }) });
			agentRecords.set(updated.id, updated);
			toast("info", "Asked Main. The brief updates here once Main writes it.");
			if (agentSheet !== sheet) return;
			sheet.record = updated;
			drawAgentForm();
		} catch (error) {
			refresh.disabled = false;
			toast("error", `Couldn't ask Main: ${error.message ?? error}`);
		}
	});
	top.append(el("h3", "agent-section", head.title), refresh);
	section.append(top);
	if (record.brief) section.append(...agentMarkdown(record.brief, sheet.briefOpen, () => (sheet.briefOpen = !sheet.briefOpen), el));
	else section.append(el("p", "agent-summary-note", head.asked ? "Main is writing it." : "None yet."));
	return section;
}

/**
 * The brief or the notes, read as a reply is (markdown), and folded when long until Show all, so the rest of settings
 * stays in reach on a phone. `toggle` flips the sheet's open flag.
 */
function agentMarkdown(text, open, toggle, el) {
	const body = el("div", "body agent-markdown");
	body.innerHTML = notesMarkdown(text);
	if (!agentTextFolds(text)) return [body];
	body.classList.toggle("clamped", !open);
	const more = el("button", "link-button agent-text-more", open ? "Show less" : "Show all");
	more.type = "button";
	more.setAttribute("aria-expanded", String(Boolean(open)));
	more.addEventListener("click", () => {
		toggle();
		drawAgentForm();
	});
	return [body, more];
}

/** Settings' Notes: the agent's own, which the user can read and rewrite (PATCH {notes}). */
function agentNotesSection(sheet, el) {
	const record = sheet.record;
	const section = el("section", "agent-summary-purpose agent-memory");
	const top = el("div", "agent-memory-head");
	top.append(el("h3", "agent-section", "Its notes"));
	if (!sheet.notesEditing) {
		const edit = el("button", "link-button", "Edit");
		edit.type = "button";
		edit.disabled = sheet.busy;
		edit.addEventListener("click", () => {
			sheet.notesEditing = { text: record.notes ?? "", before: record.notes ?? "" };
			drawAgentForm();
			agentUi.form.querySelector(".agent-notes-input")?.focus();
		});
		top.append(edit);
		section.append(top);
		if (record.notes) section.append(...agentMarkdown(record.notes, sheet.notesOpen, () => (sheet.notesOpen = !sheet.notesOpen), el));
		else section.append(el("p", "agent-summary-note", "None yet. It writes them as it works."));
		return section;
	}
	const editing = sheet.notesEditing;
	const input = Object.assign(document.createElement("textarea"), { className: "agent-notes-input", value: editing.text, rows: 6, maxLength: 8000 });
	input.setAttribute("aria-label", "Its notes");
	input.addEventListener("input", () => (editing.text = input.value));
	const actions = el("div", "agent-actions");
	const cancel = el("button", "ghost", "Cancel");
	cancel.type = "button";
	cancel.addEventListener("click", () => {
		sheet.notesEditing = undefined;
		drawAgentForm();
	});
	const save = el("button", "primary", "Save notes");
	save.type = "button";
	save.disabled = sheet.busy;
	save.addEventListener("click", async () => {
		const { error, body } = agentNotesPayload(editing.text, editing.before);
		editing.error = error;
		if (error) return drawAgentForm();
		const saved = await saveAgentField(sheet, body, "Saved its notes.", (failure) => {
			if (!agentNotesConflict(failure)) return false;
			// The agent wrote new notes since the edit began: show them, keep the edit, and a second Save replaces them.
			editing.theirs = failure.record?.notes ?? "";
			editing.before = editing.theirs;
			editing.error = "It wrote new notes since you opened these (shown above). Save again to replace them with yours.";
			return true;
		});
		if (saved) {
			sheet.notesEditing = undefined;
			drawAgentForm();
		}
	});
	actions.append(el("span", "actions-gap"), cancel, save);
	section.append(top);
	if (editing.theirs !== undefined) section.append(el("p", "agent-summary-note agent-notes-theirs", editing.theirs || "(It cleared them.)"));
	section.append(input);
	if (editing.error) {
		const line = el("small", "agent-error", editing.error);
		line.setAttribute("role", "alert");
		section.append(line);
	}
	section.append(actions);
	return section;
}

/**
 * Save one setting from the summary (PATCH /agents/<id>), then show the record the server gave back. `refused`: a
 * refusal the caller shows itself (given the error, with the record read again), returning true when it did.
 */
async function saveAgentField(sheet, changes, done, refused) {
	sheet.busy = true;
	drawAgentForm();
	try {
		const record = await api(`/agents/${encodeURIComponent(sheet.id)}`, { method: "PATCH", body: JSON.stringify(changes) });
		agentRecords.set(record.id, record);
		if (agentSheet !== sheet) return true;
		sheet.record = record;
		toast("info", done);
		return true;
	} catch (error) {
		if (refused && error.status === 400) {
			const record = await api(`/agents/${encodeURIComponent(sheet.id)}`).catch(() => undefined);
			if (record) {
				agentRecords.set(record.id, record);
				if (agentSheet === sheet) sheet.record = record;
			}
			if (refused(Object.assign(error, { record }))) return false;
		}
		toast("error", `Couldn't save: ${error.message ?? error}`);
		return false;
	} finally {
		sheet.busy = false;
		if (agentSheet === sheet) drawAgentForm();
	}
}

/** An open settings sheet reads its agent again when Main has set a new brief (a summary's `briefAt` moved). */
function refreshBriefShown() {
	const sheet = agentSheet;
	if (sheet?.mode !== "settings" || !sheet.record || sheet.reloading) return;
	const briefAt = state.summaries.find((r) => r.agent?.id === sheet.id)?.agent?.briefAt;
	if (briefAt === undefined || briefAt === sheet.record.briefAt) return;
	sheet.reloading = true;
	api(`/agents/${encodeURIComponent(sheet.id)}`)
		.then((record) => {
			agentRecords.set(record.id, record);
			if (agentSheet !== sheet) return;
			sheet.record = record;
			drawAgentForm();
		})
		.catch(() => {})
		.finally(() => (sheet.reloading = false));
}

/**
 * An open settings summary draws its "When it runs" row again when the live row's next check, check in flight or last
 * check moved (a summaries frame after a scheduled check, with nothing said in the chat).
 */
function refreshRunsShown() {
	const sheet = agentSheet;
	if (sheet?.mode !== "settings" || !sheet.record || sheet.editing) return;
	const live = state.summaries.find((r) => r.agent?.id === sheet.id)?.agent;
	if (live === undefined) return;
	const shown = JSON.stringify([live.nextAt, live.checking, live.lastRun, live.schedule, live.gate, live.paused]);
	if (sheet.runsShown === undefined) sheet.runsShown = shown;
	if (sheet.runsShown === shown) return;
	sheet.runsShown = shown;
	drawAgentForm();
}

/** Back from the fields to the summary (Cancel, or a save done). */
function showAgentSummary(sheet) {
	sheet.editing = false;
	sheet.picking = false;
	sheet.errors = {};
	drawAgentForm();
	scrollSheetTop();
}

/** Create or save: checked here first, then POST /agents (or PATCH /agents/<id>); a refusal shows by its field. */
agentUi.form.addEventListener("submit", async (event) => {
	event.preventDefault();
	const sheet = agentSheet;
	if (!sheet || sheet.busy) return;
	const { errors, body } = agentPayload(sheet.fields);
	sheet.errors = errors;
	if (!body) {
		if (errors.dailyUsd || errors.runsPerDay) sheet.limits = true;
		if (errors.avatar) sheet.picking = true;
		drawAgentForm();
		return agentUi.form.querySelector("[aria-invalid='true']")?.focus();
	}
	sheet.busy = true;
	drawAgentForm();
	try {
		const settings = sheet.mode === "settings";
		// Settings sends only what was changed here (state.js agentChanges): the rest stays as the server has it now.
		const changes = settings ? agentChanges(sheet.record, body) : undefined;
		if (changes && Object.keys(changes).length === 0) {
			sheet.busy = false;
			return showAgentSummary(sheet);
		}
		// Main's proposal is answered by its card's route, which makes the agent with Main's brief (docs/threads.md §18.2).
		const record = settings
			? await api(`/agents/${encodeURIComponent(sheet.id)}`, { method: "PATCH", body: JSON.stringify(changes) })
			: sheet.proposal
				? (await api(`/agents/drafts/${encodeURIComponent(sheet.proposal.code)}`, { method: "POST", body: JSON.stringify({ decision: "approve", agent: { ...body, connectors: sheet.proposal.agent?.connectors ?? [] } }) })).agent
				: await api("/agents", { method: "POST", body: JSON.stringify({ ...body, requestId: sheet.requestId }) });
		agentRecords.set(record.id, record);
		if (agentSheet !== sheet) return;
		if (settings) {
			sheet.busy = false;
			sheet.record = record;
			showAgentSummary(sheet);
			toast("info", "Saved.");
		} else {
			agentUi.sheet.close();
			goToChat(record.conversationId);
		}
	} catch (error) {
		if (agentSheet !== sheet) return toast("error", `Couldn't save the agent: ${error.message ?? error}`);
		sheet.busy = false;
		// Main's proposal expired or was answered elsewhere: the form stays, and Create makes it as the user's own.
		if (sheet.proposal && error.status === 404) {
			sheet.proposal = undefined;
			sheet.requestId = crypto.randomUUID();
			sheet.errors = { form: "Main's proposal expired or was answered elsewhere. Create agent makes this one as yours, without Main's brief." };
			return drawAgentForm();
		}
		const field = agentErrorField(error.message);
		sheet.errors = { [field]: agentErrorText(error.message ?? String(error)) };
		if (field === "dailyUsd" || field === "runsPerDay" || field === "whenMacSleeps") sheet.limits = true;
		if (field === "avatar") sheet.picking = true;
		drawAgentForm();
	}
});

/** The chat the user has in sight (nothing covering it), as trackUnread last found it: its row counts no unread. */
let inSight;

/** Mark what the user has in sight as read, and count replies that came to the others (state.js markUnread). */
/** The chat marked unread while it was the one shown: not counted as read until the user has gone to another (markAgentUnread). */
const heldUnread = new Set();
/** Each chat's last "Mark as unread" reset this device has taken in (its `at`). */
const resetsSeen = new Map();

function trackUnread() {
	// Before the first frame nothing is known: no row is unread, and no mark is dropped.
	inSight = undefined;
	if (state.summaries.length === 0) return;
	const sight = inSightOf({
		tab: document.body.dataset.tab,
		visible: document.visibilityState === "visible",
		loaded: loadedFocus,
		focusId: state.focusId,
		dialog: document.querySelector("dialog[open]") !== null,
		drawer: document.body.dataset.sidebar === "open" && !wide.matches,
	});
	// A chat marked unread is held so until the user goes to another chat: a drawer or dialog over it doesn't end that.
	for (const id of heldUnread) if (id !== state.focusId) heldUnread.delete(id);
	inSight = heldUnread.has(sight) ? undefined : sight;
	// A "Mark as unread" made on any device: what this one last said it showed of that chat no longer holds, so showing
	// it says so again (and the server ends the reset), even at the same entry.
	forgetSentOnReset(state.summaries, resetsSeen, seenSent);
	// What is unread is the server's (docs/threads.md §18.8): this device says what it showed, and every device's showing
	// counts.
	if (connected) {
		const seen = seenToSend(state, inSight, seenSent);
		if (seen) {
			seenSent.set(seen.conversationId, seen.entryId);
			socket.send(JSON.stringify(seen));
		}
	}
	marks = markUnread(marks, state.summaries, inSight);
	const json = JSON.stringify(marks);
	if (json === marksSaved) return;
	marksSaved = json;
	try {
		localStorage.setItem(SEEN_KEY, json);
	} catch {
		// Private mode: kept for this page only.
	}
}
document.addEventListener("visibilitychange", () => scheduleRender());
// A dialog closing, or the drawer, uncovers the chat: what came while it was covered is read now (`close` doesn't
// bubble, so it is captured; the sidebar's state is the body's data-sidebar, set by setSidebar).
document.addEventListener("close", () => scheduleRender(), true);
new MutationObserver(() => scheduleRender()).observe(document.body, { attributes: true, attributeFilter: ["data-sidebar"] });
// "now" becomes "1m", and so on.
setInterval(() => renderChats(), 60_000);

/**
 * A conversation's row as the sidebar shows it: the server's summary (the last thing said, busy), with the one on
 * screen taken from its own transcript (a reply's words show as they stream, and busy follows its events).
 */
function chatSummary(id, fallback) {
	const row = state.summaries.find((r) => r.id === id) ?? fallback ?? { id, kind: "thread", title: "", updatedAt: 0, pinned: false, busy: false };
	if (id !== state.focusId || loadedFocus !== id) return { ...row, unread: unreadOf(marks[id], row) };
	const last = lastMessage(state.entries, state.live);
	// Covered (a dialog, the phone's drawer), what came meanwhile is still unread.
	return { ...row, ...(last && { last: { ...last, at: last.at ?? row.last?.at } }), busy: state.busy, unread: shownUnread(id, inSight, marks[id], row) };
}

/** One row's unread count, as its badge shows it. */
function setUnread(badge, n, busy) {
	badge.hidden = busy || n === 0;
	badge.textContent = n > 99 ? "99+" : String(n);
	badge.setAttribute("aria-label", `${n} unread`);
}

/** The agents' rows, the agent in the bar, and (with the thread UI on) Main's threads under its row. */
function renderChats() {
	trackUnread();
	renderTemp();
	const tab = document.body.dataset.tab;
	const shown = tab === "agent" ? state.focusId : undefined;
	const main = chatSummary(MAIN_CONVERSATION);
	agentsUi.time.textContent = relativeTime(main.last?.at);
	agentsUi.time.title = main.last?.at ? new Date(main.last.at).toLocaleString() : "";
	agentsUi.preview.textContent = previewText(main.last) || "Your agent, with memory";
	agentsUi.busy.hidden = !main.busy;
	setUnread(agentsUi.unread, main.unread, main.busy);
	renderAgents(tab);
	// The bar names the thread on screen, and so does the window's title.
	const thread = threadsOn && tab === "agent" && state.focus.kind === "thread" && state.focusId !== MAIN_CONVERSATION;
	chatsUi.title.hidden = !thread;
	chatsUi.title.textContent = thread ? chatName(state.focus) : "";
	document.title =
		state.focus.kind === "temp"
			? tab === "agent"
				? "Temporary chat · PiTerm"
				: "PiTerm"
			: state.focus.kind === "agent"
				? `${state.focus.title || "Agent"} · PiTerm`
				: threadsOn && state.focusId !== MAIN_CONVERSATION
					? `${chatName(state.focus)} · PiTerm`
					: "PiTerm";
	// With the threads under it, "The main chat" is the row marked, not Main's own.
	if (!threadsOn && tab === "agent" && state.focusId === MAIN_CONVERSATION) chatsUi.main.setAttribute("aria-current", "page");
	else chatsUi.main.removeAttribute("aria-current");
	chatsUi.newChat.hidden = !threadsOn;
	chatsUi.section.hidden = !threadsOn;
	agentsUi.section.classList.toggle("threads-on", threadsOn);
	if (!threadsOn) return;
	// A row being renamed stays as it is until the name is in.
	if (renaming !== undefined) return;
	const list = (state.conversations ?? []).map((chat) => ({ ...chat, ...chatSummary(chat.id, chat), title: chat.title }));
	// Pinned first, then by when each was last active (groupChats' order, without its labels: a nested list is short).
	const ordered = chatSearch.query ? undefined : groupChats(list).flatMap((g) => g.chats);
	const now = Date.now();
	const signature = JSON.stringify([shown, chatSearch.query, chatSearch.hits, threadsAll, ordered?.map((c) => [c.id, c.title, c.pinned, c.busy, c.unread, c.last?.text, c.last?.from, relativeTime(c.last?.at, now)])]);
	if (signature === chatsSignature) return;
	chatsSignature = signature;
	if (ordered === undefined) return chatsUi.list.replaceChildren(...searchRows(list));
	const rows = [mainChatRow(shown)];
	const cut = threadsAll ? ordered : ordered.slice(0, THREADS_SHOWN);
	rows.push(...cut.map((chat) => chatRow(chat, shown)));
	if (ordered.length > THREADS_SHOWN) {
		const more = Object.assign(document.createElement("button"), { type: "button", className: "chat-all", textContent: threadsAll ? "Show fewer" : `Show all ${ordered.length} chats` });
		more.addEventListener("click", () => {
			threadsAll = !threadsAll;
			renderChats();
		});
		rows.push(more);
	}
	chatsUi.list.replaceChildren(...rows);
}

/** "The main chat": Main's endless conversation, first among its chats. */
function mainChatRow(shown) {
	const row = Object.assign(document.createElement("div"), { className: "chat-row chat-row-main" });
	const link = Object.assign(document.createElement("a"), { className: "chat-link", href: "#agent" });
	if (shown === MAIN_CONVERSATION) link.setAttribute("aria-current", "page");
	link.append(Object.assign(document.createElement("span"), { className: "chat-text", textContent: "The main chat" }));
	link.title = "Main's own chat: it remembers across conversations";
	link.addEventListener("click", (event) => {
		event.preventDefault();
		closeDrawer();
		goToChat(MAIN_CONVERSATION);
	});
	row.append(link);
	return row;
}

/**
 * One chat in the list: a link to it (#c/<id>) with its last message and when (or a search's words around the match), a
 * dot while it works or a count of unseen replies, and its ⋯ menu.
 */
function chatRow(chat, shown, snippet) {
	const row = Object.assign(document.createElement("div"), { className: "chat-row" });
	row.dataset.id = String(chat.id);
	const link = Object.assign(document.createElement("a"), { className: "chat-link", href: `#c/${chat.id}` });
	if (chat.id === shown) link.setAttribute("aria-current", "page");
	const name = Object.assign(document.createElement("span"), { className: "chat-name", textContent: chatName(chat) });
	const text = Object.assign(document.createElement("span"), { className: "chat-text" });
	text.append(name);
	const preview = snippet ?? previewText(chat.last);
	if (preview) text.append(Object.assign(document.createElement("span"), { className: "chat-snippet", textContent: preview }));
	link.append(text);
	if (!snippet && chat.last?.at) link.append(Object.assign(document.createElement("span"), { className: "agent-time chat-time", textContent: relativeTime(chat.last.at), title: new Date(chat.last.at).toLocaleString() }));
	if (chat.busy) link.append(Object.assign(document.createElement("span"), { className: "chat-busy", title: "Working" }));
	else if (chat.unread > 0) {
		const badge = Object.assign(document.createElement("span"), { className: "agent-unread" });
		setUnread(badge, chat.unread, false);
		link.append(badge);
	}
	if (chat.pinned && !snippet) {
		link.title = `${chatName(chat)} (pinned)`;
		const pin = Object.assign(document.createElement("span"), { className: "chat-pin" });
		pin.innerHTML = iconSvg(PIN_ICON);
		link.append(pin);
	}
	// Through the URL (pushed, so Back returns), as Main's row; the drawer closes as it does for a view. Not the link's
	// own navigation: a New chat begun here leaves the URL on this thread, and setting the same hash opens nothing.
	link.addEventListener("click", (event) => {
		// A click to open it in another tab or window is the browser's.
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		closeDrawer();
		goToChat(chat.id);
	});
	const more = Object.assign(document.createElement("button"), { type: "button", className: "icon-button chat-more" });
	more.setAttribute("aria-label", `More for ${chatName(chat)}`);
	more.setAttribute("aria-haspopup", "menu");
	more.title = "Rename, pin, delete";
	more.innerHTML = iconSvg(MORE_ICON);
	more.addEventListener("click", () => openChatMenu(chat, more.getBoundingClientRect()));
	// A right-click, or a long press on Android, opens the same menu.
	row.addEventListener("contextmenu", (event) => {
		event.preventDefault();
		openChatMenu(chat, pointRect(event.clientX, event.clientY));
	});
	row.append(link, more);
	return row;
}

/** A chat's menu: Rename (in its row), Pin or Unpin, Delete (confirmed). */
function openChatMenu(chat, at) {
	const rename = artifactMenuRow(PENCIL_ICON, "Rename");
	rename.addEventListener("click", () => {
		messageMenu.hidePopover();
		startRename(chat);
	});
	const pin = artifactMenuRow(PIN_ICON, chat.pinned ? "Unpin" : "Pin");
	pin.addEventListener("click", () => {
		messageMenu.hidePopover();
		void patchChat(chat.id, { pinned: !chat.pinned }, chat.pinned ? "Unpinned." : "Pinned.");
	});
	const remove = artifactMenuRow(TRASH_ICON, "Delete");
	remove.classList.add("danger");
	remove.addEventListener("click", () => {
		messageMenu.hidePopover();
		confirmDelete(chat);
	});
	messageMenu.replaceChildren(rename, pin, remove);
	if (!messageMenu.matches(":popover-open")) messageMenu.showPopover();
	place(at);
	rename.focus();
}

/** Rename in the row: Enter or leaving the field saves, Escape keeps the old name. */
function startRename(chat) {
	const row = chatsUi.list.querySelector(`.chat-row[data-id="${chat.id}"]`);
	if (!row) return;
	renaming = chat.id;
	const input = Object.assign(document.createElement("input"), { type: "text", className: "chat-rename", value: chat.title, maxLength: 120, placeholder: "New chat" });
	input.setAttribute("aria-label", "Chat name");
	let done = false;
	const finish = (save) => {
		if (done) return;
		done = true;
		renaming = undefined;
		chatsSignature = "";
		const title = input.value.trim();
		if (save && title && title !== chat.title) void patchChat(chat.id, { title });
		else renderChats();
	};
	input.addEventListener("keydown", (event) => {
		if (event.key === "Enter") {
			event.preventDefault();
			finish(true);
		} else if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			finish(false);
		}
	});
	input.addEventListener("blur", () => finish(true));
	row.replaceChildren(input);
	input.focus();
	input.select();
}

/** Rename or pin a chat: shown at once, then as the server's list has it. */
async function patchChat(id, change, done) {
	const chat = state.conversations.find((c) => c.id === id);
	const before = chat && { ...chat };
	if (chat) Object.assign(chat, change);
	if (id === state.focusId && change.title !== undefined) state.focus = { ...state.focus, title: change.title };
	render();
	try {
		await api(`/conversations/${id}`, { method: "PATCH", body: JSON.stringify(change) });
		if (done) toast("info", done);
	} catch (error) {
		if (chat && before) Object.assign(chat, before);
		if (id === state.focusId && before) state.focus = { ...state.focus, title: before.title };
		render();
		toast("error", `Could not change the chat: ${error.message ?? error}`);
	}
}

/** Delete, once confirmed: the chat goes from the list at once; the main chat takes its place if it was on screen. */
function confirmDelete(chat) {
	chatsUi.dialogText.textContent = `This deletes "${chatName(chat)}".`;
	chatsUi.dialog.returnValue = "";
	chatsUi.dialog.onclose = async () => {
		if (chatsUi.dialog.returnValue !== "delete") return;
		const index = state.conversations.findIndex((c) => c.id === chat.id);
		const removed = index >= 0 ? state.conversations.splice(index, 1)[0] : undefined;
		if (state.focusId === chat.id) {
			history.replaceState(null, "", location.pathname + location.search);
			route();
		}
		render();
		try {
			await api(`/conversations/${chat.id}`, { method: "DELETE" });
			toast("info", "Chat deleted.");
		} catch (error) {
			// Gone already counts as deleted.
			if (error.status === 404) return;
			if (removed) state.conversations.splice(index, 0, removed);
			render();
			toast("error", `Could not delete the chat: ${error.message ?? error}`);
		}
	};
	chatsUi.dialog.showModal();
}

/** What a search found: chats whose name matches, then those whose words do (one row each, with the words around it). */
function searchRows(list) {
	const query = chatSearch.query.toLowerCase();
	const byTitle = list.filter((c) => chatName(c).toLowerCase().includes(query));
	const seen = new Set(byTitle.map((c) => c.id));
	const rows = byTitle.map((chat) => chatRow(chat, state.focusId));
	for (const hit of chatSearch.hits ?? []) {
		if (seen.has(hit.conversationId)) continue;
		seen.add(hit.conversationId);
		const chat = list.find((c) => c.id === hit.conversationId) ?? { id: hit.conversationId, title: hit.title, pinned: false, busy: false };
		rows.push(chatRow(chat, state.focusId, hit.snippet));
	}
	if (rows.length === 0) {
		const words = chatSearch.hits === undefined ? "Searching…" : "No chats match.";
		return [Object.assign(document.createElement("p"), { className: "chat-empty", textContent: words })];
	}
	return rows;
}

/** Search the chats' words on the server (GET /conversations?q=), a moment after typing stops. */
chatsUi.search.addEventListener("input", () => {
	clearTimeout(chatSearch.timer);
	chatSearch.query = chatsUi.search.value.trim();
	chatSearch.hits = undefined;
	renderChats();
	if (!chatSearch.query) return;
	const asked = ++chatSearch.asked;
	chatSearch.timer = setTimeout(async () => {
		const found = await api(`/conversations?q=${encodeURIComponent(chatSearch.query)}&limit=30`).catch(() => ({ results: [] }));
		if (asked !== chatSearch.asked) return;
		chatSearch.hits = found.results ?? [];
		renderChats();
	}, 250);
});
chatsUi.search.addEventListener("keydown", (event) => {
	if (event.key !== "Escape" || !chatsUi.search.value) return;
	// Escape clears the search first; a second closes the drawer.
	event.stopPropagation();
	chatsUi.search.value = "";
	chatsUi.search.dispatchEvent(new Event("input"));
});

// A tapped notification (public/sw.js) names the chat it is about: show it here.
navigator.serviceWorker?.addEventListener("message", (event) => {
	if (event.data?.type !== "open" || typeof event.data.url !== "string") return;
	const url = new URL(event.data.url, location.origin);
	if (url.origin !== location.origin) return;
	closeDrawer();
	// A thread's or an agent's notification opens its chat (a thread's goes on to the main chat with the thread UI off,
	// openedFallsBack). The temporary chat's (#temp) opens the one this page holds, or the main chat (route).
	const target = parseRoute(url.hash);
	if (target.kind === "temp") {
		if (location.hash === "#temp") route();
		else location.hash = "#temp";
	} else if (target.kind === "thread") goToChat(target.id);
	else if (target.kind === "main") goToChat(MAIN_CONVERSATION);
	else location.hash = url.hash;
	// Answered, so the worker doesn't navigate this window there too (a window that can't answer is navigated).
	if (typeof event.data.nonce === "string") (event.source ?? navigator.serviceWorker.controller)?.postMessage({ type: "opened", nonce: event.data.nonce });
});
navigator.serviceWorker?.startMessages?.();

/*
 * ---------- Pages in the URL, so a reload comes back to the view on screen ----------
 * #files, #today, #artifacts and #memory name a view (the chat has none); #settings and #diff?repo=…&path=… a page over it. A page
 * opened here is pushed, so Back closes it; one the URL opened (a reload) is replaced on closing, as there is nothing of
 * this app to go back to.
 */
const pages = { settings: settingsUi.dialog, diff: diffDialog };
/** Whether the page on screen was pushed by this page, rather than opened from the URL. */
let pagePushed = false;

function readRoute() {
	const [name, query = ""] = location.hash.slice(1).split("?");
	return { name, params: new URLSearchParams(query) };
}

function goTo(hash) {
	pagePushed = true;
	if (location.hash === hash) route();
	else location.hash = hash;
}

/** Shows what the URL names, closing any page it no longer names. `event`: the hashchange or popstate that called it. */
function route(event) {
	// A setup chip's link (#settings/connectors/<id>, or the older #settings/integrations/<id>): Settings, on that
	// integration's page. A tap on the chip pushed the entry, which closing goes back from; a page opened at the link has
	// nothing to go back to in the app.
	const setup = setupTarget(location.hash);
	if (setup !== undefined) {
		history.replaceState(null, "", "#settings");
		pagePushed = event?.type === "hashchange";
		if (settingsUi.dialog.open) openIntegration(setup);
		else {
			integrationShown = setup;
			settingsStart = "integration";
		}
	}
	const { name, params } = readRoute();
	// The main chat (no hash, #agent) or a thread (#c/<id>): watch it, on the chat view. A view or a page keeps the chat.
	// With the thread UI off (Settings → Experimental), a thread's link shows the main chat once its `opened` says it is a
	// thread (openedFallsBack), and the URL says so.
	let chat = parseRoute(location.hash, { views: Object.keys(views), pages: Object.keys(pages) });
	if (chat.fallback) history.replaceState(null, "", location.pathname + location.search);
	// #temp: the temporary chat this page holds. With none (a reload ended it, or a notification came after it ended),
	// the main chat, and the URL says so.
	if (chat.kind === "temp" && state.focus.kind !== "temp") {
		history.replaceState(null, "", location.pathname + location.search);
		chat = { kind: "main" };
	}
	if (chat.kind === "temp" && document.body.dataset.tab !== "agent") showTab("agent");
	// A coding session (#s/<id>) opens like a thread, whatever the experimental settings.
	if (chat.kind === "main" || chat.kind === "thread" || chat.kind === "session") {
		const id = chat.kind === "main" ? MAIN_CONVERSATION : chat.id;
		if (id !== state.focusId) openChat(id);
		if (document.body.dataset.tab !== "agent") showTab("agent");
	}
	if (!(name in pages)) pagePushed = false;
	for (const [key, dialog] of Object.entries(pages)) if (key !== name && dialog.open) dialog.close();
	if (name in views && document.body.dataset.tab !== name) showTab(name);
	// An added project's page (#p/<id>): one gone, or never known, shows the main chat (renderProjectPage).
	if (chat.kind === "project") showProject(chat.id);
	if (name === "settings" && !settingsUi.dialog.open) openSettings();
	const repo = params.get("repo");
	const path = params.get("path");
	if (name === "diff" && repo && path && (diffShown?.repo !== repo || diffShown?.path !== path || !diffDialog.open)) showDiff(repo, path);
}

for (const [key, dialog] of Object.entries(pages)) {
	dialog.addEventListener("close", () => {
		if (readRoute().name !== key) return;
		if (pagePushed) history.back();
		else {
			const tab = document.body.dataset.tab;
			history.replaceState(null, "", tab === "project" && projectShown ? projectHash(projectShown) : tab && tab !== "agent" ? `#${tab}` : location.pathname + location.search + focusHash(state));
		}
		pagePushed = false;
	});
}
addEventListener("hashchange", route);
// Back and Forward between chats: entries pushed with pushState (a new chat, Main) fire no hashchange.
addEventListener("popstate", route);

// Before route(): a sign-in's return names #settings, so the first route opens it.
signInReturn();
route();
start();
setupPush();
