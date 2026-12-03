import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { cloudTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import { type AgentStub, type CloudFlush, IDLE_STOP_MS, idleAlarmAt, type KeptNotes, MAX_LIFETIME_MS, outlived, type StopMark, type StopState, stopIdle, stopTiming } from "../src/cloud/box.ts";
import type { Env } from "../src/index.ts";
import type { NotesFrame, NotesKeepFrame, RunnerHello } from "../src/runner/protocol.ts";
import { mintReservedToken, openRunnerSocket, waitForRunner } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
let issued = 0;
/** How minting the next credentials goes: as usual, failing (an Artifacts outage), or never answering. */
let mint: "ok" | "throw" | "hang" = "ok";

beforeEach(() => {
	issued = 0;
	mint = "ok";
	cloudTiming.flushMs = 60_000;
	cloudTiming.keepFlushMs = 120_000;
	cloudTiming.mintMs = 15_000;
	stopTiming.busyMs = 30_000;
	stopTiming.flushMs = 150_000;
	stopTiming.saveMs = 20 * 60_000;
	stopTiming.noticeMs = 30_000;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model: { provider: "faux", modelId: "tools" },
			cloud: { start: async () => {}, touch: async () => {} },
			notes: {
				credentials: async () => {
					if (mint === "throw") throw new Error("Artifacts is down");
					if (mint === "hang") await new Promise(() => {});
					return {
						remote: "https://artifacts.example/git/pi-term/notes.git",
						token: `token-${++issued}`,
						expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
					};
				},
			},
		};
	});
});

const git = { name: "Md. Atiquzzaman Soikat", email: "user@example.com" };
const hello = (runnerId: string, extra: Partial<RunnerHello> = {}): RunnerHello => ({
	type: "hello",
	runnerId,
	hostname: `${runnerId}-host`,
	platform: "darwin",
	home: "/Users/test",
	version: "test",
	...extra,
});

/** A fake runner that keeps every notes frame it is sent (keep-only ones too) and answers calls with success. */
async function runner(stub: DurableObjectStub, h: RunnerHello) {
	// pi-term mints the cloud machine's credential itself; the user can't.
	const socket = await openRunnerSocket(stub, h.runnerId, h.runnerId === "cloud" ? await mintReservedToken(stub) : undefined);
	const notes: (NotesFrame | (NotesKeepFrame & Partial<NotesFrame>))[] = [];
	socket.addEventListener("message", (event) => {
		const frame = JSON.parse(event.data as string);
		if (frame.type === "notes" || frame.type === "notes-keep") notes.push(frame);
		if (frame.type === "call") socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: { exitCode: 0 } }));
	});
	socket.send(JSON.stringify(h));
	await waitForRunner(stub, h.hostname);
	const until = async (count: number) => {
		for (let i = 0; i < 200 && notes.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		return notes;
	};
	return { socket, notes, until, send: (frame: unknown) => socket.send(JSON.stringify(frame)) };
}

it("gives a connecting runner notes credentials and the user's identity, and asks it to sync", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("notes-hello"));
	const mac = await runner(stub, hello("mac", { git }));
	const [frame] = await mac.until(1);
	expect(frame).toMatchObject({ type: "notes", remote: "https://artifacts.example/git/pi-term/notes.git", token: "token-1", author: git, sync: true });

	mac.send({ type: "notes-request" });
	expect((await mac.until(2))[1]).toMatchObject({ token: "token-2", sync: false });
});

it("sends no credentials until the user's git identity is known, so commits are never anonymous", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("notes-no-identity"));
	const cloud = await runner(stub, hello("cloud", { platform: "linux" }));
	cloud.send({ type: "notes-request" });
	await new Promise((resolve) => setTimeout(resolve, 100));
	expect(cloud.notes).toEqual([]);
});

