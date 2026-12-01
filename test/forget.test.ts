import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { mintRunnerToken, openRunnerSocket } from "./helpers.ts";
import { FORGOTTEN } from "../src/memory/erase.ts";
import { recallMoment } from "../src/memory/memory.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { messageHeader } from "../src/agents/messages.ts";
import { AGENT_REPORT_KIND } from "../src/agents/reports.ts";
import { MENTION_ANSWER_KIND } from "../src/agents/mentions.ts";

const main = fauxProvider({ provider: "faux", models: [{ id: "main" }] });
let compactorCount = 0;
/** What a scheduled check's gate reads. */
let page = "<html><body><p>All green</p></body></html>";

beforeEach(() => {
	// Every line here is short enough to be its own summary, so the compactor model is never called.
	const compactor = fauxProvider({ provider: `forget-c-${++compactorCount}`, models: [{ id: "c" }] });
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(main.provider);
		models.setProvider(compactor.provider);
		return {
			models,
			model: { provider: "faux", modelId: "main" },
			memory: { compactor: { provider: compactor.provider.id, modelId: "c" }, retryMs: 100 },
			gateFetch: (async () => new Response(page, { headers: { "content-type": "text/html" } })) as unknown as typeof fetch,
		};
	});
});

/**
 * A handle that reaches the object afresh on every call: a forget restarts the object, and a stub that pointed at the
 * old instance stays broken (the Worker gets a new stub per request, so production is unaffected).
 */
function agent(name: string): DurableObjectStub {
	return { name, fetch: (input: RequestInfo | URL, init?: RequestInit) => env.AGENT.get(env.AGENT.idFromName(name)).fetch(input, init) } as unknown as DurableObjectStub;
}

/** The current instance, for inspecting its storage. */
const real = (stub: DurableObjectStub) => env.AGENT.get(env.AGENT.idFromName((stub as unknown as { name: string }).name));

const SECRET = "the vault code is 4-8-15-16-23-42, keep it safe";

async function ask(stub: DurableObjectStub, text: string) {
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text }) })).json()) as { submissionId: number };
	return (await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json()) as { status: string };
}

async function post(stub: DurableObjectStub, path: string, body: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method: "POST", body: JSON.stringify(body) });
	return { status: response.status, body: (await response.json()) as any };
}

