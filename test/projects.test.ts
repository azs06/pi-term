import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { cloudTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import type { GitHubApp } from "../src/github/app.ts";
import { sweepProjects } from "../src/projects/files.ts";
import { MAX_PROJECT_FILE_BYTES, Projects, projectLimits } from "../src/projects/projects.ts";
import type { CallFrame, RunnerHello } from "../src/runner/protocol.ts";
import { openRunnerSocket, waitForRunner, waitForRunnerGone } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });

let starts: { token: string; home: string }[];
/** The fake GitHub's answers, by API path (a path not here is a 404). */
let github: Record<string, unknown>;
let githubCalls: string[];

const fakeGitHub = {
	api: async (path: string) => {
		githubCalls.push(path);
		return path in github ? Response.json(github[path]) : Response.json({ message: "Not Found" }, { status: 404 });
	},
} as unknown as GitHubApp;

beforeEach(() => {
	starts = [];
	github = {};
	githubCalls = [];
	cloudTiming.startMs = 5_000;
	projectLimits.fileBytes = MAX_PROJECT_FILE_BYTES;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model: { provider: "faux", modelId: "tools" },
			memory: { settleMs: 0 },
			github: fakeGitHub,
			cloud: { start: async (options) => void starts.push(options), touch: async () => {} },
		};
	});
});

const run = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: unknown, state: DurableObjectState) => T) => Promise<Awaited<T>>;

type View = { id: string; kind: string; name: string; path: string; open: boolean; instructions: string; notes: string; files?: number; bytes?: number; context?: { files: string[] } | null; machine: { state: string } };

function api(stub: DurableObjectStub, path: string, init: RequestInit & { json?: unknown } = {}) {
	const { json, ...rest } = init;
	return stub.fetch(`https://agent${path}`, json === undefined ? rest : { ...rest, body: JSON.stringify(json) });
}

async function addFolder(stub: DurableObjectStub, name: string, open = false): Promise<View> {
	const response = await api(stub, "/projects", { method: "POST", json: { kind: "folder", name, open } });
	expect(response.status).toBe(201);
	return ((await response.json()) as { project: View }).project;
}

function upload(stub: DurableObjectStub, id: string, path: string, body: string) {
	return api(stub, `/projects/${id}/file?path=${encodeURIComponent(path)}`, { method: "PUT", body });
}

const md5 = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("MD5", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

async function keys(prefix: string): Promise<string[]> {
	return (await env.FILES!.list({ prefix })).objects.map((object) => object.key);
}

type Message = { role: string; content: unknown; isError?: boolean };

async function submit(stub: DurableObjectStub, text: string) {
	const response = await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text }) });
	const { submissionId } = (await response.json()) as { submissionId: number };
	return (await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json()) as { status: string };
}