it("asks the other machine to pull after a push", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("notes-nudge"));
	const mac = await runner(stub, hello("mac", { git }));
	const cloud = await runner(stub, hello("cloud", { platform: "linux" }));
	await mac.until(1);
	await cloud.until(1);

	cloud.send({ type: "notes-report", ok: true, pushed: true, conflicts: [] });
	expect((await mac.until(2))[1]).toMatchObject({ sync: true });
	expect(cloud.notes).toHaveLength(1); // not nudged by its own push
});

it("tells the agent about a conflict in its next tool result", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("notes-conflict"));
	const mac = await runner(stub, hello("mac", { git }));
	await mac.until(1);
	mac.send({
		type: "notes-report",
		ok: true,
		pushed: true,
		conflicts: ["todo.md"],
		copies: [{ path: "pi-term/USER.md", copy: "pi-term/USER (conflict from mac).md" }],
	});
	await new Promise((resolve) => setTimeout(resolve, 50));

	let seen = "";
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: "ls" })], { stopReason: "toolUse" }),
		(context) => {
			seen = JSON.stringify((context.messages as { role: string }[]).findLast((m) => m.role === "toolResult"));
			return fauxAssistantMessage("done");
		},
	]);
	const submitted = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "hi" }) })).json()) as {
		submissionId: number;
	};
	await stub.fetch(`https://agent/wait?submission=${submitted.submissionId}`);
	expect(seen).toContain("conflicting edits in todo.md; both versions are in the file between conflict markers");
	// USER.md was settled without markers: the notice names the copy instead.
	expect(seen).toContain("conflicting edits in pi-term/USER.md; the other machine's version was kept, and this one's is saved as pi-term/USER (conflict from mac).md");
});

type Flusher = { flushCloudNotes(): Promise<{ ok: boolean; error?: string }> };

it("confirms the cloud machine's notes are pushed before it may be stopped", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("notes-flush"));
	const mac = await runner(stub, hello("mac", { git }));
	const cloud = await runner(stub, hello("cloud", { platform: "linux" }));
	await mac.until(1);
	await cloud.until(1);

	const flushed = (stub as unknown as Flusher).flushCloudNotes();
	const [, asked] = await cloud.until(2);
	expect(asked).toMatchObject({ sync: true, flush: expect.any(Number) });
	mac.send({ type: "notes-flushed", id: asked.flush, ok: true }); // not the Mac's to answer: ignored
	await new Promise((resolve) => setTimeout(resolve, 50));
	cloud.send({ type: "notes-flushed", id: asked.flush, ok: true });
	expect(await flushed).toEqual({ ok: true });

	const failing = (stub as unknown as Flusher).flushCloudNotes();
	const [, , again] = await cloud.until(3);
	cloud.send({ type: "notes-flushed", id: again.flush, ok: false, error: "git push: rejected" });
	expect(await failing).toEqual({ ok: false, error: "git push: rejected" });
});

type Keeper = Flusher & { flushCloudNotes(last?: boolean): Promise<CloudFlush>; cloudNotesUnsaved(reason: string, kept?: KeptNotes): Promise<void> };

/** Both machines connected and given their first credentials. */
async function machines(name: string) {
	const stub = env.AGENT.get(env.AGENT.idFromName(name)) as unknown as Keeper & DurableObjectStub;
	const mac = await runner(stub, hello("mac", { git }));
	const cloud = await runner(stub, hello("cloud", { platform: "linux" }));
	await mac.until(1);
	await cloud.until(1);
	return { stub, mac, cloud };
}