/** The memory view once every line is summarized again. */
async function settledView(stub: DurableObjectStub): Promise<string> {
	for (let attempt = 0; attempt < 100; attempt++) {
		const { view } = (await (await stub.fetch("https://agent/memory?view")).json()) as { view: string };
		if (!view.includes("not summarized yet")) return view;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("memory never settled");
}

/** Wait until `count` forgets are in the audit log: each is applied after the object restarts while idle. */
async function applied(stub: DurableObjectStub, count: number): Promise<{ action: string; by: string; detail: Record<string, unknown> }[]> {
	for (let attempt = 0; attempt < 200; attempt++) {
		try {
			const audit = (await (await stub.fetch("https://agent/memory/forgotten")).json()) as { action: string; by: string; detail: Record<string, unknown> }[];
			if (audit.filter((row) => row.action.startsWith("forget")).length >= count) return audit;
		} catch {
			// the object is restarting
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error("the forget was never applied");
}

/** Every row of pi-durable's and OptChat's tables, as one string. */
function everything(stub: DurableObjectStub): Promise<string> {
	return runInDurableObject(real(stub), (_instance, state) => {
		const tables = [...state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf%'")].map((row) => row.name);
		return tables.map((table) => JSON.stringify([...state.storage.sql.exec(`SELECT * FROM ${table}`)])).join("\n");
	});
}

it("erases a message and a later reply that quoted it, from the transcript, records, and memory", async () => {
	main.setResponses([fauxAssistantMessage(`Saved: "${SECRET}".`), fauxAssistantMessage("Thanks!"), fauxAssistantMessage("Sunny.")]);
	const stub = agent("forget-erase");
	await ask(stub, SECRET);
	await ask(stub, "Thanks!");
	await ask(stub, "Weather?");
	expect(await settledView(stub)).toContain(SECRET);
	expect(await everything(stub)).toContain(SECRET);

	const forgot = await post(stub, "/memory/forget", { id: 0, n: 1 });
	expect(forgot.status).toBe(200);
	expect(forgot.body).toMatchObject({ scheduled: true, messages: 2, repeating: 1 }); // the user message, and the reply repeating it
	await applied(stub, 1);

	expect(await everything(stub)).not.toContain(SECRET); // transcript, submissions, tasks, revisions, memory: all gone
	const view = await settledView(stub);
	expect(view).not.toContain(SECRET);
	expect(view).toContain(`0+1|user: ${FORGOTTEN}`);
	expect(view).toContain(`1+1|talk: ${FORGOTTEN}`);
	expect(view).toContain("user: Weather?"); // the rest is untouched

	// Short texts are erased only in the forgotten entries: the other "Thanks!" stays.
	await post(stub, "/memory/forget", { id: 2, n: 1 });
	await applied(stub, 2);
	const after = await settledView(stub);
	expect(after).toContain(`2+1|user: ${FORGOTTEN}`);
	expect(after).toContain("3+1|talk: Thanks!");

	const context = (await (await stub.fetch("https://agent/context")).json()) as { role: string; content: unknown }[];
	expect(JSON.stringify(context)).not.toContain(SECRET);
	expect(context.find((m) => m.role === "user")?.content).toBe(FORGOTTEN);

	const audit = (await (await stub.fetch("https://agent/memory/forgotten")).json()) as { action: string; by: string; detail: unknown }[];
	expect(audit.map((row) => [row.action, row.by])).toEqual([
		["forget", "user"],
		["forget", "user"],
	]);
	expect(JSON.stringify(audit)).not.toContain("vault");

	const runViews = await runInDurableObject(real(stub), (_instance, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM optchat_runs").one().n);
	expect(runViews).toBe(0);
});

it("drops the sidebar's preview of what was forgotten: it is read again from the redacted transcript", async () => {
	main.setResponses([fauxAssistantMessage(`Saved: "${SECRET}".`)]);
	const stub = agent("forget-preview");
	await ask(stub, SECRET);
	await settledView(stub);
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
	const preview = () => inside<{ text: string } | undefined>(real(stub), async (instance) => (await instance.summaries())[0].last);
	expect((await preview())?.text).toContain("vault");
	await post(stub, "/memory/forget", { id: 0, n: 1 });
	await applied(stub, 1);
	expect(JSON.stringify(await preview())).not.toContain("vault");
	expect(await inside(real(stub), (_instance, state) => JSON.stringify(state.storage.kv.get("pt.last:1") ?? null))).not.toContain("vault");
});

it("leaves the user's threads alone: forgetting a main-chat message doesn't touch the same words in a thread", async () => {
	main.setResponses([fauxAssistantMessage("Noted."), fauxAssistantMessage("Noted in the thread.")]);
	const stub = agent("forget-threads");
	await ask(stub, SECRET);
	const thread = (await post(stub, "/conversations", { kind: "thread" })).body.id as number;
	const { body } = await post(stub, `/submit?conversation=${thread}`, { text: SECRET });
	await stub.fetch(`https://agent/wait?submission=${body.submissionId}`);
	await settledView(stub);
	const threadCopies = () =>
		runInDurableObject(real(stub), (_instance, state) => ({
			entries: state.storage.sql.exec<{ record: string }>("SELECT record FROM entries WHERE conversation_id = ?", thread).toArray().filter((row) => row.record.includes(SECRET)).length,
			submissions: state.storage.sql.exec<{ record: string }>("SELECT record FROM submissions WHERE conversation_id = ?", thread).toArray().filter((row) => row.record.includes(SECRET)).length,
		}));
	const before = await threadCopies();
	expect(before.entries).toBeGreaterThan(0);

	const forgot = await post(stub, "/memory/forget", { id: 0, n: 1 });
	expect(forgot.body).toMatchObject({ scheduled: true, repeating: 0 });
	await applied(stub, 1);
	const context = (await (await stub.fetch("https://agent/context")).json()) as unknown;
	expect(JSON.stringify(context)).not.toContain(SECRET);
	// The thread keeps its words: deleting it is how they go (docs/threads.md §16).
	expect(await threadCopies()).toEqual(before);
	const seen = (await (await stub.fetch(`https://agent/context?conversation=${thread}`)).json()) as unknown;
	expect(JSON.stringify(seen)).toContain(SECRET);
});

it("forgets the user's reactions to a forgotten reply, though they quote it cut and respaced", async () => {
	const long = `Noted, here it is again:\n\n    ${SECRET}, and the spare key is under the third flowerpot.`;
	main.setResponses([fauxAssistantMessage(long)]);
	const stub = agent("forget-reaction");
	await ask(stub, "Remind me of the code.");
	const socket = (await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } })).webSocket!;
	socket.accept();
	const replies: any[] = [];
	socket.addEventListener("message", (event) => replies.push(JSON.parse(event.data as string)));
	const until = async (match: (m: any) => boolean) => {
		for (let attempt = 0; attempt < 200 && !replies.some(match); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
		return replies.find(match);
	};
	const snapshot = await until((m) => m.type === "snapshot");
	const reply = snapshot.snapshot.entries.find((e: { kind: string }) => e.kind === "pi.assistant");
	socket.send(JSON.stringify({ type: "react", entry: reply.id, emoji: "👍", on: true, key: "r1", requestId: "r1" }));
	expect(await until((m) => m.type === "ack" && m.requestId === "r1")).toBeDefined();
	socket.close();
	expect(await settledView(stub)).toContain("reacted 👍 to your reply");
	expect(await everything(stub)).toContain("the vault code is 4-8-15-16-23-42, keep it safe, and the");

	const forgot = await post(stub, "/memory/forget", { id: 1, n: 1 });
	expect(forgot.body).toMatchObject({ scheduled: true, repeating: 1 });
	await applied(stub, 1);
	expect(await everything(stub)).not.toContain("vault code");
	expect(await settledView(stub)).not.toContain("reacted");
});

it("forgets the card data beside a forgotten agent's message, whose chips name what it cited by short titles", async () => {
	const stub = agent("forget-report");
	main.setResponses([fauxAssistantMessage("Worth a look.")]);
	const ref = "5:call1";
	await (runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any) => Promise<void>) => Promise<void>)(real(stub), async (instance) => {
		await instance.root.submit({ type: "input", content: `${messageHeader("Scout", "a1abc", ref)}\n\nOne to read: https://news.ycombinator.com/item?id=121003, ${SECRET}.`, requestId: `agent-msg:${ref}` }, BACKGROUND_CONTEXT);
		await instance.root.submit({ type: "write", entry: { kind: AGENT_REPORT_KIND, data: { ref, agentId: "a1abc", answers: true, hosts: ["news.ycombinator.com"], sources: [{ source: "Hacker News", title: "Arc Effect", url: "https://news.ycombinator.com/item?id=121003" }], at: 1 } }, requestId: `agent-report:${ref}` }, BACKGROUND_CONTEXT);
		await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
	});
	expect(await settledView(stub)).toContain("message from the user's agent Scout");
	expect(await everything(stub)).toContain("Arc Effect");

	const forgot = await post(stub, "/memory/forget", { id: 0, n: 1 });
	expect(forgot.body).toMatchObject({ scheduled: true, repeating: 1 });
	await applied(stub, 1);
	expect(await everything(stub)).not.toContain("Arc Effect");
	expect(await everything(stub)).not.toContain("vault code");
	expect(await settledView(stub)).toContain("talk: Worth a look.");
});

it("reaches a tagged agent's copy of a forgotten message, and forgets the agent's answer written back (src/agents/mentions.ts)", async () => {
	const stub = agent("forget-mention");
	main.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage("Noted.")));
	const made = await post(stub, "/agents", { name: "Writer", purpose: "Writes", model: { provider: "faux", modelId: "main" }, extensions: ["web"] });
	const writer = made.body as { id: string; conversationId: number };
	const text = `@Writer remember: ${SECRET}.\n[Tagged agent "Writer" (id ${writer.id}): it gets this message in its own chat and does its part there; its answer is shown in this chat too]`;
	await ask(stub, text);
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any) => Promise<T>) => Promise<T>;
	await inside(real(stub), async (instance) => {
		await instance.clients.onMentions({ origin: instance.root.id, agentIds: [writer.id], text, ref: "r1", photos: false });
		for (let i = 0; i < 6; i++) {
			await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			await instance.threads.settled();
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
		// The agent's answer as written back, here quoting the message.
		await instance.root.submit({ type: "write", entry: { kind: MENTION_ANSWER_KIND, data: { ref: "r2:x", agentId: writer.id, name: "Writer", text: `Kept: ${SECRET}.`, at: 1 } }, requestId: "mention-answer:r2:x" }, BACKGROUND_CONTEXT);
		await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
	});
	expect(await everything(stub)).toContain("[The user tagged you in their chat Main");
	const view = await settledView(stub);
	expect(view).toContain("answer from the user's agent Writer");

	// The message, then the answer's line in memory.
	expect((await post(stub, "/memory/forget", { id: 0, n: 1 })).status).toBe(200);
	await applied(stub, 1);
	// The agent's answer from its run went into Main too; the one quoting the message is the one written above.
	const answerLine = /(\d+)\+1\|echo: [^\n]*Kept: /.exec(await settledView(stub))?.[1];
	expect(answerLine).toBeDefined();
	expect((await post(stub, "/memory/forget", { id: Number(answerLine), n: 1 })).status).toBe(200);
	await applied(stub, 2);
	const all = await everything(stub);
	expect(all).not.toContain("vault code");
});

