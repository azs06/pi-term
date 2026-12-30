import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { GitHubApp } from "../src/github/app.ts";
import type { CallFrame, RunnerHello } from "../src/runner/protocol.ts";
import { openRunnerSocket, waitForRunner, waitForRunnerGone } from "./helpers.ts";

/**
 * Where a session works on a runner (docs/folder-access.md), as the server decides it. The scripts themselves run on
 * real git in test/node/own-folder.test.ts; here a fake runner answers them for a clone it makes up.
 */
const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
let approvals: boolean | undefined;

beforeEach(() => {
	approvals = undefined;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model: { provider: "faux", modelId: "tools" },
			...(approvals !== undefined && { approvals }),
			github: { api: async (path: string) => (/^\/repos\/me\/\w+$/.test(path) ? Response.json({ full_name: path.slice(7), default_branch: "main" }) : Response.json({}, { status: 404 })) } as unknown as GitHubApp,
		};
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}
const settle = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => {
		for (let i = 0; i < 4; i++) {
			await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			await instance.threads.settled();
			await new Promise((resolve) => setTimeout(resolve, 40));
		}
	});
async function until(check: () => boolean | Promise<boolean>, what: string) {
	for (let i = 0; i < 300; i++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`timed out waiting until ${what}`);
}

const HOME = "/Users/test";
const SHOP = `${HOME}/code/shop`;
const MAC = {
	type: "hello",
	runnerId: "mac",
	hostname: "test-mac",
	platform: "darwin",
	home: HOME,
	version: "test",
	guardsGit: true,
	access: {
		folders: [
			{ path: "~/code", access: "read-write", projects: 3 },
			{ path: "~/pi-term-sessions", access: "read-write", use: "copies" },
		],
	},
	defaultCwd: `${HOME}/code`,
} as unknown as RunnerHello;

/** The user's clone as the fake runner has it. */
type Clone = { branch: string; files: Record<string, string>; under?: string };

async function runner(stub: DurableObjectStub, clones: Record<string, Clone>, hello: RunnerHello = MAC) {
	const socket = await openRunnerSocket(stub, hello.runnerId);
	const machine = {
		socket,
		clones,
		/** The scripts asked for, in order, with the folder each was for. */
		did: [] as string[],
		calls: [] as CallFrame[],
		scripts: [] as string[],
		/** Drops the connection when a script of this kind comes. */
		dropAt: undefined as string | undefined,
	};
	socket.addEventListener("message", (event) => {
		if (event.data === "pong") return;
		const frame = JSON.parse(event.data as string);
		if (frame.type !== "call") return;
		const script = String(frame.args[0]);
		const answer = (output: string, exitCode = 0) => {
			socket.send(JSON.stringify({ type: "output", id: frame.id, text: `${output}\n` }));
			socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: { exitCode } }));
		};
		const dir = /(?:^|\n)(?:dir=|cd )'([^']+)'/.exec(script)?.[1] ?? "";
		const branch = /branch='([^']+)'/.exec(script)?.[1] ?? "";
		const clone = clones[dir];
		const files = () => (clone === undefined ? "" : [`head ${clone.branch}-sha refs/heads/${clone.branch}`, ...Object.entries(clone.files).map(([path, sum]) => `file ${sum}\t${path}`)].join("\n"));
		const dirty = clone !== undefined && (Object.keys(clone.files).length > 0 || clone.under !== undefined);
		const kind = script.endsWith("echo looked") ? "find" : script.includes("refuse() {") ? (script.includes("\nfiles\n") ? "check" : "take") : script.endsWith("echo noted") ? "note" : script.endsWith("echo returned") ? "return" : script.includes("git clone --quiet") ? "copy" : undefined;
		if (kind === undefined) {
			if (/\.pi-term-|\.tmp-repos|find \/tmp\//.test(JSON.stringify(frame.args))) return void socket.send(JSON.stringify({ type: "result", id: frame.id, ok: false, error: { kind: "exec", code: "unknown", message: "not in this test" } }));
			machine.calls.push(frame);
			return answer("ran");
		}
		machine.did.push(kind === "find" ? kind : `${kind} ${dir.replace(HOME, "~")}`);
		machine.scripts.push(script);
		if (machine.dropAt === kind) return socket.close(1001, "lid closed");
		const ready = `ready ${branch} abc1234 - - 0`;
		switch (kind) {
			case "find":
				return answer(["holds\t0", ...Object.entries(clones).map(([path, each]) => `clone\t${Object.keys(each.files).length > 0 ? 1 : 0}\t${each.branch}\t${path}`), "looked"].join("\n"));
			case "take":
			case "check": {
				if (clone === undefined) {
					if (!script.includes("git clone")) return answer("refused gone\tit is gone", 5);
					clones[dir] = { branch, files: {} };
					return answer(`was main\n${ready}`);
				}
				const before = files();
				if (clone.branch !== branch || kind === "take") {
					if (dirty) return answer(`${before}\nrefused dirty\t${clone.under ?? "it has uncommitted changes"}`, 5);
					const was = clone.branch;
					clone.branch = branch;
					return answer(`${before}\nwas ${was}\n${ready}`);
				}
				return answer(`${before}\n${ready}`);
			}
			case "note":
				return answer(`${files()}\nnoted`);
			case "return": {
				const was = /was='([^']+)'/.exec(script)![1]!;
				if (clone === undefined || dirty || clone.branch !== branch) return answer("left\tit has uncommitted changes");
				clone.branch = was;
				return answer("returned");
			}
			case "copy":
				return answer(ready);
		}
	});
	socket.send(JSON.stringify(hello));
	await waitForRunner(stub, hello.hostname);
	return machine;
}

