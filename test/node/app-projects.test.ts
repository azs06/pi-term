import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qk, queryClient } from "../../public/app/store/queries.ts";
import { endEdit, endSaved, local, startEdit, startSession } from "../../public/app/ui/projects/data.ts";
import { commit } from "../../public/app/store/conversation.ts";
import { gitQuery, type Projects, projectsQuery } from "../../public/app/store/projects.ts";
import { treeStatus } from "../../public/app/ui/projects/trees.tsx";
import { fileFacts, textMode, viewerKind } from "../../public/app/ui/projects/viewing.ts";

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
});

it("reads a porcelain code as the tree's git status", () => {
	expect(["?", "D", " D", "R", "AM", "A", "M", "UU"].map(treeStatus)).toEqual(["untracked", "deleted", "deleted", "renamed", "added", "added", "modified", "modified"]);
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

	it("retries with the same requestId only while the model is the same", async () => {
		const posts = server(2);
		pick("anthropic/claude-opus-5-5");
		expect(await startSession(project, "Fix it")).toBe("Failed to fetch");
		expect(await startSession(project, "Fix it")).toBe("Failed to fetch");
		expect(posts[1].requestId).toBe(posts[0].requestId);
		pick(undefined);
		await startSession(project, "Fix it");
		expect(posts[2].requestId).not.toBe(posts[0].requestId);
		expect(posts[2]).not.toHaveProperty("model");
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