describe("projects: storage and the app's API", () => {
	it("adds a folder project, with a folder of its own on the cloud machine", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-crud"));
		const first = await addFolder(stub, "Taxes 2026");
		expect(first).toMatchObject({ kind: "folder", name: "Taxes 2026", path: "~/cloud/projects/taxes-2026", open: false, instructions: "", notes: "", files: 0, bytes: 0, machine: { state: "absent" } });
		expect(first.id).toMatch(/^[A-Za-z0-9_-]{16}$/);
		const second = await addFolder(stub, "taxes 2026");
		expect(second.path).toBe("~/cloud/projects/taxes-2026-2");

		expect((await api(stub, `/projects/${first.id}`, { method: "PUT", json: { instructions: "x".repeat(4_001) } })).status).toBe(400);
		expect((await api(stub, `/projects/${first.id}`, { method: "PUT", json: { name: "" } })).status).toBe(400);
		const renamed = (await (await api(stub, `/projects/${first.id}`, { method: "PUT", json: { name: "Taxes", instructions: "Formal tone." } })).json()) as { project: View };
		expect(renamed.project).toMatchObject({ name: "Taxes", instructions: "Formal tone.", path: "~/cloud/projects/taxes-2026" }); // a rename keeps the folder

		const listed = (await (await api(stub, "/projects")).json()) as { projects: View[]; open: string | null; github: boolean; folders: boolean; limits: Record<string, number> };
		expect(listed.projects.map((p) => p.id)).toEqual([second.id, first.id]); // newest first
		expect(listed).toMatchObject({ open: null, github: true, folders: true, limits: { instructions: 4000, fileBytes: 99614720, folderBytes: 1073741824, folderFiles: 1000 } });
		expect((await api(stub, "/projects/nope")).status).toBe(404);
		expect((await api(stub, "/projects", { method: "POST", json: { kind: "nope" } })).status).toBe(400);
	});

	it("removes a project: closed if open, its files kept 30 days", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-remove"));
		const project = await addFolder(stub, "Scans", true);
		expect(((await (await api(stub, "/projects")).json()) as { open: string }).open).toBe(project.id);
		expect(await (await api(stub, `/projects/${project.id}`, { method: "DELETE" })).json()).toEqual({ removed: true });
		const listed = (await (await api(stub, "/projects")).json()) as { projects: View[]; open: string | null };
		expect(listed).toMatchObject({ projects: [], open: null });
		const tombstone = await run(stub, (_instance, state) => state.storage.kv.get<{ name: string }>(`project-removed:${project.id}`));
		expect(tombstone).toMatchObject({ name: "Scans", slug: "scans" });
		expect((await api(stub, `/projects/${project.id}`, { method: "DELETE" })).status).toBe(404);
		// A running machine may still have ~/cloud/projects/scans: a new folder of the same name doesn't inherit it.
		expect((await addFolder(stub, "Scans")).path).toBe("~/cloud/projects/scans-2");
	});

	it("adds a GitHub repo the App reaches, by GitHub's spelling, once", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-github"));
		const missing = await api(stub, "/projects", { method: "POST", json: { kind: "github", repo: "me/gone" } });
		expect(missing.status).toBe(404);
		expect(((await missing.json()) as { error: string }).error).toContain("https://github.com/settings/installations");

		github["/repos/Me/App"] = { full_name: "me/App", default_branch: "trunk" };
		const added = await api(stub, "/projects", { method: "POST", json: { kind: "github", repo: "Me/App" } });
		expect(added.status).toBe(201);
		expect(((await added.json()) as { project: View }).project).toMatchObject({ kind: "github", name: "App", repo: "me/App", path: "~/cloud/me/App", context: null });
		expect((await api(stub, "/projects", { method: "POST", json: { kind: "github", repo: "ME/app" } })).status).toBe(409);
		expect((await api(stub, "/projects", { method: "POST", json: { kind: "github", repo: "Projects/x" } })).status).toBe(409);
		expect((await api(stub, "/projects", { method: "POST", json: { kind: "github", repo: "not a repo" } })).status).toBe(400);
	});

	it("never opens a GitHub project in the chat; caches its CLAUDE.md, AGENTS.md and README when its first session starts", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-context"));
		const b64 = (text: string) => btoa(text).replace(/(.{20})/g, "$1\n");
		github["/repos/me/app"] = { full_name: "me/app", default_branch: "main" };
		github["/repos/me/app/contents/CLAUDE.md"] = { content: b64("Use tabs."), encoding: "base64" };
		github["/repos/me/app/readme"] = { content: b64("# App\nIt does things."), encoding: "base64" };
		// Its work goes into coding sessions (docs/coding-sessions.md §6): asking to open it opens nothing.
		const added = (await (await api(stub, "/projects", { method: "POST", json: { kind: "github", repo: "me/app", open: true } })).json()) as { project: View };
		expect(added.project.open).toBe(false);
		expect((await api(stub, `/projects/${added.project.id}/open`, { method: "POST" })).status).toBe(400);
		const started = await api(stub, `/projects/${added.project.id}/sessions`, { method: "POST", json: { title: "Try" } });
		expect(started.status).toBe(201);
		const listed = (await (await api(stub, "/projects")).json()) as { open: string | null; projects: (View & { sessions: { branch: string }[] })[] };
		expect(listed.open).toBeNull();
		expect(listed.projects[0]).toMatchObject({ id: added.project.id, open: false, context: { files: ["CLAUDE.md", "README"] }, sessions: [{ branch: "pi/try" }] });
		expect(githubCalls).toContain("/repos/me/app/contents/AGENTS.md");
		expect(starts).toEqual([]); // starting a session with no task never starts the cloud machine
	});

	it("counts a GitHub project left open from before sessions as closed", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-github-left-open"));
		github["/repos/me/app"] = { full_name: "me/app", default_branch: "main" };
		const added = (await (await api(stub, "/projects", { method: "POST", json: { kind: "github", repo: "me/app" } })).json()) as { project: View };
		await run(stub, (_instance, state) => state.storage.kv.put("project-open", added.project.id));
		const listed = (await (await api(stub, "/projects")).json()) as { open: string | null; projects: View[] };
		expect(listed.open).toBeNull();
		expect(listed.projects[0].open).toBe(false);
	});

	it("lists the repos the App reaches, newest push first, marking those already added", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-picker"));
		const repo = (n: number) => ({ full_name: `me/r${n}`, private: n % 2 === 0, description: null, pushed_at: `2026-01-01T00:00:${String(n % 60).padStart(2, "0")}Z`, default_branch: "main", archived: false });
		github["/installation/repositories?per_page=100&page=1"] = { repositories: Array.from({ length: 100 }, (_, i) => repo(i)) };
		github["/installation/repositories?per_page=100&page=2"] = { repositories: [100, 101, 102].map(repo) };
		github["/repos/me/r5"] = { full_name: "me/r5", default_branch: "main" };
		expect((await api(stub, "/projects", { method: "POST", json: { kind: "github", repo: "me/r5" } })).status).toBe(201);
		const body = (await (await api(stub, "/projects/github-repos")).json()) as { repos: { repo: string; pushedAt: string; added: boolean; private: boolean }[]; truncated: boolean };
		expect(body.repos).toHaveLength(103);
		expect(body.truncated).toBe(false);
		expect(body.repos.map((r) => r.pushedAt)).toEqual([...body.repos.map((r) => r.pushedAt)].sort().reverse());
		expect(body.repos.filter((r) => r.added).map((r) => r.repo)).toEqual(["me/r5"]);
		expect(githubCalls.filter((path) => path.startsWith("/installation/"))).toHaveLength(2);
	});
});

