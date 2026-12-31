import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { AgentDoc } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { cloudTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import type { GitHubApp } from "../src/github/app.ts";
import { type CallFrame, RESTARTING, type RunnerHello } from "../src/runner/protocol.ts";
import { codingSessionExtension } from "../src/sessions/extension.ts";
import { checkoutPath, prepareScript, readyText, Sessions, validBranch } from "../src/sessions/sessions.ts";
import { openRunnerSocket, waitForRunner, waitForRunnerGone } from "./helpers.ts";

/** "other": a second model, so a session started on a model picked is told from one on Main's ("tools"). */
const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }, { id: "other" }] });

let starts: { token: string; home: string }[];
/** Set to make the fake cloud machine's starts throw. */
let startError: string | undefined;
/** The fake GitHub's answers, by API path (a path not here is a 404). */
let github: Record<string, unknown>;

const fakeGitHub = {
	api: async (path: string) => (path in github ? Response.json(github[path], { status: path.endsWith("/pulls") ? 201 : 200 }) : Response.json({ message: "Not Found" }, { status: 404 })),
} as unknown as GitHubApp;

beforeEach(() => {
	starts = [];
	startError = undefined;
	github = {};
	cloudTiming.startMs = 5_000;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model: { provider: "faux", modelId: "tools" },
			github: fakeGitHub,
			cloud: {
				start: async (options) => {
					starts.push(options);
					if (startError !== undefined) throw new Error(startError);
				},
				touch: async () => {},
				usage: async (timeZone) => ({ month: "2026-12", timeZone, since: 0, partial: false, awake: false, awakeMs: 0, floorUsd: 0, atMostUsd: 0 }),
			},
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
	const machine = { socket, prepared, calls, refuses: undefined as string | undefined };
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
			if (machine.refuses !== undefined) return answer({ ok: false, error: { kind: "exec", code: "shell_unavailable", message: machine.refuses } });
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
	return machine;
}

type Message = { role: string; content: unknown; isError?: boolean };
const text = (message: Message | undefined) => JSON.stringify(message?.content ?? "");

async function until(check: () => Promise<boolean>, what: string) {
	for (let i = 0; i < 200; i++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`timed out waiting until ${what}`);
}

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
	it("is renamed by PATCH: the title its project's lists carry, tidied, and every device told", async () => {
		const stub = agent("sessions-rename");
		const project = await addRepo(stub);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Old name" });
		const id = started.body.session.conversationId as number;
		const response = await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } });
		const socket = response.webSocket!;
		socket.accept();
		const received: { type: string; conversationId?: number; title?: string; kind?: string }[] = [];
		socket.addEventListener("message", (event) => void received.push(JSON.parse(event.data as string)));
		const next = async (match: (frame: (typeof received)[number]) => boolean) => {
			for (let i = 0; i < 200; i++) {
				const found = received.find(match);
				if (found) return found;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			throw new Error("no such frame");
		};
		await next((frame) => frame.type === "snapshot");

		const renamed = await call(stub, `/conversations/${id}`, "PATCH", { title: "  Fix   the   toolbar " });
		expect(renamed.status).toBe(200);
		expect(renamed.body.title).toBe("Fix the toolbar");
		// Another device (this socket, showing Main) hears it, with the title as saved.
		expect(await next((frame) => frame.type === "renamed")).toEqual({ type: "renamed", conversationId: id, kind: "session", title: "Fix the toolbar" });
		socket.close();
		const listed = await call(stub, `/projects/${project.id}/sessions`);
		expect(listed.body.sessions.find((each: { conversationId: number }) => each.conversationId === id)?.title).toBe("Fix the toolbar");
		const projects = await call(stub, "/projects");
		const withIt = projects.body.projects.find((each: { id: string }) => each.id === project.id);
		expect(withIt.sessions.find((each: { conversationId: number }) => each.conversationId === id)?.title).toBe("Fix the toolbar");
	});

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

	it("takes the task's photos and attached files: the photos go to the session's model, and the title is from the typed words only", async () => {
		const stub = agent("sessions-files");
		const project = await addRepo(stub);
		const attached = '[Attached file "logo.svg" (2 KB), id AAAAAAAAAAAAAAAAAAAAAA: save it to the machine with the attachment tool to use it]';
		const images = [{ data: "aGVsbG8=", mimeType: "image/jpeg" }];
		const userOf = async (id: number) => (await entriesOf(stub, id)).find((entry) => entry.message?.role === "user")?.message as Message | undefined;
		faux.setResponses([fauxAssistantMessage("on it"), fauxAssistantMessage("on it"), fauxAssistantMessage("on it")]);

		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: `Use this logo in the header\n${attached}`, images, requestId: "files-1" });
		expect(started.status).toBe(201);
		expect(started.body.conversation.title).toBe("Use this logo in the header");
		await settle(stub);
		const first = await userOf(started.body.session.conversationId);
		expect(first?.content).toEqual([{ type: "text", text: `Use this logo in the header\n${attached}` }, { type: "image", ...images[0] }]);
		const retried = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: `Use this logo in the header\n${attached}`, images, requestId: "files-1" });
		expect(retried.body.session.conversationId).toBe(started.body.session.conversationId);
		await settle(stub);
		expect((await entriesOf(stub, started.body.session.conversationId)).filter((entry) => entry.message?.role === "user")).toHaveLength(1);

		const seen = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "", images });
		expect(seen.status).toBe(201);
		expect(seen.body.session.branch).toBe("pi/session");
		await settle(stub);
		expect((await userOf(seen.body.session.conversationId))?.content).toEqual([{ type: "text", text: "" }, { type: "image", ...images[0] }]);

		// Files alone: the line naming one is no title, nor a branch's name.
		const filed = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: attached });
		expect(filed.body.session.branch).toBe("pi/session-2");
		expect(filed.body.conversation.title).toBe("");
		await settle(stub);
		expect(plain(await userOf(filed.body.session.conversationId))).toBe(attached);

		for (const bad of [[{ data: "not base64!", mimeType: "image/png" }], [{ data: "aGk=", mimeType: "application/pdf" }], Array(5).fill(images[0]), "x"]) {
			const refused = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Fix it", images: bad });
			expect(refused.status).toBe(400);
		}
		expect((await call(stub, `/projects/${project.id}/sessions`)).body.sessions).toHaveLength(3);
	});

	it("makes a new session's photos ready before the session exists, and only once for a request sent again", async () => {
		const stub = agent("sessions-photos-ready");
		const project = await addRepo(stub);
		const images = [{ data: "aGVsbG8=", mimeType: "image/jpeg" }];
		const sessions = async () => (await call(stub, `/projects/${project.id}/sessions`)).body.sessions as { conversationId: number }[];
		// The describing (for a model that can't see photos), held until let go, and counted.
		await inside(stub, (instance) => {
			instance.described = 0;
			instance.letGo = undefined;
			instance.photoContent = (text: string) => {
				instance.described++;
				return new Promise((resolve) => {
					instance.letGo = () => resolve([{ type: "text", text: `${text}\n\n[Photo 1, described: a logo]` }]);
				});
			};
		});
		faux.setResponses([fauxAssistantMessage("on it")]);
		const body = { task: "Use this logo", images, requestId: "ready-1" };
		const first = call(stub, `/projects/${project.id}/sessions`, "POST", body);
		// The same request again while the first is still describing: it waits for that one.
		const second = call(stub, `/projects/${project.id}/sessions`, "POST", body);
		await until(async () => inside(stub, (instance) => instance.letGo !== undefined), "the photos are being described");
		// Nothing to send a message into yet: one couldn't get in before the task.
		expect(await sessions()).toEqual([]);
		await inside(stub, (instance) => instance.letGo());
		const [a, b] = await Promise.all([first, second]);
		expect(a.status).toBe(201);
		expect(b.body.session.conversationId).toBe(a.body.session.conversationId);
		await settle(stub);
		// Sent again once it is done (its answer was lost): the same session, and nothing described or sent again.
		const third = await call(stub, `/projects/${project.id}/sessions`, "POST", body);
		expect(third.body.session.conversationId).toBe(a.body.session.conversationId);
		expect(third.body.resumed).toBe(true);
		expect(await inside(stub, (instance) => instance.described)).toBe(1);
		expect(await sessions()).toHaveLength(1);
		const users = (await entriesOf(stub, a.body.session.conversationId)).filter((entry) => entry.message?.role === "user");
		expect(users.map((entry) => plain(entry.message as Message))).toEqual(["Use this logo\n\n[Photo 1, described: a logo]"]);
	});

	it("has the title model name the branch of a task whose own words name none, before the session exists", async () => {
		const stub = agent("sessions-branch-named");
		const project = await addRepo(stub);
		const attached = '[Attached file "hero.png" (2 KB), id AAAAAAAAAAAAAAAAAAAAAA: save it to the machine with the attachment tool to use it]';
		// The naming, as the title model would answer, and what it was asked about.
		await inside(stub, (instance) => {
			instance.asked = [];
			instance.sessionBranchWords = async (task: string) => {
				instance.asked.push(task);
				return "add-pricing-page";
			};
		});
		faux.setResponses([fauxAssistantMessage("on it"), fauxAssistantMessage("on it"), fauxAssistantMessage("on it")]);
		// Files alone: named by the model, and the chat stays untitled (its first answer names it).
		const filed = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: attached, requestId: "named-1" });
		expect(filed.body.session.branch).toBe("pi/add-pricing-page");
		expect(filed.body.conversation.title).toBe("");
		// Words in a script a branch can't be made of: named by the model, titled with the words.
		const bangla = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "মূল্য পাতা যোগ করুন" });
		expect(bangla.body.session.branch).toBe("pi/add-pricing-page-2");
		expect(bangla.body.conversation.title).toBe("মূল্য পাতা যোগ করুন");
		// A task whose first line names a branch isn't asked about, nor a request sent again, nor a start on a branch given.
		const plainTask = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Fix the footer links" });
		expect(plainTask.body.session.branch).toBe("pi/fix-the-footer-links");
		await call(stub, `/projects/${project.id}/sessions`, "POST", { task: attached, requestId: "named-1" });
		await call(stub, `/projects/${project.id}/sessions`, "POST", { task: attached, branch: "feature/y" });
		expect(await inside(stub, (instance) => instance.asked)).toEqual([attached, "মূল্য পাতা যোগ করুন"]);
		await settle(stub);
	});

	it("asks the title model for a branch's words, and takes only what a branch can be made of", async () => {
		const stub = agent("sessions-branch-words");
		await addRepo(stub);
		const attached = '[Attached file "hero mockup.png" (2 KB), id AAAAAAAAAAAAAAAAAAAAAA: save it to the machine with the attachment tool to use it]';
		const words = (task: string) => inside(stub, (instance) => instance.sessionBranchWords(task));
		// No title model the registry has (as in these tests otherwise): no name, and the fallback stands.
		expect(await words("মূল্য পাতা")).toBeUndefined();
		await inside(stub, (instance) => {
			instance.namingModel = { provider: "faux", modelId: "tools" };
		});
		faux.setResponses([fauxAssistantMessage("pi/Add Pricing-Page!\nBecause the task says so.")]);
		expect(await words(`মূল্য পাতা যোগ করুন\n${attached}`)).toBe("add-pricing-page");
		// Files alone: asked about by their names. Nothing at all: not asked.
		faux.setResponses([fauxAssistantMessage("use-hero-mockup")]);
		expect(await words(attached)).toBe("use-hero-mockup");
		expect(await words("")).toBeUndefined();
		faux.setResponses([fauxAssistantMessage("মূল্য")]);
		expect(await words("মূল্য পাতা")).toBeUndefined();
	});

	it("names a session started with nothing said from its first message, once, before the message goes in", async () => {
		const stub = agent("sessions-branch-first-message");
		const project = await addRepo(stub);
		const branchOf = async (id: number) => ((await call(stub, `/projects/${project.id}/sessions`)).body.sessions as { conversationId: number; branch: string }[]).find((each) => each.conversationId === id)?.branch;
		const empty = await call(stub, `/projects/${project.id}/sessions`, "POST", {});
		const id = empty.body.session.conversationId as number;
		expect(empty.body.session.branch).toBe("pi/session");
		// The app's own message into it (the client's submit calls this first): its first line names the branch.
		await inside(stub, (instance) => instance.clients.beforeInput(id, "Fix the footer links\nThey 404.", []));
		expect(await branchOf(id)).toBe("pi/fix-the-footer-links");
		await inside(stub, (instance) => instance.clients.beforeInput(id, "Now the header", []));
		expect(await branchOf(id)).toBe("pi/fix-the-footer-links");
		// Main's message into an empty one names it too; with words no branch is made of, the title model does.
		const second = await call(stub, `/projects/${project.id}/sessions`, "POST", {});
		expect(second.body.session.branch).toBe("pi/session");
		await inside(stub, (instance) => {
			instance.sessionBranchWords = async () => "add-pricing-page";
		});
		faux.setResponses([fauxAssistantMessage("on it")]);
		await inside(stub, (instance) => instance.sendToSession(instance.sessions.get(second.body.session.conversationId), "মূল্য পাতা যোগ করুন", "first-message"));
		expect(await branchOf(second.body.session.conversationId)).toBe("pi/add-pricing-page");
		await settle(stub);
		// One given a task (so a branch) at its start, or a title, is never renamed by a message.
		faux.setResponses([fauxAssistantMessage("ok")]);
		const tasked = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Tidy the readme" });
		await inside(stub, (instance) => instance.clients.beforeInput(tasked.body.session.conversationId, "Rename everything", []));
		expect(await branchOf(tasked.body.session.conversationId)).toBe("pi/tidy-the-readme");
		// Two first messages at once name it once.
		const third = await call(stub, `/projects/${project.id}/sessions`, "POST", {});
		const thirdId = third.body.session.conversationId as number;
		await inside(stub, (instance) => Promise.all([instance.clients.beforeInput(thirdId, "Speed up the build", []), instance.clients.beforeInput(thirdId, "Something else", [])]));
		expect(await branchOf(thirdId)).toBe("pi/speed-up-the-build");
		await settle(stub);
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

		// Started on the Mac, it is the Mac's: while that sleeps the next turn asks before it goes to the cloud machine,
		// and a no leaves it there (its tools fail), with nothing started.
		const id = started.body.session.conversationId as number;
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`machine-pref:${id}`))).toMatchObject({ kind: "pin", machine: "mac" });
		mac.socket.close(1001, "lid closed");
		await waitForRunnerGone(stub, MAC.hostname);
		const later = scriptBash();
		await call(stub, `/projects/${project.id}/sessions`, "POST", { branch: started.body.session.branch, task: "Now the tests" });
		let card: { id: string; what: string } | undefined;
		for (let i = 0; i < 500 && card === undefined; i++) {
			card = ((await call(stub, "/approvals")).body.pending as { id: string; what: string }[]).find((each) => each.id.startsWith("machine-fallback:"));
			if (card === undefined) await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(card).toMatchObject({ what: "Use the sandbox?" });
		await call(stub, `/approvals/${encodeURIComponent(card!.id)}`, "POST", { approve: false });
		await settle(stub);
		expect(starts).toEqual([]);
		expect(text(later.result)).toContain("stays there: PiTerm does not move it elsewhere by itself");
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
		const keys = await inside(stub, (_instance, state) => ({ session: state.storage.kv.get(`machine-pref:${id}`), main: state.storage.kv.get("machine-pref") }));
		// Started on the cloud machine, the session is pinned there: no day's clock sends it to the Mac.
		expect(keys.session).toMatchObject({ kind: "pin", machine: "cloud" });
		expect(keys.main).toBeUndefined();

		// The Mac is back, but the session's work stays on the cloud machine: its Changes are read there.
		const back = await runner(stub, MAC);
		const changes = await call(stub, `/git?session=${id}`);
		expect(changes.body).toMatchObject({ source: "cloud", machine: "cloud machine" });
		expect(back.calls.some((each) => String(each.args[0]).includes("--numstat"))).toBe(false);
		const listing = cloud.calls.find((each) => String(each.args[0]).includes("--numstat"));
		expect((listing?.args[1] as { cwd?: string } | undefined)?.cwd).toBe(dir);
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

describe("a coding session's model", () => {
	/** What a conversation's agent stores: its model and thinking level (none set, none stored). */
	const stored = (stub: DurableObjectStub, id: number) =>
		inside(stub, async (instance) => {
			const doc = (await instance.harness.snapshot(AgentDoc, id, BACKGROUND_CONTEXT)) as { model?: { provider: string; modelId: string }; thinkingLevel?: string } | undefined;
			return { model: doc?.model && { provider: doc.model.provider, modelId: doc.model.modelId }, thinkingLevel: doc?.thinkingLevel };
		});

	it("starts on Main's model, as Main's row in the app says, until one is picked; picked, on that one at its own thinking level", async () => {
		const stub = agent("sessions-model");
		const project = await addRepo(stub);
		// Main's row (the app's untouched picker shows it) names the model a session with none picked starts on.
		const plain = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Plain" });
		expect(plain.status).toBe(201);
		const row = await inside(stub, (instance) => instance.conversations.mainSummary());
		expect(row.model).toEqual({ provider: "faux", modelId: "tools" });
		expect((await stored(stub, plain.body.session.conversationId)).model).toEqual(row.model);

		// Main on a thinking level of its own: a session with none picked takes both.
		expect((await call(stub, "/configure", "POST", { thinkingLevel: "high" })).status).toBe(200);
		const followed = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Follows Main" });
		expect(await stored(stub, followed.body.session.conversationId)).toEqual({ model: { provider: "faux", modelId: "tools" }, thinkingLevel: "high" });
		expect(followed.body.conversation).toMatchObject({ model: { provider: "faux", modelId: "tools" }, thinkingLevel: "high" });

		// Picked: that model, with no thinking level of Main's carried over to it.
		const picked = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Picked", model: { provider: "faux", modelId: "other" } });
		expect(picked.status).toBe(201);
		expect(await stored(stub, picked.body.session.conversationId)).toEqual({ model: { provider: "faux", modelId: "other" }, thinkingLevel: undefined });
		expect(picked.body.conversation.model).toEqual({ provider: "faux", modelId: "other" });
		expect(await stored(stub, 1)).toEqual({ model: { provider: "faux", modelId: "tools" }, thinkingLevel: "high" });
	});

	it("refuses a model that isn't {provider, modelId} or isn't offered, starting nothing", async () => {
		const stub = agent("sessions-model-bad");
		const project = await addRepo(stub);
		for (const model of ["faux/other", { provider: "faux" }, { provider: "faux", modelId: 3 }, { provider: "", modelId: "other" }, null, ["faux", "other"]]) {
			const refused = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Bad", model });
			expect(refused.status).toBe(400);
			expect(refused.body.error).toBe("model must be {provider, modelId}, both text.");
		}
		const missing = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Bad", model: { provider: "faux", modelId: "missing" } });
		expect(missing.status).toBe(400);
		expect(missing.body.error).toContain("not available");
		expect((await call(stub, `/projects/${project.id}/sessions`)).body.sessions).toEqual([]);
	});

	it("changes to the model picked in the session's chat (WS configure), leaving Main's alone", async () => {
		const stub = agent("sessions-model-configure");
		const project = await addRepo(stub);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Switch" });
		const id = started.body.session.conversationId as number;
		expect((await stored(stub, id)).model).toEqual({ provider: "faux", modelId: "tools" });

		const response = await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } });
		const socket = response.webSocket!;
		socket.accept();
		const received: { type: string; conversationId?: number; message?: string }[] = [];
		socket.addEventListener("message", (event) => {
			received.push(JSON.parse(event.data as string));
		});
		const next = async (match: (frame: (typeof received)[number]) => boolean) => {
			for (let i = 0; i < 200; i++) {
				const found = received.find(match);
				if (found) return found;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			throw new Error("no such frame");
		};
		await next((frame) => frame.type === "snapshot");
		socket.send(JSON.stringify({ type: "configure", conversationId: id, model: { provider: "faux", modelId: "other" } }));
		await next((frame) => (frame.type === "ack" && frame.conversationId === id) || frame.type === "error");
		expect(received.find((frame) => frame.type === "error")).toBeUndefined();
		socket.close();

		expect((await stored(stub, id)).model).toEqual({ provider: "faux", modelId: "other" });
		expect((await stored(stub, 1)).model).toEqual({ provider: "faux", modelId: "tools" });
		expect((await call(stub, `/projects/${project.id}/sessions`)).body.sessions.map((each: { conversationId: number }) => each.conversationId)).toEqual([id]);
	});
});