it("forgets a recall result that showed a forgotten message, though it shows it respaced", async () => {
	const stub = agent("forget-recall");
	main.setResponses([fauxAssistantMessage("Noted.")]);
	await ask(stub, `Remember this:\n\n    ${SECRET}.`);
	main.setResponses([fauxAssistantMessage([fauxToolCall("recall", { query: "vault code 4-8-15" })], { stopReason: "toolUse" }), fauxAssistantMessage("It was a code.")]);
	await ask(stub, "What did I tell you to remember?");
	// The result shows the message on one line: the forgotten text, word for word, is not in it.
	expect(await everything(stub)).toContain(`0+1|user `);
	expect(await everything(stub)).toContain(`Remember this: ${SECRET}.`);

	const forgot = await post(stub, "/memory/forget", { id: 0, n: 1 });
	expect(forgot.body).toMatchObject({ scheduled: true, repeating: 2 }); // the recall's result, and its call
	await applied(stub, 1);
	expect(await everything(stub)).not.toContain("vault code");
	expect(await everything(stub)).not.toContain("4-8-15");
	expect(await settledView(stub)).toContain("talk: It was a code."); // the rest of the run stays
});

it("lets the agent only propose a forget, which the user's code confirms", async () => {
	const stub = agent("forget-agent");
	main.setResponses([fauxAssistantMessage("Noted.")]);
	await ask(stub, `Remember ${SECRET}.`);
	let proposal = "";
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("forget", { id: 0, n: 2 })], { stopReason: "toolUse" }),
		(context) => {
			proposal = (context.messages as { role: string; content: { text?: string }[] }[]).findLast((m) => m.role === "toolResult")?.content[0]?.text ?? "";
			return fauxAssistantMessage("Send the code to confirm.");
		},
	]);
	await ask(stub, "Forget the code I gave you.");
	const code = proposal.match(/confirm forget ([a-z0-9]{6})/)?.[1];
	expect(code).toBeDefined();
	// The span in the user's zone (TIMEZONE, Asia/Dhaka in tests), each time as recall's since and until take it back.
	const span = proposal.match(/^Proposed: forget 2 messages \(Asia\/Dhaka time\) from (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) to (\d{4}-\d{2}-\d{2} \d{2}:\d{2})\./);
	expect(span, proposal).not.toBeNull();
	for (const shown of span!.slice(1)) expect(Math.abs(recallMoment(shown, "Asia/Dhaka") - Date.now()), shown).toBeLessThan(5 * 60_000);
	expect(await everything(stub)).toContain(SECRET); // proposed only

	main.setResponses([fauxAssistantMessage("Hm.")]);
	await ask(stub, "confirm forget zzzzzz"); // a wrong code does nothing
	// A real model takes a while: the restart must wait for this answer, not cut it off.
	main.setResponses([async () => (await new Promise((resolve) => setTimeout(resolve, 600)), fauxAssistantMessage("Forgetting it."))]);
	expect((await ask(stub, `confirm forget ${code}`)).status).toBe("done");
	const audit = await applied(stub, 1);
	expect(audit.map((row) => [row.action, row.by])).toEqual([["forget", "agent"]]);
	const tries = await runInDurableObject(real(stub), (_instance, state) => state.storage.kv.get("forget-tries") ?? 0);
	expect(tries).toBe(0); // applied on the first idle restart
	expect(await everything(stub)).not.toContain(SECRET);
	expect(await settledView(stub)).not.toContain(SECRET);
});