it("the last flush before a stop asks the cloud machine to keep what it can't push in ~/cloud, and says where", async () => {
	const { stub, cloud } = await machines("notes-keep");

	// Not the last try: nothing is kept.
	const first = stub.flushCloudNotes();
	const [, asked] = await cloud.until(2);
	expect(asked.keep).toBeUndefined();
	cloud.send({ type: "notes-flushed", id: asked.flush, ok: false, error: "git push: rejected" });
	expect(await first).toEqual({ ok: false, error: "git push: rejected" });

	const last = stub.flushCloudNotes(true);
	const [, , final] = await cloud.until(3);
	expect(final).toMatchObject({ type: "notes", flush: expect.any(Number) });
	expect(final.keep).toMatch(/^\/Users\/test\/cloud\/recovered-notes\/\d{4}-\d\d-\d\dT[\d-]+Z$/);
	cloud.send({ type: "notes-flushed", id: final.flush, ok: false, error: "git push: rejected", kept: final.keep, keptFiles: 3, notKept: 1 });
	expect(await last).toEqual({ ok: false, error: "git push: rejected", kept: { folder: final.keep, files: 3, notKept: 1 } });

	// A folder other than the one asked for is not passed on (the notice would name it).
	const odd = stub.flushCloudNotes(true);
	const [, , , fourth] = await cloud.until(4);
	cloud.send({ type: "notes-flushed", id: fourth.flush, ok: false, error: "git push: rejected", kept: "/etc", keptFiles: 1 });
	expect(await odd).toEqual({ ok: false, error: "git push: rejected" });

	// Nothing the repo lacks: said so, for the stop to tell nobody that anything may be lost.
	const none = stub.flushCloudNotes(true);
	const [, , , , fifth] = await cloud.until(5);
	cloud.send({ type: "notes-flushed", id: fifth.flush, ok: false, error: "git push: rejected", nothingToKeep: true });
	expect(await none).toEqual({ ok: false, error: "git push: rejected", nothingToKeep: true });
});

it("in an Artifacts outage the last flush still asks the machine to keep, with a frame an old runner ignores", async () => {
	const { stub, cloud } = await machines("notes-keep-outage");
	mint = "throw";
	// Not the last try: nothing to ask without credentials.
	expect(await stub.flushCloudNotes()).toMatchObject({ ok: false, error: expect.stringContaining("Artifacts is down") });

	const last = stub.flushCloudNotes(true);
	const [, keepOnly] = await cloud.until(2);
	expect(keepOnly).toEqual({ type: "notes-keep", flush: expect.any(Number), keep: expect.stringMatching(/^\/Users\/test\/cloud\/recovered-notes\//) });
	// No `id`: a runner too old to know the frame answers it as an unknown call, matching none of the agent's.
	expect("id" in keepOnly).toBe(false);
	cloud.send({ type: "notes-flushed", id: keepOnly.flush, ok: false, error: "no workspace credentials from the agent", kept: keepOnly.keep, keptFiles: 2, notKept: 0 });
	expect(await last).toEqual({ ok: false, error: "no workspace credentials from the agent", kept: { folder: keepOnly.keep, files: 2, notKept: 0 } });
});

it("credentials that never come hold the last flush only so long: the keep is asked without them, all within the limit", async () => {
	const { stub, cloud } = await machines("notes-keep-hang");
	mint = "hang";
	cloudTiming.mintMs = 200;
	cloudTiming.keepFlushMs = 2_000;
	cloudTiming.flushMs = 300;
	// Not the last try: the whole flush, minting included, gives up at its limit.
	const started = Date.now();
	expect(await stub.flushCloudNotes()).toEqual({ ok: false, error: "the cloud machine did not answer" });
	expect(Date.now() - started).toBeLessThan(5_000);

	const last = stub.flushCloudNotes(true);
	const [, keepOnly] = await cloud.until(2);
	expect(keepOnly).toMatchObject({ type: "notes-keep" });
	cloud.send({ type: "notes-flushed", id: keepOnly.flush, ok: false, error: "no workspace credentials from the agent", nothingToKeep: true });
	expect(await last).toEqual({ ok: false, error: "no workspace credentials from the agent", nothingToKeep: true });

	// The machine never answering ends the last flush at its limit too.
	const silent = stub.flushCloudNotes(true);
	expect(await silent).toEqual({ ok: false, error: "the cloud machine did not answer" });
	// The credentials that came late were never sent as a second flush.
	expect(cloud.notes.filter((frame) => frame.type === "notes" && frame.flush !== undefined)).toEqual([]);
});

it("with CLOUD_WORKSPACE off there is nowhere to keep them: the last flush asks for nothing", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("notes-keep-off")) as unknown as Keeper & DurableObjectStub;
	await runInDurableObject(stub, (instance) => {
		const self = instance as unknown as { env: Env };
		self.env = { ...self.env, CLOUD_WORKSPACE: "off" };
	});
	const mac = await runner(stub, hello("mac", { git }));
	const cloud = await runner(stub, hello("cloud", { platform: "linux" }));
	await mac.until(1);
	await cloud.until(1);
	const last = stub.flushCloudNotes(true);
	const [, asked] = await cloud.until(2);
	expect(asked.keep).toBeUndefined();
	cloud.send({ type: "notes-flushed", id: asked.flush, ok: false, error: "git push: rejected" });
	expect(await last).toEqual({ ok: false, error: "git push: rejected" });
});

it("tells the agent where the unpushed workspace was kept and how much of it, or that it may be lost", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("notes-unsaved")) as unknown as Keeper & DurableObjectStub;
	await runner(stub, hello("cloud", { platform: "linux" }));
	await stub.cloudNotesUnsaved("git push: rejected", { folder: "/Users/test/cloud/recovered-notes/2026-11-11T10-00-00-000Z", files: 3, notKept: 0 });
	await stub.cloudNotesUnsaved("git push: rejected", { folder: "/Users/test/cloud/recovered-notes/2026-11-11T11-00-00-000Z", files: 1, notKept: 2 });
	await stub.cloudNotesUnsaved("the cloud machine did not answer");
	const notices = await runInDurableObject(stub, (_instance, state) => state.storage.kv.get<string[]>("notes-notices"));
	expect(notices?.[0]).toContain("(git push: rejected)");
	expect(notices?.[0]).toContain("were kept (3 files), saved with ~/cloud: they are in ~/cloud/recovered-notes/2026-11-11T10-00-00-000Z/ on the cloud machine");
	expect(notices?.[0]).not.toContain("may be lost");
	expect(notices?.[1]).toContain("were kept (1 file; 2 files could not be, and may be lost: KEPT.txt names them)");
	expect(notices?.[2]).toContain("(the cloud machine did not answer)");
	expect(notices?.[2]).toContain("may be lost");
});

