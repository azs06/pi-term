import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { ChatMachine, ServerToClient } from "../src/clients.ts";
import type { RunnerHello } from "../src/runner/protocol.ts";
import { hello, mintReservedToken, mintRunnerToken, openRunnerSocket, waitForRunner, waitForRunnerGone } from "./helpers.ts";

/*
 * The app's and pt's view of machines (docs/multi-device.md, PR4): the `machine` frame a chat's socket is sent (where
 * its tools run, and who relays its models), the user's move of a chat (POST /conversations/<id>/machine, use_machine's
 * own path), a new primary, /git's clones on the other machines, /browse saying which machine listed its folders, and
 * Usage by machine.
 */

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
const CODEX_ID = "openai-codex/gpt-6-sol";

/** A relayed model the picker offers here (MODEL_CHOICES, through the relay): the first the server lists. */
async function relayedChoice(stub: DurableObjectStub): Promise<string> {
	const { machine } = (await (await stub.fetch("https://agent/conversations/main/machine")).json()) as { machine: ChatMachine };
	const value = Object.keys(machine.relay)[0];
	if (value === undefined) throw new Error("no relayed model offered");
	return value;
}

beforeEach(() => {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "tools" }, memory: { settleMs: 0 }, cloud: { start: async () => {}, touch: async () => {} } };
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function inside<R>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => R | Promise<R>): Promise<R> {
	const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => unknown) => Promise<unknown>;
	return run(stub, fn) as Promise<R>;
}
const kvGet = (stub: DurableObjectStub, key: string) => inside(stub, (_instance, state) => state.storage.kv.get(key));
const kvPut = (stub: DurableObjectStub, key: string, value: unknown) => inside(stub, (_instance, state) => state.storage.kv.put(key, value));

/** A machine of the user's that answers checks and calls (with nothing), and relays `models`; `token` if minted already. */
async function machine(stub: DurableObjectStub, runnerId: string, extra: Partial<RunnerHello> = {}, token?: string) {
	const socket = await openRunnerSocket(stub, runnerId, token);
	socket.addEventListener("message", (event) => {
		if (event.data === "pong") return;
		const frame = JSON.parse(event.data as string);
		if (frame.type === "check") socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: null }));
		if (frame.type === "call") socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: { exitCode: 0 } }));
	});
	const greeting = hello(runnerId, { checks: true, ...extra });
	socket.send(JSON.stringify(greeting));
	await waitForRunner(stub, greeting.hostname);
	return { socket, hostname: greeting.hostname };
}

/** The app's socket: every frame it was sent, and a wait for one. */
async function client(stub: DurableObjectStub) {
	const response = await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } });
	const socket = response.webSocket!;
	socket.accept();
	const received: ServerToClient[] = [];
	socket.addEventListener("message", (event) => void received.push(JSON.parse(event.data as string)));
	const machines = () => received.filter((m): m is Extract<ServerToClient, { type: "machine" }> => m.type === "machine");
	const next = async (match: (machine: ChatMachine | null) => boolean) => {
		for (let i = 0; i < 300; i++) {
			const found = machines().findLast((m) => match(m.machine));
			if (found !== undefined) return found.machine;
			await sleep(10);
		}
		throw new Error(`no such machine frame: ${JSON.stringify(machines().at(-1))}`);
	};
	return { socket, received, machines, next };
}

async function move(stub: DurableObjectStub, body: unknown, chat: number | "main" = "main") {
	const response = await stub.fetch(`https://agent/conversations/${chat}/machine`, { method: "POST", body: JSON.stringify(body) });
	return { status: response.status, body: (await response.json()) as any };
}