describe("a coding session's machine, started with its message", () => {
	/** The model's first reply held until released: what happens meanwhile is not a tool call's doing. */
	function heldReply(...then: Parameters<typeof faux.setResponses>[0]) {
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		let asked = false;
		const [first, ...rest] = then;
		faux.setResponses([
			async (...args: unknown[]) => {
				asked = true;
				await held;
				return typeof first === "function" ? (first as (...given: unknown[]) => ReturnType<typeof fauxAssistantMessage>)(...args) : first!;
			},
			...rest,
		]);
		return { release, asked: () => until(async () => asked, "the model was asked") };
	}
	const bash = () => fauxAssistantMessage([fauxToolCall("bash", { command: "git status" })], { stopReason: "toolUse" });
	const startSession = async (stub: DurableObjectStub, project: { id: string }, body: unknown = { task: "Fix the drawer" }) =>
		(await call(stub, `/projects/${project.id}/sessions`, "POST", body)).body.session.conversationId as number;
	/** Long enough for an early start that was coming to have come. */
	const moment = () => new Promise((resolve) => setTimeout(resolve, 300));

	it("starts the machine and prepares the checkout before the first tool call, which joins them: one start, one checkout, both timed", async () => {
		const stub = agent("sessions-early");
		const project = await addRepo(stub);
		const reply = heldReply(bash(), fauxAssistantMessage("done"));
		const id = await startSession(stub, project);
		await until(async () => starts.length === 1, "the machine was started");
		// Nothing is pinned yet, so the Box is told the machine is wanted, and the chat says what it waits on.
		expect(await inside(stub, (instance) => instance.cloudBusy())).toBe(true);
		expect(await inside(stub, (instance) => instance.chatMachine(id).stage)).toBe("machine");
		const cloud = await runner(stub, CLOUD, starts[0].token);
		await until(async () => cloud.prepared.length === 1, "the checkout was prepared");
		await until(async () => !(await inside(stub, (instance) => instance.cloudBusy())), "the early start ended");
		expect(cloud.calls).toHaveLength(0);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`machine-pref:${id}`))).toBeUndefined();

		await reply.asked();
		reply.release();
		await settle(stub);
		expect(starts).toHaveLength(1);
		expect(cloud.prepared).toHaveLength(1);
		expect(cloud.calls.map((each) => each.cwd)).toEqual([`/Users/test/cloud/sessions/me/app/${id}-pi-fix-the-drawer`]);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`machine-pref:${id}`))).toMatchObject({ kind: "pin", machine: "cloud" });
		expect(await inside(stub, (instance) => instance.chatMachine(id).stage)).toBeUndefined();

		const { timings } = (await call(stub, "/cloud-usage")).body;
		expect(timings.map((each: { kind: string }) => each.kind)).toEqual(["checkout", "start"]);
		expect(timings[0]).toMatchObject({ ok: true, chat: id });
		expect(timings[1]).toMatchObject({ ok: true, early: true });
		expect(timings[1].stages.map((each: { name: string }) => each.name).slice(0, 3)).toEqual(["container", "connect", "workspace"]);
	});

	it("a start that fails is the run's one start: marked, timed as failed, and not made again by the tool call", async () => {
		const stub = agent("sessions-early-fails");
		const project = await addRepo(stub);
		startError = "no container to give";
		const reply = heldReply(bash(), fauxAssistantMessage("done"));
		await startSession(stub, project);
		await until(() => inside(stub, (_instance, state) => state.storage.kv.get("cloud-unavailable") !== undefined), "the machine was marked");
		reply.release();
		await settle(stub);
		expect(starts).toHaveLength(1);
		expect((await call(stub, "/cloud-usage")).body.timings[0]).toMatchObject({ kind: "start", ok: false, early: true, error: "no container to give" });

		// The next message, another run's, tries it once more by itself.
		startError = undefined;
		const next = heldReply(fauxAssistantMessage("ok"));
		await startSession(stub, project, { task: "Another thing" });
		await next.asked();
		await moment();
		next.release();
		await settle(stub);
		expect(starts).toHaveLength(2);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get("cloud-unavailable"))).toMatchObject({ spent: true });
	});

	it("starts nothing for a session only opened, one whose Mac is awake, or one started from words that aren't the user's", async () => {
		const stub = agent("sessions-early-not");
		const project = await addRepo(stub);
		await startSession(stub, project, {});
		await moment();
		expect(starts).toHaveLength(0);

		// Main started it from what a scout read (`told`): its machine starts at its first tool call, as before.
		const told = heldReply(fauxAssistantMessage("ok"));
		await inside(stub, async (instance) => {
			await instance.startSession(instance.projects.get(project.id), { task: "Look into this" }, true, false);
		});
		await told.asked();
		await moment();
		told.release();
		await settle(stub);
		expect(starts).toHaveLength(0);

		await runner(stub, MAC);
		const awake = heldReply(fauxAssistantMessage("ok"));
		await startSession(stub, project, { task: "On the Mac" });
		await awake.asked();
		await moment();
		awake.release();
		await settle(stub);
		expect(starts).toHaveLength(0);
	});

	it("a chat moved to the Mac while the machine starts is not prepared on the cloud machine, and stays moved", async () => {
		const stub = agent("sessions-early-moved");
		const project = await addRepo(stub);
		const reply = heldReply(bash(), fauxAssistantMessage("done"));
		const id = await startSession(stub, project);
		await until(async () => starts.length === 1, "the machine was started");
		const mac = await runner(stub, MAC);
		expect((await call(stub, `/conversations/${id}/machine`, "POST", { machine: "mac", approved: true })).status).toBe(200);
		const cloud = await runner(stub, CLOUD, starts[0].token);
		await until(async () => !(await inside(stub, (instance) => instance.cloudBusy())), "the early start ended");
		reply.release();
		await settle(stub);
		expect(cloud.prepared).toHaveLength(0);
		expect(mac.prepared).toHaveLength(1);
		expect(mac.calls).toHaveLength(1);
	});
});