describe("projects: a folder's files", () => {
	it("stores, serves, replaces into the trash, deletes and restores files", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-files"));
		const { id } = await addFolder(stub, "Docs");
		const put = await upload(stub, id, "notes/plan.md", "first");
		expect(put.status).toBe(200);
		expect(((await put.json()) as { file: unknown }).file).toMatchObject({ path: "notes/plan.md", size: 5, by: "user", md5: await md5("first") });
		// R2's etag is the MD5 of an object written by a single put: the cloud machine compares with md5sum.
		expect((await env.FILES!.head(`projects/${id}/files/notes/plan.md`))?.etag).toBe(await md5("first"));

		const got = await api(stub, `/projects/${id}/file?path=notes/plan.md`);
		expect(await got.text()).toBe("first");
		expect(got.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''plan.md");
		expect(got.headers.get("x-content-type-options")).toBe("nosniff");
		expect(got.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		expect(got.headers.get("content-length")).toBe("5");

		await upload(stub, id, "notes/plan.md", "second");
		expect(await keys(`projects/${id}/trash/`)).toHaveLength(1);
		await upload(stub, id, "notes/plan.md", "second"); // the same content: no new trash copy
		expect(await keys(`projects/${id}/trash/`)).toHaveLength(1);

		expect(await (await api(stub, `/projects/${id}/file?path=notes/plan.md`, { method: "DELETE" })).json()).toEqual({ deleted: true });
		expect((await api(stub, `/projects/${id}/file?path=notes/plan.md`)).status).toBe(404);
		expect((await api(stub, `/projects/${id}/file?path=notes/plan.md`, { method: "DELETE" })).status).toBe(404);
		const trash = (await (await api(stub, `/projects/${id}/trash`)).json()) as { files: { key: string; path: string; reason: string }[] };
		expect(trash.files.map((f) => [f.path, f.reason])).toEqual([
			["notes/plan.md", "deleted"],
			["notes/plan.md", "replaced"],
		]);
		const restored = await api(stub, `/projects/${id}/trash/restore`, { method: "POST", json: { key: trash.files[1].key } });
		expect(((await restored.json()) as { file: { md5: string } }).file.md5).toBe(await md5("first"));
		expect(await (await api(stub, `/projects/${id}/file?path=notes/plan.md`)).text()).toBe("first");

		const files = (await (await api(stub, `/projects/${id}/files`)).json()) as { files: { path: string }[]; bytes: number };
		expect(files).toMatchObject({ files: [{ path: "notes/plan.md" }], bytes: 5 });
	});

	it("refuses bad paths, an upload without its length, and one over the limit", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-files-refused"));
		const { id } = await addFolder(stub, "Docs");
		for (const path of ["../x", ".env", "a//b", "/a"]) expect((await upload(stub, id, path, "x")).status, path).toBe(400);
		const stream = new ReadableStream({ start: (controller) => (controller.enqueue(new TextEncoder().encode("x")), controller.close()) });
		expect((await api(stub, `/projects/${id}/file?path=a.txt`, { method: "PUT", body: stream, duplex: "half" } as RequestInit)).status).toBe(411);
		projectLimits.fileBytes = 10;
		expect((await upload(stub, id, "a.txt", "x".repeat(11))).status).toBe(413);
		expect((await upload(stub, id, "a.txt", "x".repeat(10))).status).toBe(200);
		expect((await api(stub, `/projects/${id}/file?path=a.txt`, { method: "POST" })).status).toBe(405);
	});

	it("sweeps trash older than 30 days and removed projects' files, keeping fresh trash", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-sweep"));
		const { id } = await addFolder(stub, "Docs");
		const gone = await addFolder(stub, "Old");
		await upload(stub, gone.id, "a.txt", "a");
		await api(stub, `/projects/${gone.id}`, { method: "DELETE" });
		const now = Date.now() + 31 * 24 * 3_600_000;
		await env.FILES!.put(`projects/${id}/trash/${Date.now() - 1_000}/fresh.txt`, "fresh");
		await env.FILES!.put(`projects/${id}/trash/${now - 31 * 24 * 3_600_000 - 1}/old.txt`, "old");
		await env.FILES!.put(`projects/${id}/trash/${now - 1_000}/later.txt`, "later");
		await run(stub, (_instance, state) => state.storage.kv.put("project-token:x", { projectId: id, mode: "read", expires: 1 }));
		await run(stub, (_instance, state) => sweepProjects(env.FILES!, state.storage.kv, now));
		expect(await keys(`projects/${id}/trash/`)).toEqual([`projects/${id}/trash/${now - 1_000}/later.txt`]);
		expect(await keys(`projects/${gone.id}/`)).toEqual([]);
		expect(await run(stub, (_instance, state) => [state.storage.kv.get(`project-removed:${gone.id}`), state.storage.kv.get("project-token:x")])).toEqual([undefined, undefined]);
	});
});

