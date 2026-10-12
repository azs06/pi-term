import { emptyState, meter, money, reduce, tokens, toolSummary, transcript } from "./state.js";

const TOKEN_KEY = "pi-term.token";
const $ = (id) => document.getElementById(id);
const els = {
	log: $("log"),
	empty: $("empty"),
	scroller: $("scroller"),
	notices: $("notices"),
	mac: $("mac"),
	macLabel: $("mac-label"),
	model: $("model"),
	modelWrap: $("model-wrap"),
	composer: $("composer"),
	input: $("input"),
	send: $("send"),
	attach: $("attach"),
	photoInput: $("photo-input"),
	tray: $("tray"),
	queue: $("queue"),
	note: $("note"),
	voice: $("voice"),
	voiceLabel: $("voice-label"),
	stop: $("stop"),
	working: $("working"),
	meter: $("meter"),
	meterSummary: $("meter-summary"),
	meterModels: $("meter-models"),
	workingLabel: $("working-label"),
	tokenDialog: $("token-dialog"),
	tokenForm: $("token-form"),
	tokenInput: $("token-input"),
	tokenError: $("token-error"),
	notify: $("notify"),
	approvals: $("approvals"),
	notifyLabel: $("notify-label"),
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

/* ---------- Sidebar: the panels and the repos, docked on a wide screen and a drawer on a phone ---------- */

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
	sidebar.backdrop.hidden = !drawer;
	// An open drawer is modal: what it covers takes neither focus nor a screen reader's cursor. The notices stay live,
	// so news is still announced.
	for (const el of document.querySelectorAll("body > .bar, body > .tabs, body > .panels, #approvals, #composer")) el.inert = drawer;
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

/* ---------- Tabs: the chat, or the agent's folders or its day in its place (Amp's Agent | Files) ---------- */

const tabs = { agent: $("tab-agent"), files: $("tab-files"), today: $("tab-today") };

/** Whether the chat was pinned to its newest message when another tab took its place. */
let stuckBeforeFiles = true;

function showTab(name) {
	const onAgent = name === "agent";
	if (!onAgent && !els.scroller.hidden) stuckBeforeFiles = stickToBottom;
	for (const [key, tab] of Object.entries(tabs)) {
		tab.setAttribute("aria-selected", String(key === name));
		tab.tabIndex = key === name ? 0 : -1;
	}
	els.scroller.hidden = !onAgent;
	files.panel.hidden = name !== "files";
	today.panel.hidden = name !== "today";
	// Approvals stay in view on every tab: they have deadlines.
	els.composer.hidden = !onAgent;
	// A hidden chat can't scroll, so replies that came in meanwhile are below the fold until it is pinned again (after
	// the composer is back, which shortens it).
	if (onAgent) {
		stickToBottom = stuckBeforeFiles;
		if (stickToBottom) els.scroller.scrollTop = els.scroller.scrollHeight;
	}
	document.body.dataset.tab = name;
	// Listed afresh each time: the agent may have written files or set reminders since, and the open folders reopen
	// as they were.
	if (name === "files") void loadTree();
	if (name === "today") void refreshToday();
}

for (const [name, tab] of Object.entries(tabs)) tab.addEventListener("click", () => showTab(name));
// Arrow keys move between the tabs, wrapping at the ends, as in any tab list.
const tabOrder = Object.keys(tabs);
for (const [name, tab] of Object.entries(tabs)) {
	tab.addEventListener("keydown", (event) => {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		const step = event.key === "ArrowRight" ? 1 : -1;
		const next = tabOrder[(tabOrder.indexOf(name) + step + tabOrder.length) % tabOrder.length];
		showTab(next);
		tabs[next].focus();
	});
}

/* ---------- Files: a read-only tree of the agent's folders on the connected machine ---------- */

const files = { panel: $("files"), back: $("files-back"), path: $("files-path"), body: $("files-body") };
const tree = { list: $("tree"), machine: $("tree-machine"), refresh: $("tree-refresh") };
const MEDIA = /\.(png|jpe?g|gif|webp|avif|svg|mp4|m4v|webm|mov|mp3|m4a|aac|wav|ogg|flac)$/i;
/** Which folders are open, kept across a refresh. */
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

function treeNote(text) {
	return Object.assign(document.createElement("li"), { className: "tree-note", textContent: text });
}

const TREE_ICON = `<svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 3.5v11h5M4 8h5M10.5 6h5.5v4h-5.5zM10.5 12.5h5.5v4h-5.5z" /></svg>`;

/** The whole tab's state while there is no tree to show: the Files icon over a muted line, centered (Amp). */
function treeState(text) {
	const li = Object.assign(document.createElement("li"), { className: "tree-state" });
	li.innerHTML = TREE_ICON;
	li.append(Object.assign(document.createElement("p"), { textContent: text }));
	return li;
}

async function loadTree() {
	const listing = ++treeListing;
	// A tree already on screen stays until the new one is ready, instead of blinking to "Loading…".
	if (!tree.list.querySelector(".tree-folder")) tree.list.replaceChildren(treeState("Listing the agent's folders…"));
	try {
		const result = await browseApi({});
		if (listing !== treeListing) return;
		tree.machine.hidden = !result.machine;
		tree.machine.textContent = `On ${result.machine}`;
		// The parent stays visible: two roots can share a name (~/code/app, ~/work/app), and a phone shows no tooltips.
		const roots = result.roots.map((root) => {
			const parent = root.path.replace(/\/[^/]*\/?$/, "") || "/";
			return folderNode({ name: root.path.split("/").at(-1) || root.path, path: root.path, title: root.path, sub: `${parent} · ${root.access === "read-write" ? "read & write" : "read only"}${root.note ? ` · ${root.note}` : ""}` });
		});
		keepTreeFocus(() => tree.list.replaceChildren(...(roots.length ? roots : [treeState(`The agent has no folders on ${result.machine}.`)])));
	} catch (error) {
		// No machine yet: listed again when one comes online, on Refresh, or when the tab opens again.
		if (listing !== treeListing) return;
		tree.machine.hidden = true;
		keepTreeFocus(() => tree.list.replaceChildren(treeState(`Can't list folders: ${error.message ?? error}`)));
	}
}

/** Rebuilds the tree without losing the keyboard's place: the same row afterwards, or the top of the tree. */
function keepTreeFocus(rebuild) {
	const had = tree.list.contains(document.activeElement) ? document.activeElement : null;
	const key = had && (had.dataset.path ?? had.dataset.folder);
	rebuild();
	if (!had) return;
	const again = key && [...tree.list.querySelectorAll("[data-path], [data-folder]")].find((el) => (el.dataset.path ?? el.dataset.folder) === key);
	(again ?? tree.list.querySelector("summary, button") ?? tree.refresh).focus();
}

/** A folder as a disclosure whose entries load the first time it opens. */
function folderNode({ name, path, title, sub }) {
	const li = Object.assign(document.createElement("li"), { className: "tree-folder" });
	const details = document.createElement("details");
	const summary = Object.assign(document.createElement("summary"), { title: title ?? path });
	summary.dataset.folder = path;
	summary.append(Object.assign(document.createElement("span"), { className: "tree-name", textContent: name }));
	if (sub) summary.append(Object.assign(document.createElement("small"), { textContent: sub }));
	const children = document.createElement("ul");
	details.append(summary, children);
	let loaded = false;
	details.addEventListener("toggle", async () => {
		if (details.open) treeOpen.add(path);
		else treeOpen.delete(path);
		if (!details.open || loaded) return;
		loaded = true;
		children.replaceChildren(treeNote("Loading…"));
		try {
			const result = await browseApi({ path });
			const rows = result.entries.map((entry) => (entry.kind === "directory" ? folderNode(entry) : fileNode(entry)));
			children.replaceChildren(...rows, ...(result.more ? [treeNote("… more not shown")] : []));
			if (!rows.length) children.replaceChildren(treeNote("Empty folder"));
		} catch (error) {
			loaded = false;
			children.replaceChildren(treeNote(`Can't open this: ${error.message ?? error}`));
		}
	});
	li.append(details);
	details.open = treeOpen.has(path);
	return li;
}

function fileNode({ name, path, size }) {
	const li = Object.assign(document.createElement("li"), { className: "tree-file" });
	const button = Object.assign(document.createElement("button"), { type: "button", textContent: name, title: `${path} · ${Math.max(1, Math.round(size / 1024))} KB` });
	button.dataset.path = path;
	if (path === shownPath) button.setAttribute("aria-current", "true");
	button.addEventListener("click", () => void showFile(path));
	li.append(button);
	return li;
}

function filesMessage(text) {
	files.body.replaceChildren(Object.assign(document.createElement("p"), { className: "files-note", textContent: text }));
}

async function showFile(path) {
	shownPath = path;
	for (const button of tree.list.querySelectorAll("button[aria-current]")) button.removeAttribute("aria-current");
	tree.list.querySelector(`button[data-path="${CSS.escape(path)}"]`)?.setAttribute("aria-current", "true");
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
	const current = tree.list.querySelector("button[aria-current]");
	current?.focus();
	if (document.activeElement !== current) (tree.list.querySelector("summary, button") ?? tree.refresh).focus();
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
	appsUrl = (await response.json().catch(() => ({}))).appsUrl ?? undefined;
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
	const url = `${location.origin.replace(/^http/, "ws")}/client`;
	const protocols = memoryToken ? ["pi-term", `bearer.${memoryToken}`] : ["pi-term"];
	socket = new WebSocket(url, protocols);
	socket.addEventListener("open", () => {
		connected = true;
		backoff = 500;
		for (const message of outbox.values()) socket.send(JSON.stringify(message));
		render();
		refreshGitSoon();
	});
	socket.addEventListener("message", (event) => {
		const message = JSON.parse(event.data);
		if (message.type === "ack" && message.requestId) outbox.delete(message.requestId);
		if (message.type === "error" && message.requestId) outbox.delete(message.requestId);
		state = reduce(state, message);
		scheduleRender();
		// The agent may have changed its repos: after a run, a file write, or a command.
		if (message.type === "events" && message.events?.some((e) => e.type === "run_end" || (e.type === "tool_execution_end" && GIT_TOOLS.has(e.toolName)))) {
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
		render();
		// Repeated failures to get in at all may mean the credential was refused; recheck it before retrying.
		const retry = !wasConnected && backoff >= 4000 ? start : connect;
		setTimeout(retry, backoff);
		backoff = Math.min(backoff * 2, 15000);
	});
}

function send(message) {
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

function sizeLabel(bytes) {
	return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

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
			});
			figure.append(img, remove);
			return figure;
		}),
	);
}

