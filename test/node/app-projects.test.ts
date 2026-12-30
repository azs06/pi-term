import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qk, queryClient } from "../../public/app/store/queries.ts";
import { addSessionFiles, askProject, clearSessionError, dropSessionFile, endEdit, endSaved, local, placePicked, startEdit, startSession } from "../../public/app/ui/projects/data.ts";
import { commit } from "../../public/app/store/conversation.ts";
import { gitQuery, type Projects, projectsQuery } from "../../public/app/store/projects.ts";
import { FOLDER_ICON, GITHUB_ICON, projectIcon } from "../../public/app/ui/common/Icon.tsx";
import { PROJECT_ICON_PATHS } from "../../public/app/ui/common/icons.ts";
import { updateProjectAppearance } from "../../public/app/ui/projects/ProjectIconPicker.tsx";
import { activeCountText, allActiveProjectSessions, highestRunState, liveProjectChats, liveProjectRows, liveProjectSessions, rowHash, sessionRun, sidebarSessionsFor, startedFrom } from "../../public/app/ui/projects/sessionState.ts";
import { changeStats, filesRepoHash } from "../../public/app/ui/projects/parts.tsx";
import { treeStatus } from "../../public/app/ui/projects/trees.tsx";
import { fileFacts, isBinaryBytes, projectFileType, textMode, viewerKind } from "../../public/app/ui/projects/viewing.ts";

/** fetch answering each call with the next of `answers` (an Error is thrown, as fetch's TypeError offline). */
function answering(...answers: (object | Error | [number, object])[]) {
	const fetch = vi.fn(async () => {
		const next = answers.shift();
		if (next instanceof Error) throw next;
		const [status, body] = Array.isArray(next) ? next : [200, next];
		return new Response(JSON.stringify(body), { status });
	});
	vi.stubGlobal("fetch", fetch);
	return fetch;
}

beforeEach(() => queryClient.clear());
afterEach(() => vi.unstubAllGlobals());

const listing = { projects: [{ id: "a", kind: "folder", name: "Taxes", path: "~/cloud/projects/taxes", open: true }], open: "a", github: false, folders: true, limits: { instructions: 4000 } };

it("lists the projects, with the server's flags and limits", async () => {
	answering(listing);
	const projects = await queryClient.fetchQuery(projectsQuery);
	expect(projects).toMatchObject({ available: true, open: "a", folders: true, github: false, limits: { instructions: 4000 } });
	expect(projects.list.map((p) => p.id)).toEqual(["a"]);
});

it("keeps the projects last listed while offline, and has none on a server without them", async () => {
	answering(listing, new TypeError("Failed to fetch"));
	await queryClient.fetchQuery(projectsQuery);
	const offline = await queryClient.fetchQuery({ ...projectsQuery, staleTime: 0 });
	expect(offline.available).toBe(true);
	expect(offline.list).toHaveLength(1);

	queryClient.clear();
	// An older deploy: the app's own page for /projects, which isn't a list.
	answering([404, {}]);
	const none = await queryClient.fetchQuery(projectsQuery);
	expect(none).toMatchObject({ available: false, list: [], open: null });
});

it("asks a server without projects again only after five minutes", async () => {
	vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
	try {
		const fetch = answering([404, {}], listing);
		await queryClient.fetchQuery(projectsQuery);
		await queryClient.fetchQuery({ ...projectsQuery, staleTime: 0 });
		expect(fetch).toHaveBeenCalledTimes(1);
		vi.setSystemTime(1_000_000 + 5 * 60_000 + 1);
		const later = await queryClient.fetchQuery({ ...projectsQuery, staleTime: 0 });
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(later.available).toBe(true);
	} finally {
		vi.useRealTimers();
	}
});

it("keeps the repos last seen when /git has no answer", async () => {
	answering({ machine: "mac", repos: [{ path: "~/code/app", changes: [{ code: "M", path: "a.ts" }] }] }, [503, {}]);
	await queryClient.fetchQuery(gitQuery);
	const again = await queryClient.fetchQuery({ ...gitQuery, staleTime: 0 });
	expect(again.machine).toBe("mac");
	expect(again.repos.map((r) => r.path)).toEqual(["~/code/app"]);
	expect(again.github).toEqual([]);
	expect(queryClient.getQueryData<Projects>(qk.projects)).toBeUndefined();
});