describe("the machine frame", () => {
	it("says the Mac with one Mac and the cloud machine, and relays its models through it", async () => {
		const stub = agent("ui-frame-one-mac");
		const model = await relayedChoice(stub);
		await machine(stub, "mac", { models: [model] });
		const app = await client(stub);
		const view = await app.next((m) => m !== null);
		expect(view).toMatchObject({ machine: "mac", home: "mac", work: "mac", why: "home", pref: "primary" });
		// Each relayed model the picker offers, and the machine that relays it for this chat.
		const relayed = Object.entries(view!.relay);
		expect(view!.relay[model]).toBe("mac");
		expect(relayed.filter(([value]) => value !== model).every(([, by]) => by === null)).toBe(true);
		const { machine: got } = (await (await stub.fetch("https://agent/conversations/main/machine")).json()) as { machine: ChatMachine };
		expect(got).toEqual(view);
		app.socket.close();
	});

	it("follows the relay order, not a guess: the chat's machine relays first, then the primary", async () => {
		const stub = agent("ui-frame-relay");
		const model = await relayedChoice(stub);
		await machine(stub, "mac", { models: [model] });
		await mintRunnerToken(stub, "work", { name: "Work laptop" });
		await machine(stub, "work", { models: [model] });
		// The chat moved to the work machine: it relays there first, though the Mac is primary and relays it too.
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "work", at: Date.now() });
		const app = await client(stub);
		expect((await app.next((m) => m !== null))!.relay[model]).toBe("work");
		// A Restricted machine never relays.
		await stub.fetch("https://agent/runner-tokens", { method: "PATCH", body: JSON.stringify({ runnerId: "work", preset: "restricted" }) });
		expect((await app.next((m) => m?.relay[model] === "mac"))!.relay[model]).toBe("mac");
		app.socket.close();
	});

	it("is sent again when the primary changes, and says a chat following it uses the new one", async () => {
		const stub = agent("ui-frame-primary");
		await machine(stub, "mac");
		await mintRunnerToken(stub, "work", { name: "Work laptop" });
		await machine(stub, "work");
		const app = await client(stub);
		expect(await app.next((m) => m !== null)).toMatchObject({ machine: "mac", pref: "primary" });
		const response = await stub.fetch("https://agent/runner-tokens", { method: "PATCH", body: JSON.stringify({ runnerId: "work", primary: true }) });
		expect(await response.json()).toMatchObject({ runnerId: "work", primary: true });
		expect(await app.next((m) => m?.machine === "work")).toMatchObject({ machine: "work", home: "work", pref: "primary" });
		app.socket.close();
	});
});

describe("the user's move of a chat", () => {
	it("asks use_machine's question before a move to another machine, and moves once the user says yes", async () => {
		const stub = agent("ui-move-other");
		await machine(stub, "mac");
		await mintRunnerToken(stub, "work", { name: "Work laptop", preset: "restricted" });
		await machine(stub, "work");
		const app = await client(stub);
		await app.next((m) => m !== null);
		const asked = await move(stub, { machine: "work" });
		expect(asked.status).toBe(200);
		expect(asked.body.ask).toEqual({
			what: "Move this chat to Work laptop?",
			detail: "This chat's later runs will use Work laptop instead of Mac, until it is moved again.\nWork laptop is Restricted: only the agent's file and shell tools run there (no GitHub, workspace sync or Artifacts).\nFiles, clones and processes don't move with the chat.",
		});
		expect(await kvGet(stub, "machine-pref")).toBeUndefined();
		const moved = await move(stub, { machine: "Work laptop", approved: true });
		expect(moved).toMatchObject({ status: 200, body: { moved: "work", machine: { home: "work", pref: "pin" } } });
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "work" });
		// The agent is told at its next tool call that the user moved it, not that it did.
		expect(await kvGet(stub, "machine-move:1")).toEqual({ to: "work", why: "the user moved it there in the app" });
		expect(await app.next((m) => m?.home === "work")).toMatchObject({ machine: "work", pref: "pin" });
		// No card was asked: the sheet's question was the approval.
		const pending = (await (await stub.fetch("https://agent/approvals")).json()) as { pending: unknown[] };
		expect(pending.pending).toEqual([]);
		// The primary by name: the user's own move asks nothing, and the chat is put on it (it stays there while it sleeps).
		expect(await move(stub, { machine: "primary" })).toMatchObject({ status: 200, body: { moved: "mac" } });
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "mac" });
		// Automatic: it follows the primary again, with no machine of its own.
		expect(await move(stub, { machine: "auto" })).toMatchObject({ status: 200, body: { moved: "auto", machine: { pref: "primary", home: "mac" } } });
		expect(await kvGet(stub, "machine-pref")).toBeUndefined();
		app.socket.close();
	});

	it("refuses what use_machine refuses: an unknown machine, an open project, a Restricted machine for a coding session", async () => {
		const stub = agent("ui-move-refused");
		await machine(stub, "mac");
		await mintRunnerToken(stub, "office", { preset: "restricted", name: "Office PC" });
		await machine(stub, "office");
		expect(await move(stub, { machine: "toaster" })).toEqual({ status: 404, body: { error: 'There is no machine "toaster".' } });
		expect((await move(stub, {})).status).toBe(400);
		await inside(stub, (instance) => {
			instance.projects.openId = () => "p1";
			instance.projects.opened = () => ({ id: "p1", name: "Site" });
		});
		expect(await move(stub, { machine: "office", approved: true })).toEqual({ status: 409, body: { error: 'The project "Site" is open, which keeps this chat on the cloud machine. Close it to move the chat.' } });
		await inside(stub, (instance) => {
			instance.projects.openId = () => undefined;
			instance.projects.opened = () => undefined;
			instance.conversations.isSession = () => true;
		});
		expect(await move(stub, { machine: "office", approved: true })).toEqual({ status: 409, body: { error: "Office PC is Restricted (no GitHub), and a coding session pushes its branch through GitHub, so it can't move there." } });
		expect(await kvGet(stub, "machine-pref")).toBeUndefined();
	});

	it("off the cloud machine, asks the agent to make the move, whose card copies the cloud machine's work first", async () => {
		const stub = agent("ui-move-off-cloud");
		await machine(stub, "mac");
		await mintRunnerToken(stub, "work", { name: "Work laptop" });
		await machine(stub, "work");
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "cloud", at: Date.now() });
		faux.setResponses([fauxAssistantMessage("I'll ask.")]);
		const handed = await move(stub, { machine: "mac" });
		expect(handed).toMatchObject({ status: 202, body: { handoff: true } });
		let said = "";
		for (let i = 0; i < 300 && !said.includes("use_machine"); i++) {
			const messages = (await (await stub.fetch("https://agent/context")).json()) as { role: string; content: unknown }[];
			const user = messages.findLast((m) => m.role === "user");
			said = typeof user?.content === "string" ? user.content : JSON.stringify(user?.content ?? "");
			await sleep(10);
		}
		expect(said).toContain('Call use_machine with machine "mac" now');
		// Nothing moved yet: the agent's call asks the user, with the hand-off.
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "cloud" });
	});
});