els.attach.addEventListener("click", () => els.photoInput.click());
els.photoInput.addEventListener("change", async () => {
	const chosen = [...els.photoInput.files];
	const files = chosen.filter((f) => f.type.startsWith("image/")).slice(0, MAX_PHOTOS - photos.length);
	els.photoInput.value = "";
	els.attach.disabled = true;
	for (const file of chosen.filter((f) => !f.type.startsWith("image/"))) {
		try {
			attachments.push(await uploadAttachment(file));
		} catch (error) {
			state.notices.push({ level: "error", text: `Could not attach ${file.name}: ${error.message ?? error}`, at: Date.now() });
		}
	}
	for (const file of files.filter((f) => f.type.startsWith("image/"))) {
		try {
			const photo = await shrink(file);
			if (photos.reduce((sum, p) => sum + p.data.length, photo.data.length) > MAX_PHOTO_CHARS) {
				state.notices.push({ level: "error", text: "That's as many photos as one message can carry; send these first.", at: Date.now() });
				break;
			}
			photos.push(photo);
		} catch {
			state.notices.push({ level: "error", text: `Could not read ${file.name} as a photo.`, at: Date.now() });
		}
	}
	els.attach.disabled = false;
	renderTray();
	render();
});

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
	stickToBottom = true;
}