describe("projects: the main chat", () => {
	/** Answers with the tool calls given, one per request, then "done"; returns the system prompt and tool results seen. */
	function script(calls: { name: string; args: Parameters<typeof fauxToolCall>[1] }[]) {
		const seen: { systems: string[]; results: Message[] } = { systems: [], results: [] };
		const look = (context: { messages: unknown[] }) => {
			const messages = context.messages as Message[];
			seen.systems.push(JSON.stringify(messages.filter((m) => m.role === "system")));
			const last = messages.findLast((m) => m.role === "toolResult");
			if (last && !seen.results.includes(last)) seen.results.push(last);
		};
		faux.setResponses([
			...calls.map((call) => (context: { messages: unknown[] }) => {
				look(context);
				return fauxAssistantMessage([fauxToolCall(call.name, call.args)], { stopReason: "toolUse" });
			}),
			(context: { messages: unknown[] }) => {
				look(context);
				return fauxAssistantMessage("done");
			},
		]);
		return seen;
	}
	const text = (message: Message | undefined) => JSON.stringify(message?.content ?? "");

	it("opens a project without starting the cloud machine, and the chat's prompt carries it until it is closed", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-section"));
		const project = await addFolder(stub, "Taxes");
		await api(stub, `/projects/${project.id}`, { method: "PUT", json: { instructions: "Formal tone, please." } });
		// The user corrects the agent's notes from the page: the agent reads them as its own.
		const edited = await api(stub, `/projects/${project.id}`, { method: "PUT", json: { notes: "  PR #126 merged.  " } });
		expect(((await edited.json()) as { project: View }).project.notes).toBe("PR #126 merged.");
		expect((await api(stub, `/projects/${project.id}`, { method: "PUT", json: { notes: 5 } })).status).toBe(400);
		expect((await api(stub, `/projects/${project.id}`, { method: "PUT", json: { notes: "x".repeat(8_001) } })).status).toBe(400);
		await api(stub, `/projects/${project.id}`, { method: "PUT", json: { notes: "" } });
		const opened = await api(stub, `/projects/${project.id}/open`, { method: "POST" });
		expect(((await opened.json()) as { open: string }).open).toBe(project.id);
		expect(await run(stub, (_instance, state) => state.storage.kv.get("project-open"))).toBe(project.id);
		expect(starts).toEqual([]);

		const seen = script([{ name: "project_notes", args: { notes: "Return due in April." } }]);
		expect((await submit(stub, "what's in here?")).status).toBe("done");
		expect(starts).toEqual([]); // a tool that runs in the Worker starts no machine
		expect(seen.systems[0]).toContain(`The user opened the project \\"Taxes\\" for this chat`);
		expect(seen.systems[0]).toContain("Formal tone, please.");
		expect(seen.systems[0]).toContain("~/cloud/projects/taxes");
		expect(seen.systems[0]).toContain("(none yet)");
		expect(text(seen.results[0])).toContain("Saved the notes on Taxes (20 characters).");
		expect(seen.systems[1]).toContain("Return due in April.");
		const view = ((await (await api(stub, "/projects")).json()) as { projects: View[] }).projects[0];
		expect(view.notes).toBe("Return due in April.");

		// Again: the same notes (the tool is safe to replay).
		script([{ name: "project_notes", args: { notes: "Return due in April." } }]);
		expect((await submit(stub, "note it again")).status).toBe("done");
		expect(((await (await api(stub, "/projects")).json()) as { projects: View[] }).projects[0].notes).toBe("Return due in April.");

		// Over the limit: refused, saying by how much, and never cut to fit.
		const over = script([{ name: "project_notes", args: { notes: "x".repeat(8_050) } }]);
		expect((await submit(stub, "note everything")).status).toBe("done");
		expect(text(over.results[0])).toContain("at most 8,000 characters; this is 8,050. Nothing was saved: the old notes stand. Cut at least 50 characters");
		expect(((await (await api(stub, "/projects")).json()) as { projects: View[] }).projects[0].notes).toBe("Return due in April.");

		expect(await (await api(stub, `/projects/${project.id}/close`, { method: "POST" })).json()).toEqual({ open: null });
		expect((await api(stub, `/projects/${project.id}/close`, { method: "POST" })).status).toBe(200); // closing twice is fine
		const after = script([]);
		expect((await submit(stub, "and now?")).status).toBe("done");
		// The section is gone: the last system entry removes it.
		const systems = JSON.parse(after.systems[0]) as unknown[];
		expect(JSON.stringify(systems.at(-1))).toContain('"project":null');
	});

	it("keeps the user's edit of the notes: the page's against the revision it read, the agent's against its prompt's", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-notes-edit"));
		const project = await addFolder(stub, "Taxes");
		type Notes = { notes: string; notesUpdatedBy: string | null; notesRevision: number };
		const put = (json: object) => api(stub, `/projects/${project.id}`, { method: "PUT", json });
		const first = ((await (await put({ notes: "PR #126 merged.", notesRevision: 0 })).json()) as { project: Notes }).project;
		expect(first).toMatchObject({ notes: "PR #126 merged.", notesUpdatedBy: "user", notesRevision: 1 });
		// A page opened before that edit: refused, with the notes as they are now.
		const stale = await put({ notes: "Something else.", notesRevision: 0 });
		expect(stale.status).toBe(409);
		expect(((await stale.json()) as { project: Notes }).project).toMatchObject({ notes: "PR #126 merged.", notesRevision: 1 });
		expect((await put({ notes: "x", notesRevision: "1" })).status).toBe(400);
		// The same text again is no change, whatever revision it was made against.
		expect((await put({ notes: "PR #126 merged.", notesRevision: 0 })).status).toBe(200);
		await api(stub, `/projects/${project.id}/open`, { method: "POST" });

		// The prompt says who wrote them last, and the user edits them again while the turn runs: the agent's rewrite
		// (made from what its prompt showed) is refused, with the notes as they are now; its next one goes through.
		let kv: ConstructorParameters<typeof Projects>[0] | undefined;
		await run(stub, (_instance, state) => {
			kv = state.storage.kv;
		});
		const systems: string[] = [];
		const results: Message[] = [];
		const call = (notes: string) => fauxAssistantMessage([fauxToolCall("project_notes", { notes })], { stopReason: "toolUse" });
		faux.setResponses([
			async (context: { messages: unknown[] }) => {
				systems.push(JSON.stringify((context.messages as Message[]).filter((m) => m.role === "system")));
				// As the page's Save does (a request to the agent can't be made from inside its own turn).
				expect(new Projects(kv!).setNotes(project.id, "PR #126 merged; #130 next.", "user", 1)).toMatchObject({ notesRevision: 2 });
				return call("Return due in April.");
			},
			(context: { messages: unknown[] }) => {
				results.push((context.messages as Message[]).findLast((m) => m.role === "toolResult")!);
				return call("PR #126 merged; #130 next. Return due in April.");
			},
			(context: { messages: unknown[] }) => {
				results.push((context.messages as Message[]).findLast((m) => m.role === "toolResult")!);
				return fauxAssistantMessage("done");
			},
		]);
		expect((await submit(stub, "where are we?")).status).toBe("done");
		expect(systems[0]).toContain(`The user edited these notes on ${new Date().toISOString().slice(0, 10)}: carry their corrections forward`);
		expect(systems[0]).toContain(`not a PR's state (\\"tracked in #126\\", not \\"#126 open\\")`);
		expect(text(results[0])).toContain("Not saved: the notes changed since this turn began (the user edited them)");
		expect(text(results[0])).toContain("PR #126 merged; #130 next.");
		expect(text(results[1])).toContain("Saved the notes on Taxes");
		const view = ((await (await api(stub, "/projects")).json()) as { projects: Notes[] }).projects[0];
		expect(view).toMatchObject({ notes: "PR #126 merged; #130 next. Return due in April.", notesUpdatedBy: "agent", notesRevision: 3 });
	});

	it("asks Main to update a project's notes, which it may then write by the project's id though it isn't open", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-notes-ask"));
		const project = await addFolder(stub, "Taxes");
		const other = await addFolder(stub, "Garden");
		type Notes = { notes: string; notesUpdatedBy: string | null; notesAskedAt: number | null };
		await api(stub, `/projects/${project.id}`, { method: "PUT", json: { notes: "Return due in March." } });
		expect((await api(stub, `/projects/${project.id}/notes`)).status).toBe(405);
		expect((await api(stub, `/projects/${project.id}/notes`, { method: "POST", json: { requestId: 5 } })).status).toBe(400);

		const asked: string[] = [];
		const results: Message[] = [];
		const call = (args: object) => fauxAssistantMessage([fauxToolCall("project_notes", args as Parameters<typeof fauxToolCall>[1])], { stopReason: "toolUse" });
		faux.setResponses([
			(context: { messages: unknown[] }) => {
				asked.push(text((context.messages as Message[]).findLast((m) => m.role === "user")));
				// A project nobody asked about is refused.
				return call({ project: other.id, notes: "Tomatoes." });
			},
			(context: { messages: unknown[] }) => {
				results.push((context.messages as Message[]).findLast((m) => m.role === "toolResult")!);
				return call({ project: project.id, notes: "Return due in April." });
			},
			(context: { messages: unknown[] }) => {
				results.push((context.messages as Message[]).findLast((m) => m.role === "toolResult")!);
				return fauxAssistantMessage("Updated the notes on Taxes.");
			},
		]);
		const response = await api(stub, `/projects/${project.id}/notes`, { method: "POST", json: { requestId: "ask-1" } });
		expect(response.status).toBe(202);
		expect(((await response.json()) as { project: Notes }).project.notesAskedAt).toEqual(expect.any(Number));
		const listed = async () => ((await (await api(stub, "/projects")).json()) as { projects: (Notes & { id: string })[] }).projects.find((p) => p.id === project.id)!;
		for (let i = 0; i < 100 && (await listed()).notesUpdatedBy !== "agent"; i++) await new Promise((resolve) => setTimeout(resolve, 50));

		expect(asked[0]).toContain("[pi-term, not the user: the user asked, from its project page, for the notes on their project Taxes to be brought up to date]");
		expect(asked[0]).toContain(`call project_notes with project \\"${project.id}\\"`);
		expect(asked[0]).toContain("last edited by the user");
		expect(asked[0]).toContain("Return due in March.");
		expect(text(results[0])).toContain("Garden isn't either");
		expect(text(results[1])).toContain("Saved the notes on Taxes");
		expect(await listed()).toMatchObject({ notes: "Return due in April.", notesUpdatedBy: "agent", notesAskedAt: null });
		expect(((await (await api(stub, "/projects")).json()) as { projects: (Notes & { id: string })[] }).projects.find((p) => p.id === other.id)!.notes).toBe("");
	});

	it("keeps the user's edit made while Main works on an ask, and makes one ask at a time", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-notes-ask-edit"));
		const project = await addFolder(stub, "Taxes");
		await api(stub, `/projects/${project.id}`, { method: "PUT", json: { notes: "Return due in March." } });
		let kv: ConstructorParameters<typeof Projects>[0] | undefined;
		await run(stub, (_instance, state) => {
			kv = state.storage.kv;
		});
		const inputs: string[] = [];
		const results: Message[] = [];
		const call = (notes: string) => fauxAssistantMessage([fauxToolCall("project_notes", { project: project.id, notes })], { stopReason: "toolUse" });
		// Main's first reply waits for the second ask, so that one comes while the first stands.
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		faux.setResponses([
			async (context: { messages: unknown[] }) => {
				await held;
				inputs.push(text((context.messages as Message[]).findLast((m) => m.role === "user")));
				// The user corrects them while Main works: its rewrite of what it was sent is refused.
				expect(new Projects(kv!).setNotes(project.id, "Return due in May.", "user", 1)).toMatchObject({ notesRevision: 2 });
				return call("Return due in April.");
			},
			(context: { messages: unknown[] }) => {
				results.push((context.messages as Message[]).findLast((m) => m.role === "toolResult")!);
				return call("Return due in May. Receipts in the folder.");
			},
			(context: { messages: unknown[] }) => {
				results.push((context.messages as Message[]).findLast((m) => m.role === "toolResult")!);
				return fauxAssistantMessage("Updated the notes on Taxes.");
			},
		]);
		expect((await api(stub, `/projects/${project.id}/notes`, { method: "POST", json: { requestId: "ask-1" } })).status).toBe(202);
		// A second ask while that one stands submits nothing new.
		expect((await api(stub, `/projects/${project.id}/notes`, { method: "POST", json: { requestId: "ask-2" } })).status).toBe(202);
		release();
		type Notes = { id: string; notes: string; notesUpdatedBy: string | null; notesAskedAt: number | null };
		const listed = async () => ((await (await api(stub, "/projects")).json()) as { projects: Notes[] }).projects.find((p) => p.id === project.id)!;
		for (let i = 0; i < 100 && (await listed()).notesUpdatedBy !== "agent"; i++) await new Promise((resolve) => setTimeout(resolve, 50));
		expect(text(results[0])).toContain("Not saved: the notes changed since this turn began (the user edited them)");
		expect(text(results[0])).toContain("Return due in May.");
		expect(await listed()).toMatchObject({ notes: "Return due in May. Receipts in the folder.", notesUpdatedBy: "agent", notesAskedAt: null });
		// The same request again, answered already: nothing new is asked, and the page doesn't say it was.
		const retried = await api(stub, `/projects/${project.id}/notes`, { method: "POST", json: { requestId: "ask-1" } });
		expect(((await retried.json()) as { project: Notes }).project.notesAskedAt).toBeNull();
		expect(inputs).toHaveLength(1);
		// Unasked now, Main can't name it.
		expect(await run(stub, (_instance, state) => new Projects(state.storage.kv).get(project.id)?.notesAsked)).toBeUndefined();
	});

	it("reads, views, writes and lists a folder's files with project_files, without a machine", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-tool"));
		const project = await addFolder(stub, "Scans", true);
		const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
		await api(stub, `/projects/${project.id}/file?path=p1.png`, { method: "PUT", body: png });
		const seen = script([
			{ name: "project_files", args: { action: "write", path: "notes/summary.md", content: "Two pages." } },
			{ name: "project_files", args: { action: "write", path: "notes/summary.md", content: "Two pages." } },
			{ name: "project_files", args: { action: "read", path: "notes/summary.md" } },
			{ name: "project_files", args: { action: "read", path: "p1.png" } },
			{ name: "project_files", args: { action: "view", path: "p1.png" } },
			{ name: "project_files", args: { action: "list" } },
			{ name: "project_files", args: { action: "sync" } },
			{ name: "project_files", args: { action: "write", path: "../x", content: "no" } },
		]);
		expect((await submit(stub, "summarize the scans")).status).toBe("done");
		const [wrote, again, read, notText, view, list, sync, bad] = seen.results;
		expect(text(wrote)).toContain("Wrote notes/summary.md (10 B).");
		expect(text(again)).toContain("unchanged");
		expect(text(read)).toContain("Two pages.");
		expect(notText.isError).toBe(true);
		expect(text(notText)).toContain("p1.png is not text");
		expect(text(view)).toContain('"type":"image"');
		expect(text(view)).toContain('"mimeType":"image/png"');
		expect(text(list)).toContain("- notes/summary.md (10 B, agent ");
		expect(text(list)).toContain("- p1.png (");
		expect(text(sync)).toContain("Nothing to sync: the cloud machine isn't running");
		expect(bad.isError).toBe(true);
		const file = await env.FILES!.head(`projects/${project.id}/files/notes/summary.md`);
		expect(file?.customMetadata?.by).toBe("agent");
		expect(starts).toEqual([]);
	});

	it("refuses stay_on_cloud stay=false while a project is open", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-stay"));
		await addFolder(stub, "Taxes", true);
		const seen = script([{ name: "stay_on_cloud", args: { stay: false } }]);
		expect((await submit(stub, "back to the Mac")).status).toBe("done");
		expect(seen.results[0].isError).toBe(true);
		expect(text(seen.results[0])).toContain('The project \\"Taxes\\" is open');
	});
});