/** A fake AgentDO for the Box's stop, recording what it was asked in order. */
function stopAgent(flush: CloudFlush, saved: { saved: boolean; error?: string }) {
	const calls: string[] = [];
	const agent: AgentStub = {
		cloudBusy: async () => false,
		flushCloudNotes: async (last) => {
			calls.push(`flush${last ? " last" : ""}`);
			return flush;
		},
		saveCloudWorkspace: async () => {
			calls.push("save");
			return saved;
		},
		cloudNotesUnsaved: async (reason, kept) => void calls.push(`unsaved ${reason}${kept ? ` kept ${kept.folder} (${kept.files})` : ""}`),
	};
	const container = { destroy: async () => void calls.push("destroy") };
	return { agent, container, calls };
}

const KEPT: KeptNotes = { folder: "/Users/test/cloud/recovered-notes/x", files: 2, notKept: 0 };

/** The Box's stop state in memory: its mark, how often a successor was armed, whether a touch came, and whether the stop ended. */
function fresh(mark?: StopMark) {
	const state = { stored: mark, successors: 0, touches: 0, done: 0 } as { stored: StopMark | undefined; successors: number; touches: number; done: number };
	return Object.assign(
		{
			mark: () => state.stored,
			set: (next: StopMark) => void (state.stored = next),
			successor: async () => void state.successors++,
			touched: () => state.touches > 0,
			done: async () => void state.done++,
		} satisfies StopState,
		{
			state,
			/** A start or a tool call touching the Box, as Box.touch does: the mark goes. */
			touch: () => {
				state.touches++;
				state.stored = undefined;
			},
		},
	);
}