describe("session checkouts and branches", () => {
	it("says of a checkout that the runner refused for an update that it passes, and prepares it at the next call", async () => {
		const stub = agent("sessions-draining-checkout");
		const mac = await runner(stub, MAC);
		const project = await addRepo(stub);
		faux.setResponses([fauxAssistantMessage("ok")]);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { branch: "feature/x" });
		const checkout = () => inside(stub, (instance) => instance.sessionCheckout(started.body.session.conversationId, "mac"));
		mac.refuses = `Not run: this machine's runner is ${RESTARTING}. Try again in a minute.`;
		const { ok, reason } = await checkout();
		expect([ok, reason]).toEqual([false, `This session's checkout isn't ready yet. ${mac.refuses}`]);
		mac.refuses = undefined;
		expect((await checkout()).ok).toBe(true);
		expect(mac.prepared).toHaveLength(1);
	});

	it("prepares a checkout once for tool calls side by side, and counts a session's branch as the agent's", async () => {
		const stub = agent("sessions-once-checkout");
		const mac = await runner(stub, MAC);
		const project = await addRepo(stub);
		faux.setResponses([fauxAssistantMessage("ok")]);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { branch: "feature/x" });
		const id = started.body.session.conversationId;
		const dirs = await inside(stub, (instance) => Promise.all([instance.sessionCheckout(id, "mac"), instance.sessionCheckout(id, "mac")]));
		expect(dirs[0]).toBe(dirs[1]);
		expect(mac.prepared).toHaveLength(1);
		// A branch not named pi/, never pushed through pi-term: its GitHub news still gets past the webhook's filter.
		expect(await inside(stub, (instance) => instance.agentBranch("me/app", "feature/x"))).toBe(true);
		expect(await inside(stub, (instance) => instance.agentBranch("me/app", "someone-else"))).toBe(false);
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
		// ~/pi-term-sessions wherever it is open, though the tools start elsewhere or another folder has that name.
		for (const path of ["~", "~/pi-term-sessions"]) {
			const opened = { folders: [{ path: "~/old/pi-term-sessions", access: "read-write" as const }, { path: "~/code", access: "read-write" as const }, { path, access: "read-write" as const }] };
			expect(checkoutPath(record, { ...MAC, defaultCwd: "/Users/test/code", access: opened }, false)?.dir).toBe("/Users/test/pi-term-sessions/me/app/9-pi-x");
		}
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

	it("keeps how its PR ended, until it has another one or that one is reopened", async () => {
		const stub = agent("sessions-pr-state");
		await inside(stub, (_instance, state) => {
			// A table from before pr_state gets the column.
			state.storage.sql.exec("DROP TABLE IF EXISTS pt_sessions");
			state.storage.sql.exec("CREATE TABLE pt_sessions (conversation_id INTEGER PRIMARY KEY, project_id TEXT NOT NULL, repo TEXT NOT NULL, branch TEXT NOT NULL, base TEXT NOT NULL, pr INTEGER, created_at INTEGER NOT NULL)");
			const sessions = new Sessions(state.storage);
			sessions.add({ conversationId: 90, projectId: "p", repo: "Me/App", branch: "pi/x", base: "main", pr: 5 });
			sessions.setPrState("me/app", 5, "merged");
			expect(sessions.get(90)?.ended).toBe("merged");
			sessions.setPr(90, 5);
			expect(sessions.get(90)?.ended).toBe("merged");
			sessions.setPrState("me/app", 5, undefined);
			expect(sessions.get(90)?.ended).toBeUndefined();
			sessions.setPrState("me/app", 5, "closed");
			sessions.setPr(90, 6);
			expect(sessions.get(90)).toMatchObject({ pr: 6 });
			expect(sessions.get(90)?.ended).toBeUndefined();
		});
	});
});