describe("other routes with several machines", () => {
	it("lists the other awake machines' clones on /git, names each machine, and says which machine /browse listed", async () => {
		const stub = agent("ui-git-others");
		const folders = { access: { folders: [{ path: "~/src", access: "read" as const }] } };
		await machine(stub, "mac", folders);
		await mintRunnerToken(stub, "work", { name: "Work laptop" });
		await machine(stub, "work", { home: "/home/me", ...folders });
		const git = (await (await stub.fetch("https://agent/git")).json()) as { runnerId: string; name: string; others: { runnerId: string; name: string; repos: unknown[] }[] };
		// The Mac with no name of its own is "Mac", as the Machines list calls it, not its hostname.
		expect(git).toMatchObject({ runnerId: "mac", name: "Mac", others: [{ runnerId: "work", name: "Work laptop", repos: [] }] });
		// One machine named by ?runner= is read alone, as before.
		expect(await (await stub.fetch("https://agent/git?runner=work")).json()).not.toHaveProperty("others");
		const roots = (await (await stub.fetch("https://agent/browse")).json()) as { runnerId: string; machine: string };
		expect(roots).toMatchObject({ runnerId: "mac", machine: "Mac" });
		// Read from the other machine, the Mac is among the others by that name too.
		await stub.fetch("https://agent/runner-tokens", { method: "PATCH", body: JSON.stringify({ runnerId: "work", primary: true }) });
		expect(await (await stub.fetch("https://agent/git")).json()).toMatchObject({ runnerId: "work", others: [{ runnerId: "mac", name: "Mac" }] });
	});

	it("keeps /git as it was with one Mac", async () => {
		const stub = agent("ui-git-one");
		await machine(stub, "mac");
		const git = await (await stub.fetch("https://agent/git")).json();
		expect(git).not.toHaveProperty("others");
		expect(git).not.toHaveProperty("name");
	});

	it("takes the clones of no Restricted machine for the user's GitHub projects, read first or among the others", async () => {
		const stub = agent("ui-git-restricted-seen");
		/** A machine with one folder, a clone of `repo`. */
		const cloned = async (runnerId: string, repo: string, token?: string) => {
			const socket = await openRunnerSocket(stub, runnerId, token);
			socket.addEventListener("message", (event) => {
				if (event.data === "pong") return;
				const frame = JSON.parse(event.data as string);
				if (frame.type === "check") socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: null }));
				if (frame.type !== "call") return;
				socket.send(JSON.stringify({ type: "output", id: frame.id, text: `# toplevel /home/me/src/app\n# origin git@github.com:${repo}.git\n# branch.head main\n` }));
				socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: { exitCode: 0 } }));
			});
			const greeting = hello(runnerId, { checks: true, home: "/home/me", access: { folders: [{ path: "~/src", access: "read" }] } });
			socket.send(JSON.stringify(greeting));
			await waitForRunner(stub, greeting.hostname);
		};
		await cloned("mac", "me/app");
		// Seen while it was Personal, then made Restricted.
		await cloned("office", "corp/secret", await mintRunnerToken(stub, "office", { name: "Office PC" }));
		await stub.fetch("https://agent/git");
		expect((await inside(stub, (instance) => instance.projects.seenRepos())).sort()).toEqual(["corp/secret", "me/app"]);
		await stub.fetch("https://agent/runner-tokens", { method: "PATCH", body: JSON.stringify({ runnerId: "office", preset: "restricted" }) });
		await stub.fetch("https://agent/git");
		expect(await inside(stub, (instance) => instance.projects.seenRepos())).toEqual(["me/app"]);
		// Read on its own, the same.
		await stub.fetch("https://agent/git?runner=office");
		expect(await inside(stub, (instance) => instance.projects.seenRepos())).toEqual(["me/app"]);
	});

	it("sums Usage by the machine that relayed each call", async () => {
		const stub = agent("ui-usage-machines");
		await inside(stub, (instance) => {
			const at = Date.now();
			const call = { at, source: "chat", input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0, listCost: 0.01 };
			instance.usage.record({ ...call, model: CODEX_ID, id: "a", machine: "work" });
			instance.usage.record({ ...call, model: CODEX_ID, id: "b", machine: "work" });
			instance.usage.record({ ...call, model: CODEX_ID, id: "c", machine: "mac" });
			instance.usage.record({ ...call, model: "anthropic/claude", id: "d", cost: 0.02, listCost: 0 });
		});
		const report = (await (await stub.fetch("https://agent/usage?days=7")).json()) as { machines: { machine: string; calls: number }[] };
		expect(report.machines.map((m) => [m.machine, m.calls])).toEqual([
			["work", 2],
			["mac", 1],
		]);
	});
});