it("replaces a summary line and refuses what is not a line", async () => {
	main.setResponses([fauxAssistantMessage("Hello."), fauxAssistantMessage("Hi again.")]);
	const stub = agent("forget-correct");
	await ask(stub, "Hi");
	await ask(stub, "Hey");
	await settledView(stub);
	expect((await post(stub, "/memory/correct", { id: 0, n: 1, text: "user: said hello (corrected)" })).status).toBe(200);
	expect(await settledView(stub)).toContain("0+1|user: said hello (corrected)");
	expect((await post(stub, "/memory/correct", { id: 1, n: 2, text: "x" })).body.error).toContain("not a line");
	expect((await post(stub, "/memory/forget", { id: 0, n: 99 })).body.error).toContain("memory holds messages");
});

it("keeps summarizing after forgetting a message under a coarse line", async () => {
	const compactor = fauxProvider({ provider: `forget-c-${++compactorCount}`, models: [{ id: "c" }] });
	// A small view budget folds older messages into coarse lines (levels 2 and up), as in a long-lived chat.
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(main.provider);
		models.setProvider(compactor.provider);
		return { models, model: { provider: "faux", modelId: "main" }, memory: { compactor: { provider: compactor.provider.id, modelId: "c" }, retryMs: 100, view: 120 } };
	});
	const stub = agent("forget-coarse");
	for (let k = 0; k < 8; k++) {
		main.setResponses([fauxAssistantMessage(`reply ${k}`)]);
		await ask(stub, k === 2 ? SECRET : `note ${k}`);
	}
	const before = await settledView(stub);
	expect(before).toMatch(/^0\+(4|8|16)\|/m); // the forgotten message sits under a coarse line
	expect(before).toContain(SECRET);

	expect((await post(stub, "/memory/forget", { id: 4, n: 1 })).body.messages).toBe(1);
	await applied(stub, 1);
	const after = await settledView(stub); // would never settle if a coarse unbuilt line held the compactor back
	expect(after).not.toContain(SECRET);

	main.setResponses([fauxAssistantMessage("still here")]);
	await ask(stub, "a message after the forget");
	expect(await settledView(stub)).toContain("still here");
	const memory = (await (await stub.fetch("https://agent/memory")).json()) as { unbuilt: number };
	expect(memory.unbuilt).toBe(0);
});