it("the Box's lifetime is a cap: use moves the idle stop, never past two hours from the start", () => {
	const start = 1_000_000;
	expect(idleAlarmAt(start + 60_000, start)).toBe(start + 60_000 + IDLE_STOP_MS);
	// Used every minute: the alarm still comes at the lifetime's end, not five minutes after the last use.
	expect(idleAlarmAt(start + MAX_LIFETIME_MS - 60_000, start)).toBe(start + MAX_LIFETIME_MS);
	expect(outlived(start + MAX_LIFETIME_MS - 1, start)).toBe(false);
	expect(outlived(start + MAX_LIFETIME_MS, start)).toBe(true);
	expect(idleAlarmAt(start, undefined)).toBe(start + IDLE_STOP_MS);
});

it("the Box stops a machine whose notes are pushed after saving ~/cloud", async () => {
	const { agent, container, calls } = stopAgent({ ok: true }, { saved: true });
	expect(await stopIdle(agent, container, false, fresh())).toBe("stopped");
	expect(calls).toEqual(["flush", "save", "destroy"]);
});

it("the Box tries a failed flush again later, until the last try", async () => {
	const { agent, container, calls } = stopAgent({ ok: false, error: "git push: rejected" }, { saved: true });
	expect(await stopIdle(agent, container, false, fresh())).toBe("retry");
	expect(calls).toEqual(["flush"]);
});

it("the Box's last try keeps the unpushed notes, saves ~/cloud with them, says where, then destroys the machine", async () => {
	const { agent, container, calls } = stopAgent({ ok: false, error: "git push: rejected", kept: KEPT }, { saved: true });
	expect(await stopIdle(agent, container, true, fresh())).toBe("stopped");
	expect(calls).toEqual(["flush last", "save", `unsaved git push: rejected kept ${KEPT.folder} (2)`, "destroy"]);
});

it("the Box says nothing may be lost when the machine had nothing the repo lacks", async () => {
	const { agent, container, calls } = stopAgent({ ok: false, error: "git push: rejected", nothingToKeep: true }, { saved: true });
	expect(await stopIdle(agent, container, true, fresh())).toBe("stopped");
	expect(calls).toEqual(["flush last", "save", "destroy"]);
});

it("the Box names no kept folder when ~/cloud could not be saved, and destroys the machine all the same", async () => {
	const { agent, container, calls } = stopAgent({ ok: false, error: "git push: rejected", kept: KEPT }, { saved: false, error: "over 3 GB" });
	expect(await stopIdle(agent, container, true, fresh())).toBe("stopped");
	expect(calls).toEqual(["flush last", "save", "unsaved git push: rejected", "destroy"]);

	// An agent that throws throughout still gets its machine destroyed.
	const destroyed: string[] = [];
	const broken = { cloudBusy: async () => false, flushCloudNotes: async () => Promise.reject(new Error("gone")), saveCloudWorkspace: async () => Promise.reject(new Error("gone")), cloudNotesUnsaved: async () => Promise.reject(new Error("gone")) } satisfies AgentStub;
	expect(await stopIdle(broken, { destroy: async () => void destroyed.push("destroy") }, true, fresh())).toBe("stopped");
	expect(destroyed).toEqual(["destroy"]);
});

it("the Box destroys the machine when the agent's calls hang rather than fail", async () => {
	stopTiming.flushMs = 100;
	stopTiming.saveMs = 100;
	stopTiming.noticeMs = 100;
	const calls: string[] = [];
	const never = <T>(name: string) => () => {
		calls.push(name);
		return new Promise<T>(() => {});
	};
	const hung: AgentStub = { cloudBusy: never("busy"), flushCloudNotes: never("flush"), saveCloudWorkspace: never("save"), cloudNotesUnsaved: never("unsaved") };
	expect(await stopIdle(hung, { destroy: async () => void calls.push("destroy") }, true, fresh())).toBe("stopped");
	expect(calls).toEqual(["flush", "save", "unsaved", "destroy"]);
	// Not the last try: a hung flush counts as failed, tried again later.
	expect(await stopIdle(hung, { destroy: async () => void calls.push("destroy") }, false, fresh())).toBe("retry");
});