type Message = { role: string; content: unknown; isError?: boolean };
const words = (message: Message | undefined) => JSON.stringify(message?.content ?? "");

/** The turns of a run, each a list of bash commands, then an answer; what each turn's results said. */
function script(...turns: string[][]) {
	const seen: { results: string[]; system: string } = { results: [], system: "" };
	const hear = (context: { messages: unknown }) => {
		const messages = context.messages as Message[];
		seen.system = JSON.stringify(messages.filter((each) => each.role === "system"));
		const last = messages.findLastIndex((each) => each.role === "assistant");
		seen.results.push(messages.slice(last + 1).filter((each) => each.role === "toolResult").map(words).join("\n"));
	};
	faux.setResponses([
		...turns.map((commands, i) => (context: any) => {
			if (i > 0) hear(context);
			return fauxAssistantMessage(commands.map((command) => fauxToolCall("bash", { command })), { stopReason: "toolUse" });
		}),
		(context: any) => {
			hear(context);
			return fauxAssistantMessage("done");
		},
	]);
	return seen;
}

async function project(stub: DurableObjectStub, repo = "me/shop") {
	const added = await call(stub, "/projects", "POST", { kind: "github", repo });
	expect(added.status).toBe(201);
	return added.body.project as { id: string };
}
async function start(stub: DurableObjectStub, id: string, task = "Fix it") {
	const started = await call(stub, `/projects/${id}/sessions`, "POST", { task, machine: "mac" });
	expect(started.status).toBe(201);
	await settle(stub);
	return started.body.session as { conversationId: number; branch: string };
}
async function say(stub: DurableObjectStub, id: number) {
	const sent = await call(stub, `/submit?conversation=${id}`, "POST", { text: "go on" });
	await call(stub, `/wait?submission=${sent.body.submissionId}`);
	await settle(stub);
}
const checkout = (stub: DurableObjectStub, id: number) => inside(stub, (instance, state) => (state.storage.kv.get(`session-checkout:${id}:mac`) === undefined ? undefined : instance.checkoutShown(id, "mac").checkout));
const copyOf = (session: { conversationId: number; branch: string }) => `${HOME}/pi-term-sessions/me/shop/${session.conversationId}-${session.branch.replace("/", "-")}`;
const merged = (stub: DurableObjectStub, branch: string) =>
	inside(stub, (instance) => instance.githubNotice({ repo: "me/shop", branch, title: "PR #7 merged", text: "merged", url: "u", closed: true, merged: true, pr: { number: 7 } }, `d-${branch}`));

