import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { NotesFrame, RunnerHello } from "../src/runner/protocol.ts";
import { mintReservedToken, openRunnerSocket, waitForRunner } from "./helpers.ts";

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
	// pi-term mints the cloud machine's credential itself; the user can't.
	const socket = await openRunnerSocket(stub, h.runnerId, h.runnerId === "cloud" ? await mintReservedToken(stub) : undefined);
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

it("does not confirm a flush without a connected cloud machine", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("notes-flush-offline"));
	expect(await (stub as unknown as Flusher).flushCloudNotes()).toMatchObject({ ok: false, error: expect.stringContaining("not connected") });
});