it("ends an instructions edit only when the Save came from it and nothing was typed on", () => {
	startEdit("a");
	const session = local.getState().editing.a ?? 0;
	local.setState({ drafts: { a: "sent" } });
	// Typed on while it saved: left as it is.
	local.setState({ drafts: { a: "sent, and more" } });
	expect(endSaved("a", session, "sent", "")).toBe(false);
	expect(local.getState().editing.a).toBe(session);
	local.setState({ drafts: { a: "sent" } });
	expect(endSaved("a", session, "sent", "")).toBe(true);
	expect(local.getState().editing).toEqual({});
	expect(local.getState().drafts).toEqual({});
	// Cancel then Edit while it saved: another editing, which the Save doesn't end.
	startEdit("a");
	const first = local.getState().editing.a ?? 0;
	endEdit("a");
	startEdit("a");
	expect(endSaved("a", first, "x", "x")).toBe(false);
	endEdit("a");
});

it("shows Markdown, CSV and TSV in the viewer by their names, since the server sends them as text/plain", () => {
	expect(viewerKind("text/plain; charset=utf-8")).toBe("text");
	expect(viewerKind("text/markdown")).toBe("text");
	expect(viewerKind("text/csv")).toBe("text");
	expect(viewerKind("text/html; charset=utf-8")).toBeUndefined();
	expect(viewerKind("application/zip")).toBeUndefined();
	expect(["notes.md", "README.MARKDOWN", "budget.csv", "data.tsv", "log.txt", "page.html"].map(textMode)).toEqual(["markdown", "markdown", "table", "table", "text", "text"]);
	expect(projectFileType("old-probe.json")).toBe("text/plain");
	expect(projectFileType("Dockerfile")).toBe("text/plain");
	expect(projectFileType("icon.svg")).toBe("text/plain");
	expect(projectFileType("photo.png")).toBe("image/png");
	expect(projectFileType("archive.zip")).toBeUndefined();
	expect(isBinaryBytes(new TextEncoder().encode('{"ok":true}'))).toBe(false);
	expect(isBinaryBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a]))).toBe(true);
});

it("reads a porcelain code as the tree's git status", () => {
	expect(["?", "D", " D", "R", "AM", "A", "M", "UU"].map(treeStatus)).toEqual(["untracked", "deleted", "deleted", "renamed", "added", "added", "modified", "modified"]);
	expect(
		changeStats([
			{ code: "?", path: "generated_images/a.png" },
			{ code: "?", path: "generated_images/b.png" },
			{ code: "M", path: "src/a.ts" },
			{ code: "A", path: "src/b.ts" },
			{ code: "D", path: "src/c.ts" },
		]),
	).toEqual([
		{ kind: "modified", letter: "M", count: 1 },
		{ kind: "added", letter: "A", count: 1 },
		{ kind: "deleted", letter: "D", count: 1 },
		{ kind: "untracked", letter: "U", count: 2 },
	]);
	expect(filesRepoHash("~/code/pi-term")).toBe("#files?repo=%7E%2Fcode%2Fpi-term");
});

it("says when an open file last changed and how big it is, only what its folder's listing gave", () => {
	const now = new Date(2026, 10, 12, 15, 0).getTime();
	expect(fileFacts({ size: 1200, modified: new Date(2026, 10, 12, 9, 5).getTime() }, now, "en-US")).toEqual({ modified: "9:05 AM", size: "1 KB" });
	expect(fileFacts({ size: 3 * 1024 * 1024 }, now, "en-US")).toEqual({ size: "3.0 MB" });
	expect(fileFacts({ modified: new Date(2026, 10, 10, 18, 30).getTime() }, now, "en-US")).toEqual({ modified: "Tue, Nov 10, 6:30 PM" });
	expect(fileFacts(undefined, now)).toEqual({});
});