describe("a session on a runner that guards git", () => {
	it("works in the user's clone when it is free, and leaves it on the user's branch once merged", async () => {
		const stub = agent("own-free");
		const mac = await runner(stub, { [SHOP]: { branch: "dev", files: {} } });
		const { id } = await project(stub);
		const seen = script(["pwd", "ls"], ["pwd"]);
		const session = await start(stub, id);
		// Two calls side by side share one decision.
		expect(mac.did).toEqual(["find", "take ~/code/shop", "note ~/code/shop"]);
		expect(mac.calls.map((each) => each.cwd)).toEqual([SHOP, SHOP, SHOP]);
		expect(seen.results[0]).toContain(`is ${SHOP}, the user's own clone, on ${session.branch}`);
		expect(seen.system).toContain("a folder the first tool result names");
		expect(await checkout(stub, session.conversationId)).toEqual({ dir: "~/code/shop", own: true });

		const later = script(["pwd"]);
		await say(stub, session.conversationId);
		expect(mac.did.slice(3)).toEqual(["check ~/code/shop", "note ~/code/shop"]);
		expect(later.system).toContain("git push origin HEAD");

		await merged(stub, session.branch);
		await until(() => mac.clones[SHOP]!.branch === "dev", "the folder is back on dev");
		await until(() => inside(stub, (_instance, state) => [...state.storage.kv.list({ prefix: "own-folder:" })].length === 0), "its state is gone");
	});

	it("uses a copy, and says why, for a folder with changes, one another session has, and a project that asks for copies", async () => {
		const stub = agent("own-copies");
		const mac = await runner(stub, { [SHOP]: { branch: "dev", files: { "a.txt": "1:1" } } });
		const { id } = await project(stub);
		let seen = script(["pwd"]);
		const dirty = await start(stub, id, "One");
		expect(mac.calls.at(-1)?.cwd).toBe(copyOf(dirty));
		expect(mac.clones[SHOP]).toEqual({ branch: "dev", files: { "a.txt": "1:1" } });
		expect(seen.results[0]).toContain("It is a copy, not the user's own folder: in /Users/test/code/shop, it has uncommitted changes.");
		expect(await checkout(stub, dirty.conversationId)).toEqual({ dir: copyOf(dirty).replace(HOME, "~"), own: false, why: "dirty" });

		mac.clones[SHOP]!.files = {};
		// Kept: clean now, but this session's place was decided.
		script(["pwd"]);
		await say(stub, dirty.conversationId);
		expect(mac.calls.at(-1)?.cwd).toBe(copyOf(dirty));

		script(["pwd"]);
		const own = await start(stub, id, "Two");
		expect(mac.calls.at(-1)?.cwd).toBe(SHOP);
		script(["pwd"]);
		const busy = await start(stub, id, "Three");
		expect(mac.calls.at(-1)?.cwd).toBe(copyOf(busy));
		expect(await checkout(stub, busy.conversationId)).toMatchObject({ own: false, why: "busy" });
		expect(mac.clones[SHOP]!.branch).toBe(own.branch);

		expect((await call(stub, `/projects/${id}`, "PATCH", { copyOn: ["mac"] })).body.project.copyOn).toEqual(["mac"]);
		script(["pwd"]);
		const chosen = await start(stub, id, "Four");
		expect(await checkout(stub, chosen.conversationId)).toMatchObject({ own: false, why: "chosen" });
		// The one in the user's folder moves at its next message, its commits with it, and the folder goes back.
		seen = script(["git commit -am x"], ["pwd"]);
		await say(stub, own.conversationId);
		expect(mac.scripts.findLast((each) => each.includes("git clone --quiet"))).toContain(`from='${SHOP}'`);
		expect(seen.results[0]).toContain("Not run yet");
		expect(mac.calls.map((each) => each.args[0])).not.toContain("git commit -am x");
		expect(mac.calls.at(-1)?.cwd).toBe(copyOf(own));
		await until(() => mac.clones[SHOP]!.branch === "dev", "the folder is back on dev");
	});

	it("tells which files the user changed between runs, before anything of the turn runs", async () => {
		const stub = agent("own-user-edits");
		const mac = await runner(stub, { [SHOP]: { branch: "dev", files: {} } });
		const { id } = await project(stub);
		script(["pwd"]);
		const session = await start(stub, id);
		mac.clones[SHOP]!.files["notes.md"] = "7:7";
		const before = mac.calls.length;
		const seen = script(["git add .", "git commit -m x"], ["git status"]);
		await say(stub, session.conversationId);
		expect(mac.calls.slice(before).map((each) => each.args[0])).toEqual(["git status"]);
		expect(seen.results[0]).toContain("The user changed these files in the folder, not you: notes.md");
		// Said again in the next run, without holding it up.
		const again = script(["git status"]);
		await say(stub, session.conversationId);
		expect(mac.calls).toHaveLength(before + 2);
		expect(again.results[0]).toContain("notes.md");
		// Merged, but the user's file is there: the folder stays as it is.
		await merged(stub, session.branch);
		await until(() => mac.did.at(-1) === "return ~/code/shop", "the switch back was tried");
		expect(mac.clones[SHOP]!.branch).toBe(session.branch);
	});

	it("follows the user's switch of branch: back when clean, to a copy when not", async () => {
		const stub = agent("own-switched");
		const mac = await runner(stub, { [SHOP]: { branch: "dev", files: {} } });
		const { id } = await project(stub);
		script(["pwd"]);
		const session = await start(stub, id);
		mac.clones[SHOP]!.branch = "hotfix";
		let seen = script(["pwd"]);
		await say(stub, session.conversationId);
		expect(mac.clones[SHOP]!.branch).toBe(session.branch);
		expect(seen.results[0]).toContain("switched back to");

		mac.clones[SHOP] = { branch: "hotfix", files: { "a.txt": "2:2" } };
		seen = script(["pwd"], ["pwd"]);
		await say(stub, session.conversationId);
		expect(seen.results[0]).toContain("no longer works in");
		expect(mac.calls.at(-1)?.cwd).toBe(copyOf(session));
		expect(mac.clones[SHOP]).toEqual({ branch: "hotfix", files: { "a.txt": "2:2" } });
		expect(await checkout(stub, session.conversationId)).toMatchObject({ own: false, why: "moved" });
		// Finished, it has no say over the folder any more.
		await merged(stub, session.branch);
		await settle(stub);
		expect(mac.did.some((each) => each.startsWith("return"))).toBe(false);
	});

	it("clones into the folder of projects when there is no clone", async () => {
		const stub = agent("own-new-clone");
		const mac = await runner(stub, {});
		const { id } = await project(stub);
		script(["pwd"]);
		await start(stub, id);
		expect(mac.did.slice(0, 2)).toEqual(["find", "take ~/code/shop"]);
		expect(mac.calls[0]?.cwd).toBe(SHOP);
	});

	it("decides again when the runner drops mid-way, and gives the folder back when it connects", async () => {
		const stub = agent("own-dropped");
		const clones = { [SHOP]: { branch: "dev", files: {} } as Clone };
		let mac = await runner(stub, clones);
		const { id } = await project(stub);
		mac.dropAt = "take";
		script(["pwd"]);
		const started = await call(stub, `/projects/${id}/sessions`, "POST", { task: "Fix it", machine: "mac" });
		const session = started.body.session as { conversationId: number; branch: string };
		await until(() => mac.did.includes("take ~/code/shop"), "the folder is being taken");
		await waitForRunnerGone(stub, MAC.hostname);
		mac = await runner(stub, clones);
		await settle(stub);
		expect(await checkout(stub, session.conversationId)).not.toMatchObject({ own: false });
		script(["pwd"]);
		await say(stub, session.conversationId);
		expect(mac.calls.at(-1)?.cwd).toBe(SHOP);

		mac.socket.close(1001, "lid closed");
		await waitForRunnerGone(stub, MAC.hostname);
		await merged(stub, session.branch);
		expect(clones[SHOP]!.branch).toBe(session.branch);
		await runner(stub, clones);
		await until(() => clones[SHOP]!.branch === "dev", "the folder is back on dev");
	});

	it("gives the folder back when the chat is deleted", async () => {
		const stub = agent("own-deleted");
		const mac = await runner(stub, { [SHOP]: { branch: "dev", files: {} } });
		const { id } = await project(stub);
		script(["pwd"]);
		const session = await start(stub, id);
		expect((await stub.fetch(`https://agent/conversations/${session.conversationId}`, { method: "DELETE" })).status).toBeLessThan(300);
		await until(() => mac.clones[SHOP]!.branch === "dev", "the folder is back on dev");
	});

	it("asks before git that throws work away there, whatever is allowed, and not in a copy", async () => {
		const stub = agent("own-destructive");
		const mac = await runner(stub, { [SHOP]: { branch: "dev", files: {} } });
		const { id } = await project(stub);
		script(["pwd"]);
		const session = await start(stub, id);
		const seen = script(["git clean -fd"]);
		const sent = await call(stub, `/submit?conversation=${session.conversationId}`, "POST", { text: "tidy" });
		let card: { id: string; what: string } | undefined;
		await until(async () => (card = (await call(stub, "/approvals")).body.pending[0]) !== undefined, "a card asks");
		expect(card).toMatchObject({ what: "Discard work in your folder" });
		await call(stub, `/approvals/${encodeURIComponent(card!.id)}`, "POST", { approve: false });
		await call(stub, `/wait?submission=${sent.body.submissionId}`);
		await settle(stub);
		expect(mac.calls.map((each) => each.args[0])).toEqual(["pwd"]);
		expect(seen.results).toHaveLength(1);

		script(["pwd"]);
		await start(stub, id, "Copy");
		script(["git clean -fd"]);
		const copy = (await call(stub, `/projects/${id}/sessions`)).body.sessions.find((each: { branch: string }) => each.branch === "pi/copy");
		await say(stub, copy.conversationId);
		expect(mac.calls.at(-1)?.args[0]).toBe("git clean -fd");
	});
});

