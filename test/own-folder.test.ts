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

/** Which of the server's scripts this is. */
const kindOf = (script: string) =>
	script.endsWith("echo looked") ? "find" : script.includes("refuse() {") ? (script.includes("\nfiles\n") ? "check" : "take") : script.endsWith("echo noted") ? "note" : script.endsWith("echo returned") ? "return" : script.includes("git clone --quiet") ? "copy" : undefined;

const FORWARDER = "http://127.0.0.1:4455/abc123/";

/** The user's clone as the fake runner has it. */
type Clone = { branch: string; files: Record<string, string>; under?: string; /** Its commit, a digit. */ commit?: string };

async function runner(stub: DurableObjectStub, clones: Record<string, Clone>, hello: RunnerHello = MAC) {
	const socket = await openRunnerSocket(stub, hello.runnerId);
	const machine = {
		socket,
		clones,
		/** The scripts asked for, in order, with the folder each was for. */
		did: [] as string[],
		calls: [] as CallFrame[],
		/** The folders a push's destination was asked in. */
		probed: [] as string[],
		scripts: [] as string[],
		/** Drops the connection when a script of this kind comes. */
		dropAt: undefined as string | undefined,
		/** The same, once the script has done its work and only its answer is lost. */
		dropAfter: undefined as string | undefined,
		/** Answers a script of this kind only once this many of them came, all at once. */
		together: {} as Record<string, number>,
		/** Answers scripts of this kind this late. */
		lateMs: {} as Record<string, number>,
		/** The switch back finds something in its way. */
		stuck: false,
	};
	const waiting: Record<string, (() => void)[]> = {};
	socket.addEventListener("message", (event) => {
		if (event.data === "pong") return;
		const frame = JSON.parse(event.data as string);
		if (frame.type !== "call") return;
		const kind = kindOf(String(frame.args[0]));
		const held = kind === undefined ? undefined : machine.together[kind];
		const go = () => (kind !== undefined && machine.lateMs[kind] !== undefined ? void setTimeout(() => hear(frame), machine.lateMs[kind]) : hear(frame));
		if (kind === undefined || held === undefined) return go();
		const list = (waiting[kind] ??= []);
		list.push(go);
		if (list.length === held) for (const each of list.splice(0)) each();
	});
	const hear = (frame: any) => {
		const script = String(frame.args[0]);
		const answer = (output: string, exitCode = 0) => {
			if (kind !== undefined && machine.dropAfter === kind) return socket.close(1001, "lid closed");
			socket.send(JSON.stringify({ type: "output", id: frame.id, text: `${output}\n` }));
			socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: { exitCode } }));
		};
		const dir = /(?:^|\n)(?:dir=|cd )'([^']+)'/.exec(script)?.[1] ?? "";
		const branch = /branch='([^']+)'/.exec(script)?.[1] ?? "";
		const clone = clones[dir];
		const sha = (clone?.commit ?? "1").repeat(40);
		const files = () => (clone === undefined ? "" : [`head ${sha} refs/heads/${clone.branch}`, ...Object.entries(clone.files).map(([path, sum]) => `file ${sum}\t${path}`)].join("\n"));
		const dirty = clone !== undefined && (Object.keys(clone.files).length > 0 || clone.under !== undefined);
		const kind = kindOf(script);
		if (kind === undefined) {
			if (!script.includes("/tmp/pi-term-claude-") && /\.pi-term-|\.tmp-repos|find \/tmp\//.test(JSON.stringify(frame.args))) return void socket.send(JSON.stringify({ type: "result", id: frame.id, ok: false, error: { kind: "exec", code: "unknown", message: "not in this test" } }));
			// Where a push goes: origin is known in a clone only.
			if (script.startsWith("printf 'forwarder")) {
				machine.probed.push(frame.cwd);
				return /shop/.test(frame.cwd) ? answer(`forwarder url.${FORWARDER}.insteadOf\n${FORWARDER}me/shop.git`) : answer("forwarder x\nfatal: not a git repository", 128);
			}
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
					return answer([before, ...(was === branch ? [] : [`was ${was}`]), ready].join("\n"));
				}
				return answer(`${before}\n${ready}`);
			}
			case "note":
				return answer(`${files()}\nnoted`);
			case "return": {
				const was = /was='([^']+)'/.exec(script)![1]!;
				if (clone?.branch !== branch) return answer("left\ton another branch");
				if (/^\[ "\$\(g rev-parse -q --verify HEAD\)" = '(\w+)'/m.exec(script)?.[1] !== undefined && !script.includes(`= '${sha}' ]`)) return answer("left\tit is at another commit");
				if (dirty || machine.stuck) return answer(`at ${sha}\nstays\tit has uncommitted changes`);
				clone.branch = was;
				return answer("returned");
			}
			case "copy":
				return answer(ready);
		}
	};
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
		seen = script(["git commit -m x"], ["pwd"]);
		await say(stub, own.conversationId);
		expect(mac.scripts.findLast((each) => each.includes("git clone --quiet"))).toContain(`from='${SHOP}'`);
		expect(seen.results[0]).toContain("Not run yet");
		expect(mac.calls.map((each) => each.args[0])).not.toContain("git commit -m x");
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
		const seen = script(["git add a.ts", "git commit -m x"], ["git status"]);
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
		expect(seen.results[0]).toContain("Moved to a copy: your folder has uncommitted changes. Not run yet");
		expect(seen.results[0]).toContain("no longer works in");
		expect(mac.calls.at(-1)?.cwd).toBe(copyOf(session));
		expect(mac.clones[SHOP]).toEqual({ branch: "hotfix", files: { "a.txt": "2:2" } });
		expect(await checkout(stub, session.conversationId)).toMatchObject({ own: false, why: "moved" });
		// The folder isn't on its branch, so it has no say over it any more, finished or not.
		const asked = () => mac.did.filter((each) => each.startsWith("return")).length;
		expect(asked()).toBe(1);
		await merged(stub, session.branch);
		await settle(stub);
		expect(asked()).toBe(1);
	});

	it("gives the folder to one of two sessions starting at the same moment", async () => {
		const stub = agent("own-race");
		const mac = await runner(stub, { [SHOP]: { branch: "dev", files: {} } });
		const { id } = await project(stub);
		// Neither hears of the clone before the other has looked too, and the taking is slow.
		mac.together["find"] = 2;
		mac.lateMs["take"] = 150;
		const answer = (context: any) =>
			(context.messages as Message[]).some((each) => each.role === "toolResult") ? fauxAssistantMessage("done") : fauxAssistantMessage([fauxToolCall("bash", { command: "pwd" })], { stopReason: "toolUse" });
		faux.setResponses([answer, answer, answer, answer]);
		const started = await Promise.all(["One", "Two"].map((task) => call(stub, `/projects/${id}/sessions`, "POST", { task, machine: "mac" })));
		await until(() => mac.calls.length === 2, "both ran");
		await settle(stub);
		const sessions = started.map((each) => each.body.session as { conversationId: number; branch: string });
		const places = await Promise.all(sessions.map((each) => checkout(stub, each.conversationId)));
		const winner = places.findIndex((each) => each.own);
		expect(places[winner]).toEqual({ dir: "~/code/shop", own: true });
		expect(places[1 - winner]).toMatchObject({ own: false, why: "busy" });
		expect(mac.did.filter((each) => each.startsWith("find"))).toHaveLength(2);
		expect(mac.did.filter((each) => each.startsWith("take"))).toHaveLength(1);
		expect(mac.clones[SHOP]!.branch).toBe(sessions[winner]!.branch);
		expect(mac.calls.map((each) => each.cwd).sort()).toEqual([SHOP, copyOf(sessions[1 - winner]!)].sort());
	});

	it("keeps what the agent must read first in storage, with that turn's calls, until the next turn", async () => {
		const stub = agent("own-held");
		const mac = await runner(stub, { [SHOP]: { branch: "dev", files: {} } });
		const { id } = await project(stub);
		script(["pwd"]);
		const session = await start(stub, id);
		const key = `session-held:${session.conversationId}`;
		const stored = () => inside(stub, (_instance, state) => state.storage.kv.get<{ text: string; calls: string[] }>(key));
		mac.clones[SHOP]!.files["notes.md"] = "7:7";
		let asked = false;
		let read = false;
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "git add a.ts" })], { stopReason: "toolUse" }),
			async () => {
				asked = true;
				while (!read) await new Promise((resolve) => setTimeout(resolve, 10));
				return fauxAssistantMessage([fauxToolCall("bash", { command: "git status" })], { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
		]);
		const said = say(stub, session.conversationId);
		await until(() => asked, "the model heard back");
		const held = await stored();
		read = true;
		await said;
		expect(held).toEqual({ said: expect.stringContaining("may have changed"), text: expect.stringContaining("notes.md"), calls: [expect.any(String)] });
		expect(mac.calls.map((each) => each.args[0])).toEqual(["pwd", "git status"]);
		expect(await stored()).toBeUndefined();
	});

	it("runs Claude Code in the session's checkout, with a hook that refuses to throw work away", async () => {
		const stub = agent("own-claude");
		const mac = await runner(stub, { [SHOP]: { branch: "dev", files: {} } });
		const { id } = await project(stub);
		const claude = async (conversation: number, folder?: string) => {
			faux.setResponses([fauxAssistantMessage([fauxToolCall("claude_code", { task: "Fix it", ...(folder !== undefined && { folder }) })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
			await say(stub, conversation);
			return mac.calls.at(-1)!;
		};
		faux.setResponses([fauxAssistantMessage("ok")]);
		const session = await start(stub, id);
		let ran = await claude(session.conversationId);
		// The folder was found and taken for it, as for the session's own calls.
		expect(mac.did.slice(0, 2)).toEqual(["find", "take ~/code/shop"]);
		expect(ran.cwd).toBe(SHOP);
		expect(String(ran.args[0])).toContain(`destructiveGit(command, ["${session.branch}","main","master"])`);
		// Main's, in the folder a session has: refused there too, and not elsewhere.
		ran = await claude(1, "~/code/shop/src");
		expect(String(ran.args[0])).toContain("destructiveGit(command,");
		ran = await claude(1, "~/code/other");
		expect(String(ran.args[0])).not.toContain("destructiveGit(command,");
		// The user's edit is heard of before Claude Code starts.
		mac.clones[SHOP]!.files["notes.md"] = "7:7";
		const before = mac.calls.length;
		await claude(session.conversationId);
		expect(mac.calls).toHaveLength(before);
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

	it("gives the folder back to the user's branch though the runner dropped right after the switch", async () => {
		const stub = agent("own-dropped-after");
		const clones = { [SHOP]: { branch: "dev", files: {} } as Clone };
		let mac = await runner(stub, clones);
		const { id } = await project(stub);
		mac.dropAfter = "take";
		script(["pwd"]);
		const started = await call(stub, `/projects/${id}/sessions`, "POST", { task: "Fix it", machine: "mac" });
		const session = started.body.session as { conversationId: number; branch: string };
		await until(() => clones[SHOP]!.branch === session.branch, "the folder was switched");
		await waitForRunnerGone(stub, MAC.hostname);
		mac = await runner(stub, clones);
		await settle(stub);
		script(["pwd"]);
		await say(stub, session.conversationId);
		expect(mac.calls.at(-1)?.cwd).toBe(SHOP);
		await merged(stub, session.branch);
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

	it("remembers the user's branch while the folder can't be switched back, and does it when it can", async () => {
		const stub = agent("own-stays");
		const clones = { [SHOP]: { branch: "dev", files: {} } as Clone };
		let mac = await runner(stub, clones);
		const { id } = await project(stub);
		script(["pwd"]);
		const session = await start(stub, id);
		clones[SHOP]!.files["notes.md"] = "7:7";
		expect((await stub.fetch(`https://agent/conversations/${session.conversationId}`, { method: "DELETE" })).status).toBeLessThan(300);
		await until(() => mac.did.at(-1) === "return ~/code/shop", "the switch back was tried");
		await settle(stub);
		expect(clones[SHOP]!.branch).toBe(session.branch);
		clones[SHOP]!.files = {};
		mac.socket.close(1001, "lid closed");
		await waitForRunnerGone(stub, MAC.hostname);
		mac = await runner(stub, clones);
		await until(() => clones[SHOP]!.branch === "dev", "the folder is back on dev");
	});

	it("leaves the folder to a user who committed on the session's branch, once the tree is clean", async () => {
		const stub = agent("own-goes-on");
		const clones = { [SHOP]: { branch: "dev", files: {} } as Clone };
		let mac = await runner(stub, clones);
		const { id } = await project(stub);
		script(["pwd"]);
		const session = await start(stub, id);
		clones[SHOP]!.files["notes.md"] = "7:7";
		await merged(stub, session.branch);
		await until(() => mac.did.at(-1) === "return ~/code/shop", "the switch back was tried");
		await settle(stub);
		clones[SHOP]!.files = {};
		clones[SHOP]!.commit = "2";
		mac.socket.close(1001, "lid closed");
		await waitForRunnerGone(stub, MAC.hostname);
		mac = await runner(stub, clones);
		await until(() => inside(stub, (_instance, state) => [...state.storage.kv.list({ prefix: "own-folder:" })].length === 0), "nothing more is kept");
		expect(mac.did).toContain("return ~/code/shop");
		expect(clones[SHOP]!.branch).toBe(session.branch);
	});

	it("hands the user's branch on to the next session, and never takes one of PiTerm's for it", async () => {
		const stub = agent("own-handed-on");
		const mac = await runner(stub, { [SHOP]: { branch: "dev", files: {} } });
		const { id } = await project(stub);
		const states = () => inside(stub, (_instance, state) => [...state.storage.kv.list<{ was?: string }>({ prefix: "own-folder:" })].map(([key, each]) => [Number(key.split(":").at(-1)), each.was]));
		mac.stuck = true;
		script(["pwd"]);
		const one = await start(stub, id, "One");
		await merged(stub, one.branch);
		await until(() => mac.did.at(-1) === "return ~/code/shop", "the switch back was tried");
		script(["pwd"]);
		const two = await start(stub, id, "Two");
		expect(mac.calls.at(-1)?.cwd).toBe(SHOP);
		expect(await states()).toEqual([[two.conversationId, "dev"]]);
		mac.stuck = false;
		await merged(stub, two.branch);
		await until(() => mac.clones[SHOP]!.branch === "dev", "the folder is back on dev");
		// One the user made with such a name is theirs.
		mac.clones[SHOP]!.branch = "pi/mine";
		script(["pwd"]);
		const three = await start(stub, id, "Three");
		await until(async () => (await states()).length === 1, "only the last one's state is there");
		expect(await states()).toEqual([[three.conversationId, "pi/mine"]]);
		await merged(stub, three.branch);
		await until(() => mac.clones[SHOP]!.branch === "pi/mine", "the folder is back on pi/mine");
		// One PiTerm pushed, and nothing is known of what was there before.
		await inside(stub, (instance) => (instance as unknown as { branches: { pushed(repo: string, branches: string[]): void } }).branches.pushed("me/shop", ["pi/long-gone"]));
		mac.clones[SHOP]!.branch = "pi/long-gone";
		script(["pwd"]);
		const four = await start(stub, id, "Four");
		await until(async () => (await states()).some(([conversation]) => conversation === four.conversationId), "the last one has the folder");
		expect(await states()).toEqual([[four.conversationId, "main"]]);
	});

	it("goes back later too when a session was moved to a copy while the folder had changes", async () => {
		const stub = agent("own-moved-stays");
		const clones = { [SHOP]: { branch: "dev", files: {} } as Clone };
		const mac = await runner(stub, clones);
		const { id } = await project(stub);
		script(["pwd"]);
		const session = await start(stub, id);
		clones[SHOP]!.files["notes.md"] = "7:7";
		await call(stub, `/projects/${id}`, "PATCH", { copyOn: ["mac"] });
		script(["pwd"], ["pwd"]);
		await say(stub, session.conversationId);
		expect(mac.calls.at(-1)?.cwd).toBe(copyOf(session));
		expect(clones[SHOP]).toEqual({ branch: session.branch, files: { "notes.md": "7:7" } });
		clones[SHOP]!.files = {};
		await call(stub, `/projects/${id}`, "PATCH", { copyOn: [] });
		script(["pwd"]);
		const next = await start(stub, id, "Next");
		expect(mac.calls.at(-1)?.cwd).toBe(SHOP);
		await merged(stub, next.branch);
		await until(() => clones[SHOP]!.branch === "dev", "the folder is back on dev");
	});

	it("reads where a push goes in the session's checkout, so it needs no card", async () => {
		const stub = agent("own-push");
		const mac = await runner(stub, { [SHOP]: { branch: "dev", files: {} } });
		const { id } = await project(stub);
		for (const [task, cwd] of [["Own", () => SHOP], ["Copy", copyOf]] as const) {
			script(["pwd"]);
			const session = await start(stub, id, task);
			script(["git push origin HEAD"]);
			await say(stub, session.conversationId);
			expect(mac.probed.at(-1)).toBe(cwd(session));
			expect(mac.calls.at(-1)).toMatchObject({ args: ["git push origin HEAD", expect.anything()], cwd: cwd(session) });
			expect((await call(stub, "/approvals")).body.pending).toEqual([]);
		}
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
		// The user's changes beside the run's can't be told apart: no card, another way to do it.
		const staged = script(["git add -A && git commit -m x"]);
		await say(stub, session.conversationId);
		expect(staged.results[0]).toContain("Add your own files by name");
		expect(mac.calls.map((each) => each.args[0])).not.toContain("git add -A && git commit -m x");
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
			{ path: "~/code/old/shop", branch: "main", dirty: true, why: "dirty" },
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

describe("a git repo that appeared while a command ran", () => {
	it("is told once, on Today and by push, until it is gone or cleared", async () => {
		const stub = agent("own-planted-notice");
		const mac = await runner(stub, {});
		const told: { title: string; body: string }[] = [];
		await inside(stub, (instance) => void (instance.notify = async (message: { title: string; body: string }) => void told.push(message)));
		const say = async (machine: { socket: WebSocket }, ...planted: string[]) => {
			machine.socket.send(JSON.stringify(planted.length === 0 ? MAC : { ...MAC, gitGuard: { off: "planted", repos: ["~/code/shop"], planted } }));
			const want = JSON.stringify(planted);
			await until(() => inside(stub, (instance) => JSON.stringify(instance.helloOf("mac")?.gitGuard?.planted ?? []) === want), "the hello was taken");
		};
		const attention = async () => ((await call(stub, "/activity")).body.attention as { id: string; text: string }[]).map((each) => each.id);
		const clear = (id: string) => call(stub, `/activity?id=${encodeURIComponent(id)}`, "DELETE");
		const [x, y] = ["repo:mac:~/code/shop/x", "repo:mac:~/code/shop/y#1"];

		await say(mac, "~/code/shop/x");
		expect(await attention()).toEqual([x]);
		expect(told).toEqual([expect.objectContaining({ body: "If you didn't make ~/code/shop/x, remove it before you use git there. It appeared while a task ran, and has its own hooks or git settings.", url: "/#today" })]);
		await say(mac, "~/code/shop/x", "~/code/shop/y#1");
		await say(mac, "~/code/shop/y#1", "~/code/shop/x");
		expect(told).toHaveLength(2);
		// One removed goes by itself; one cleared isn't told again while it is there.
		await say(mac, "~/code/shop/y#1");
		expect(await attention()).toEqual([y]);
		expect((await clear(y)).status).toBe(200);
		expect((await clear(y)).status).toBe(404);
		await say(mac, "~/code/shop/x", "~/code/shop/y#1");
		expect(await attention()).toEqual([x]);
		expect(told).toHaveLength(3);
		// The runner starts again and no longer knows it: it stays until the user clears it.
		mac.socket.close(1001, "restart");
		await waitForRunnerGone(stub, MAC.hostname);
		const next = await runner(stub, {});
		expect(await attention()).toEqual([x]);
		expect((await clear(x)).status).toBe(200);
		await say(next);
		await say(next, "~/code/shop/x");
		expect(told).toHaveLength(4);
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

	it("says a runner with too many repos has too many, not that it is old, and keeps a session already in the folder", async () => {
		const stub = agent("own-many");
		const many = { ...OLD, gitGuard: { off: "many" } } as unknown as RunnerHello;
		const clones = { [SHOP]: { branch: "dev", files: {} } as Clone };
		let mac = await runner(stub, clones);
		const { id } = await project(stub);
		const seen = script(["pwd"]);
		const session = await start(stub, id);
		expect(seen.system).toContain("Git's config and remotes can't be changed there");
		mac.socket.close(1001, "restart");
		await waitForRunnerGone(stub, MAC.hostname);
		mac = await runner(stub, clones, many);
		script(["pwd"]);
		await say(stub, session.conversationId);
		expect(mac.did.slice(0, 1)).toEqual(["check ~/code/shop"]);
		expect(mac.calls.map((each) => each.cwd)).toEqual([SHOP]);
		script(["pwd"]);
		const next = await start(stub, id, "Next");
		expect(await checkout(stub, next.conversationId)).toMatchObject({ own: false, why: "many" });
		expect((await call(stub, `/projects/${id}/folders`)).body.runners[0]).toMatchObject({ guardsGit: false, why: "many" });
	});

	const naming = (off: string, repos: string[]) => ({ ...MAC, gitGuard: { off, repos } }) as unknown as RunnerHello;

	it("works in the repos that are guarded, and copies those the runner names, with the reason", async () => {
		const stub = agent("own-named");
		const old = `${HOME}/code/old/shop`;
		const clones: Record<string, Clone> = { [SHOP]: { branch: "dev", files: {} }, [old]: { branch: "dev", files: {} } };
		const mac = await runner(stub, clones, naming("many", ["~/code/Shop"]));
		const { id } = await project(stub);
		script(["pwd"]);
		await start(stub, id);
		// The shorter path is the named one.
		expect(mac.calls.at(-1)?.cwd).toBe(old);
		const listed = (await call(stub, `/projects/${id}/folders`)).body.runners[0];
		expect(listed.clones.map((each: { path: string; why?: string }) => [each.path, each.why])).toEqual([["~/code/shop", "many"], ["~/code/old/shop", "busy"]]);
		// Set by hand, it is copied all the same.
		await call(stub, `/projects/${id}`, "PATCH", { localPaths: { mac: "~/code/shop" } });
		expect((await call(stub, `/projects/${id}/folders`)).body.runners[0].folder).toBeUndefined();
		const seen = script(["pwd"]);
		const copied = await start(stub, id, "Two");
		expect(mac.calls.at(-1)?.cwd).toBe(copyOf(copied));
		expect(seen.results[0]).toContain("too many repos on the machine to protect this one");
		expect(await checkout(stub, copied.conversationId)).toMatchObject({ own: false, why: "many" });
		expect(clones[SHOP]).toEqual({ branch: "dev", files: {} });
	});

	it("keeps a session in a folder named for too many repos, and moves it out of one with a planted repo", async () => {
		const stub = agent("own-planted");
		const clones = { [SHOP]: { branch: "dev", files: {} } as Clone };
		let mac = await runner(stub, clones);
		const { id } = await project(stub);
		script(["pwd"]);
		const session = await start(stub, id);
		const again = async (hello: RunnerHello) => {
			mac.socket.close(1001, "restart");
			await waitForRunnerGone(stub, MAC.hostname);
			mac = await runner(stub, clones, hello);
			const seen = script(["git commit -m x"], ["pwd"]);
			await say(stub, session.conversationId);
			return seen;
		};
		await again(naming("many", ["~/code/shop"]));
		expect(mac.calls.map((each) => each.cwd)).toEqual([SHOP, SHOP]);
		const seen = await again(naming("planted", ["~/code/shop"]));
		expect(seen.results[0]).toContain("a repo in it could run programs on the user's machine");
		expect(mac.calls.map((each) => [each.args[0], each.cwd])).toEqual([["pwd", copyOf(session)]]);
		expect(mac.scripts.find((each) => each.includes("git clone --quiet"))).toContain(`from='${SHOP}'`);
		expect(await checkout(stub, session.conversationId)).toMatchObject({ own: false, why: "planted" });
		await until(() => clones[SHOP]!.branch === "dev", "the folder is back on dev");
	});

	it("uses no folder set by hand while a planted repo can't be named", async () => {
		const stub = agent("own-planted-all");
		const mac = await runner(stub, { [SHOP]: { branch: "dev", files: {} } }, { ...OLD, gitGuard: { off: "planted" } } as unknown as RunnerHello);
		const { id } = await project(stub);
		await call(stub, `/projects/${id}`, "PATCH", { localPaths: { mac: "~/code/shop" } });
		script(["pwd"]);
		const session = await start(stub, id);
		expect(mac.calls.map((each) => each.cwd)).toEqual([copyOf(session)]);
		expect(await checkout(stub, session.conversationId)).toMatchObject({ own: false, why: "planted" });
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