describe("New session's model", () => {
	const project = { id: "g", kind: "github", name: "app", repo: "me/app" } as never;
	const choices = [
		{ value: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5", viaMac: false },
		{ value: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5", viaMac: false },
	];
	/** The POSTs to /projects/g/sessions, by body; the first `failures` of them fail as a lost answer would. */
	function server(failures = 0) {
		const posts: Record<string, unknown>[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (path: string, init: RequestInit = {}) => {
				if (init.method !== "POST") return new Response(JSON.stringify(path.endsWith("/sessions") ? { sessions: [] } : listing));
				posts.push(JSON.parse(String(init.body)));
				if (posts.length <= failures) throw new TypeError("Failed to fetch");
				return new Response(JSON.stringify({ session: { conversationId: 9 } }), { status: 201 });
			}),
		);
		return posts;
	}
	const pick = (model: string | undefined) => local.setState((s) => ({ sessionModels: model === undefined ? {} : { ...s.sessionModels, g: model } }));

	beforeEach(() => {
		vi.stubGlobal("location", { hash: "#p/g" });
		commit((s) => {
			s.choices = choices as never;
			s.summaries = [{ id: 1, kind: "main", title: "", updatedAt: 0, pinned: true, busy: false, model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } }] as never;
		}, { sync: true });
		pick(undefined);
	});

	it("leaves the model out until one is picked, then sends it, and keeps the pick after the start", async () => {
		const posts = server();
		expect(await startSession(project, "Fix it")).toBeUndefined();
		expect(posts[0]).toEqual({ task: "Fix it", requestId: expect.any(String) });
		expect(location.hash).toBe("#s/9");
		location.hash = "#p/g";
		pick("anthropic/claude-opus-5-5");
		await startSession(project, "");
		expect(posts[1]).toEqual({ task: "", requestId: expect.any(String), model: { provider: "anthropic", modelId: "claude-opus-5-5" } });
		expect(local.getState().sessionModels.g).toBe("anthropic/claude-opus-5-5");
	});

	it("sends no model for Main's own, and drops a pick no longer offered", async () => {
		const posts = server();
		pick("anthropic/claude-sonnet-5-5");
		await startSession(project, "a");
		expect(posts[0]).not.toHaveProperty("model");
		location.hash = "#p/g";
		pick("openai/gpt-gone");
		await startSession(project, "b");
		expect(posts[1]).not.toHaveProperty("model");
		expect(local.getState().sessionModels.g).toBeUndefined();
	});

	it("keys a retry on the model in effect: Main changing model is a new request, Main moving onto the pick is not", async () => {
		const main = (modelId: string) =>
			commit((s) => {
				s.summaries = [{ id: 1, kind: "main", title: "", updatedAt: 0, pinned: true, busy: false, model: { provider: "anthropic", modelId } }] as never;
			}, { sync: true });
		// No pick, and Main moves from Sonnet to Opus after the answer was lost: the session would run on another model.
		const posts = server(3);
		expect(await startSession(project, "Fix it")).toBe("Failed to fetch");
		main("claude-opus-5-5");
		expect(await startSession(project, "Fix it")).toBe("Failed to fetch");
		expect(posts[1]).not.toHaveProperty("model");
		expect(posts[1].requestId).not.toBe(posts[0].requestId);
		// Opus picked while Main is on Sonnet, then Main moves onto Opus: the model is no longer sent, but it is the same one.
		main("claude-sonnet-5-5");
		pick("anthropic/claude-opus-5-5");
		expect(await startSession(project, "Other")).toBe("Failed to fetch");
		expect(posts[2]).toHaveProperty("model");
		main("claude-opus-5-5");
		await startSession(project, "Other");
		expect(posts[3]).not.toHaveProperty("model");
		expect(posts[3].requestId).toBe(posts[2].requestId);
	});
});

