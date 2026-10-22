import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { cloudTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import type { GitHubApp } from "../src/github/app.ts";
import type { CallFrame, RunnerHello } from "../src/runner/protocol.ts";
import { checkoutPath, prepareScript, readyText, Sessions, validBranch } from "../src/sessions/sessions.ts";
import { openRunnerSocket, waitForRunner, waitForRunnerGone } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });

/** Each start of the fake cloud machine: the credential it was given. */
let starts: { token: string; home: string }[];
/** The fake GitHub's answers, by API path (a path not here is a 404). */
let github: Record<string, unknown>;

const fakeGitHub = {
	api: async (path: string) => (path in github ? Response.json(github[path], { status: path.endsWith("/pulls") ? 201 : 200 }) : Response.json({ message: "Not Found" }, { status: 404 })),
} as unknown as GitHubApp;

beforeEach(() => {
	starts = [];
	github = {};
	cloudTiming.startMs = 5_000;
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

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

/** Wait for every run to end, and for what the threads' runs' ends started. */
const settle = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => {
		for (let i = 0; i < 3; i++) {
			await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			await instance.threads.settled();
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
	});

const MAC: RunnerHello = {
	type: "hello",
	runnerId: "mac",
	hostname: "test-mac",
	platform: "darwin",
	home: "/Users/test",
	version: "test",
	access: { folders: [{ path: "~/notes", access: "read" }, { path: "~/code", access: "read-write" }] },
	defaultCwd: "/Users/test/code",
};
const CLOUD: RunnerHello = { type: "hello", runnerId: "cloud", hostname: "cloud", platform: "linux", home: "/Users/test", version: "test", defaultCwd: "/Users/test/cloud" };

/**
 * A fake runner: a session's checkout script is answered with a `ready` line, the cloud machine's own housekeeping
 * (saving ~/cloud) fails, and every other call says which machine ran it.
 */
async function runner(stub: DurableObjectStub, hello: RunnerHello, token?: string) {
	const socket = await openRunnerSocket(stub, hello.runnerId, token);
	const prepared: CallFrame[] = [];
	const calls: CallFrame[] = [];
	socket.addEventListener("message", (event) => {
		if (event.data === "pong") return;
		const frame = JSON.parse(event.data as string);
		if (frame.type !== "call") return;
		const command = String(frame.args[0]);
		const answer = (value: Record<string, unknown>, output?: string) => {
			if (output !== undefined) socket.send(JSON.stringify({ type: "output", id: frame.id, text: output }));
			socket.send(JSON.stringify({ type: "result", id: frame.id, ...value }));
		};
		if (command.includes("git clone --quiet --filter=blob:none")) {
			prepared.push(frame);
			const branch = /branch='([^']+)'/.exec(command)?.[1];
			return answer({ ok: true, value: { exitCode: 0 } }, `ready ${branch} abc1234 - - 0\n`);
		}
		if (/\.pi-term-|\.tmp-repos|find \/tmp\//.test(JSON.stringify(frame.args))) return answer({ ok: false, error: { kind: "exec", code: "unknown", message: "not in this test" } });
		calls.push(frame);
		answer({ ok: true, value: { exitCode: 0 } }, `on ${hello.runnerId}\n`);
	});
	socket.send(JSON.stringify(hello));
	await waitForRunner(stub, hello.hostname);
	return { socket, prepared, calls };
}

type Message = { role: string; content: unknown; isError?: boolean };
const text = (message: Message | undefined) => JSON.stringify(message?.content ?? "");

/** One bash call, then an answer; what the model saw on its second request. */
function scriptBash(command = "git status") {
	const seen: { system?: string; result?: Message } = {};
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" }),
		(context) => {
			const messages = context.messages as unknown as Message[];
			seen.system = JSON.stringify(messages.filter((m) => m.role === "system"));
			seen.result = messages.findLast((m) => m.role === "toolResult");
			return fauxAssistantMessage("done");
		},
	]);
	return seen;
}