const MAC: RunnerHello = { type: "hello", runnerId: "mac", hostname: "test-mac", platform: "darwin", home: "/Users/test", version: "test", defaultCwd: "/Users/test/notes" };
const CLOUD: RunnerHello = {
	type: "hello",
	runnerId: "cloud",
	hostname: "cloud",
	platform: "linux",
	home: "/Users/test",
	version: "test",
	access: { folders: [{ path: "~/cloud", access: "read-write" }] },
	defaultCwd: "/Users/test/cloud",
};

/**
 * A fake cloud runner (as test/cloud.test.ts's) whose project scripts `answer` decides: what they print. Other calls
 * are the agent's (answered at once) or the machine's housekeeping (~/cloud's saves: failed, as not in this test).
 */
async function cloudRunner(stub: DurableObjectStub, token: string, answer: (script: string, cwd: string) => Promise<string>) {
	const socket = await openRunnerSocket(stub, "cloud", token);
	const all: { kind: string; frame: CallFrame }[] = [];
	socket.addEventListener("message", async (event) => {
		const frame = JSON.parse(event.data as string) as CallFrame;
		if (frame.type !== "call") return;
		const command = String(frame.args[0]);
		const reply = (exitCode: number, output = "") => {
			if (output) socket.send(JSON.stringify({ type: "output", id: frame.id, text: output }));
			socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: { exitCode } }));
		};
		// Project scripts first: their names hold ".pi-term-" too.
		if (/^(cd 'projects\/|mkdir -p 'projects\/|\[ -d ')/.test(command)) {
			const kind = command.includes("find . -mindepth 1") ? "scan" : command.includes("curl -fsS -g -T") ? "upload" : command.startsWith("mkdir -p 'projects/") ? "download" : "clone";
			all.push({ kind, frame });
			return reply(0, await answer(command, frame.cwd));
		}
		if (/\.pi-term-|\.tmp-repos|find \/tmp\//.test(JSON.stringify(frame.args))) {
			all.push({ kind: "housekeeping", frame });
			socket.send(JSON.stringify({ type: "result", id: frame.id, ok: false, error: { message: "not in this test" } }));
			return;
		}
		all.push({ kind: "agent", frame });
		reply(0, "on cloud\n");
	});
	socket.send(JSON.stringify(CLOUD));
	await waitForRunner(stub, CLOUD.hostname);
	return all;
}