describe("New session's place", () => {
	const project = { id: "g", kind: "github", name: "app", repo: "me/app" } as never;
	const MAC = { runnerId: "mac", hostname: "mac", online: true, models: [] };
	const posts: Record<string, unknown>[] = [];
	let answer: () => Response;
	const pick = (where: string) => local.setState({ sessionPlaces: { g: where } });

	beforeEach(() => {
		posts.length = 0;
		answer = () => new Response(JSON.stringify({ session: { conversationId: 9 }, conversation: { id: 8 } }), { status: 201 });
		vi.stubGlobal("location", { hash: "#p/g" });
		local.setState({ sessionDrafts: {}, sessionFiles: {}, sessionAttaching: {}, sessionErrors: {}, sessionModels: {}, sessionPlaces: {}, starting: {} });
		commit((s) => {
			s.runners = [MAC] as never;
			s.machine = { cloud: true } as never;
		}, { sync: true });
		vi.stubGlobal(
			"fetch",
			vi.fn(async (path: string, init: RequestInit = {}) => {
				if (init.method !== "POST") return new Response(JSON.stringify(path.endsWith("/sessions") ? { sessions: [] } : path.endsWith("/chats") ? { chats: [] } : listing));
				posts.push(JSON.parse(String(init.body)));
				return answer();
			}),
		);
	});
	afterEach(() => commit((s) => {
		s.runners = [];
		s.machine = null;
	}, { sync: true }));

	it("sends the place picked, and keeps it; a chat about the project takes it for the sessions it starts", async () => {
		pick("runner:mac");
		await startSession(project, "Fix it");
		expect(posts[0]).toMatchObject({ task: "Fix it", where: "runner:mac" });
		expect(local.getState().sessionPlaces.g).toBe("runner:mac");
		location.hash = "#p/g";
		await askProject(project, "Why?");
		expect(posts[1]).toMatchObject({ text: "Why?", where: "runner:mac" });
	});

	it("says a refusal under the box, keeps the text, and tries another place as a new request", async () => {
		answer = () => new Response(JSON.stringify({ error: "Mac is asleep." }), { status: 409 });
		local.setState({ sessionDrafts: { g: "Fix it" } });
		pick("runner:mac");
		expect(await startSession(project, "Fix it")).toBe("Mac is asleep.");
		expect(local.getState().sessionErrors.g).toBe("The session didn't start: Mac is asleep.");
		expect(local.getState().sessionDrafts.g).toBe("Fix it");
		await startSession(project, "Fix it");
		expect(posts[1].requestId).toBe(posts[0].requestId);
		pick("sandbox");
		await startSession(project, "Fix it");
		expect(posts[2]).toMatchObject({ where: "sandbox" });
		expect(posts[2].requestId).not.toBe(posts[0].requestId);
	});

	it("sends no place that is gone", () => {
		const runners = [MAC] as never;
		expect(placePicked("runner:old", runners, true)).toBe("");
		expect(placePicked("sandbox", runners, false)).toBe("");
		expect(placePicked("sandbox", runners, undefined)).toBe("sandbox");
		// Nothing listed yet: the server says what is wrong with it.
		expect(placePicked("runner:mac", [], undefined)).toBe("runner:mac");
	});
});

