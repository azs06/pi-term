import { emptyState, reduce, toolSummary, transcript } from "./state.js";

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
	queue: $("queue"),
	note: $("note"),
	voice: $("voice"),
	stop: $("stop"),
	working: $("working"),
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

/* ---------- Files: a read-only browser of the agent's folders on the connected machine ---------- */

const files = { dialog: $("files"), open: $("files-open"), close: $("files-close"), crumbs: $("files-crumbs"), body: $("files-body") };
const MEDIA = /\.(png|jpe?g|gif|webp|avif|svg|mp4|m4v|webm|mov|mp3|m4a|aac|wav|ogg|flac)$/i;

async function browseApi(params) {
	const query = new URLSearchParams(params).toString();
	const response = await fetch(`/browse${query ? `?${query}` : ""}`, { headers: memoryToken ? { authorization: `Bearer ${memoryToken}` } : {} });
	const result = await response.json().catch(() => ({}));
	if (!response.ok) throw new Error(result.error ?? `${response.status}`);
	return result;
}

function crumbs(path) {
	const home = Object.assign(document.createElement("button"), { type: "button", className: "ghost", textContent: "Folders" });
	home.addEventListener("click", () => showFolder(""));
	const parts = [home];
	if (path) {
		const segments = path.split("/").filter(Boolean);
		segments.forEach((segment, i) => {
			const target = `/${segments.slice(0, i + 1).join("/")}`;
			const last = i === segments.length - 1;
			const el = Object.assign(document.createElement(last ? "span" : "button"), { textContent: segment });
			if (!last) {
				el.type = "button";
				el.className = "ghost";
				el.addEventListener("click", () => showFolder(target));
			}
			parts.push(Object.assign(document.createElement("span"), { textContent: "/", className: "files-sep" }), el);
		});
	}
	// "Folders" always stays; a deep path keeps its last few steps.
	files.crumbs.replaceChildren(home, ...parts.slice(1).slice(-6));
}

function filesMessage(text) {
	files.body.replaceChildren(Object.assign(document.createElement("p"), { className: "files-note", textContent: text }));
}

async function showFolder(path) {
	crumbs(path);
	filesMessage("Loading…");
	try {
		const result = await browseApi(path ? { path } : {});
		const list = document.createElement("ul");
		list.className = "files-list";
		const rows = result.roots
			? result.roots.map((root) => ({ name: root.path, path: root.path, kind: "directory", sub: `${root.access === "read-write" ? "read & write" : "read only"}${root.note ? ` · ${root.note}` : ""}` }))
			: result.entries.map((e) => ({ ...e, sub: e.kind === "directory" ? "" : `${Math.max(1, Math.round(e.size / 1024))} KB · ${new Date(e.mtimeMs).toLocaleDateString()}` }));
		for (const row of rows) {
			const li = document.createElement("li");
			const button = Object.assign(document.createElement("button"), { type: "button" });
			button.append(Object.assign(document.createElement("span"), { textContent: row.kind === "directory" ? `${row.name}/` : row.name }));
			if (row.sub) button.append(Object.assign(document.createElement("small"), { textContent: row.sub }));
			button.addEventListener("click", () => (row.kind === "directory" ? showFolder(row.path) : showFile(row.path)));
			li.append(button);
			list.append(li);
		}
		files.body.replaceChildren(...(rows.length ? [list] : []), ...(result.more ? [Object.assign(document.createElement("p"), { className: "files-note", textContent: "More entries not shown." })] : []));
		if (!rows.length) filesMessage(result.roots ? `The agent has no folders on ${result.machine}.` : "Empty folder.");
		else if (result.machine) files.body.prepend(Object.assign(document.createElement("p"), { className: "files-note", textContent: `On ${result.machine}` }));
	} catch (error) {
		filesMessage(`Can't open this: ${error.message ?? error}`);
	}
}

async function showFile(path) {
	crumbs(path);
	if (MEDIA.test(path)) {
		const link = Object.assign(document.createElement("a"), { href: `/file?path=${encodeURIComponent(path)}`, target: "_blank", rel: "noopener", textContent: "Open this file" });
		return files.body.replaceChildren(link);
	}
	filesMessage("Loading…");
	try {
		const { text } = await browseApi({ path, read: "1" });
		if (/\.(md|markdown)$/i.test(path)) {
			const doc = document.createElement("div");
			doc.className = "files-doc body";
			doc.innerHTML = markdown(text);
			files.body.replaceChildren(doc);
		} else {
			files.body.replaceChildren(Object.assign(document.createElement("pre"), { className: "files-text", textContent: text }));
		}
	} catch (error) {
		filesMessage(`Can't show this file: ${error.message ?? error}`);
	}
}

files.open.addEventListener("click", () => {
	files.dialog.showModal();
	void showFolder("");
});
files.close.addEventListener("click", () => files.dialog.close());
files.dialog.addEventListener("click", (event) => event.target === files.dialog && files.dialog.close());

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

function submit(steer) {
	const text = els.input.value.trim();
	if (!text) return;
	send({ type: "submit", text, steer, requestId: crypto.randomUUID() });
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
		els.voice.textContent = "Voice";
		els.voice.classList.remove("recording");
		void saveVoice(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }));
	});
	recorder.start();
	const timer = setInterval(() => {
		const elapsed = Date.now() - startedAt;
		els.voice.textContent = `Stop ${Math.floor(elapsed / 60_000)}:${String(Math.floor((elapsed % 60_000) / 1000)).padStart(2, "0")}`;
		if (elapsed >= MAX_VOICE_MS) recorder.stop();
	}, 250);
	recording = { recorder, timer };
	els.voice.classList.add("recording");
	els.voice.textContent = "Stop 0:00";
}