els.composer.addEventListener("submit", (event) => {
	event.preventDefault();
	submit(state.busy);
});
els.queue.addEventListener("click", () => submit(false));
els.stop.addEventListener("click", () => send({ type: "abort" }));

/* Voice notes: record, then the agent transcribes it into notes/inbox.md (no model call beyond the transcription). */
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
		state.notices.push({ level: "info", text: result.written ? "Voice note saved to notes/inbox.md." : "Voice note noted; it goes into notes/inbox.md when your Mac wakes.", at: Date.now() });
	} catch (error) {
		state.notices.push({ level: "error", text: `Could not save the voice note: ${error.message ?? error}`, at: Date.now() });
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
		state.notices.push({ level: "error", text: `Microphone unavailable: ${error.message ?? error}`, at: Date.now() });
		render();
	}
});

/* Quick capture: straight into notes/inbox.md (and the chat), no model call. */
els.note.addEventListener("click", async () => {
	const text = els.input.value.trim();
	if (!text) return els.input.focus();
	els.note.disabled = true;
	const headers = { "content-type": "application/json", ...(memoryToken ? { authorization: `Bearer ${memoryToken}` } : {}) };
	try {
		const response = await fetch("/capture", { method: "POST", headers, body: JSON.stringify({ text, requestId: crypto.randomUUID() }) });
		const result = await response.json();
		if (!response.ok) throw new Error(result.error ?? response.status);
		els.input.value = "";
		autosize();
		stickToBottom = true;
		state.notices.push({ level: "info", text: result.written ? "Saved to notes/inbox.md." : "Noted; it goes into notes/inbox.md when your Mac wakes.", at: Date.now() });
	} catch (error) {
		state.notices.push({ level: "error", text: `Could not save the note: ${error.message ?? error}`, at: Date.now() });
	} finally {
		els.note.disabled = false;
		render();
	}
});

els.input.addEventListener("keydown", (event) => {
	const touch = matchMedia("(pointer: coarse)").matches;
	if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !touch) {
		event.preventDefault();
		els.composer.requestSubmit();
	}
});

function autosize() {
	els.input.style.height = "auto";
	els.input.style.height = `${els.input.scrollHeight}px`;
}
els.input.addEventListener("input", autosize);