describe("Ask", () => {
	const project = { id: "g", kind: "github", name: "app", repo: "me/app" } as never;
	const posts: { path: string; body: Record<string, unknown> }[] = [];
	let failures = 0;
	beforeEach(() => {
		posts.length = 0;
		failures = 0;
		vi.stubGlobal("location", { hash: "#p/g" });
		local.setState({ sessionDrafts: {}, sessionFiles: {}, sessionAttaching: {}, sessionErrors: {}, sessionModels: {}, starting: {} });
		vi.stubGlobal(
			"fetch",
			vi.fn(async (path: string, init: RequestInit = {}) => {
				if (init.method !== "POST") return new Response(JSON.stringify(path.endsWith("/chats") ? { chats: [] } : path.endsWith("/sessions") ? { sessions: [] } : listing));
				posts.push({ path, body: JSON.parse(String(init.body)) });
				if (failures-- > 0) throw new TypeError("Failed to fetch");
				return new Response(JSON.stringify({ conversation: { id: 9 }, session: { conversationId: 10 } }), { status: 201 });
			}),
		);
	});

	it("starts a chat with the question and goes to it, the draft used up", async () => {
		local.setState({ sessionDrafts: { g: "Where is the port set?" } });
		expect(await askProject(project, "Where is the port set?")).toBeUndefined();
		expect(posts).toEqual([{ path: "/projects/g/chats", body: { text: "Where is the port set?", requestId: expect.any(String) } }]);
		expect(location.hash).toBe("#c/9");
		expect(local.getState().sessionDrafts.g).toBeUndefined();
	});

	it("retries as the same request, keeps the draft, and is never taken for the session the same words would start", async () => {
		failures = 2;
		local.setState({ sessionDrafts: { g: "Fix it" } });
		expect(await askProject(project, "Fix it")).toBe("Failed to fetch");
		expect(local.getState().sessionErrors.g).toBe("The chat didn't start: Failed to fetch");
		expect(local.getState().sessionDrafts.g).toBe("Fix it");
		await startSession(project, "Fix it");
		await askProject(project, "Fix it");
		expect(posts.map((post) => post.path)).toEqual(["/projects/g/chats", "/projects/g/sessions", "/projects/g/chats"]);
		expect(posts[2].body.requestId).toBe(posts[0].body.requestId);
		expect(posts[1].body.requestId).not.toBe(posts[0].body.requestId);
	});

	it("lists chats live beside sessions, each linking to its own kind of page", () => {
		const ctx = {
			summaries: [
				{ id: 50, kind: "thread", title: "Drafts", project: "g", updatedAt: 30, pinned: false, busy: true },
				{ id: 51, kind: "thread", title: "Not a project's", updatedAt: 40, pinned: false, busy: false },
			],
			approvals: [],
			focusId: 1,
			loadedFocus: 1,
			busy: false,
		} as never;
		const listed = { id: "g", kind: "github", sessions: [{ conversationId: 40, branch: "pi/a", title: "A", updatedAt: 20 }], chats: [{ conversationId: 52, title: "Older", updatedAt: 10 }] } as never;
		expect(liveProjectChats("g", [{ conversationId: 52, title: "Older", updatedAt: 10 }], ctx).map((row) => [row.title, row.run])).toEqual([["Drafts", "working"], ["Older", undefined]]);
		expect(liveProjectRows(listed, ctx).map(rowHash)).toEqual(["#c/50", "#s/40", "#c/52"]);
	});

	it("leaves out a chat that only started a session, unless it waits on the user, and says what the others started", () => {
		const ctx = { summaries: [{ id: 50, kind: "thread", title: "Fix it", project: "g", handed: 40, updatedAt: 30, pinned: false, busy: true }], approvals: [], focusId: 1, loadedFocus: 1, busy: false };
		const listed = [{ conversationId: 50, title: "Fix it", updatedAt: 30 }];
		expect(liveProjectChats("g", listed, ctx as never)).toEqual([]);
		expect(liveProjectChats("g", listed, { ...ctx, approvals: [{ id: "a", conversationId: "50" }] } as never).map((row) => row.run)).toEqual(["waiting"]);
		const session = (conversationId: number, title: string | undefined, updatedAt: number, fromChat?: number) => ({ conversationId, branch: "pi/a", title, updatedAt, fromChat });
		expect(startedFrom(50, [session(40, "Fix it", 1)])).toBeUndefined();
		expect(startedFrom(50, [session(40, "Fix it", 1, 50)])).toBe("Started: Fix it");
		expect(startedFrom(50, [session(40, "Fix it", 1, 50), session(41, "Test it", 2, 50), session(42, "Other", 3, 9)])).toBe("Started: Test it and 1 more");
	});
});