async function saveVoice(blob) {
	els.voice.disabled = true;
	els.voice.textContent = "Saving…";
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
		els.voice.textContent = "Voice";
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
	} else if (item.kind === "assistant") {
		li.innerHTML = `<div class="body">${markdown(item.text)}</div>`;
	} else if (item.kind === "thinking") {
		li.innerHTML = `<details><summary>Thinking</summary><div class="body"></div></details>`;
		li.querySelector(".body").textContent = item.text;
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

function renderTranscript() {
	const items = transcript(state);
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
			if (wasOpen !== undefined && item.kind !== "tool") el.querySelector("details") && (el.querySelector("details").open = wasOpen);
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
	els.empty.hidden = items.length > 0;
}

function renderStatus() {
	const mac = state.runners.find((r) => r.runnerId === "mac") ?? state.runners[0];
	const macState = !connected ? "unknown" : mac?.online ? "online" : "offline";
	els.mac.dataset.state = macState;
	els.macLabel.textContent = !connected ? "Connecting" : mac?.online ? "Mac online" : "Mac asleep";
	els.mac.title = mac?.online ? `Tools run on ${mac.hostname}` : "Tools are unavailable until your Mac wakes up";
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
	els.send.textContent = busy ? "Steer" : "Send";
	els.send.title = busy ? "Add this to the current task after its next step" : "";
	els.queue.hidden = !busy;
	els.note.hidden = busy;
	els.voice.hidden = busy || !voiceSupported;
	els.stop.hidden = !busy;
	els.input.placeholder = busy ? "Steer the current task, or queue a follow-up" : "Message your agent";
}

/* Outward actions the agent wants to take, waiting for the user's OK (src/approvals/). */
let approvalsSignature = "";

function renderApprovals() {
	const pending = state.approvals ?? [];
	const signature = pending.map((a) => a.id).join();
	if (signature === approvalsSignature) return;
	approvalsSignature = signature;
	els.approvals.hidden = pending.length === 0;
	els.approvals.replaceChildren(
		...pending.map((approval) => {
			const card = document.createElement("article");
			card.className = "approval";
			const title = Object.assign(document.createElement("p"), { className: "approval-what", textContent: `Approve? ${approval.what}` });
			const detail = Object.assign(document.createElement("pre"), { className: "approval-detail", textContent: approval.detail });
			const decide = (approve) => async () => {
				for (const button of card.querySelectorAll("button")) button.disabled = true;
				const headers = { "content-type": "application/json", ...(memoryToken ? { authorization: `Bearer ${memoryToken}` } : {}) };
				const response = await fetch(`/approvals/${encodeURIComponent(approval.id)}`, { method: "POST", headers, body: JSON.stringify({ approve }) }).catch(() => undefined);
				if (!response?.ok) for (const button of card.querySelectorAll("button")) button.disabled = false;
			};
			const deny = Object.assign(document.createElement("button"), { type: "button", className: "ghost", textContent: "Deny" });
			const approve = Object.assign(document.createElement("button"), { type: "button", className: "primary", textContent: "Approve" });
			deny.addEventListener("click", decide(false));
			approve.addEventListener("click", decide(true));
			const actions = document.createElement("div");
			actions.className = "approval-actions";
			actions.append(deny, approve);
			card.append(title, detail, actions);
			return card;
		}),
	);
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

function render() {
	renderTranscript();
	renderStatus();
	renderComposer();
	renderNotices();
	renderApprovals();
	if (stickToBottom) els.scroller.scrollTop = els.scroller.scrollHeight;
}

setInterval(renderNotices, 5000);

/* ---------- Git bar ---------- */

/** Tools whose end may have changed a repo. */
const GIT_TOOLS = new Set(["bash", "write", "edit"]);
const gitBar = document.getElementById("git");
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
	} catch {
		// Offline: the bar keeps its last state.
	} finally {
		gitLoading = false;
	}
}

function renderGit({ machine, repos }) {
	gitBar.hidden = !repos?.length;
	if (gitBar.hidden) return gitBar.replaceChildren();
	gitBar.replaceChildren(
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
			summary.append(
				span("git-name", repo.path.split("/").at(-1)),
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
					li.append(span("code", change.code), span("file", change.path));
					list.append(li);
				}
				if (repo.more) list.append(Object.assign(document.createElement("li"), { textContent: "… more not shown" }));
				details.append(list);
			}
			return details;
		}),
	);
}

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

els.notify.addEventListener("click", async () => {
	els.notify.disabled = true;
	try {
		const current = await pushRegistration.pushManager.getSubscription();
		if (current) {
			await postJSON("/push/unsubscribe", { endpoint: current.endpoint }).catch(() => {});
			await current.unsubscribe();
			return renderBell(false);
		}
		if ((await Notification.requestPermission()) !== "granted") return renderBell(false);
		const response = await fetch("/push", { headers: authHeaders() });
		const { publicKey } = await response.json();
		const subscription = await pushRegistration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64Url(publicKey) });
		await postJSON("/push/subscribe", { subscription: subscription.toJSON(), label: deviceLabel() });
		renderBell(true);
	} catch (error) {
		console.warn("notifications:", error);
		renderBell(Boolean(await pushRegistration.pushManager.getSubscription().catch(() => null)));
	} finally {
		els.notify.disabled = false;
	}
});

/* ---------- Today panel: reminders, scheduled jobs, notes waiting for the Mac ---------- */

const today = {
	dialog: $("today"),
	open: $("today-open"),
	close: $("today-close"),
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

today.open.addEventListener("click", () => {
	today.dialog.showModal();
	void refreshToday();
});
today.close.addEventListener("click", () => today.dialog.close());
today.dialog.addEventListener("click", (event) => event.target === today.dialog && today.dialog.close());
today.open.hidden = false;

start();
setupPush();