els.model.addEventListener("change", () => {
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

// Strikethrough only with double tildes: the agent writes paths like ~/notes/a.gif, and single-tilde strikethrough would
// strike out everything between two of them. (A tokenizer returning undefined, not false, means no match.)
window.marked?.use({
	tokenizer: {
		del(src) {
			const cap = /^~~(?=[^\s~])([\s\S]*?[^\s~])~~(?=[^~]|$)/.exec(src);
			if (cap) return { type: "del", raw: cap[0], text: cap[1], tokens: this.lexer.inlineTokens(cap[1]) };
			return undefined;
		},
	},
});

const markdownCache = new Map();
function markdown(text) {
	let html = markdownCache.get(text);
	if (html === undefined) {
		html = window.DOMPurify && window.marked ? enhance(DOMPurify.sanitize(marked.parse(text))) : escapeHtml(text);
		if (markdownCache.size > 500) markdownCache.clear();
		markdownCache.set(text, html);
	}
	return html;
}

/** Where the agent's apps live (from /whoami); their links get a public-link control. */
let appsUrl;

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
 * After sanitizing: images the agent embeds by a path on its machine (`/Users/…/a.gif`, `~/notes/a.gif`, `file://…`)
 * load through `/file`, which reads them from the machine (web images are left alone); links to files the agent
 * shared get a control to make a public link.
 */
function enhance(html) {
	const template = document.createElement("template");
	template.innerHTML = html;
	const images = template.content.querySelectorAll("img[src]");
	const links = template.content.querySelectorAll("a[href]");
	if (images.length === 0 && links.length === 0) return html;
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

function escapeHtml(text) {
	const div = document.createElement("div");
	div.textContent = text;
	return div.innerHTML;
}

/** Keyed rendering: each item keeps its element, rebuilt only when its content changes. */
const rendered = new Map();

function renderItem(item) {
	const li = document.createElement("li");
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
		li.querySelector(".tool-cmd").textContent = toolSummary(item.name, item.args);
		li.querySelector(".tool-state").textContent = stateLabel;
		li.querySelector(".tool-output").textContent = output || (item.status === "done" ? "(no output)" : "…");
		// Running commands open so their output streams in view; finished ones fold away.
		if (item.status !== "done" || item.isError) li.querySelector("details").open = true;
	} else if (item.kind === "divider") {
		li.textContent = item.text;
	} else if (item.kind === "job") {
		li.innerHTML = `<span class="item-label"></span><div class="body">${markdown(item.text)}</div>`;
		const when = item.at ? new Date(item.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
		li.querySelector(".item-label").textContent = `⏰ ${item.title}${when ? ` · ${when}` : ""}`;
	} else if (item.kind === "capture") {
		li.innerHTML = `<span class="item-label"></span><div class="body"></div>`;
		const when = item.at ? new Date(item.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
		li.querySelector(".item-label").textContent = `Note${when ? ` · ${when}` : ""}`;
		li.querySelector(".body").textContent = item.text;
	} else if (item.kind === "github") {
		// Names and quoted words come from GitHub, so the card shows them as plain text, not Markdown.
		li.innerHTML = `<span class="item-label"></span><div class="body"></div>`;
		const when = item.at ? new Date(item.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
		li.querySelector(".item-label").textContent = `${item.title}${when ? ` · ${when}` : ""}`;
		li.querySelector(".body").textContent = item.text;
		if (item.url.startsWith("https://github.com/")) {
			const link = Object.assign(document.createElement("a"), { href: item.url, target: "_blank", rel: "noopener noreferrer", textContent: "Open on GitHub" });
			link.className = "github-link";
			li.querySelector(".body").append(" ", link);
		}
	} else if (item.kind === "error") {
		li.innerHTML = `<div class="body"></div>`;
		li.querySelector(".body").textContent = item.text;
	}
	return li;
}

// Imported here, next to its one use, so this change stays apart from others to the import line above.
import { groupTools } from "./state.js";

// Where the agent's reply will go, while it is busy and has said nothing since the user's last message. The composer's
// working line already says what it's doing, so this is only the shape of a reply, hidden from screen readers.
const placeholder = Object.assign(document.createElement("li"), { className: "item loading" });
placeholder.setAttribute("aria-hidden", "true");
placeholder.append(...[1, 2, 3].map(() => document.createElement("span")));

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
	const last = items.at(-1);
	const waiting = state.busy && (last === undefined || last.kind === "user");
	if (waiting) els.log.append(placeholder);
	else placeholder.remove();
	els.empty.hidden = items.length > 0 || waiting;
}

function renderStatus() {
	const mac = state.runners.find((r) => r.runnerId === "mac") ?? state.runners[0];
	const macState = !connected ? "unknown" : mac?.online ? "online" : "offline";
	els.mac.dataset.state = macState;
	els.macLabel.textContent = !connected ? "Connecting" : mac?.online ? "Mac online" : "Mac asleep";
	els.mac.title = mac?.online ? `Tools run on ${mac.hostname}` : "Tools are unavailable until your Mac wakes up";
	// Another machine (or none) serves the folders now: the listed tree is stale, so list it again when it is in view.
	if (macState !== document.body.dataset.mac && !files.panel.hidden) void loadTree();
	document.body.dataset.mac = macState;

	const current = state.agent?.model ? `${state.agent.model.provider}/${state.agent.model.modelId}` : "";
	// The server's short list; the current model stays selectable even when it isn't on it.
	const choices = [...state.choices];
	if (current && !choices.some((choice) => choice.value === current)) choices.push({ value: current, label: current.slice(current.indexOf("/") + 1), viaMac: false });
	const signature = choices.map((choice) => choice.value).join("|") + "#" + current;
	if (els.model.dataset.signature !== signature) {
		els.model.replaceChildren(
			...choices.map((choice) => {
				const option = document.createElement("option");
				option.value = choice.value;
				option.textContent = choice.viaMac ? `${choice.label} · via Mac` : choice.label;
				option.title = choice.viaMac ? `${choice.value}: your ChatGPT login on the Mac; while it sleeps, Claude or DeepSeek answers` : choice.value;
				return option;
			}),
		);
		els.model.value = current;
		els.model.dataset.signature = signature;
	}
	els.modelWrap.hidden = !connected;
}

function renderComposer() {
	const busy = state.busy;
	document.body.dataset.busy = String(busy);
	els.working.hidden = !busy;
	const running = [...state.tools.values()].find((t) => t.status === "running");
	els.workingLabel.textContent = running ? `Running ${running.name} on your Mac` : "Working";
	// An arrow either way; while busy it steers, and turns the live color to say so.
	els.send.setAttribute("aria-label", busy ? "Steer" : "Send");
	els.send.title = busy ? "Steer: add this to the current task after its next step" : "Send";
	els.queue.hidden = !busy;
	els.note.hidden = busy;
	els.voice.hidden = busy || !voiceSupported;
	els.stop.hidden = !busy;
	els.input.placeholder = busy ? "Steer the current task, or queue a follow-up" : "Message your agent";
}

/* Outward actions the agent wants to take, waiting for the user's OK (src/approvals/). */
let approvalsSignature = "";
// Kept across renders, so a card someone is reading keeps its open details and its deadline when another arrives.
const approvalCards = new Map();
const dismissedApprovals = new Set();

function renderApprovals() {
	const pending = (state.approvals ?? []).filter((a) => !dismissedApprovals.has(a.id));
	const signature = pending.map((a) => a.id).join();
	if (signature === approvalsSignature) return;
	approvalsSignature = signature;
	for (const id of approvalCards.keys()) if (!pending.some((a) => a.id === id)) approvalCards.delete(id);
	els.approvals.hidden = pending.length === 0;
	els.approvals.replaceChildren(
		...pending.map((approval) => {
			if (!approvalCards.has(approval.id)) approvalCards.set(approval.id, approvalCard(approval));
			return approvalCards.get(approval.id);
		}),
	);
}

function approvalCard(approval) {
	const ci = approval.ci;
	const card = document.createElement("article");
	card.className = ci ? "approval approval-ci" : "approval";
	const el = (tag, className, textContent) => Object.assign(document.createElement(tag), { className, textContent });
	const title = el("p", "approval-what", ci ? `Allow pushes to ${ci.repo}?` : `Approve? ${approval.what}`);
	const body = [];
	if (ci) {
		// The risk and how long the answer lasts stay in view; only the inventory folds away.
		body.push(
			el("p", "approval-note", "CI can run agent-written code with repository tokens or secrets. Allow only if CI does not run on pi/ branches and PRs, or uses a read-only token and no secrets."),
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
	} else {
		body.push(el("pre", "approval-detail", approval.detail));
	}
	const deny = el("button", "ghost", "Deny");
	const approve = el("button", "primary", ci ? "Allow pushes" : "Approve");
	for (const button of [deny, approve]) button.type = "button";
	const actions = el("div", "approval-actions");
	actions.append(deny, approve);
	// Answered elsewhere, or a repository approval past its deadline: the buttons would do nothing.
	const gone = () => {
		if (card.classList.contains("approval-gone")) return;
		card.classList.add("approval-gone");
		title.textContent = ci ? `The request to push to ${ci.repo} expired. Ask the agent to push again.` : "No longer waiting for an answer.";
		for (const node of body) node.remove();
		const dismiss = el("button", "ghost", "Dismiss");
		dismiss.type = "button";
		dismiss.addEventListener("click", () => {
			dismissedApprovals.add(approval.id);
			renderApprovals();
		});
		actions.replaceChildren(dismiss);
	};
	const decide = (yes) => async () => {
		for (const button of [deny, approve]) button.disabled = true;
		const headers = { "content-type": "application/json", ...(memoryToken ? { authorization: `Bearer ${memoryToken}` } : {}) };
		const response = await fetch(`/approvals/${encodeURIComponent(approval.id)}`, { method: "POST", headers, body: JSON.stringify({ approve: yes }) }).catch(() => undefined);
		if (response?.status === 404) gone();
		else if (!response?.ok) for (const button of [deny, approve]) button.disabled = false;
	};
	deny.addEventListener("click", decide(false));
	approve.addEventListener("click", decide(true));
	card.append(title, ...body, actions);
	// The deadline's length, timed from now: the server's clock and this device's may disagree, and late is safe (the
	// server refuses a late answer and the card turns into this notice then).
	if (approval.expiresAt) setTimeout(gone, Math.max(0, approval.expiresAt - approval.at));
	return card;
}

function renderNotices() {
	const fresh = state.notices.filter((n) => Date.now() - n.at < 30000).slice(-3);
	if (!connected) fresh.push({ level: "info", text: outbox.size ? `Reconnecting… ${outbox.size} unsent` : "Reconnecting…" });
	if (state.truncated) fresh.unshift({ level: "info", text: `Showing recent history (${state.truncated} older entries not loaded).` });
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
	const parts = [`${money(m.total)} this chat`];
	if (m.context !== undefined) parts.push(`context ${tokens(m.context)}`);
	if (m.lastCost !== undefined) parts.push(`last ${money(m.lastCost)}`);
	const summary = parts.join(" · ");
	const signature = summary + m.models.map((x) => x.key + x.cost).join() + m.memory;
	if (signature === meterSignature) return;
	meterSignature = signature;
	els.meterSummary.textContent = summary;
	els.meterSummary.title = m.lastModel ? `Last answer by ${m.lastModel}` : "";
	els.meterModels.replaceChildren(
		...m.models.map((x) => {
			const li = document.createElement("li");
			const name = document.createElement("span");
			name.textContent = x.key;
			const nums = document.createElement("span");
			nums.textContent = `${tokens(x.input)} in · ${tokens(x.output)} out · ${money(x.cost)}`;
			li.append(name, nums);
			return li;
		}),
		...(m.memory > 0 ? [memorySpendRow(m.memory)] : []),
	);
}

/** Memory's compactor: it summarizes every message in the background, outside the chat's own model calls. */
function memorySpendRow(cost) {
	const li = document.createElement("li");
	const name = document.createElement("span");
	name.textContent = "memory summaries";
	const nums = document.createElement("span");
	nums.textContent = money(cost);
	li.append(name, nums);
	return li;
}

function render() {
	renderTranscript();
	renderStatus();
	renderComposer();
	renderMeter();
	renderNotices();
	renderApprovals();
	if (stickToBottom) els.scroller.scrollTop = els.scroller.scrollHeight;
}

setInterval(renderNotices, 5000);

/* ---------- Memory panel: what the agent remembers, with correct and forget ---------- */

// Imported here, next to its use, so this change stays apart from others to the import line above.
import { parseMemoryView } from "./state.js";

const memoryUi = {
	dialog: $("memory"),
	open: $("memory-open"),
	close: $("memory-close"),
	stats: $("memory-stats"),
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
	memoryUi.lines.replaceChildren(...shown.map(memoryRow));
}

const CHECK = "M4.5 10.5l3.5 3.5 7.5-8";
const CROSS = "M5.5 5.5l9 9M14.5 5.5l-9 9";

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
		const cancel = memoryIcon("Cancel", CROSS);
		const check = memoryIcon(checkLabel, CHECK, checkClass);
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

memoryUi.open.addEventListener("click", () => {
	memoryUi.dialog.showModal();
	void loadMemory();
});
memoryUi.close.addEventListener("click", () => memoryUi.dialog.close());
memoryUi.dialog.addEventListener("click", (event) => event.target === memoryUi.dialog && memoryUi.dialog.close());
memoryUi.filter.addEventListener("input", renderMemory);

/* ---------- Settings: the theme, and the access token this browser keeps ---------- */

const THEME_KEY = "pi-term.theme";
const settingsUi = { dialog: $("settings"), open: $("settings-open"), close: $("settings-close"), theme: $("theme"), token: $("setting-token"), forget: $("token-forget") };
/** The page's colour per theme, for the browser's own bar when a theme is chosen over the system's. */
const THEME_COLORS = { dark: "#171513", light: "#edf1f6" };

function applyTheme(theme) {
	if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
	else delete document.documentElement.dataset.theme;
	for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
		meta.content = THEME_COLORS[theme] ?? (meta.media.includes("dark") ? THEME_COLORS.dark : THEME_COLORS.light);
	}
}

function readTheme() {
	try {
		return localStorage.getItem(THEME_KEY) ?? "system";
	} catch {
		return "system";
	}
}

settingsUi.open.addEventListener("click", () => {
	const theme = readTheme();
	for (const input of settingsUi.theme.querySelectorAll("input")) input.checked = input.value === theme;
	settingsUi.token.hidden = !memoryToken;
	settingsUi.dialog.showModal();
	void loadConnectors();
});
settingsUi.close.addEventListener("click", () => settingsUi.dialog.close());
settingsUi.dialog.addEventListener("click", (event) => event.target === settingsUi.dialog && settingsUi.dialog.close());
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
// Forgetting the token asks for it again, as on a browser that never had it.
settingsUi.forget.addEventListener("click", () => {
	writeToken(undefined);
	location.reload();
});
applyTheme(readTheme());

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

/** Back from a sign-in: open Settings on the connector, with what happened. */
function signInReturn() {
	const params = new URLSearchParams(location.search);
	if (!params.has("connector") && !params.has("connector-error")) return;
	const error = params.get("connector-error");
	const name = params.get("connector");
	history.replaceState(null, "", location.pathname);
	if (name) connectorsOpen.add(name);
	connectorNotice = error ? { text: `${name ? `${name}: ` : ""}${error}` } : { text: `Signed in to ${name}.`, ok: true };
	settingsUi.open.click();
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
signInReturn();

/* ---------- Repos: the git state of the agent's folders, in the sidebar ---------- */

/** Tools whose end may have changed a repo. */
const GIT_TOOLS = new Set(["bash", "write", "edit"]);
const gitBar = document.getElementById("git");
const gitEmpty = document.getElementById("git-empty");
let gitTimer;
let gitLoading = false;
/** The online runners when the bar was last refreshed for them. */
let gitMachines = "";
/** Which repos' file lists are open, kept across refreshes. */
const gitOpen = new Set();

function refreshGitSoon() {
	clearTimeout(gitTimer);
	gitTimer = setTimeout(refreshGit, 800);
}

async function refreshGit() {
	if (gitLoading || document.visibilityState !== "visible") return;
	gitLoading = true;
	try {
		const headers = memoryToken ? { authorization: `Bearer ${memoryToken}` } : {};
		const response = await fetch("/git", { headers });
		if (response.ok) renderGit(await response.json());
		await refreshSideLists(headers);
	} catch {
		// Offline: the bar keeps its last state.
	} finally {
		gitLoading = false;
	}
}

function renderGit({ machine, repos }) {
	gitBar.hidden = !repos?.length;
	gitEmpty.hidden = !gitBar.hidden;
	if (gitBar.hidden) return gitBar.replaceChildren();
	gitBar.replaceChildren(
		Object.assign(document.createElement("h2"), { className: "sidebar-heading", textContent: "Repos" }),
		...repos.map((repo) => {
			const details = document.createElement("details");
			details.className = "git-repo";
			details.open = gitOpen.has(repo.path);
			details.addEventListener("toggle", () => (details.open ? gitOpen.add(repo.path) : gitOpen.delete(repo.path)));
			const summary = document.createElement("summary");
			summary.title = `${repo.path} on ${machine}`;
			const span = (className, text) => {
				const el = document.createElement("span");
				el.className = className;
				el.textContent = text;
				return el;
			};
			const sync = [repo.ahead ? `↑${repo.ahead}` : "", repo.behind ? `↓${repo.behind}` : ""].filter(Boolean).join(" ");
			const count = repo.changes.length + (repo.more ? "+" : "");
			// Name, a rule out to the state at the far edge (Amp's sidebar rows).
			const icon = document.createElement("span");
			icon.className = "git-icon";
			icon.innerHTML = `<svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 6a1.5 1.5 0 0 1 1.5-1.5h3.2l1.6 1.8h6.2A1.5 1.5 0 0 1 17 7.8v6.7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5Z" /></svg>`;
			summary.append(
				icon,
				span("git-name", repo.path.split("/").at(-1)),
				span("git-leader", ""),
				span("git-branch", repo.branch ?? "detached"),
				...(sync ? [span("git-sync", sync)] : []),
				span(repo.changes.length ? "git-dirty" : "git-clean", repo.changes.length ? `${count} changed` : "clean"),
			);
			details.append(summary);
			if (repo.changes.length) {
				const list = document.createElement("ul");
				list.className = "git-files";
				for (const change of repo.changes) {
					const li = document.createElement("li");
					const open = Object.assign(document.createElement("button"), { type: "button", className: "git-file" });
					open.title = `Show the diff of ${change.path}`;
					open.append(span("code", change.code), span("file", change.path));
					open.addEventListener("click", () => showDiff(repo.path, change.path));
					li.append(open);
					list.append(li);
				}
				if (repo.more) list.append(Object.assign(document.createElement("li"), { textContent: "… more not shown" }));
				details.append(list);
			}
			return details;
		}),
	);
}

/* ---------- Background and Apps: what the agent is doing now, and what it has made, in the sidebar ---------- */

const runsSection = $("background");
const appsSection = $("apps");
/** The background runs last listed, kept to tick their elapsed time. */
let runs = [];
/** Which runs' tasks are open, kept across refreshes. */
const runOpen = new Set();

async function refreshSideLists(headers) {
	const [helpers, apps] = await Promise.all(["/helpers", "/apps"].map((path) => fetch(path, { headers }).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined)));
	if (helpers) renderRuns(helpers.runs ?? []);
	if (apps) renderApps(apps.apps ?? []);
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

function renderApps(list) {
	appsSection.hidden = !list.length;
	if (!list.length) return appsSection.replaceChildren();
	appsSection.replaceChildren(
		sideHeading("Apps"),
		...list.map((app) => {
			const link = sideRow("a", "M4.5 4.5h4v4h-4zM11.5 4.5h4v4h-4zM4.5 11.5h4v4h-4zM11.5 11.5h4v4h-4z", app.name, app.publicUrl ? ["app-public", "public"] : undefined, ["app-version", `v${app.version}`]);
			link.href = app.url;
			link.target = "_blank";
			link.rel = "noopener";
			link.title = `${app.name} v${app.version}${app.publicUrl ? `, public at ${app.publicUrl}` : ", private"}`;
			return link;
		}),
	);
}

// The elapsed times move on while the sidebar is open.
setInterval(() => runs.length && renderRuns(runs), 30_000);

/* The diff view: one changed file's diff against HEAD, from the repos list. */
const diffDialog = document.getElementById("diff");

async function showDiff(repo, path) {
	const title = diffDialog.querySelector(".diff-title");
	const body = diffDialog.querySelector(".diff-body");
	title.textContent = `${repo.split("/").at(-1)}/${path}`;
	body.replaceChildren(Object.assign(document.createElement("p"), { textContent: "Loading…" }));
	diffDialog.showModal();
	try {
		const headers = memoryToken ? { authorization: `Bearer ${memoryToken}` } : {};
		const response = await fetch(`/git?${new URLSearchParams({ repo, path })}`, { headers });
		const result = await response.json();
		if (!response.ok) throw new Error(result.error ?? response.status);
		const lines = result.diff.split("\n").map((line) => {
			const kind = line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ") ? "meta" : line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
			return Object.assign(document.createElement("span"), { className: `diff-${kind}`, textContent: `${line}\n` });
		});
		const pre = document.createElement("pre");
		pre.className = "diff-text";
		pre.append(...lines);
		body.replaceChildren(result.diff ? pre : Object.assign(document.createElement("p"), { textContent: "No changes against HEAD." }));
		if (result.cut) body.append(Object.assign(document.createElement("p"), { textContent: "The diff is longer; this is its start." }));
	} catch (error) {
		body.replaceChildren(Object.assign(document.createElement("p"), { textContent: `Can't show this diff: ${error.message ?? error}` }));
	}
}

diffDialog.querySelector(".diff-close").addEventListener("click", () => diffDialog.close());
diffDialog.addEventListener("click", (event) => event.target === diffDialog && diffDialog.close());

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
	els.notify.hidden = false;
	const subscription = await pushRegistration.pushManager.getSubscription();
	// Tell the agent again on each start: it drops devices the push service reports gone, and this one may be back.
	if (subscription && Notification.permission === "granted") postJSON("/push/subscribe", { subscription: subscription.toJSON(), label: deviceLabel() }).catch(() => {});
	renderBell(Boolean(subscription));
}

function fromBase64Url(text) {
	const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (text.length % 4)) % 4));
	return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function deviceLabel() {
	const ua = navigator.userAgent;
	return /iPhone|iPad/.test(ua) ? "iPhone/iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : "Browser";
}

function renderBell(on) {
	const denied = Notification.permission === "denied";
	els.notify.dataset.state = on && !denied ? "online" : denied ? "offline" : "unknown";
	els.notify.title = denied ? "Notifications are blocked in this browser's settings" : on ? "Notifications on: tap to turn off" : "Get a notification when your agent has news";
	els.notifyLabel.textContent = on && !denied ? "Alerts on" : "Alerts";
}

function bellNotice(level, text) {
	state.notices.push({ level, text, at: Date.now() });
	render();
}

els.notify.addEventListener("click", async () => {
	// Safari shows the permission prompt only inside the tap itself, so ask before anything is awaited: asked after the
	// subscription lookup, it was refused without a prompt and the bell did nothing.
	const permission = Notification.permission === "default" ? Notification.requestPermission() : Promise.resolve(Notification.permission);
	els.notify.disabled = true;
	try {
		const current = await pushRegistration.pushManager.getSubscription();
		if (current) {
			await postJSON("/push/unsubscribe", { endpoint: current.endpoint }).catch(() => {});
			await current.unsubscribe();
			bellNotice("info", "Notifications off on this device.");
			return renderBell(false);
		}
		const answer = await permission;
		if (answer !== "granted") {
			bellNotice("error", answer === "denied" ? "Notifications are blocked for this site: allow them in the browser's settings, then tap the bell again." : "Notifications weren't allowed.");
			return renderBell(false);
		}
		const response = await fetch("/push", { headers: authHeaders() });
		if (!response.ok) throw new Error(`/push: ${response.status}`);
		const { publicKey } = await response.json();
		const subscription = await pushRegistration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64Url(publicKey) });
		await postJSON("/push/subscribe", { subscription: subscription.toJSON(), label: deviceLabel() });
		bellNotice("info", "Notifications on: you'll get one when your agent has news.");
		renderBell(true);
	} catch (error) {
		console.warn("notifications:", error);
		bellNotice("error", `Could not change notifications: ${error.message ?? error}`);
		renderBell(Boolean(await pushRegistration.pushManager.getSubscription().catch(() => null)));
	} finally {
		els.notify.disabled = false;
	}
});