describe("New session's files", () => {
	const project = { id: "g", kind: "github", name: "app", repo: "me/app" } as never;
	const photo = { url: "data:image/jpeg;base64,QUJD", mimeType: "image/jpeg", data: "QUJD" };
	const line = (name: string, size: string, id: string) => `[Attached file "${name}" (${size}), id ${id}: save it to the machine with the attachment tool to use it]`;
	/** Uploads answered with ids u1, u2… (those named in `refuse` fail), and the POSTs to /projects/g/sessions by body. */
	function server({ refuse = [] as string[], failures = 0 } = {}) {
		const posts: Record<string, unknown>[] = [];
		let uploads = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (path: string, init: RequestInit = {}) => {
				if (path.startsWith("/files/upload")) {
					const name = new URL(path, "http://x").searchParams.get("name") ?? "";
					if (refuse.includes(name)) return new Response(JSON.stringify({ error: "file storage is not configured" }), { status: 404 });
					return new Response(JSON.stringify({ id: `u${++uploads}`, name, size: (init.body as File).size }));
				}
				if (init.method !== "POST") return new Response(JSON.stringify(path.endsWith("/sessions") ? { sessions: [] } : listing));
				posts.push(JSON.parse(String(init.body)));
				if (posts.length <= failures) throw new TypeError("Failed to fetch");
				return new Response(JSON.stringify({ session: { conversationId: 9 } }), { status: 201 });
			}),
		);
		return posts;
	}
	const file = (name: string, type: string, bytes = 3) => new File([new Uint8Array(bytes)], name, { type });
	const names = () => (local.getState().sessionFiles.g ?? []).map((item) => [item.name, Boolean(item.file), Boolean(item.photo)]);

	beforeEach(() => {
		vi.stubGlobal("location", { hash: "#p/g" });
		// A picture shrinks to the one small JPEG here.
		vi.stubGlobal("createImageBitmap", async () => ({ width: 10, height: 10 }));
		vi.stubGlobal("document", { createElement: () => ({ getContext: () => ({ drawImage() {} }), toDataURL: () => photo.url }) });
		local.setState({ sessionFiles: {}, sessionAttaching: {}, sessionErrors: {}, sessionModels: {}, starting: {} });
	});

	it("uploads every file, a picture too, and sends a picture's shrunk copy with the task; a start uses them up", async () => {
		const posts = server();
		await addSessionFiles("g", [file("spec.pdf", "application/pdf"), file("logo.png", "image/png")]);
		expect(names()).toEqual([["spec.pdf", true, false], ["logo.png", true, true]]);
		expect(local.getState().sessionAttaching.g).toBeUndefined();
		expect(await startSession(project, " Use the logo ")).toBeUndefined();
		expect(posts[0]).toEqual({ task: `Use the logo\n${line("spec.pdf", "1 KB", "u1")}\n${line("logo.png", "1 KB", "u2")}`, requestId: expect.any(String), images: [{ data: "QUJD", mimeType: "image/jpeg" }] });
		expect(local.getState().sessionFiles.g).toBeUndefined();
	});

	it("starts with files alone, and without the one taken off again", async () => {
		const posts = server();
		await addSessionFiles("g", [file("a.txt", "text/plain"), file("b.txt", "text/plain")]);
		dropSessionFile("g", local.getState().sessionFiles.g[0].key);
		await startSession(project, "");
		expect(posts[0]).toEqual({ task: line("b.txt", "1 KB", "u2"), requestId: expect.any(String) });
	});

	it("keeps a picture to be seen when it can't be stored, drops any other file that can't, and sends four photos at most", async () => {
		const posts = server({ refuse: ["shot.png", "notes.txt"] });
		await addSessionFiles("g", [file("shot.png", "image/png"), file("notes.txt", "text/plain")]);
		expect(names()).toEqual([["shot.png", false, true]]);
		await addSessionFiles("g", ["1", "2", "3", "4"].map((n) => file(`${n}.png`, "image/png")));
		// The fifth picture is a file only: one message carries four photos.
		expect(names().map(([, , seen]) => seen)).toEqual([true, true, true, true, false]);
		await startSession(project, "");
		expect((posts[0].images as unknown[]).length).toBe(4);
		expect(String(posts[0].task).split("\n")).toHaveLength(4);
	});

	it("refuses a task too long once its files are named, before anything is sent", async () => {
		const posts = server();
		await addSessionFiles("g", [file("notes.txt", "text/plain")]);
		expect(await startSession(project, "a".repeat(60_000))).toMatch(/characters over the 60,000 it may have with its file named/);
		expect(posts).toHaveLength(0);
		expect(names()).toEqual([["notes.txt", true, false]]);
	});

	it("counts the photos as they are when one is added: one removed while another was being shrunk leaves it its room", async () => {
		server();
		// Each photo takes most of what one message carries, so only one fits.
		const big = { url: "data:image/jpeg;base64,x", mimeType: "image/jpeg", data: "A".repeat(800_000) };
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		let shrinks = 0;
		vi.stubGlobal("createImageBitmap", async () => {
			if (++shrinks === 2) await held;
			return { width: 10, height: 10 };
		});
		vi.stubGlobal("document", { createElement: () => ({ getContext: () => ({ drawImage() {} }), toDataURL: () => `data:image/jpeg;base64,${big.data}` }) });
		await addSessionFiles("g", [file("a.png", "image/png")]);
		const second = addSessionFiles("g", [file("b.png", "image/png")]);
		await vi.waitFor(() => expect(shrinks).toBe(2));
		dropSessionFile("g", local.getState().sessionFiles.g[0].key);
		release();
		await second;
		expect(names()).toEqual([["b.png", true, true]]);
	});

	it("keeps why a start failed with the project, for whichever box is drawn, until the task changes or a start is tried again", async () => {
		const posts = server({ failures: 1 });
		expect(await startSession(project, "Fix it")).toBe("Failed to fetch");
		// In the store, not in the box that asked: that box may be gone (the screen crossed the narrow layout's width).
		expect(local.getState().sessionErrors.g).toBe("The session didn't start: Failed to fetch");
		clearSessionError("g");
		expect(local.getState().sessionErrors.g).toBeUndefined();
		// What is refused before anything is sent is said the same way; a start that works says nothing.
		local.setState({ sessionAttaching: { g: 1 } });
		await startSession(project, "Fix it");
		expect(local.getState().sessionErrors.g).toBe("The session didn't start: its files are still uploading.");
		local.setState({ sessionAttaching: {} });
		expect(await startSession(project, "Fix it")).toBeUndefined();
		expect(local.getState().sessionErrors.g).toBeUndefined();
		expect(posts).toHaveLength(2);
	});

	it("waits for files still going up, keeps them when the start fails, and retries the same files as the same request", async () => {
		const posts = server({ failures: 2 });
		local.setState({ sessionAttaching: { g: 1 } });
		expect(await startSession(project, "Fix it")).toBe("its files are still uploading.");
		expect(posts).toHaveLength(0);
		local.setState({ sessionAttaching: {} });
		await addSessionFiles("g", [file("logo.png", "image/png")]);
		expect(await startSession(project, "Fix it")).toBe("Failed to fetch");
		expect(names()).toEqual([["logo.png", true, true]]);
		expect(await startSession(project, "Fix it")).toBe("Failed to fetch");
		expect(posts[1].requestId).toBe(posts[0].requestId);
		// Another file is another task: a new request.
		await addSessionFiles("g", [file("b.png", "image/png")]);
		await startSession(project, "Fix it");
		expect(posts[2].requestId).not.toBe(posts[0].requestId);
	});
});