it("forgets over a hundred entries at once, a repeat inside tool arguments, and tells clients and runners", async () => {
	const stub = agent("forget-many");
	const quoted = 'say "hi" to C:\\temp\\notes please, the long way';
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: `echo "${quoted}"` })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await ask(stub, quoted); // the tool call repeats it, escaped, inside its arguments (the bash call fails: no machine)
	for (let k = 0; k < 55; k++) {
		main.setResponses([fauxAssistantMessage(`reply ${k}`)]);
		await ask(stub, `filler ${k}`);
	}
	const { messages } = (await (await stub.fetch("https://agent/memory")).json()) as { messages: number };
	expect(messages).toBeGreaterThan(110);
	const forgot = await post(stub, "/memory/forget", { id: 0, n: messages });
	expect(forgot.status).toBe(200);
	await applied(stub, 1);
	expect(await everything(stub)).not.toContain("C:\\\\temp"); // nothing left, escaped or not
	expect(await everything(stub)).not.toContain("filler 54");
	expect(await everything(stub)).not.toContain("the long way");

	// A client that connects now sees the redacted transcript.
	const response = await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } });
	const socket = response.webSocket!;
	socket.accept();
	const snapshot = await new Promise<string>((resolve) => socket.addEventListener("message", (event) => resolve(event.data as string), { once: true }));
	expect(snapshot).toContain("snapshot");
	expect(snapshot).not.toContain("filler");
	socket.close();

	// The runner is told to drop its model session caches when it next connects.
	const runner = await openRunnerSocket(real(stub));
	const frames: string[] = [];
	runner.addEventListener("message", (event) => frames.push(event.data as string));
	runner.send(JSON.stringify({ type: "hello", runnerId: "mac", hostname: "m", platform: "darwin", home: "/Users/t", version: "t" }));
	for (let k = 0; k < 100 && !frames.some((f) => f.includes("reset-sessions")); k++) await new Promise((r) => setTimeout(r, 20));
	expect(frames.some((f) => f.includes("reset-sessions"))).toBe(true);
	runner.close();
});