it("the Box arms a successor before the long waits, and records how far the stop got", async () => {
	const { agent, container, calls } = stopAgent({ ok: false, error: "git push: rejected", kept: KEPT }, { saved: true });
	const state = fresh();
	expect(await stopIdle(agent, container, true, state)).toBe("stopped");
	expect(state.state.successors).toBe(1);
	expect(state.state.stored).toEqual({ stage: "telling", unsaved: { reason: "git push: rejected", kept: KEPT }, saved: true });
	expect(calls).toEqual(["flush last", "save", `unsaved git push: rejected kept ${KEPT.folder} (2)`, "destroy"]);
});

it("a successor that already redid a stop cut off only tells and destroys, and never flushes, keeps or saves again", async () => {
	// Cut off during the save: whether the kept notes were stored is unknown, so the notice names no folder.
	let stop = stopAgent({ ok: true }, { saved: true });
	expect(await stopIdle(stop.agent, stop.container, true, fresh({ stage: "saving", unsaved: { reason: "git push: rejected", kept: KEPT }, redone: 1 }))).toBe("stopped");
	expect(stop.calls).toEqual(["unsaved git push: rejected", "destroy"]);
	// Cut off after the save, before the notice went: it goes now, with the folder.
	stop = stopAgent({ ok: true }, { saved: true });
	expect(await stopIdle(stop.agent, stop.container, true, fresh({ stage: "telling", unsaved: { reason: "git push: rejected", kept: KEPT }, saved: true }))).toBe("stopped");
	expect(stop.calls).toEqual([`unsaved git push: rejected kept ${KEPT.folder} (2)`, "destroy"]);
	// Cut off before the flush answered: changes may be lost.
	stop = stopAgent({ ok: true }, { saved: true });
	expect(await stopIdle(stop.agent, stop.container, false, fresh({ stage: "flushing", redone: 1 }))).toBe("stopped");
	expect(stop.calls).toEqual(["unsaved the stop was cut off before the machine answered", "destroy"]);
	// Pushed and saved, cut off at the end: nothing to tell.
	stop = stopAgent({ ok: true }, { saved: true });
	expect(await stopIdle(stop.agent, stop.container, true, fresh({ stage: "telling", saved: true }))).toBe("stopped");
	expect(stop.calls).toEqual(["destroy"]);
});

it("an older cloud runner's keep (no counts) is not told as '0 files'", async () => {
	const { stub, cloud } = await machines("notes-keep-old-runner");
	const last = stub.flushCloudNotes(true);
	const [, final] = await cloud.until(2);
	cloud.send({ type: "notes-flushed", id: final.flush, ok: false, error: "git push: rejected", kept: final.keep });
	const flushed = await last;
	expect(flushed).toEqual({ ok: false, error: "git push: rejected", kept: { folder: final.keep } });
	await stub.cloudNotesUnsaved("git push: rejected", flushed.kept);
	const notices = await runInDurableObject(stub, (_instance, state) => state.storage.kv.get<string[]>("notes-notices"));
	expect(notices?.at(-1)).toContain("that the repo does not have were kept, saved with ~/cloud");
	expect(notices?.at(-1)).not.toContain("0 files");
});

it("a successor redoes a stop cut off before its save finished (a deploy, say), once: the machine may be healthy and its notes unsaved (old finding 3)", async () => {
	for (const mark of [{ stage: "flushing" }, { stage: "saving", unsaved: { reason: "git push: rejected", kept: KEPT } }] satisfies StopMark[]) {
		const stop = stopAgent({ ok: true }, { saved: true });
		const state = fresh(mark);
		expect(await stopIdle(stop.agent, stop.container, false, state)).toBe("stopped");
		// As the last try: a failure now keeps what can't be pushed rather than waiting for more tries.
		expect(stop.calls).toEqual(["flush last", "save", "destroy"]);
		expect(state.state.successors).toBe(1);
		expect(state.state.stored).toMatchObject({ redone: 1 });
		expect(state.state.done).toBe(1);
	}
});

