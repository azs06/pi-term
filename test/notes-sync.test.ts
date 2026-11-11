import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { type AgentStub, stopIdle } from "../src/cloud/box.ts";
import type { Env } from "../src/index.ts";
import type { NotesFrame, RunnerHello } from "../src/runner/protocol.ts";
import { openRunnerSocket, waitForRunner } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
let issued = 0;

beforeEach(() => {
	issued = 0;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model: { provider: "faux", modelId: "tools" },
			cloud: { start: async () => {}, touch: async () => {} },
			notes: {
				credentials: async () => ({
					remote: "https://artifacts.example/git/pi-term/notes.git",
					token: `token-${++issued}`,
					expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
				}),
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

/** A fake runner that keeps every notes frame it is sent and answers calls with success. */
async function runner(stub: DurableObjectStub, h: RunnerHello) {
	const socket = await openRunnerSocket(stub, h.runnerId);
	const notes: NotesFrame[] = [];
	socket.addEventListener("message", (event) => {
		const frame = JSON.parse(event.data as string);
		if (frame.type === "notes") notes.push(frame);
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
	mac.send({ type: "notes-report", ok: true, pushed: true, conflicts: ["todo.md"] });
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
	expect(seen).toContain("conflicting edits in todo.md");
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

type Keeper = Flusher & { flushCloudNotes(last?: boolean): Promise<{ ok: boolean; error?: string; kept?: string }>; cloudNotesUnsaved(reason: string, kept?: string): Promise<void> };

it("the last flush before a stop asks the cloud machine to keep what it can't push in ~/cloud, and says where", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("notes-keep")) as unknown as Keeper & DurableObjectStub;
	const mac = await runner(stub, hello("mac", { git }));
	const cloud = await runner(stub, hello("cloud", { platform: "linux" }));
	await mac.until(1);
	await cloud.until(1);

	// Not the last try: nothing is kept.
	const first = stub.flushCloudNotes();
	const [, asked] = await cloud.until(2);
	expect(asked.keep).toBeUndefined();
	cloud.send({ type: "notes-flushed", id: asked.flush, ok: false, error: "git push: rejected" });
	expect(await first).toEqual({ ok: false, error: "git push: rejected" });

	const last = stub.flushCloudNotes(true);
	const [, , final] = await cloud.until(3);
	expect(final.keep).toMatch(/^\/Users\/test\/cloud\/recovered-notes\/\d{4}-\d\d-\d\dT[\d-]+Z$/);
	cloud.send({ type: "notes-flushed", id: final.flush, ok: false, error: "git push: rejected", kept: final.keep });
	expect(await last).toEqual({ ok: false, error: "git push: rejected", kept: final.keep });

	// A folder other than the one asked for is not passed on (the notice would name it).
	const odd = stub.flushCloudNotes(true);
	const [, , , fourth] = await cloud.until(4);
	cloud.send({ type: "notes-flushed", id: fourth.flush, ok: false, error: "git push: rejected", kept: "/etc" });
	expect(await odd).toEqual({ ok: false, error: "git push: rejected" });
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

it("tells the agent where the unpushed workspace was kept, or that it may be lost", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("notes-unsaved")) as unknown as Keeper & DurableObjectStub;
	await runner(stub, hello("cloud", { platform: "linux" }));
	await stub.cloudNotesUnsaved("git push: rejected", "/Users/test/cloud/recovered-notes/2026-11-11T10-00-00-000Z");
	await stub.cloudNotesUnsaved("the cloud machine did not answer");
	const notices = await runInDurableObject(stub, (_instance, state) => state.storage.kv.get<string[]>("notes-notices"));
	expect(notices?.[0]).toContain("(git push: rejected)");
	expect(notices?.[0]).toContain("were kept, saved with ~/cloud: they are in ~/cloud/recovered-notes/2026-11-11T10-00-00-000Z/ on the cloud machine");
	expect(notices?.[0]).not.toContain("may be lost");
	expect(notices?.[1]).toContain("(the cloud machine did not answer)");
	expect(notices?.[1]).toContain("may be lost");
});

/** A fake AgentDO for the Box's stop, recording what it was asked in order. */
function stopAgent(flush: { ok: boolean; error?: string; kept?: string }, saved: { saved: boolean; error?: string }) {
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
		cloudNotesUnsaved: async (reason, kept) => void calls.push(`unsaved ${reason}${kept ? ` kept ${kept}` : ""}`),
	};
	const container = { destroy: async () => void calls.push("destroy") };
	return { agent, container, calls };
}

it("the Box stops a machine whose notes are pushed after saving ~/cloud", async () => {
	const { agent, container, calls } = stopAgent({ ok: true }, { saved: true });
	expect(await stopIdle(agent, container, false)).toBe("stopped");
	expect(calls).toEqual(["flush", "save", "destroy"]);
});

it("the Box tries a failed flush again later, until the last try", async () => {
	const { agent, container, calls } = stopAgent({ ok: false, error: "git push: rejected" }, { saved: true });
	expect(await stopIdle(agent, container, false)).toBe("retry");
	expect(calls).toEqual(["flush"]);
});

it("the Box's last try keeps the unpushed notes, saves ~/cloud with them, says where, then destroys the machine", async () => {
	const kept = "/Users/test/cloud/recovered-notes/x";
	const { agent, container, calls } = stopAgent({ ok: false, error: "git push: rejected", kept }, { saved: true });
	expect(await stopIdle(agent, container, true)).toBe("stopped");
	expect(calls).toEqual(["flush last", "save", `unsaved git push: rejected kept ${kept}`, "destroy"]);
});

it("the Box names no kept folder when ~/cloud could not be saved, and destroys the machine all the same", async () => {
	const { agent, container, calls } = stopAgent({ ok: false, error: "git push: rejected", kept: "/Users/test/cloud/recovered-notes/x" }, { saved: false, error: "over 3 GB" });
	expect(await stopIdle(agent, container, true)).toBe("stopped");
	expect(calls).toEqual(["flush last", "save", "unsaved git push: rejected", "destroy"]);

	// An agent that throws throughout still gets its machine destroyed.
	const destroyed: string[] = [];
	const broken = { cloudBusy: async () => false, flushCloudNotes: async () => Promise.reject(new Error("gone")), saveCloudWorkspace: async () => Promise.reject(new Error("gone")), cloudNotesUnsaved: async () => Promise.reject(new Error("gone")) } satisfies AgentStub;
	expect(await stopIdle(broken, { destroy: async () => void destroyed.push("destroy") }, true)).toBe("stopped");
	expect(destroyed).toEqual(["destroy"]);
});

it("does not confirm a flush without a connected cloud machine", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("notes-flush-offline"));
	expect(await (stub as unknown as Flusher).flushCloudNotes()).toMatchObject({ ok: false, error: expect.stringContaining("not connected") });
});