describe("project icon and colour customization", () => {
	it("resolves preset icon paths and falls back to folder / GitHub mark for default or emoji icons", () => {
		expect(projectIcon({ kind: "folder" })).toBe(FOLDER_ICON);
		expect(projectIcon({ kind: "github", repo: "me/app" })).toBe(GITHUB_ICON);
		expect(projectIcon({ kind: "folder", icon: "globe" })).toBe(PROJECT_ICON_PATHS.globe);
		expect(projectIcon({ kind: "github", repo: "me/app", icon: "rocket" })).toBe(PROJECT_ICON_PATHS.rocket);
		expect(projectIcon({ kind: "folder", icon: "🚀" })).toBe(FOLDER_ICON);
	});

	it("optimistically updates project icon and colour, persists via PUT, and rolls back on failure", async () => {
		const initial: Projects = {
			available: true,
			open: "a",
			github: false,
			folders: true,
			limits: {},
			list: [{ id: "a", kind: "folder", name: "Reddit integration", path: "~/cloud/projects/reddit", open: true }],
		};
		queryClient.setQueryData(qk.projects, initial);

		const okFetch = answering({ project: { ...initial.list[0], icon: "globe", color: "blue" } });
		const pending = updateProjectAppearance(initial.list[0], { icon: "globe", color: "blue" });
		expect(queryClient.getQueryData<Projects>(qk.projects)?.list[0]).toMatchObject({ icon: "globe", color: "blue" });
		await pending;
		expect(okFetch).toHaveBeenCalledWith(
			"/projects/a",
			expect.objectContaining({ method: "PUT", body: JSON.stringify({ icon: "globe", color: "blue" }) }),
		);
		expect(queryClient.getQueryData<Projects>(qk.projects)?.list[0]).toMatchObject({ icon: "globe", color: "blue" });

		answering([500, { error: "boom" }]);
		const current = queryClient.getQueryData<Projects>(qk.projects)!.list[0];
		await updateProjectAppearance(current, { icon: "star", color: "red" });
		expect(queryClient.getQueryData<Projects>(qk.projects)?.list[0]).toMatchObject({ icon: "globe", color: "blue" });
	});
});