async function addRepo(stub: DurableObjectStub, repo = "me/app") {
	github[`/repos/${repo}`] = { full_name: repo, default_branch: "main" };
	const added = await call(stub, "/projects", "POST", { kind: "github", repo });
	expect(added.status).toBe(201);
	return added.body.project as { id: string };
}

describe("coding sessions", () => {
	it("starts one in a GitHub project on a branch of its own, lists it, and resumes it for the same branch", async () => {
		const stub = agent("sessions-start");
		const project = await addRepo(stub);
		faux.setResponses([fauxAssistantMessage("on it"), fauxAssistantMessage("still on it")]);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Fix the drawer swipe\nIt lags." });
		expect(started.status).toBe(201);
		// The repo's default branch, read for the session as opening the project did.
		expect(started.body.session).toMatchObject({ repo: "me/app", branch: "pi/fix-the-drawer-swipe", base: "main" });
		expect(started.body.conversation).toMatchObject({ kind: "session", title: "Fix the drawer swipe" });
		expect(started.body.resumed).toBe(false);
		await settle(stub);

		const listed = await call(stub, `/projects/${project.id}/sessions`);
		expect(listed.body.sessions.map((each: { branch: string }) => each.branch)).toEqual(["pi/fix-the-drawer-swipe"]);
		// Not a thread: the experimental thread list doesn't show it.
		expect((await call(stub, "/conversations")).body.conversations ?? []).toEqual([]);

		const again = await call(stub, `/projects/${project.id}/sessions`, "POST", { branch: "pi/fix-the-drawer-swipe", task: "Also the flick." });
		expect(again.body.resumed).toBe(true);
		expect(again.body.session.conversationId).toBe(started.body.session.conversationId);
		await settle(stub);

		// A second session with the same title gets a branch of its own.
		faux.setResponses([fauxAssistantMessage("ok")]);
		const other = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Fix the drawer swipe" });
		expect(other.body.session.branch).toBe("pi/fix-the-drawer-swipe-2");
		await settle(stub);
	});

	it("starts one session for a retried request, and one for two starts on the same branch at once", async () => {
		const stub = agent("sessions-once");
		const project = await addRepo(stub);
		faux.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
		const first = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Fix it", requestId: "req-1" });
		const retried = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Fix it", requestId: "req-1" });
		expect(retried.body.session.conversationId).toBe(first.body.session.conversationId);
		const [a, b] = await Promise.all([
			call(stub, `/projects/${project.id}/sessions`, "POST", { branch: "feature/x" }),
			call(stub, `/projects/${project.id}/sessions`, "POST", { branch: "feature/x" }),
		]);
		expect(a.body.session.conversationId).toBe(b.body.session.conversationId);
		await settle(stub);
		expect((await call(stub, `/projects/${project.id}/sessions`)).body.sessions).toHaveLength(2);
	});

	it("leaves an approval it stopped waiting for answerable in the app, as a thread does", async () => {
		const stub = agent("sessions-parks");
		const project = await addRepo(stub);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Park" });
		expect(await inside(stub, (instance) => instance.parks(started.body.session.conversationId))).toBe(true);
	});

	it("is for GitHub projects only, and refuses a branch name git wouldn't take", async () => {
		const stub = agent("sessions-refuse");
		const folder = await call(stub, "/projects", "POST", { kind: "folder", name: "Docs" });
		expect((await call(stub, `/projects/${folder.body.project.id}/sessions`, "POST", {})).status).toBe(400);
		const project = await addRepo(stub);
		const bad = await call(stub, `/projects/${project.id}/sessions`, "POST", { branch: "../etc" });
		expect(bad.status).toBe(400);
	});

	it("runs on the Mac in a checkout of its own, prepared there first, with its project in the prompt", async () => {
		const stub = agent("sessions-mac");
		const mac = await runner(stub, MAC);
		const project = await addRepo(stub);
		github["/repos/me/app/contents/CLAUDE.md"] = { content: btoa("Run npm test before pushing."), encoding: "base64" };
		const seen = scriptBash();
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Fix the drawer" });
		await settle(stub);

		const dir = `/Users/test/code/pi-term-sessions/me/app/${started.body.session.conversationId}-pi-fix-the-drawer`;
		expect(mac.prepared).toHaveLength(1);
		expect(mac.prepared[0].cwd).toBe("/Users/test/code");
		expect(String(mac.prepared[0].args[0])).toContain(`dir='${dir}'`);
		expect(mac.calls.map((each) => [each.args[0], each.cwd])).toEqual([["git status", dir]]);
		expect(text(seen.result)).toContain(`This session's checkout on the user's computer is ${dir}, on pi/fix-the-drawer at abc1234 (not pushed yet; no changed files).`);
		expect(text(seen.result)).toContain("Ran on the user's computer.");
		expect(seen.system).toContain("coding session in the user's project");
		expect(seen.system).toContain("the branch pi/fix-the-drawer (from main)");
		expect(seen.system).toContain("Run npm test before pushing."); // the repo's CLAUDE.md
		expect(starts).toEqual([]);
	});

	it("goes to the cloud machine while the Mac sleeps, keeps its own cloud task, and leaves the main chat on the Mac", async () => {
		const stub = agent("sessions-cloud");
		const mac = await runner(stub, MAC);
		mac.socket.close(1001, "lid closed");
		await waitForRunnerGone(stub, MAC.hostname);
		const project = await addRepo(stub);
		const seen = scriptBash();
		const started = call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Fix the drawer" });
		for (let i = 0; i < 500 && starts.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		const cloud = await runner(stub, CLOUD, starts[0].token);
		const id = (await started).body.session.conversationId as number;
		await settle(stub);

		const dir = `/Users/test/cloud/sessions/me/app/${id}-pi-fix-the-drawer`;
		expect(cloud.prepared.map((each) => each.cwd)).toEqual(["/Users/test/cloud"]);
		expect(cloud.calls.map((each) => each.cwd)).toEqual([dir]);
		expect(text(seen.result)).toContain("Ran on the cloud machine.");
		const keys = await inside(stub, (_instance, state) => ({ session: state.storage.kv.get(`cloud-task:${id}`), main: state.storage.kv.get("cloud-task") }));
		expect(keys.session).toBeDefined();
		expect(keys.main).toBeUndefined();
	});

	it("links the pull request it opens from its branch, and lists its state", async () => {
		const stub = agent("sessions-pr");
		await runner(stub, MAC);
		const project = await addRepo(stub);
		github["/repos/me/app/pulls"] = { number: 7, title: "Fix the drawer", html_url: "https://github.com/me/app/pull/7" };
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("github_pr", { repo: "me/app", head: "pi/fix-the-drawer", title: "Fix the drawer" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("opened"),
		]);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Fix the drawer" });
		await settle(stub);

		const listed = await call(stub, `/projects/${project.id}/sessions`);
		expect(listed.body.sessions[0]).toMatchObject({ conversationId: started.body.session.conversationId, pr: 7, prState: "open" });
		const byPr = await inside(stub, (instance) => instance.sessions.byPr("me/app", 7)?.conversationId);
		expect(byPr).toBe(started.body.session.conversationId);
	});

	it("is deleted like a thread: gone from its project's list, and its branch free again", async () => {
		const stub = agent("sessions-delete");
		const project = await addRepo(stub);
		faux.setResponses([fauxAssistantMessage("ok")]);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Try it" });
		expect((await call(stub, `/conversations/${started.body.session.conversationId}`, "DELETE")).status).toBe(200);
		expect((await call(stub, `/projects/${project.id}/sessions`)).body.sessions).toEqual([]);
		const again = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Try it" });
		expect(again.body.session.branch).toBe("pi/try-it");
	});
});

describe("session helpers", () => {
	it("accepts git's branch names and nothing that could leave the checkout folder", () => {
		for (const ok of ["pi/fix", "feature/a-b_c.1", "main"]) expect(validBranch(ok)).toBe(true);
		for (const bad of ["../x", "/abs", "a//b", "a/.hidden", "x.lock", "-flag", "a b", "a..b", "end/"]) expect(validBranch(bad)).toBe(false);
	});

	it("puts a checkout under ~/cloud on the cloud machine, and under the Mac's first read-write folder", () => {
		const record = { conversationId: 9, repo: "me/app", branch: "pi/x" };
		expect(checkoutPath(record, CLOUD, true)).toEqual({ dir: "/Users/test/cloud/sessions/me/app/9-pi-x", root: "/Users/test/cloud" });
		expect(checkoutPath(record, MAC, false)).toEqual({ dir: "/Users/test/code/pi-term-sessions/me/app/9-pi-x", root: "/Users/test/code" });
		// Branches that read the same as one folder name still get a folder each.
		expect(checkoutPath({ ...record, conversationId: 10, branch: "pi/a-b" }, CLOUD, true)?.dir).not.toBe(checkoutPath({ ...record, conversationId: 11, branch: "pi/a/b" }, CLOUD, true)?.dir);
		// Home granted whole holds ~/workspace, but the checkout goes beside it, not in it.
		expect(checkoutPath(record, { ...MAC, workspace: "/Users/test/workspace", defaultCwd: undefined, access: { folders: [{ path: "~", access: "read-write" }] } }, false)?.dir).toBe("/Users/test/pi-term-sessions/me/app/9-pi-x");
		expect(checkoutPath(record, { ...MAC, access: { folders: [{ path: "~/notes", access: "read" }] } }, false)).toBeUndefined();
		// Never the synced notes folder, even listed first; the folder the tools start in is preferred.
		const synced = { ...MAC, workspace: "/Users/test/workspace", defaultCwd: "/Users/test/src/app", access: { folders: [{ path: "~/workspace", access: "read-write" as const }, { path: "~/code", access: "read-write" as const }, { path: "~/src", access: "read-write" as const }] } };
		expect(checkoutPath(record, synced, false)?.root).toBe("/Users/test/src");
		expect(checkoutPath(record, { ...synced, defaultCwd: undefined }, false)?.root).toBe("/Users/test/code");
		expect(checkoutPath(record, { ...synced, access: { folders: [{ path: "~/workspace", access: "read-write" }] } }, false)).toBeUndefined();
	});

	it("keeps a local branch, else tracks the remote one, else branches from the base", () => {
		const script = prepareScript({ repo: "me/app", branch: "pi/x", base: "main" }, "/w/pi-x");
		expect(script.indexOf('refs/heads/$branch')).toBeLessThan(script.indexOf('refs/remotes/origin/$branch'));
		expect(script).toContain("git checkout --quiet -b \"$branch\" 'origin/main'");
		expect(prepareScript({ repo: "me/app", branch: "pi/x", base: "HEAD" }, "/w")).toContain("'origin/HEAD'");
		expect(readyText("ready pi/x abc 2 1 3\n")).toBe("on pi/x at abc (2 commits not pushed, 1 behind origin; 3 changed files)");
	});

	it("names a new session's branch after its title, numbered when taken", async () => {
		const stub = agent("sessions-branch-names");
		await inside(stub, (_instance, state) => {
			const sessions = new Sessions(state.storage);
			expect(sessions.newBranch("me/app", "Fix: the  Drawer!")).toBe("pi/fix-the-drawer");
			expect(sessions.newBranch("me/app", "Fix the drawer", (branch) => branch === "pi/fix-the-drawer")).toBe("pi/fix-the-drawer-2");
			expect(sessions.newBranch("me/app", "!!!")).toBe("pi/session");
		});
	});
});