describe("projects: a folder on the cloud machine", () => {
	it("puts the folder on the machine before the run's first command, and copies the run's changes back at its end", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-cloud"));
		const mac = await openRunnerSocket(stub, "mac");
		mac.send(JSON.stringify(MAC));
		await waitForRunner(stub, MAC.hostname);
		mac.close(1001, "lid closed");
		await waitForRunnerGone(stub, MAC.hostname);

		const project = await addFolder(stub, "Taxes", true);
		await upload(stub, project.id, "a.txt", "from the user");
		const userMd5 = await md5("from the user");
		const madeMd5 = await md5("made on the machine");
		let uploads: Response[] = [];
		let scans = 0;
		faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "python3 make.py" })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
		const submitted = submit(stub, "make the report");
		for (let i = 0; i < 500 && starts.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		const calls = await cloudRunner(stub, starts[0].token, async (script, cwd) => {
			expect(cwd).toBe("/Users/test/cloud");
			if (script.includes("find . -mindepth 1")) {
				// The first scan: no folder yet. At the run's end: the user's file as given, and one the run made.
				return scans++ === 0 ? "absent\n" : `${userMd5} 13 a.txt\n${madeMd5} 19 out/report.txt\ndone\n`;
			}
			if (script.includes("curl -fsS -g -T")) {
				// The machine sends each file to its one-time URL (here, the test does, through the DO).
				const urls = [...script.matchAll(/'(https:\/\/[^']+\/runner\/project\/[^']+)'/g)].map((match) => match[1]);
				uploads = await Promise.all(urls.map((url) => stub.fetch(url, { method: "PUT", body: "made on the machine" })));
				return urls.map((_, n) => `put ${n}\n`).join("");
			}
			if (script.startsWith("mkdir -p 'projects/")) {
				expect(script).toContain("/runner/project/");
				expect(script).toContain("path=a.txt");
				return "got 0\n";
			}
			return "";
		});
		expect((await submitted).status).toBe("done");
		// The run's end copies back in the background: wait for the write-back to finish (its token is dropped then).
		const tokens = () => run(stub, (_instance, state) => [...state.storage.kv.list({ prefix: "project-token:" })].length);
		for (let i = 0; i < 300 && (uploads.length === 0 || (await tokens()) > 0); i++) await new Promise((resolve) => setTimeout(resolve, 10));
		const order = calls.filter((call) => call.kind !== "housekeeping").map((call) => call.kind);
		expect(order).toEqual(["scan", "download", "agent", "scan", "upload"]);
		expect(uploads.map((response) => response.status)).toEqual([200]);
		const made = await env.FILES!.head(`projects/${project.id}/files/out/report.txt`);
		expect(made?.customMetadata?.by).toBe("machine");
		expect(made?.etag).toBe(madeMd5);
		expect(await tokens()).toBe(0); // the token went with its sync
		const view = ((await (await api(stub, "/projects")).json()) as { projects: View[] }).projects[0];
		expect(view).toMatchObject({ files: 2, machine: { state: "ready" } });
	});

	it("refuses a one-time URL that is unknown, or for a path the sync doesn't touch", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-tokens"));
		const project = await addFolder(stub, "Taxes");
		await upload(stub, project.id, "a.txt", "a");
		expect((await stub.fetch(`https://agent/runner/project/${"x".repeat(43)}?path=a.txt`)).status).toBe(404);
		expect((await stub.fetch("https://agent/runner/project/short?path=a.txt")).status).toBe(404);
		const token = "t".repeat(43);
		await run(stub, (_instance, state) => state.storage.kv.put(`project-token:${token}`, { projectId: project.id, mode: "read", paths: ["a.txt"], expires: Date.now() + 60_000 }));
		expect(await (await stub.fetch(`https://agent/runner/project/${token}?path=a.txt`)).text()).toBe("a");
		expect((await stub.fetch(`https://agent/runner/project/${token}?path=b.txt`)).status).toBe(403);
		expect((await stub.fetch(`https://agent/runner/project/${token}?path=a.txt`, { method: "PUT", body: "x" })).status).toBe(405); // a read token
	});

	it("refuses a write-back over a file the user changed since the sync was planned", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-expect"));
		const project = await addFolder(stub, "Taxes");
		await upload(stub, project.id, "a.txt", "planned");
		const token = "w".repeat(43);
		const expected = { "a.txt": await md5("planned"), "new.txt": null };
		await run(stub, (_instance, state) => state.storage.kv.put(`project-token:${token}`, { projectId: project.id, mode: "write", paths: ["a.txt", "new.txt"], expect: expected, expires: Date.now() + 60_000 }));
		await upload(stub, project.id, "a.txt", "the user's newer copy");
		await upload(stub, project.id, "new.txt", "the user's too");
		expect((await stub.fetch(`https://agent/runner/project/${token}?path=a.txt`, { method: "PUT", body: "machine" })).status).toBe(409);
		expect((await stub.fetch(`https://agent/runner/project/${token}?path=new.txt`, { method: "PUT", body: "machine" })).status).toBe(409);
		expect(await (await api(stub, `/projects/${project.id}/file?path=a.txt`)).text()).toBe("the user's newer copy");
		await api(stub, `/projects/${project.id}/file?path=new.txt`, { method: "DELETE" });
		await upload(stub, project.id, "a.txt", "planned");
		expect((await stub.fetch(`https://agent/runner/project/${token}?path=a.txt`, { method: "PUT", body: "machine" })).status).toBe(200);
		expect((await stub.fetch(`https://agent/runner/project/${token}?path=new.txt`, { method: "PUT", body: "machine" })).status).toBe(200);
	});

	it("lists all live open pull requests from GitHub and enriches tracked CI/review state", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("projects-prs"));
		github["/repos/azs06/pi-term"] = { full_name: "azs06/pi-term", default_branch: "main" };
		github["/repos/azs06/pi-term/pulls?state=open&sort=updated&direction=desc&per_page=100"] = [
			{ number: 262, title: "Pages polish", html_url: "https://github.com/azs06/pi-term/pull/262", head: { ref: "pi/page-polish" }, updated_at: "2026-11-21T16:24:58Z" },
			{ number: 205, title: "Google connectors", html_url: "https://github.com/azs06/pi-term/pull/205", head: { ref: "pi/google" }, updated_at: "2026-11-04T17:37:38Z" },
			{ number: 242, title: "Bump deps", html_url: "https://github.com/azs06/pi-term/pull/242", head: { ref: "dependabot/deps" }, updated_at: "2026-11-18T11:16:57Z" },
		];
		const created = await api(stub, "/projects", { method: "POST", json: { kind: "github", repo: "azs06/pi-term" } });
		expect(created.status).toBe(201);
		const project = ((await created.json()) as { project: View }).project;
		// Seed tracked PRs in KV: one open matching live (#205 with passing CI), one merged (#258), and one stale open (#99).
		await run(stub, (_instance, state) => {
			state.storage.kv.put("github-pr:azs06/pi-term#205", { repo: "azs06/pi-term", number: 205, title: "Old title", url: "https://github.com/azs06/pi-term/pull/205", head: "pi/google", state: "open", failing: [], passed: true, review: "approved", openedAt: 1, updatedAt: 2 });
			state.storage.kv.put("github-pr:azs06/pi-term#258", { repo: "azs06/pi-term", number: 258, title: "Activity on Today", url: "https://github.com/azs06/pi-term/pull/258", head: "pi/activity", state: "merged", failing: [], passed: true, review: "none", openedAt: 3, updatedAt: 4 });
			state.storage.kv.put("github-pr:azs06/pi-term#99", { repo: "azs06/pi-term", number: 99, title: "Stale open", url: "https://github.com/azs06/pi-term/pull/99", head: "pi/stale", state: "open", failing: [], passed: false, review: "none", openedAt: 5, updatedAt: 6 });
		});

		const response = await api(stub, `/projects/${project.id}/prs`);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { openCount: number; more: boolean; live: boolean; prs: { number: number; state: string; passed: boolean; review: string; title: string }[] };
		expect(body.openCount).toBe(3);
		expect(body.more).toBe(false);
		expect(body.live).toBe(true);
		// Live open PRs keep tracked CI/review state (#205) and include non-agent PRs (#262, #242); recent merges (#258) stay; stale open (#99) is dropped.
		expect(body.prs.map((pr) => [pr.number, pr.state, pr.passed, pr.review])).toEqual([
			[262, "open", false, "none"],
			[205, "open", true, "approved"],
			[242, "open", false, "none"],
			[258, "merged", true, "none"],
		]);
		expect(body.prs.find((pr) => pr.number === 205)?.title).toBe("Google connectors");
	});
});