/** Every conversation's next answer: a session's says it works, Main's come from `main` in order. */
function scriptMain(main: ReturnType<typeof fauxAssistantMessage>[]) {
	const seenBySession: string[] = [];
	const respond = (context: { messages: unknown[] }) => {
		const messages = context.messages as Message[];
		if (JSON.stringify(messages.filter((m) => m.role === "system")).includes("coding session in the user's project")) {
			seenBySession.push(text(messages.findLast((m) => m.role === "user")));
			return fauxAssistantMessage("working on it");
		}
		return main.shift() ?? fauxAssistantMessage("ok");
	};
	faux.setResponses(Array.from({ length: 8 }, () => respond));
	return seenBySession;
}

async function ask(stub: DurableObjectStub, text: string) {
	const submitted = await call(stub, "/submit", "POST", { text });
	await call(stub, `/wait?submission=${submitted.body.submissionId}`);
	await settle(stub);
}

const plain = (message: Message | undefined) => (Array.isArray(message?.content) ? (message.content as { text?: string }[]).map((part) => part.text ?? "").join("") : String(message?.content ?? ""));

const entriesOf = (stub: DurableObjectStub, id: number) =>
	inside(stub, async (instance) => {
		const conversation = await instance.harness.conversation(id, BACKGROUND_CONTEXT);
		// Oldest first, each with its message (a tool result's is its model's first).
		const items = (await conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT)).items as { kind: string; data?: unknown; model?: { role: string; content: unknown }[] }[];
		return items.reverse().map((entry) => ({ kind: entry.kind, data: entry.data, message: entry.model?.[0] }));
	});