it("asleep machines keep their place in the view: a chat that follows the primary goes to the cloud machine", async () => {
	const stub = agent("ui-frame-asleep");
	const mac = await machine(stub, "mac");
	await mintRunnerToken(stub, "work", { name: "Work laptop" });
	await machine(stub, "work");
	const app = await client(stub);
	await app.next((m) => m?.machine === "mac");
	mac.socket.close(1001, "lid closed");
	await waitForRunnerGone(stub, mac.hostname);
	expect(await app.next((m) => m?.machine !== "mac")).toMatchObject({ machine: "cloud", home: "mac", why: "asleep", pref: "primary" });
	app.socket.close();
});

it("a chat put on a machine stays there in the view while it sleeps, never the cloud machine by itself", async () => {
	const stub = agent("ui-frame-asleep-pinned");
	const mac = await machine(stub, "mac");
	await mintRunnerToken(stub, "work", { name: "Work laptop" });
	await machine(stub, "work");
	await kvPut(stub, "machine-pref", { kind: "pin", machine: "mac", at: Date.now() });
	const app = await client(stub);
	await app.next((m) => m?.machine === "mac" && m.why === "home");
	mac.socket.close(1001, "lid closed");
	await waitForRunnerGone(stub, mac.hostname);
	expect(await app.next((m) => m?.why !== "home")).toMatchObject({ machine: "mac", home: "mac", why: "offline", pref: "pin" });
	app.socket.close();
});