it("tells every paired machine to drop its model session caches, connected or not", async () => {
	const stub = agent("forget-machines");
	await mintRunnerToken(real(stub), "work");
	await mintRunnerToken(real(stub), "studio");
	main.setResponses([fauxAssistantMessage("noted")]);
	await ask(stub, SECRET);
	expect((await post(stub, "/memory/forget", { id: 0, n: 1 })).status).toBe(200);
	await applied(stub, 1);
	const reset = await runInDurableObject(real(stub), (_instance, state) => state.storage.kv.get<string[]>("forget-reset-runners"));
	expect([...(reset ?? [])].sort()).toEqual(["cloud", "mac", "studio", "work"]);
});

it("does not sweep in other messages that share only pi-term's tool-result labels", async () => {
	const stub = agent("forget-labels");
	// With no machine connected, each bash call fails with the same harness error and "Ran on the user's computer." label.
	main.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "echo first-task-only-marker" })], { stopReason: "toolUse" }), fauxAssistantMessage("first done")]);
	await ask(stub, "first task");
	const { messages: first } = (await (await stub.fetch("https://agent/memory")).json()) as { messages: number };
	main.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "echo second-task-only-marker" })], { stopReason: "toolUse" }), fauxAssistantMessage("second done")]);
	await ask(stub, "second task");
	expect(await everything(stub)).toContain("<harness>");

	const preview = await post(stub, "/memory/forget", { id: 0, n: first, dryRun: true });
	expect(preview.body).toMatchObject({ scheduled: false, messages: first, repeating: 0 });
	expect((await (await stub.fetch("https://agent/memory/forgotten")).json()) as unknown[]).toEqual([]); // nothing queued

	const forgot = await post(stub, "/memory/forget", { id: 0, n: first });
	expect(forgot.body).toMatchObject({ scheduled: true, messages: first, repeating: 0 });
	await applied(stub, 1);
	const all = await everything(stub);
	expect(all).not.toContain("first-task-only-marker");
	expect(all).toContain("second-task-only-marker"); // the other task, with the same labels, is untouched
	expect(all).toContain("second done");
});