it("a touch during a stop is not undone: the machine is not destroyed, and nothing the stop wrote replaces the touch's (old finding 3)", async () => {
	const state = fresh();
	const calls: string[] = [];
	const agent: AgentStub = {
		cloudBusy: async () => false,
		flushCloudNotes: async () => {
			calls.push("flush");
			return { ok: true };
		},
		saveCloudWorkspace: async () => {
			calls.push("save");
			state.touch(); // a run picks the machine up while ~/cloud is being saved
			return { saved: true };
		},
		cloudNotesUnsaved: async () => void calls.push("unsaved"),
	};
	expect(await stopIdle(agent, { destroy: async () => void calls.push("destroy") }, false, state)).toBe("in use");
	expect(calls).toEqual(["flush", "save"]);
	expect(state.state.stored).toBeUndefined();
	expect(state.state.done).toBe(0);
	// A touch before the flush answered: not even the retry is armed.
	const early = fresh();
	const failing: AgentStub = { ...agent, flushCloudNotes: async () => (early.touch(), { ok: false, error: "git push: rejected" }) };
	expect(await stopIdle(failing, { destroy: async () => {} }, false, early)).toBe("in use");
	expect(early.state.stored).toBeUndefined();
});

it("a stop that ends ends once: the mark and the alarm go only then", async () => {
	const { agent, container } = stopAgent({ ok: true }, { saved: true });
	const state = fresh();
	expect(await stopIdle(agent, container, false, state)).toBe("stopped");
	expect(state.state.done).toBe(1);
	const retry = fresh();
	expect(await stopIdle(stopAgent({ ok: false, error: "x" }, { saved: true }).agent, container, false, retry)).toBe("retry");
	expect(retry.state.done).toBe(0);
});

/** A client socket that keeps every notice it is sent. */
async function client(stub: DurableObjectStub) {
	const response = await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } });
	const socket = response.webSocket!;
	socket.accept();
	const notices: string[] = [];
	socket.addEventListener("message", (event) => {
		const message = JSON.parse(event.data as string) as { type: string; message?: string };
		if (message.type === "notice") notices.push(message.message ?? "");
	});
	return notices;
}

it("tells the user and the agent which folders are git repositories of their own and not synced, once until the list changes", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("notes-nested"));
	const notices = await client(stub);
	const mac = await runner(stub, hello("mac", { git }));
	await mac.until(1);
	const report = { type: "notes-report", ok: true, pushed: false, conflicts: [], skipped: ["clone (a git repository of its own: not synced)", "big.bin (31 MB, over the 30 MB a note may be; only videos are kept in R2)"] };
	mac.send(report);
	for (let i = 0; i < 100 && notices.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
	const nested = notices.find((notice) => notice.includes("clone"));
	expect(nested).toContain("git repositories of their own");
	expect(nested).toContain("never synced");
	expect(nested).not.toContain("big.bin");
	expect(notices.find((notice) => notice.includes("big.bin"))).not.toContain("clone");
	// The same list again: not told again.
	mac.send(report);
	await new Promise((resolve) => setTimeout(resolve, 100));
	expect(notices).toHaveLength(2);
	const stored = await runInDurableObject(stub, (_instance, state) => state.storage.kv.get<string[]>("notes-notices"));
	expect(stored?.some((notice) => notice.includes("clone") && notice.includes("never synced"))).toBe(true);
});

it("does not confirm a flush without a connected cloud machine", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("notes-flush-offline"));
	expect(await (stub as unknown as Flusher).flushCloudNotes()).toMatchObject({ ok: false, error: expect.stringContaining("not connected") });
});