describe("live coding session status", () => {
	const project = {
		id: "p1",
		kind: "github" as const,
		name: "pi-term",
		repo: "azs06/pi-term",
		path: "/",
		open: false,
		sessions: [
			{ conversationId: 10, branch: "pi/idle-1", title: "Idle one", updatedAt: 100 },
			{ conversationId: 11, branch: "pi/running", title: "Replace gemini", updatedAt: 90 },
			{ conversationId: 12, branch: "pi/idle-2", title: "Idle two", updatedAt: 80 },
			{ conversationId: 13, branch: "pi/idle-3", title: "Idle three", updatedAt: 70 },
		],
	};

	const baseCtx = {
		summaries: [
			{ id: 1, kind: "main" as const, title: "", updatedAt: 1, pinned: true, busy: false },
			{ id: 11, kind: "session" as const, title: "Replace gemini", updatedAt: 120, pinned: false, busy: true, session: { projectId: "p1", branch: "pi/running" } },
		],
		approvals: [] as { id: string; conversationId?: number; kind?: string }[],
		focusId: 1,
		loadedFocus: 1,
		busy: false,
	};

	it("marks a busy session as working, and waiting when an approval holds it", () => {
		expect(sessionRun(11, baseCtx)).toBe("working");
		expect(sessionRun(10, baseCtx)).toBeUndefined();
		const waitingCtx = { ...baseCtx, approvals: [{ id: "a1", conversationId: 11, kind: "shell" }] };
		expect(sessionRun(11, waitingCtx)).toBe("waiting");
	});

	it("uses live focus busy state when viewing the session itself", () => {
		const viewing = { ...baseCtx, summaries: [], focusId: 10, loadedFocus: 10, busy: true };
		expect(sessionRun(10, viewing)).toBe("working");
	});

	it("hides all sessions when folded even if one is active, and sorts active sessions first when unfolded", () => {
		const folded = sidebarSessionsFor(project, baseCtx, true, 3);
		expect(folded).toEqual([]);

		const unfolded = sidebarSessionsFor(project, baseCtx, false, 3);
		expect(unfolded.map((s) => [s.conversationId, s.run])).toEqual([
			[11, "working"],
			[10, undefined],
			[12, undefined],
		]);

		const idleCtx = { ...baseCtx, summaries: [] };
		expect(sidebarSessionsFor(project, idleCtx, true, 3)).toEqual([]);
	});

	it("surfaces newly-started sessions from summaries even before /projects refetches", () => {
		const freshCtx = {
			...baseCtx,
			summaries: [
				...baseCtx.summaries,
				{ id: 99, kind: "session" as const, title: "Brand new task", updatedAt: 200, pinned: false, busy: true, session: { projectId: "p1", branch: "pi/brand-new" } },
			],
		};
		const active = allActiveProjectSessions([project], freshCtx);
		expect(active.map((s) => s.conversationId)).toEqual([99, 11]);
		expect(highestRunState(liveProjectSessions("p1", project.sessions, freshCtx))).toBe("working");
		expect(activeCountText(active)).toBe("2 working");
	});

	it("orders waiting before working and formats mixed counts", () => {
		const mixedCtx = {
			...baseCtx,
			summaries: [
				{ id: 10, kind: "session" as const, title: "Idle one", updatedAt: 130, pinned: false, busy: true, session: { projectId: "p1", branch: "pi/idle-1" } },
				...baseCtx.summaries,
			],
			approvals: [{ id: "a1", conversationId: 11, kind: "shell" }],
		};
		const active = allActiveProjectSessions([project], mixedCtx);
		expect(active.map((s) => [s.conversationId, s.run])).toEqual([
			[11, "waiting"],
			[10, "working"],
		]);
		expect(highestRunState(active)).toBe("waiting");
		expect(activeCountText(active)).toBe("1 waiting · 1 working");
	});
});