describe("GET /projects/<id>/folders", () => {
	it("says which folder a session would use, asks awake runners only, and keeps the last answer", async () => {
		const stub = agent("own-folders-route");
		const { id } = await project(stub);
		expect((await call(stub, `/projects/${id}/folders`)).body).toEqual({ runners: [] });
		const mac = await runner(stub, { [SHOP]: { branch: "dev", files: {} }, [`${HOME}/code/old/shop`]: { branch: "main", files: { x: "1" } } });
		const entry = async () => (await call(stub, `/projects/${id}/folders`)).body.runners[0];
		const clones = [
			{ path: "~/code/shop", branch: "dev", dirty: false },
			{ path: "~/code/old/shop", branch: "main", dirty: true },
		];
		expect(await entry()).toEqual({ runnerId: "mac", name: expect.any(String), online: true, guardsGit: true, folder: "~/code/shop", clones, copy: false });
		await call(stub, `/projects/${id}`, "PATCH", { localPaths: { mac: "~/code/old/shop" } });
		expect((await entry()).folder).toBeUndefined();
		await call(stub, `/projects/${id}`, "PATCH", { localPaths: {}, copyOn: ["mac"] });
		expect(await entry()).toMatchObject({ copy: true, clones });
		expect((await entry()).folder).toBeUndefined();
		mac.socket.close(1001, "lid closed");
		await waitForRunnerGone(stub, MAC.hostname);
		expect(await entry()).toMatchObject({ online: false, clones });
		expect((await call(stub, `/projects/${id}`, "PATCH", { copyOn: ["no such/id"] })).status).toBe(400);
	});
});