/* ---------- Today tab: reminders, scheduled jobs, notes waiting for the Mac ---------- */

const today = {
	panel: $("today"),
	reminders: $("today-reminders"),
	remindersCount: $("today-reminders-count"),
	jobs: $("today-jobs"),
	spend: $("today-spend"),
	inbox: $("today-inbox"),
	inboxCount: $("today-inbox-count"),
};

async function api(path, init = {}) {
	const response = await fetch(path, { ...init, headers: { ...(init.body ? { "content-type": "application/json" } : {}), ...(memoryToken ? { authorization: `Bearer ${memoryToken}` } : {}) } });
	const body = await response.json().catch(() => ({}));
	if (!response.ok) throw new Error(body.error ?? `${path}: ${response.status}`);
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
	today.remindersCount.textContent = reminders ? `${pending.length} pending` : "unavailable";
	today.reminders.replaceChildren(
		...(pending.length ? pending.map((r) => row(r.text, localWhen(r.at, zone), [action("Cancel", () => api(`/reminders/${r.id}`, { method: "DELETE" }))])) : [empty("Nothing pending. Ask: remind me at 5 to…")]),
	);
	const list = jobs?.jobs ?? [];
	today.spend.textContent = jobs ? `$${jobs.spentTodayUsd.toFixed(2)} of $${jobs.dailyCapUsd.toFixed(2)} today` : "unavailable";
	today.jobs.replaceChildren(
		...(list.length
			? list.map((job) => {
					const paused = job.status === "paused";
					const toggle = action(paused ? "Resume" : "Pause", () => api(`/jobs/${job.id}/${paused ? "resume" : "pause"}`, { method: "POST" }));
					const run = action("Run", () => api(`/jobs/${job.id}/run`, { method: "POST" }));
					return row(job.title, job.summary.slice(job.summary.indexOf(":") + 1).trim(), paused ? [toggle] : [run, toggle]);
				})
			: [empty("No scheduled jobs. Ask for a morning brief or a page watch.")]),
	);
	const queued = inbox?.queued ?? [];
	today.inboxCount.textContent = inbox ? (queued.length ? `${queued.length} waiting for the Mac` : "all written") : "unavailable";
	today.inbox.replaceChildren(...(queued.length ? queued.map((c) => row(c.text, localWhen(c.at, zone))) : [empty("Notes you save with Note or Voice land in notes/inbox.md.")]));
}

start();
setupPush();