describe("Main's coding_session", () => {
	it("sends a message into a session to continue it, and refuses one that isn't there", async () => {
		const stub = agent("sessions-main-continue");
		const project = await addRepo(stub);
		faux.setResponses([fauxAssistantMessage("ok")]);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Drawer" });
		const id = started.body.session.conversationId;
		const seen = scriptMain([
			fauxAssistantMessage([fauxToolCall("coding_session", { action: "continue", session: id, message: "Also handle the flick." })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("coding_session", { action: "continue", session: 999, message: "Hi" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Passed it on."),
		]);
		await ask(stub, "tell the drawer session to also handle the flick");
		expect(seen.join("\n")).toContain("Also handle the flick.");
		const results = (await entriesOf(stub, 1)).filter((entry) => entry.message?.role === "toolResult").map((entry) => plain(entry.message as Message));
		expect(results[0]).toContain(`Session ${id} "Drawer"`);
		expect(results[1]).toContain("No live coding session 999");
	});

	it("starts a new session for a branch whose session's PR is merged", async () => {
		const stub = agent("sessions-main-merged");
		const project = await addRepo(stub);
		faux.setResponses([fauxAssistantMessage("ok")]);
		const old = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Drawer" });
		await inside(stub, (instance) => {
			instance.sessions.setPr(old.body.session.conversationId, 7);
			instance.prs.opened({ repo: "me/app", number: 7, title: "Drawer", url: "https://github.com/me/app/pull/7", head: "pi/drawer" });
			instance.prs.update({ repo: "me/app", branch: "pi/drawer", title: "", text: "", url: "", closed: true, merged: true, pr: { number: 7 } });
		});
		scriptMain([
			fauxAssistantMessage([fauxToolCall("coding_session", { action: "start", project: "app", task: "Polish the drawer more.", branch: "pi/drawer" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Started."),
		]);
		await ask(stub, "polish the drawer more");
		const branches = (await call(stub, `/projects/${project.id}/sessions`)).body.sessions.map((each: { branch: string }) => each.branch);
		expect(branches).toHaveLength(2);
		expect(branches).toContain("pi/drawer");
		expect(branches).toContain("pi/polish-the-drawer-more");
	});
});

describe("a coding session's changes (the Changes panel)", () => {
	it("reads them from the checkout on the Mac, against where the branch left its base", async () => {
		const stub = agent("sessions-changes-mac");
		const mac = await runner(stub, MAC);
		const project = await addRepo(stub);
		faux.setResponses([fauxAssistantMessage("on it")]);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Fix the drawer" });
		await settle(stub);
		const id = started.body.session.conversationId;
		const dir = `/Users/test/code/pi-term-sessions/me/app/${id}-pi-fix-the-drawer`;

		const changes = await call(stub, `/git?session=${id}`);
		expect(changes.status).toBe(200);
		expect(changes.body).toMatchObject({ branch: "pi/fix-the-drawer", base: "main", scope: "branch", source: "mac", machine: "test-mac", files: [], more: false });
		const listing = mac.calls.find((each) => String(each.args[0]).includes("--numstat"));
		expect((listing?.args[1] as { cwd?: string } | undefined)?.cwd).toBe(dir);
		expect(String(listing?.args[0])).toContain("git merge-base HEAD 'origin/main'");

		await call(stub, `/git?session=${id}&scope=uncommitted&path=${encodeURIComponent("src/a.ts")}`);
		const diffed = String(mac.calls.find((each) => String(each.args[0]).includes("ls-files --error-unmatch"))?.args[0]);
		expect(diffed).toContain("from=HEAD");
		expect(diffed).toContain("-- 'src/a.ts'");
		expect((await call(stub, `/git?session=${id}&path=${encodeURIComponent("../x")}`)).status).not.toBe(200);
		expect((await call(stub, "/git?session=999")).status).toBe(404);
	});

	it("falls back to the pushed branch on GitHub while neither machine is on", async () => {
		const stub = agent("sessions-changes-github");
		const project = await addRepo(stub);
		faux.setResponses([fauxAssistantMessage("on it")]);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Fix the drawer" });
		await settle(stub);
		const id = started.body.session.conversationId;

		const notPushed = await call(stub, `/git?session=${id}`);
		expect(notPushed.status).toBe(503);
		expect(notPushed.body.error).toContain("isn't on GitHub yet");

		github["/repos/me/app/compare/main...pi%2Ffix-the-drawer?per_page=300"] = {
			files: [
				{ filename: "src/drawer.ts", status: "modified", additions: 3, deletions: 1, patch: "@@ -1 +1,3 @@\n-a\n+b\n+c\n+d" },
				{ filename: "logo.png", status: "added", additions: 0, deletions: 0 },
			],
		};
		const changes = await call(stub, `/git?session=${id}`);
		expect(changes.body).toEqual({
			branch: "pi/fix-the-drawer",
			base: "main",
			scope: "branch",
			source: "github",
			files: [
				{ code: "M", path: "src/drawer.ts", added: 3, removed: 1 },
				{ code: "A", path: "logo.png", added: 0, removed: 0 },
			],
			more: false,
		});
		const diff = await call(stub, `/git?session=${id}&path=src%2Fdrawer.ts`);
		expect(diff.body.diff).toBe("diff --git a/src/drawer.ts b/src/drawer.ts\n--- a/src/drawer.ts\n+++ b/src/drawer.ts\n@@ -1 +1,3 @@\n-a\n+b\n+c\n+d\n");
		expect((await call(stub, `/git?session=${id}&path=logo.png`)).body.diff).toBe("");
		// What isn't committed is only on a machine.
		expect((await call(stub, `/git?session=${id}&scope=uncommitted`)).status).toBe(503);
	});
});

describe("Main's coding_session tool description", () => {
	// The prompt contract only: which work Main is told to route into a session (routing itself is tested below).
	it("tells Main a review of a pull request (from Codex, from Claude) goes into the session, a fork's PR excepted", () => {
		const deps = {} as Parameters<typeof codingSessionExtension>[0];
		const tool = codingSessionExtension(deps).tools?.find((each) => (each as { name: string }).name === "coding_session") as
			| { description?: string; parameters: { properties: Record<string, { description?: string }> } }
			| undefined;
		const description = tool?.description ?? "";
		expect(description).toContain("don't do the coding or the review here");
		expect(description).toContain("Codex");
		expect(description).toContain("Claude");
		expect(description).toContain("A review of a pull request goes into a session even though it changes nothing");
		expect(description).toContain("pull requests from a fork");
		expect(tool?.parameters.properties.pr.description).toContain("review");
	});
});

describe("Main's coding_session for a pull request", () => {
	it("links the session it starts for a PR to that PR, and refuses a PR from a fork", async () => {
		const stub = agent("sessions-main-pr");
		const project = await addRepo(stub);
		github["/repos/me/app/pulls/5"] = { head: { ref: "feature/x", repo: { full_name: "me/app" } }, state: "open", merged_at: null };
		github["/repos/me/app/pulls/6"] = { head: { ref: "main", repo: { full_name: "someone/app" } }, state: "open", merged_at: null };
		scriptMain([
			fauxAssistantMessage([fauxToolCall("coding_session", { action: "start", project: "app", task: "Address the review on #5.", pr: 5 })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("coding_session", { action: "start", project: "app", task: "Fix #6.", pr: 6 })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done."),
		]);
		await ask(stub, "address the review on PR 5 and fix PR 6");
		const sessions = (await call(stub, `/projects/${project.id}/sessions`)).body.sessions;
		expect(sessions).toEqual([expect.objectContaining({ branch: "feature/x", pr: 5 })]);
		const results = (await entriesOf(stub, 1)).filter((entry) => entry.message?.role === "toolResult").map((entry) => plain(entry.message as Message));
		expect(results[1]).toContain("comes from a fork (someone/app)");
	});
});

/** Main's prompt, as the model was given it for its last turn. */
function scriptMainSeeingPrompt(main: ReturnType<typeof fauxAssistantMessage>[]) {
	const prompts: string[] = [];
	const respond = (context: { systemPrompt?: string; messages: unknown[] }) => {
		const messages = context.messages as Message[];
		if (JSON.stringify(messages.filter((m) => m.role === "system")).includes("coding session in the user's project") || (context.systemPrompt ?? "").includes("coding session in the user's project")) return fauxAssistantMessage("working on it");
		prompts.push(`${context.systemPrompt ?? ""}\n${JSON.stringify(messages.filter((m) => m.role === "system"))}`);
		return main.shift() ?? fauxAssistantMessage("ok");
	};
	faux.setResponses(Array.from({ length: 8 }, () => respond));
	return prompts;
}

const results = async (stub: DurableObjectStub) => (await entriesOf(stub, 1)).filter((entry) => entry.message?.role === "toolResult").map((entry) => plain(entry.message as Message));

describe("Main's coding_session for a repo that isn't a project yet", () => {
	it("adds a repo the sidebar lists (a clone on the machine, or one with the agent's PRs) and starts the session, with no question", async () => {
		const stub = agent("sessions-sidebar-repo");
		github["/repos/me/app"] = { full_name: "me/app", default_branch: "main" };
		github["/repos/me/lib"] = { full_name: "me/lib", default_branch: "main" };
		await inside(stub, (instance) => {
			instance.projects.sawRepos("mac", ["Me/App"]);
			instance.prs.opened({ repo: "me/lib", number: 3, title: "Lib", url: "https://github.com/me/lib/pull/3", head: "pi/lib" });
		});
		const prompts = scriptMainSeeingPrompt([
			fauxAssistantMessage([fauxToolCall("coding_session", { action: "start", project: "app", task: "Fix the header.", title: "Header" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("coding_session", { action: "start", project: "me/lib", task: "Bump the lib.", title: "Bump" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Started both."),
		]);
		await ask(stub, "fix the header in app and bump lib");
		// Main's prompt names them as the user's projects before any is stored.
		expect(prompts[0]).toContain("the user's GitHub projects are me/app, me/lib");
		const listed = (await call(stub, "/projects")).body.projects as { kind: string; repo: string }[];
		expect(listed.map((each) => each.repo).sort()).toEqual(["me/app", "me/lib"]);
		const said = await results(stub);
		expect(said[0]).toContain('"Header" (me/app · pi/header) started');
		expect(said[0]).toContain("me/app is now one of the user's projects");
		expect(said[1]).toContain('"Bump" (me/lib · pi/bump) started');
	});

	it("asks first for any other repo: adds it once the user says yes, and says why when the App can't reach it", async () => {
		const stub = agent("sessions-ask-first");
		github["/repos/me/other"] = { full_name: "me/other", default_branch: "main" };
		scriptMain([
			fauxAssistantMessage([fauxToolCall("coding_session", { action: "start", project: "me/other", task: "Add a README." })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Should I add me/other as a project?"),
		]);
		await ask(stub, "add a readme to me/other");
		expect((await results(stub))[0]).toContain("me/other isn't one of the user's projects. Ask the user in one line whether to add it");
		expect((await call(stub, "/projects")).body.projects).toEqual([]);

		scriptMain([
			fauxAssistantMessage([fauxToolCall("coding_session", { action: "start", project: "me/other", task: "Add a README.", title: "Readme", add_project: true })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("coding_session", { action: "start", project: "me/hidden", task: "Fix it.", add_project: true })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Started."),
		]);
		await ask(stub, "yes, add it");
		const said = await results(stub);
		expect(said[1]).toContain('"Readme" (me/other · pi/readme) started');
		expect(said[1]).toContain("me/other is now one of the user's projects");
		expect(said[2]).toContain("The PiTerm App can't reach me/hidden");
		expect(((await call(stub, "/projects")).body.projects as { repo: string }[]).map((each) => each.repo)).toEqual(["me/other"]);
	});

	it("remembers a no: that repo isn't asked about again, and Main's prompt says so", async () => {
		const stub = agent("sessions-declined");
		const prompts = scriptMainSeeingPrompt([
			fauxAssistantMessage([fauxToolCall("coding_session", { action: "decline", project: "me/scratch" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("coding_session", { action: "start", project: "me/scratch", task: "Tidy up." })], { stopReason: "toolUse" }),
			fauxAssistantMessage("I'll do it here."),
		]);
		await ask(stub, "no, just do it here");
		const said = await results(stub);
		expect(said[0]).toContain("won't be asked to add it again");
		expect(said[1]).toContain("The user chose not to add me/scratch as a project: do this work in this chat.");
		expect(prompts.at(-1)).toContain("Not projects, by the user's choice (work on them here): me/scratch.");
		expect((await call(stub, "/projects")).body.projects).toEqual([]);

		// Cloned since, so the sidebar lists it: still not added unless the user says yes.
		github["/repos/me/scratch"] = { full_name: "me/scratch", default_branch: "main" };
		await inside(stub, (instance) => instance.projects.sawRepos("mac", ["me/scratch"]));
		const later = scriptMainSeeingPrompt([
			fauxAssistantMessage([fauxToolCall("coding_session", { action: "start", project: "scratch", task: "Tidy more." })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Here, then."),
		]);
		await ask(stub, "tidy more");
		expect((await results(stub)).at(-1)).toContain("The user chose not to add me/scratch as a project");
		expect(later[0]).toContain("the user's GitHub projects are none yet");
		expect((await call(stub, "/projects")).body.projects).toEqual([]);

		const yes = scriptMainSeeingPrompt([
			fauxAssistantMessage([fauxToolCall("coding_session", { action: "start", project: "me/scratch", task: "Tidy more.", add_project: true })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Started."),
			fauxAssistantMessage("ok"),
		]);
		await ask(stub, "actually, add it");
		expect((await results(stub)).at(-1)).toContain("me/scratch is now one of the user's projects");
		await ask(stub, "thanks");
		expect(yes.at(-1)).toContain("the user's GitHub projects are me/scratch.");
		expect(yes.at(-1)).not.toContain("Not projects, by the user's choice");
	});

	it("lists a stored project's sessions even when a sidebar repo shares its name", async () => {
		const stub = agent("sessions-list-collide");
		const project = await addRepo(stub, "alice/app");
		faux.setResponses([fauxAssistantMessage("ok")]);
		await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Drawer" });
		await inside(stub, (instance) => instance.projects.sawRepos("mac", ["bob/app"]));
		scriptMain([fauxAssistantMessage([fauxToolCall("coding_session", { action: "list", project: "app" })], { stopReason: "toolUse" }), fauxAssistantMessage("Listed.")]);
		await ask(stub, "list my app sessions");
		expect((await results(stub)).at(-1)).toContain('"Drawer" (alice/app · pi/drawer)');
	});

	it("keeps the sidebar's repos per machine, so the Mac's stay known while the cloud machine's are listed", async () => {
		const stub = agent("sessions-seen-repos");
		const seen = await inside(stub, (instance) => {
			instance.projects.sawRepos("mac", ["me/app", "me/lib"]);
			instance.projects.sawRepos("cloud", ["me/app"]);
			instance.projects.sawRepos("mac", ["me/app", "me/web"]);
			return instance.projects.seenRepos();
		});
		expect(seen.sort()).toEqual(["me/app", "me/web"]);
	});
});

describe("GitHub news of a session", () => {
	it("goes into the session's chat, none into Main's, and all of it into the activity", async () => {
		const stub = agent("sessions-github");
		const project = await addRepo(stub);
		faux.setResponses([fauxAssistantMessage("ok")]);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Drawer" });
		const id = started.body.session.conversationId;
		await settle(stub);
		await inside(stub, async (instance) => {
			await instance.githubNotice({ repo: "me/app", branch: "pi/drawer", title: "CI failed", text: "test failed", url: "u", ci: { key: "me/app|pi/drawer|test", failed: true } }, "d1");
			await instance.githubNotice({ repo: "me/app", branch: "pi/drawer", title: "PR #7 merged", text: "merged", url: "u", closed: true, merged: true, pr: { number: 7 } }, "d2");
			await instance.githubNotice({ repo: "me/app", branch: "someone-else", title: "CI failed elsewhere", text: "x", url: "u", ci: { key: "me/app|someone-else|t", failed: true } }, "d3");
		});
		const titles = (entries: { kind: string; data?: unknown }[]) => entries.filter((entry) => entry.kind === "pt.github-event").map((entry) => (entry.data as { title: string }).title);
		expect(titles(await entriesOf(stub, id))).toEqual(["CI failed", "PR #7 merged"]);
		// Main's chat gets no card: Today has them (GET /activity), and Main reads them with its activity tool.
		expect(titles(await entriesOf(stub, 1))).toEqual([]);
		const activity = (await call(stub, "/activity")).body as { events: { id: string; kind: string; outcome: string; session?: number; pr?: number }[] };
		expect(activity.events.map((event) => [event.id, event.kind, event.outcome, event.session ?? null])).toEqual([
			["github:d3", "ci", "failed", null],
			["github:d2", "pr", "merged", id],
			["github:d1", "ci", "failed", id],
		]);
		await inside(stub, (instance) => instance.githubNotice({ repo: "me/app", branch: "pi/drawer", title: "PR #7 merged", text: "merged", url: "u", closed: true, merged: true, pr: { number: 7 } }, "d2"));
		expect(((await call(stub, "/activity")).body as { events: unknown[] }).events).toHaveLength(3);
	});
});

describe("how a session's PR stands, from GitHub's deliveries", () => {
	it("links a PR opened outside the session, settles it on merge or close, and follows a reopen", async () => {
		const stub = agent("sessions-pr-news");
		const project = await addRepo(stub);
		faux.setResponses([fauxAssistantMessage("ok")]);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Drawer" });
		const id = started.body.session.conversationId;
		await settle(stub);
		const about = { repo: "me/app", branch: "pi/drawer", title: "Drawer", text: "x", url: "u", pr: { number: 7, title: "Drawer", url: "u" } };
		const listed = async () => {
			const { sessions } = (await call(stub, `/projects/${project.id}/sessions`)).body as { sessions: { conversationId: number; pr?: number; prState?: string }[] };
			const session = sessions.find((each) => each.conversationId === id);
			return [session?.pr, session?.prState];
		};
		let told = 0;
		await inside(stub, (instance) => {
			const clients = (instance as unknown as { clients: { broadcastActivity(): void } }).clients;
			const broadcast = clients.broadcastActivity.bind(clients);
			clients.broadcastActivity = () => {
				told++;
				broadcast();
			};
		});

		expect(await listed()).toEqual([undefined, undefined]);
		await inside(stub, (instance) => instance.githubNotice({ ...about, closed: true, merged: true }, "d1"));
		expect(await listed()).toEqual([7, "merged"]);
		expect(told).toBe(1);

		await inside(stub, (instance) => instance.githubNotice({ ...about, reopened: true }, "d2"));
		expect(await listed()).toEqual([7, "open"]);
		expect(told).toBe(2);

		await inside(stub, (instance) => instance.githubNotice({ ...about, closed: true }, "d3"));
		expect(await listed()).toEqual([7, "closed"]);

		// The tracked list drops it, then a late review brings it back there as open: the session still says how it ended.
		await inside(stub, async (instance, state) => {
			state.storage.kv.delete("github-pr:me/app#7");
			await instance.githubNotice({ ...about, review: "commented" }, "d4");
		});
		expect(await listed()).toEqual([7, "closed"]);

		// A later PR from the same branch takes the ended one's place.
		await inside(stub, (instance) => instance.githubNotice({ ...about, pr: { number: 9, title: "Again", url: "u" }, closed: true, merged: true }, "d5"));
		expect(await listed()).toEqual([9, "merged"]);
	});
});

describe("session checkout preconditions and unfit machines", () => {
	const UNFIT_MAC: RunnerHello = {
		type: "hello",
		runnerId: "mac",
		hostname: "test-mac",
		platform: "darwin",
		home: "/Users/test",
		workspace: "/Users/test/workspace",
		version: "test",
		access: { folders: [{ path: "~/workspace", access: "read-write" }, { path: "~/code/pi-term", access: "read" }] },
		defaultCwd: "/Users/test/workspace",
	};

	it("routes a fresh session to cloud when the online Mac only grants ~/workspace (read-write) and read-only folders, and pins only after checkout succeeds", async () => {
		const stub = agent("sessions-unfit-to-cloud");
		const mac = await runner(stub, UNFIT_MAC);
		const project = await addRepo(stub);
		const seen = scriptBash("pwd");

		const started = call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Audit SEO" });
		for (let i = 0; i < 500 && starts.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		const cloud = await runner(stub, CLOUD, starts[0].token);
		const id = (await started).body.session.conversationId as number;
		await settle(stub);

		expect(mac.prepared).toEqual([]);
		expect(mac.calls).toEqual([]);
		expect(cloud.prepared).toHaveLength(1);
		expect(cloud.calls.map((each) => each.cwd)).toEqual([`/Users/test/cloud/sessions/me/app/${id}-pi-audit-seo`]);
		expect(seen.system).toContain("no writable checkout folder outside the synced workspace");
		expect(seen.system).not.toContain("whichever machine your first tool call runs on");
		const pref = await inside(stub, (_instance, state) => state.storage.kv.get(`machine-pref:${id}`));
		expect(pref).toMatchObject({ kind: "pin", machine: "cloud" });
	});

	it("fails tool calls cleanly without running in ~/workspace or pinning when Mac is unfit and no cloud machine exists", async () => {
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(faux.provider);
			return { models, model: { provider: "faux", modelId: "tools" }, github: fakeGitHub };
		});
		const stub = agent("sessions-unfit-no-cloud");
		const mac = await runner(stub, UNFIT_MAC);
		const project = await addRepo(stub);
		const seen = scriptBash("touch should-not-run");

		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Audit SEO" });
		const id = started.body.session.conversationId as number;
		await settle(stub);

		expect(mac.prepared).toEqual([]);
		expect(mac.calls).toEqual([]);
		expect(seen.result?.isError).toBe(true);
		expect(text(seen.result)).toContain("no read-write folder outside ~/workspace");
		const pref = await inside(stub, (_instance, state) => state.storage.kv.get(`machine-pref:${id}`));
		expect(pref).toBeUndefined();
	});

	it("preserves an existing session pin on an unfit Mac, fails cleanly without running in ~/workspace, and succeeds once a writable folder is granted", async () => {
		const stub = agent("sessions-pinned-unfit-mac");
		const mac = await runner(stub, UNFIT_MAC);
		const project = await addRepo(stub);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Existing pinned" });
		const id = started.body.session.conversationId as number;
		await inside(stub, (_instance, state) => state.storage.kv.put(`machine-pref:${id}`, { kind: "pin", machine: "mac", at: Date.now() }));

		// First attempt: must NOT silently move to cloud, must NOT run bash in ~/workspace, must fail clearly.
		const first = scriptBash("pwd");
		const sub1 = await call(stub, `/submit?conversation=${id}`, "POST", { text: "check pwd" });
		await call(stub, `/wait?submission=${sub1.body.submissionId}`);
		await settle(stub);
		expect(starts).toEqual([]);
		expect(mac.calls).toEqual([]);
		expect(first.result?.isError).toBe(true);
		expect(text(first.result)).toContain("no read-write folder outside ~/workspace");
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`machine-pref:${id}`))).toMatchObject({ kind: "pin", machine: "mac" });

		// User grants ~/pi-term-sessions locally; Mac sends updated hello.
		const fitHello: RunnerHello = {
			...UNFIT_MAC,
			access: { folders: [...UNFIT_MAC.access!.folders, { path: "~/pi-term-sessions", access: "read-write" }] },
		};
		mac.socket.send(JSON.stringify(fitHello));
		await until(async () => (await inside(stub, (instance) => instance.runnerStatuses().find((r: { runnerId: string }) => r.runnerId === "mac")?.canHostSessions)) === true, "mac hello updated");

		const second = scriptBash("pwd");
		const sub2 = await call(stub, `/submit?conversation=${id}`, "POST", { text: "try again" });
		await call(stub, `/wait?submission=${sub2.body.submissionId}`);
		await settle(stub);
		expect(mac.prepared).toHaveLength(1);
		expect(mac.calls.map((c) => c.cwd)).toEqual([`/Users/test/pi-term-sessions/me/app/${id}-pi-existing-pinned`]);
		expect(second.result?.isError).toBe(false);
	});

	it("fails simultaneous first calls cleanly when git clone fails without pinning, and pins once a retry succeeds", async () => {
		const stub = agent("sessions-clone-fail-retry");
		let failClone = true;
		const socket = await openRunnerSocket(stub, MAC.runnerId);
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
				if (failClone) return answer({ ok: true, value: { exitCode: 3 } }, "git clone failed\n");
				const branch = /branch='([^']+)'/.exec(command)?.[1];
				return answer({ ok: true, value: { exitCode: 0 } }, `ready ${branch} abc1234 - - 0\n`);
			}
			calls.push(frame);
			answer({ ok: true, value: { exitCode: 0 } }, "ok\n");
		});
		socket.send(JSON.stringify(MAC));
		await waitForRunner(stub, MAC.hostname);

		const project = await addRepo(stub);
		const seenFail: { results?: Message[] } = {};
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo one" }), fauxToolCall("bash", { command: "echo two" })], { stopReason: "toolUse" }),
			(context) => {
				const messages = context.messages as unknown as Message[];
				seenFail.results = messages.filter((m) => m.role === "toolResult");
				return fauxAssistantMessage("clone failed");
			},
		]);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Clone retry" });
		const id = started.body.session.conversationId as number;
		await settle(stub);

		expect(prepared).toHaveLength(1);
		expect(calls).toEqual([]);
		expect(seenFail.results).toHaveLength(2);
		expect(seenFail.results!.every((r) => r.isError === true && text(r).includes("git clone failed"))).toBe(true);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`machine-pref:${id}`))).toBeUndefined();

		failClone = false;
		const seenOk = scriptBash("echo ok");
		const sub = await call(stub, `/submit?conversation=${id}`, "POST", { text: "retry" });
		await call(stub, `/wait?submission=${sub.body.submissionId}`);
		await settle(stub);
		expect(prepared).toHaveLength(2);
		expect(calls.map((c) => c.cwd)).toEqual([`/Users/test/code/pi-term-sessions/me/app/${id}-pi-clone-retry`]);
		expect(seenOk.result?.isError).toBe(false);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`machine-pref:${id}`))).toMatchObject({ kind: "pin", machine: "mac" });
	});

	it("refuses moving a coding session to a Personal machine with no checkout folder", async () => {
		const stub = agent("sessions-refuse-move-unfit");
		await runner(stub, UNFIT_MAC);
		const project = await addRepo(stub);
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { title: "Move test" });
		const id = started.body.session.conversationId as number;
		const moved = await call(stub, `/conversations/${id}/machine`, "POST", { machine: "mac" });
		expect(moved.status).toBe(409);
		expect(moved.body.error).toBe("Mac has no writable folder for coding sessions: run pt update on it.");
	});

	it("prefers a dedicated ~/pi-term-sessions grant over ~/code, and hardens prepareScript against git repos and occupied destinations", () => {
		const record = { conversationId: 9, repo: "me/app", branch: "pi/x", base: "main" };
		const both: RunnerHello = {
			...MAC,
			defaultCwd: "/Users/test/code",
			access: { folders: [{ path: "~/workspace", access: "read-write" }, { path: "~/code", access: "read-write" }, { path: "~/pi-term-sessions", access: "read-write" }] },
		};
		expect(checkoutPath(record, both, false)).toEqual({ dir: "/Users/test/pi-term-sessions/me/app/9-pi-x", root: "/Users/test/pi-term-sessions" });
		const script = prepareScript(record, "/Users/test/pi-term-sessions/me/app/9-pi-x");
		expect(script).toContain('[ ! -e "$dir/.git" ]');
		expect(script).toContain("git rev-parse --is-inside-work-tree");
		expect(script).toContain("mktemp -d");
		expect(script).toContain("checkout path already exists and is not a git repo");
		expect(script).toContain("https://github.com/me/app");
	});

	it("never runs a session tool outside its checkout when a runner starts offline and reconnects mid-run", async () => {
		let hitApi!: () => void;
		const apiHit = new Promise<void>((resolve) => (hitApi = resolve));
		let resumeApi!: () => void;
		const apiResume = new Promise<void>((resolve) => (resumeApi = resolve));
		const reconnectingGitHub = {
			api: async (path: string) => {
				if (path === "/repos/me/app/reconnect-now") {
					hitApi();
					await apiResume;
					return Response.json({ ok: true }, { status: 200 });
				}
				return fakeGitHub.api(path);
			},
		} as unknown as GitHubApp;
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(faux.provider);
			return { models, model: { provider: "faux", modelId: "tools" }, github: reconnectingGitHub };
		});
		const stub = agent("sessions-offline-reconnect-precondition");
		// Connect then disconnect Mac so it's known/asleep, no cloud runner configured.
		const firstMac = await runner(stub, MAC);
		firstMac.socket.close();
		await waitForRunnerGone(stub, MAC.hostname);

		const project = await addRepo(stub);
		const resultsSeen: Message[] = [];
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo first" })], { stopReason: "toolUse" }),
			(context) => {
				const messages = context.messages as unknown as Message[];
				resultsSeen.push(messages.findLast((m) => m.role === "toolResult")!);
				// Pause mid-run via github_api so the test can reconnect Mac before the next bash call in the SAME run.
				return fauxAssistantMessage([fauxToolCall("github_api", { path: "/repos/me/app/reconnect-now" })], { stopReason: "toolUse" });
			},
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo second" })], { stopReason: "toolUse" }),
			(context) => {
				const messages = context.messages as unknown as Message[];
				resultsSeen.push(messages.findLast((m) => m.role === "toolResult")!);
				return fauxAssistantMessage("done");
			},
		]);

		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Reconnect mid-run" });
		const id = started.body.session.conversationId as number;
		await apiHit;
		const reconnectedMac = await runner(stub, MAC);
		resumeApi();
		await settle(stub);

		expect(resultsSeen[0]?.isError).toBe(true);
		expect(text(resultsSeen[0])).toContain("offline");
		expect(reconnectedMac.prepared).toHaveLength(1);
		expect(reconnectedMac.calls.map((c) => c.cwd)).toEqual([`/Users/test/code/pi-term-sessions/me/app/${id}-pi-reconnect-mid-run`]);
		expect(resultsSeen[1]?.isError).toBe(false);
	});

	it("uses a project's configured local folder directly when granted read-write, without letting other projects clone inside it", async () => {
		const stub = agent("sessions-project-local-path");
		const projectOnlyMac: RunnerHello = {
			...UNFIT_MAC,
			access: {
				folders: [
					{ path: "~/workspace", access: "read-write" },
					{ path: "~/code/dokane-website", access: "read-write", note: "Project: me/app" },
				],
			},
		};
		const mac = await runner(stub, projectOnlyMac);
		const appProject = await addRepo(stub, "me/app");
		const otherProject = await addRepo(stub, "me/other");

		const patched = await call(stub, `/projects/${appProject.id}`, "PUT", { localPath: { runnerId: "mac", path: "~/code/dokane-website" } });
		expect(patched.status).toBe(200);
		expect(patched.body.project.localPaths).toEqual({ mac: "~/code/dokane-website" });

		// Session for me/app routes directly to mac and runs in /Users/test/code/dokane-website (direct mode accepts SSH & HTTPS origins)!
		const seenApp = scriptBash("pwd");
		const startedApp = await call(stub, `/projects/${appProject.id}/sessions`, "POST", { task: "Audit SEO" });
		expect(startedApp.status).toBe(201);
		await settle(stub);
		expect(mac.prepared).toHaveLength(1);
		expect(String(mac.prepared[0]!.args[0])).toContain("git@github\\.com:");
		expect(mac.calls.map((c) => c.cwd)).toEqual(["/Users/test/code/dokane-website"]);
		expect(seenApp.result?.isError).toBe(false);

		// Meanwhile, a session for me/other (no localPath, and no generic working folder) does NOT clone inside dokane-website; it routes to cloud!
		const seenOther = scriptBash("pwd");
		const startedOther = call(stub, `/projects/${otherProject.id}/sessions`, "POST", { task: "Other work" });
		for (let i = 0; i < 500 && starts.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		const cloud = await runner(stub, CLOUD, starts[0].token);
		const otherId = (await startedOther).body.session.conversationId as number;
		await settle(stub);
		expect(mac.prepared).toHaveLength(1); // still only me/app!
		expect(cloud.calls.map((c) => c.cwd)).toEqual([`/Users/test/cloud/sessions/me/other/${otherId}-pi-other-work`]);
		expect(seenOther.result?.isError).toBe(false);
	});

	it("closes an opened folder from the web, but opens none: not by POST, nor by lifting a read-only rule", async () => {
		const stub = agent("sessions-machine-folders-route");
		const jsonCall = async (path: string, method: string, body: unknown) => {
			const response = await stub.fetch(`https://agent${path}`, {
				method,
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			return { status: response.status, body: (await response.json()) as any };
		};
		// Whatever the runner is: folders are opened on the device.
		for (const machine of ["mac", "cloud"]) {
			expect(await jsonCall(`/machines/${machine}/folders`, "POST", { path: "~/extra", access: "read-write" })).toEqual({ status: 410, body: { error: "Open folders on the device: pt grant <folder>" } });
		}
		expect((await jsonCall("/machines/mac/folders", "DELETE", { path: "~/extra" })).status).toBe(409);
		expect((await jsonCall("/machines/cloud/folders", "DELETE", { path: "~/extra" })).status).toBe(400);

		// Connect a fake runner that handles `access-grant` frames.
		const socket = await openRunnerSocket(stub, UNFIT_MAC.runnerId);
		const currentFolders: { path: string; access: "read" | "read-write"; note?: string }[] = [...UNFIT_MAC.access!.folders, { path: "~/pi-term-sessions", access: "read-write" }, { path: "~/pi-term-sessions/keep", access: "read" }];
		const hello: RunnerHello = { ...UNFIT_MAC, access: { folders: [...currentFolders] } };
		socket.addEventListener("message", (event) => {
			if (event.data === "pong") return;
			const frame = JSON.parse(event.data as string);
			if (frame.type === "access-grant") {
				if (frame.action === "remove") {
					const idx = currentFolders.findIndex((f) => f.path === frame.path);
					if (idx >= 0) currentFolders.splice(idx, 1);
				}
				socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: { warnings: [], access: { folders: [...currentFolders] } } }));
			}
		});
		socket.send(JSON.stringify(hello));
		await waitForRunner(stub, UNFIT_MAC.hostname);

		const crossSite = await stub.fetch("https://agent/machines/mac/folders", {
			method: "DELETE",
			headers: { origin: "https://evil.example", "content-type": "application/json" },
			body: JSON.stringify({ path: "~/pi-term-sessions" }),
		});
		expect(crossSite.status).toBe(403);

		// Without its rule it would be writable, as the folder around it is.
		expect((await jsonCall("/machines/mac/folders", "DELETE", { path: "~/pi-term-sessions/keep" })).status).toBe(409);
		expect((await jsonCall("/machines/mac/folders", "DELETE", { path: "~/pi-term-sessions/other" })).status).toBe(404);

		const removed = await jsonCall("/machines/mac/folders", "DELETE", { path: "~/pi-term-sessions" });
		expect(removed.status).toBe(200);
		expect(removed.body.runners.find((r: { runnerId: string }) => r.runnerId === "mac")?.canHostSessions).toBe(false);

		// Older runner returning `{ thrown: "unknown method: undefined" }` yields 409 and says what to do.
		const oldStub = agent("sessions-machine-folders-older-runner");
		const oldSocket = await openRunnerSocket(oldStub, UNFIT_MAC.runnerId);
		oldSocket.addEventListener("message", (event) => {
			if (event.data === "pong") return;
			const frame = JSON.parse(event.data as string);
			if (frame.type === "access-grant") {
				oldSocket.send(JSON.stringify({ type: "result", id: frame.id, thrown: "unknown method: undefined" }));
			}
		});
		oldSocket.send(JSON.stringify(hello));
		await waitForRunner(oldStub, UNFIT_MAC.hostname);
		const oldRes = await oldStub.fetch("https://agent/machines/mac/folders", {
			method: "DELETE",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: "~/pi-term-sessions" }),
		});
		expect(oldRes.status).toBe(409);
		expect(((await oldRes.json()) as { error: string }).error).toContain("pt update");
	});

	it("keeps a live session's prepared checkout sticky when a new ~/pi-term-sessions folder is granted later, and reports unfit: [] for project-local sessions", async () => {
		const stub = agent("sessions-sticky-checkout");
		const codeMac: RunnerHello = {
			...UNFIT_MAC,
			access: {
				folders: [
					{ path: "~/workspace", access: "read-write" },
					{ path: "~/code", access: "read-write" },
				],
			},
		};
		const mac = await runner(stub, codeMac);
		const project = await addRepo(stub, "me/app");

		const turn1 = scriptBash("pwd");
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Sticky path" });
		const id = started.body.session.conversationId as number;
		await settle(stub);
		expect(turn1.result?.isError).toBe(false);
		const initialDir = `/Users/test/code/pi-term-sessions/me/app/${id}-pi-sticky-path`;
		expect(mac.calls.map((c) => c.cwd)).toEqual([initialDir]);

		// Later, the user also grants ~/pi-term-sessions: the live session MUST stay in its existing checkout!
		mac.socket.send(
			JSON.stringify({
				...codeMac,
				access: { folders: [...codeMac.access!.folders, { path: "~/pi-term-sessions", access: "read-write" }] },
			} satisfies RunnerHello),
		);
		await until(
			async () =>
				(await inside(stub, (instance) => instance.runnerStatuses().find((r: { runnerId: string }) => r.runnerId === "mac")?.folders?.some((f: { path: string }) => f.path === "~/pi-term-sessions"))) ===
				true,
			"new grant visible",
		);
		const turn2 = scriptBash("pwd");
		const sub2 = await call(stub, `/submit?conversation=${id}`, "POST", { text: "keep going" });
		await call(stub, `/wait?submission=${sub2.body.submissionId}`);
		await settle(stub);
		expect(turn2.result?.isError).toBe(false);
		expect(mac.prepared).toHaveLength(1); // did NOT re-clone into ~/pi-term-sessions!
		expect(mac.calls.map((c) => c.cwd)).toEqual([initialDir, initialDir]);

		// Verify chatMachine includes `unfit: []` for a session whose machine only grants that project's localPath.
		const stubLocal = agent("sessions-unfit-empty-array");
		const localOnlyMac: RunnerHello = {
			...UNFIT_MAC,
			access: {
				folders: [
					{ path: "~/workspace", access: "read-write" },
					{ path: "~/code/dokane-website", access: "read-write", note: "Project: me/app" },
				],
			},
		};
		await runner(stubLocal, localOnlyMac);
		const localProj = await addRepo(stubLocal, "me/app");
		await call(stubLocal, `/projects/${localProj.id}`, "PUT", { localPath: { runnerId: "mac", path: "~/code/dokane-website" } });
		scriptBash("pwd");
		const localSession = await call(stubLocal, `/projects/${localProj.id}/sessions`, "POST", { task: "Local fit check" });
		const localId = localSession.body.session.conversationId as number;
		await settle(stubLocal);
		const machineView = await inside(stubLocal, (instance) => instance.chatMachine(localId));
		expect(machineView?.unfit).toEqual([]);
	});

	it("prevents two concurrent sessions from clobbering the same direct local folder, falling back to isolated clones when available", async () => {
		// Case 1: Only the project's direct folder is granted (no generic working folder) -> second session is refused cleanly.
		const stubStrict = agent("sessions-direct-conflict-strict");
		const directOnlyMac: RunnerHello = {
			...UNFIT_MAC,
			access: {
				folders: [
					{ path: "~/workspace", access: "read-write" },
					{ path: "~/code/dokane-website", access: "read-write", note: "Project: me/app" },
				],
			},
		};
		const macStrict = await runner(stubStrict, directOnlyMac);
		const appStrict = await addRepo(stubStrict, "me/app");
		await call(stubStrict, `/projects/${appStrict.id}`, "PUT", { localPath: { runnerId: "mac", path: "~/code/dokane-website" } });

		const seenA = scriptBash("pwd");
		const startedA = await call(stubStrict, `/projects/${appStrict.id}/sessions`, "POST", { task: "Session A" });
		expect(startedA.status).toBe(201);
		await settle(stubStrict);
		expect(macStrict.calls.map((c) => c.cwd)).toEqual(["/Users/test/code/dokane-website"]);
		expect(seenA.result?.isError).toBe(false);

		// Start Session B pinned to mac: direct folder is owned by live Session A, so Session B fails cleanly without touching dokane-website!
		const seenB = scriptBash("pwd");
		const startedB = await call(stubStrict, `/projects/${appStrict.id}/sessions`, "POST", { task: "Session B", machine: "mac" });
		expect(startedB.status).toBe(201);
		await settle(stubStrict);
		expect(macStrict.prepared).toHaveLength(1); // never ran prepareScript for Session B in dokane-website!
		expect(seenB.result?.isError).toBe(true);
		expect(text(seenB.result)).toContain("already in use by another coding session");

		// Case 2: Both direct folder and ~/pi-term-sessions are granted -> second session transparently gets an isolated clone!
		const stubFallback = agent("sessions-direct-conflict-fallback");
		const bothMac: RunnerHello = {
			...UNFIT_MAC,
			access: {
				folders: [
					{ path: "~/workspace", access: "read-write" },
					{ path: "~/code/dokane-website", access: "read-write", note: "Project: me/app" },
					{ path: "~/pi-term-sessions", access: "read-write" },
				],
			},
		};
		const macBoth = await runner(stubFallback, bothMac);
		const appBoth = await addRepo(stubFallback, "me/app");
		await call(stubFallback, `/projects/${appBoth.id}`, "PUT", { localPath: { runnerId: "mac", path: "~/code/dokane-website" } });

		const first = scriptBash("pwd");
		await call(stubFallback, `/projects/${appBoth.id}/sessions`, "POST", { task: "First task" });
		await settle(stubFallback);
		expect(first.result?.isError).toBe(false);

		const second = scriptBash("pwd");
		const startedSecond = await call(stubFallback, `/projects/${appBoth.id}/sessions`, "POST", { task: "Second task" });
		const secondId = startedSecond.body.session.conversationId as number;
		await settle(stubFallback);
		expect(second.result?.isError).toBe(false);
		expect(macBoth.calls.map((c) => c.cwd)).toEqual([
			"/Users/test/code/dokane-website",
			`/Users/test/pi-term-sessions/me/app/${secondId}-pi-second-task`,
		]);
	});

	it("re-prepares a live session in the new directory when a project's localPath is changed or cleared", async () => {
		const stub = agent("sessions-local-path-change");
		const macHello: RunnerHello = {
			...UNFIT_MAC,
			access: {
				folders: [
					{ path: "~/workspace", access: "read-write" },
					{ path: "~/code/app-v1", access: "read-write", note: "Project: me/app" },
					{ path: "~/code/app-v2", access: "read-write", note: "Project: me/app" },
					{ path: "~/pi-term-sessions", access: "read-write" },
				],
			},
		};
		const mac = await runner(stub, macHello);
		const project = await addRepo(stub, "me/app");
		await call(stub, `/projects/${project.id}`, "PUT", { localPath: { runnerId: "mac", path: "~/code/app-v1" } });

		const turn1 = scriptBash("pwd");
		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Track localPath" });
		const id = started.body.session.conversationId as number;
		await settle(stub);
		expect(turn1.result?.isError).toBe(false);
		expect(mac.calls.map((c) => c.cwd)).toEqual(["/Users/test/code/app-v1"]);

		await call(stub, `/projects/${project.id}`, "PUT", { localPath: { runnerId: "mac", path: "~/code/app-v2" } });
		const turn2 = scriptBash("pwd");
		const sub2 = await call(stub, `/submit?conversation=${id}`, "POST", { text: "run again" });
		await call(stub, `/wait?submission=${sub2.body.submissionId}`);
		await settle(stub);
		expect(turn2.result?.isError).toBe(false);

		await call(stub, `/projects/${project.id}`, "PUT", { localPath: { runnerId: "mac", path: null } });
		const turn3 = scriptBash("pwd");
		const sub3 = await call(stub, `/submit?conversation=${id}`, "POST", { text: "run isolated" });
		await call(stub, `/wait?submission=${sub3.body.submissionId}`);
		await settle(stub);
		expect(turn3.result?.isError).toBe(false);
		expect(mac.prepared).toHaveLength(3);
		expect(mac.calls.map((c) => c.cwd)).toEqual([
			"/Users/test/code/app-v1",
			"/Users/test/code/app-v2",
			`/Users/test/pi-term-sessions/me/app/${id}-pi-track-localpath`,
		]);
	});

	it("includes live coding sessions in summaries with their project and branch metadata", async () => {
		const stub = agent("sessions-summaries-live");
		const project = await addRepo(stub, "me/app");
		faux.setResponses([fauxAssistantMessage("Done.")]);

		const started = await call(stub, `/projects/${project.id}/sessions`, "POST", { task: "Track summary" });
		const id = started.body.session.conversationId as number;
		const branch = started.body.session.branch as string;
		await settle(stub);

		const rows = await runInDurableObject(stub, (instance) => (instance as unknown as { summaries(): Promise<Array<{ id: number; kind: string; busy: boolean; session?: { projectId: string; branch: string } }>> }).summaries());
		const row = rows.find((each) => each.id === id);
		expect(row).toMatchObject({
			id,
			kind: "session",
			busy: false,
			session: { projectId: project.id, branch },
		});
	});
});
