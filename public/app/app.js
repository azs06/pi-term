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
	attach: $("attach"),
	photoInput: $("photo-input"),
	tray: $("tray"),
	queue: $("queue"),
	stop: $("stop"),
	working: $("working"),
	workingLabel: $("working-label"),
	tokenDialog: $("token-dialog"),
	tokenForm: $("token-form"),
	tokenInput: $("token-input"),
	tokenError: $("token-error"),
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
	els.stop.hidden = !busy;
	els.input.placeholder = busy ? "Steer the current task, or queue a follow-up" : "Message your agent";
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

start();