describe("the user's move, against use_machine's rules and the chat's state", () => {
	it("asks before moving to a Restricted Mac when no machine is Personal, and says it is Restricted", async () => {
		const stub = agent("ui-move-all-restricted");
		await machine(stub, "mac");
		await mintRunnerToken(stub, "office", { name: "Office PC", preset: "restricted" });
		await machine(stub, "office");
		await stub.fetch("https://agent/runner-tokens", { method: "PATCH", body: JSON.stringify({ runnerId: "mac", preset: "restricted" }) });
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "office", at: Date.now() });
		// No primary: the Mac is no free move, though it is the stand-in.
		const asked = await move(stub, { machine: "mac" });
		expect(asked).toMatchObject({ status: 200, body: { ask: { what: "Move this chat to Mac?" } } });
		expect(asked.body.ask.detail).toContain("Mac is Restricted");
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "office" });
		// Said yes: pinned there, with no card.
		expect(await move(stub, { machine: "mac", approved: true })).toMatchObject({ status: 200, body: { moved: "mac" } });
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "mac" });
	});

	it("sends the chat's machine again when a project opens and closes", async () => {
		const stub = agent("ui-frame-project");
		await machine(stub, "mac");
		await mintRunnerToken(stub, "work", { name: "Work laptop" });
		await machine(stub, "work");
		const app = await client(stub);
		await app.next((m) => m !== null && m.locked === undefined);
		const created = await stub.fetch("https://agent/projects", { method: "POST", body: JSON.stringify({ kind: "folder", name: "Taxes" }) });
		const { project } = (await created.json()) as { project: { id: string } };
		await stub.fetch(`https://agent/projects/${project.id}/open`, { method: "POST" });
		expect(await app.next((m) => m?.locked === "project")).toMatchObject({ machine: "cloud", why: "project" });
		await stub.fetch(`https://agent/projects/${project.id}/close`, { method: "POST" });
		expect(await app.next((m) => m !== null && m.locked === undefined)).toMatchObject({ machine: "mac", why: "home" });
		app.socket.close();
	});

	it("moves an agent's chat while its scheduled check runs, or a run a watch woke: the user's move isn't the run's", async () => {
		const stub = agent("ui-move-unattended");
		await machine(stub, "mac");
		await mintRunnerToken(stub, "work", { name: "Work laptop" });
		await machine(stub, "work");
		await inside(stub, (instance) => {
			instance.unattended = async () => true;
			instance.watchWoken = async () => true;
		});
		expect(await move(stub, { machine: "work", approved: true })).toMatchObject({ status: 200, body: { moved: "work" } });
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "work" });
	});

	it("doesn't move an agent that runs nothing on a machine, which has no use_machine to come back with", async () => {
		const stub = agent("ui-move-no-tools");
		await machine(stub, "mac");
		await mintRunnerToken(stub, "work", { name: "Work laptop" });
		await machine(stub, "work");
		const make = async (extensions: string[]) => {
			const response = await stub.fetch("https://agent/agents", { method: "POST", body: JSON.stringify({ name: `Agent ${extensions.join(" ")}`, avatar: "A", purpose: "test", model: { provider: "faux", modelId: "tools" }, extensions }) });
			expect(response.status).toBe(201);
			return ((await response.json()) as { conversationId: number }).conversationId;
		};
		const web = await make(["web"]);
		const { machine: view } = (await (await stub.fetch(`https://agent/conversations/${web}/machine`)).json()) as { machine: ChatMachine };
		expect(view.locked).toBe("tools");
		expect(await move(stub, { machine: "cloud" }, web)).toEqual({ status: 409, body: { error: "This agent has no files and shell tools, so it isn't moved between machines." } });
		expect(await kvGet(stub, `machine-pref:${web}`)).toBeUndefined();
		// One with Claude Code but no files and shell: where Claude Code runs is the agent's to name, and the refusal says so.
		const claude = await make(["claude-code"]);
		expect(await move(stub, { machine: "work" }, claude)).toEqual({
			status: 409,
			body: { error: "This agent has no files and shell tools, so it isn't moved between machines. Its Claude Code runs on the primary machine, or the one it names: ask it in the chat." },
		});
		// One with files and shell moves as any chat does.
		const shell = await make(["coding-tools"]);
		const { machine: its } = (await (await stub.fetch(`https://agent/conversations/${shell}/machine`)).json()) as { machine: ChatMachine };
		expect(its.locked).toBeUndefined();
		expect(await move(stub, { machine: "cloud" }, shell)).toMatchObject({ status: 200, body: { moved: "cloud" } });
	});

	it("hands off the cloud machine's work to a machine awake only, saying so before any turn is spent", async () => {
		const stub = agent("ui-move-handoff-rules");
		await machine(stub, "mac");
		await mintRunnerToken(stub, "work", { name: "Work laptop" });
		await machine(stub, "work");
		await mintRunnerToken(stub, "box", { name: "Linux box" });
		// The chat's work kept on the cloud machine, and the machine asked asleep: nothing could be copied to it.
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "cloud", at: Date.now() });
		expect(await move(stub, { machine: "box", approved: true })).toEqual({ status: 409, body: { error: "Linux box is asleep, and this chat's work on the cloud machine is copied to it before the chat moves. Try again once it is awake." } });
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "cloud" });
	});

	it("moves a chat whose run is on a cloud machine that keeps nothing with no hand-off: the run finishes there", async () => {
		const stub = agent("ui-move-handoff-unkept");
		await machine(stub, "mac");
		await mintRunnerToken(stub, "work", { name: "Work laptop" });
		await machine(stub, "work");
		await inside(stub, (instance) => {
			Object.defineProperty(instance, "keepsWorkspace", { get: () => false });
			instance.currentRun = async () => 7;
		});
		await kvPut(stub, "pinned-runner", { runnerId: "cloud", run: 7 });
		const moved = await move(stub, { machine: "work", approved: true });
		expect(moved).toMatchObject({ status: 200, body: { moved: "work" } });
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pin", machine: "work" });
	});

	it("moves a thread on its own, and refuses a chat that isn't there or a method it doesn't take", async () => {
		const stub = agent("ui-move-thread");
		await machine(stub, "mac");
		await mintRunnerToken(stub, "work", { name: "Work laptop" });
		await machine(stub, "work");
		const { id } = (await (await stub.fetch("https://agent/conversations", { method: "POST", body: JSON.stringify({ kind: "thread" }) })).json()) as { id: number };
		expect(await move(stub, { machine: "work", approved: true }, id)).toMatchObject({ status: 200, body: { moved: "work", machine: { home: "work", pref: "pin" } } });
		expect(await kvGet(stub, `machine-pref:${id}`)).toMatchObject({ kind: "pin", machine: "work" });
		// Main's own machine is untouched.
		expect(await kvGet(stub, "machine-pref")).toBeUndefined();
		expect((await move(stub, { machine: "work" }, 9999)).status).toBe(404);
		expect((await stub.fetch("https://agent/conversations/main/machine", { method: "PUT", body: "{}" })).status).toBe(405);
	});
});