it("forgets the gate's excerpt a scheduled check kept: the next change's Before no longer shows it", async () => {
	const stub = agent("forget-job-excerpt");
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
	page = `<html><body><h1>Status</h1><p>${SECRET}</p></body></html>`;
	let tick = "";
	main.setResponses([
		fauxAssistantMessage("Noted."),
		fauxAssistantMessage("It shows the status."),
		(context) => {
			tick = JSON.stringify(context.messages);
			return fauxAssistantMessage("The page changed.");
		},
	]);
	await ask(stub, SECRET);
	const made = await post(stub, "/agents", { name: "Scout", purpose: "Watch the status page", model: { provider: "faux", modelId: "main" }, extensions: ["web"], schedule: { every: 60 }, gate: { url: "https://status.example.com" } });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	const lastRun = async () => ((await (await stub.fetch(`https://agent/agents/${made.body.id}`)).json()) as { lastRun: { outcome: string } | null; checking: boolean });
	for (let attempt = 0; attempt < 400 && ((await lastRun()).lastRun === null || (await lastRun()).checking); attempt++) await new Promise((resolve) => setTimeout(resolve, 25));
	expect((await lastRun()).lastRun).toMatchObject({ outcome: "answered" });
	const excerpt = () => inside(real(stub), (instance, state) => (state.storage.kv.get(`job-excerpt:${instance.jobs.ofAgent(made.body.id).id}`) as string | undefined) ?? "");
	expect(await excerpt()).toContain(SECRET);
	await settledView(stub);

	expect((await post(stub, "/memory/forget", { id: 0, n: 1 })).status).toBe(200);
	await applied(stub, 1);
	expect(await excerpt()).not.toContain(SECRET);
	expect(await excerpt()).toContain(FORGOTTEN);

	// The page changes (it no longer has the text): the check's input shows Before, which must not bring it back.
	page = "<html><body><h1>Status</h1><p>All green</p></body></html>";
	await inside(real(stub), async (instance, state) => {
		const job = instance.jobs.ofAgent(made.body.id);
		state.storage.kv.put(`job:${job.id}`, { ...job, nextAt: Date.now() - 1 });
		await instance.jobs.fireDue();
	});
	for (let attempt = 0; attempt < 400 && tick === ""; attempt++) await new Promise((resolve) => setTimeout(resolve, 25));
	expect(tick).toContain("changed since the last check. Before:");
	expect(tick).toContain("All green");
	expect(tick).not.toContain(SECRET);
	expect(tick).toContain(FORGOTTEN);
});

it("deletes what integrations cached and the record of their writes, and erases the words from their cards, keeping their sign-ins and settings", async () => {
	const stub = agent("forget-plugins");
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
	main.setResponses([fauxAssistantMessage("Noted.")]);
	await ask(stub, SECRET);
	await settledView(stub);
	const kept = { v: SECRET, at: Date.now(), expiresAt: Date.now() + 3_600_000 };
	await inside(real(stub), (_instance, state) => {
		const kv = state.storage.kv;
		kv.put("plugin:hn:c:top", kept);
		kv.put("plugin:x:audit:000000000000001:abcd1234", kept);
		kv.put("plugin:gone:c:anything", kept);
		kv.put("plugin:x:settings", { posting: true });
		kv.put("plugin:x:grant", { generation: 2 });
		kv.put("approval:plugin-card", { id: "plugin-card", what: "Post on X as @me", detail: `text: ${SECRET}`, conversationId: "1", at: Date.now(), decision: "approved", decidedAt: Date.now(), plugin: "x", binding: "42:2" });
	});

	expect((await post(stub, "/memory/forget", { id: 0, n: 1 })).status).toBe(200);
	await applied(stub, 1);
	const after = await inside(real(stub), (_instance, state) => Object.fromEntries([...state.storage.kv.list({ prefix: "plugin:" }), ...state.storage.kv.list({ prefix: "approval:" })]));
	expect(Object.keys(after).filter((key) => key.startsWith("plugin:")).sort()).toEqual(["plugin:x:grant", "plugin:x:settings"]);
	expect(after["approval:plugin-card"]).toMatchObject({ id: "plugin-card", decision: "approved", detail: `text: ${FORGOTTEN}` });
	expect(JSON.stringify(after)).not.toContain(SECRET);
});