describe("a runner that doesn't guard git", () => {
	const { guardsGit: _new, ...OLD } = MAC as RunnerHello & { guardsGit?: true };

	it("is never searched, works in a copy as before, and in a folder set by hand", async () => {
		const stub = agent("own-old-runner");
		const mac = await runner(stub, { [SHOP]: { branch: "dev", files: {} } }, OLD);
		const { id } = await project(stub);
		script(["pwd"]);
		const session = await start(stub, id);
		expect(mac.did).toEqual([`copy ${copyOf(session).replace(HOME, "~")}`]);
		expect(await checkout(stub, session.conversationId)).toMatchObject({ own: false, why: "outdated" });
		await call(stub, `/projects/${id}`, "PATCH", { localPaths: { mac: "~/code/shop" } });
		script(["pwd"]);
		await start(stub, id, "Two");
		expect(mac.did.at(-1)).toBe("copy ~/code/shop");
		expect(mac.calls.at(-1)?.cwd).toBe(SHOP);
	});

	it("takes a session out of the user's folder when the runner goes back to such a version", async () => {
		const stub = agent("own-downgraded");
		const clones = { [SHOP]: { branch: "dev", files: {} } as Clone };
		let mac = await runner(stub, clones);
		const { id } = await project(stub);
		script(["pwd"]);
		const session = await start(stub, id);
		mac.socket.close(1001, "restart");
		await waitForRunnerGone(stub, MAC.hostname);
		mac = await runner(stub, clones, OLD);
		script(["pwd"], ["pwd"]);
		await say(stub, session.conversationId);
		expect(mac.calls.map((each) => each.cwd)).toEqual([copyOf(session)]);
		expect(await checkout(stub, session.conversationId)).toMatchObject({ own: false, why: "outdated" });
	});
});

it("uses a copy when approvals are off, as nothing would ask before git throws work away", async () => {
	approvals = false;
	const stub = agent("own-no-approvals");
	const mac = await runner(stub, { [SHOP]: { branch: "dev", files: {} } });
	const { id } = await project(stub);
	script(["pwd"]);
	const session = await start(stub, id);
	expect(mac.calls[0]?.cwd).toBe(copyOf(session));
});