/*
 * A move off the cloud machine while a run is under way there (docs/multi-device.md, Moves): one the run keeps the chat
 * there for (choose writes its fallback once the start is up) waits for that, then is the hand-off; one the run keeps
 * nothing for (an agent's scheduled check, or a cloud machine that keeps nothing) is for the next run, and stands.
 * Never "moved", then overwritten.
 */
describe("the user's move while a run is on the cloud machine", () => {
	/** The Mac (primary) asleep, a Restricted box awake (never offered on a fallback card), the cloud's runner connected. */
	async function asleepWithCloud(name: string) {
		const stub = agent(name);
		await mintRunnerToken(stub, "mac");
		await machine(stub, "box", {}, await mintRunnerToken(stub, "box", { name: "Linux box", preset: "restricted" }));
		await machine(stub, "cloud", {}, await mintReservedToken(stub, "cloud"));
		return stub;
	}

	/** Run 7 chooses the cloud machine, whose start waits on the gate; `during` runs while it is starting. */
	async function startOnCloud<T>(instance: any, state: DurableObjectState, during: () => Promise<T>): Promise<T> {
		const kv = state.storage.kv;
		instance.currentRun = async () => 7;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		instance.startCloud = async () => (await gate, { up: true });
		const chosen = instance.choose(1, 7, undefined);
		for (let i = 0; i < 200 && kv.get<{ runnerId: string }>("pinned-runner")?.runnerId !== "cloud"; i++) await sleep(5);
		const out = await during();
		release();
		await chosen;
		return out;
	}

	const post = async (instance: any, body: unknown) => {
		const response: Response = await instance.fetch(new Request("https://agent/conversations/main/machine", { method: "POST", body: JSON.stringify(body) }));
		return { status: response.status, body: (await response.json()) as any };
	};

	it("refuses a move while the run's cloud machine is starting, rather than say moved and have the start overwrite it", async () => {
		const stub = await asleepWithCloud("ui-move-during-cloud-start");
		const out = await inside(stub, async (instance, state) => {
			const kv = state.storage.kv;
			const during = await startOnCloud(instance, state, async () => ({ answer: await post(instance, { machine: "box", approved: true }), pref: kv.get("machine-pref") }));
			return { ...during, afterStart: kv.get("machine-pref"), view: instance.chatMachine(1) };
		});
		expect(out.answer).toEqual({ status: 409, body: { error: "The cloud machine is starting for this chat's run. Try again in a minute: the move then copies this chat's work from it first." } });
		expect(out.pref).toBeUndefined();
		// Up, the run keeps the chat there, and the sheet's next move is the hand-off.
		expect(out.afterStart).toMatchObject({ kind: "fallback", machine: "cloud", from: "mac" });
		expect(out.view).toMatchObject({ handoff: true });
	});

	it("moves an agent's chat during its scheduled check on the cloud machine for the next run, with no hand-off, and the move stands", async () => {
		const stub = await asleepWithCloud("ui-move-check-on-cloud");
		const out = await inside(stub, async (instance, state) => {
			const kv = state.storage.kv;
			instance.unattended = async () => true;
			const during = await startOnCloud(instance, state, () => post(instance, { machine: "box", approved: true }));
			const afterStart = kv.get("machine-pref");
			// The check is up on the cloud machine and keeps nothing there: back to the primary is a plain move too.
			const back = await post(instance, { machine: "primary" });
			return { during, afterStart, back, pref: kv.get("machine-pref") };
		});
		expect(out.during).toMatchObject({ status: 200, body: { moved: "box" } });
		expect(out.afterStart).toMatchObject({ kind: "pin", machine: "box" });
		expect(out.back).toMatchObject({ status: 200, body: { moved: "mac" } });
		expect(out.back.body.handoff).toBeUndefined();
		expect(out.pref).toMatchObject({ kind: "pin", machine: "mac" });
	});

	it("keeps a move use_machine made while the run's cloud machine started, rather than overwrite it with the run's fallback", async () => {
		const stub = await asleepWithCloud("ui-move-kept-over-start");
		const out = await inside(stub, async (instance, state) => {
			const kv = state.storage.kv;
			const moved = await startOnCloud(instance, state, async () => {
				// Still starting: the agent's own use_machine is refused by the rule that gives the user's move its 409.
				const starting: { text: string; isError?: boolean } = await instance.useMachine(1, "box", false, "t0", undefined);
				const untouched = kv.get("machine-pref");
				// The machine's hello lands before choose() writes its fallback: the user's move then is a plain one, and stands.
				kv.put("cloud-up-at", Date.now());
				const late: { text: string; isError?: boolean } = await instance.useMachine(1, "box", false, "t1", undefined, true);
				return { starting, untouched, late };
			});
			return { moved, pref: kv.get("machine-pref"), move: kv.get("machine-move:1") };
		});
		expect(out.moved.starting).toMatchObject({ isError: true, text: expect.stringContaining("This run's tools are moving to the cloud machine (it is starting, about a minute)") });
		expect(out.moved.untouched).toBeUndefined();
		expect(out.moved.late.isError).toBeUndefined();
		expect(out.pref).toMatchObject({ kind: "pin", machine: "box" });
		// The next run's first tool result says the chat moved, and why.
		expect(out.move).toEqual({ to: "box", why: "the user moved it there in the app" });
	});

	it("tells the app once the run's start keeps the chat on the cloud machine, not when the run ends", async () => {
		const stub = await asleepWithCloud("ui-frame-during-run");
		const app = await client(stub);
		expect(await app.next((m) => m !== null)).not.toHaveProperty("handoff");
		await inside(stub, (instance, state) => startOnCloud(instance, state, async () => {}));
		// The run is still under way (run 7): the sheet's next move is the hand-off, and it says so.
		expect(await app.next((m) => m?.handoff === true)).toMatchObject({ machine: "cloud", pref: "fallback" });
		app.socket.close();
	});
});
