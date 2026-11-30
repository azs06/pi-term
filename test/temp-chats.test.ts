import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { ServerToClient } from "../src/clients.ts";
import { PURGE_PENDING_KEY, PURGE_SINCE_KEY, TEMP_GRACE_MS, TEMP_TTL_MS } from "../src/conversations/conversations.ts";
import { applyPendingPurges, MAX_PURGE_TRIES, PURGE_TRIES_KEY } from "../src/conversations/purge.ts";
import { TEMP_CHAT_EXTENSION } from "../src/conversations/temp.ts";
// @ts-expect-error plain JS module shared with the browser
import { queueEnd, settleEnd } from "../public/app/state.js";

// Temporary chats and the purge (docs/threads.md §7, PR 4), and the sidebar's live rows (the `summaries` frame).

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }], tokensPerSecond: 200 });
const titler = fauxProvider({ provider: "titler", models: [{ id: "haiku" }] });

beforeEach(() => {
	faux.setResponses([]);
	titler.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(titler.provider);
		return { models, model: { provider: "faux", modelId: "chat" }, jobModel: { provider: "titler", modelId: "haiku" } };
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

const settle = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => {
		for (let i = 0; i < 3; i++) {
			await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			await instance.threads.settled();
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
	});

const row = (stub: DurableObjectStub, id: number) => inside(stub, (instance) => instance.conversations.row(id));

/** Send a message to a conversation over HTTP and wait for its run, and what its end does. */
async function ask(stub: DurableObjectStub, id: number | undefined, text: string) {
	const submitted = await call(stub, `/submit${id === undefined ? "" : `?conversation=${id}`}`, "POST", { text });
	expect((await call(stub, `/wait?submission=${submitted.body.submissionId}`)).body.status).toBe("done");
	await settle(stub);
}

/** Record pushes instead of sending them. */
const recordPushes = (stub: DurableObjectStub) =>
	inside(stub, (instance) => {
		instance.pushes = [];
		instance.push.notify = async (message: unknown) => {
			instance.pushes.push(message);
			return { sent: 1, dropped: 0, failed: 0 };
		};
	});

async function openClient(stub: DurableObjectStub, query = "") {
	const response = await stub.fetch(`https://agent/client${query}`, { headers: { upgrade: "websocket" } });
	const socket = response.webSocket!;
	socket.accept();
	const received: ServerToClient[] = [];
	const waiters: { match: (m: ServerToClient) => boolean; resolve: (m: ServerToClient) => void }[] = [];
	socket.addEventListener("message", (event) => {
		const message = JSON.parse(event.data as string) as ServerToClient;
		received.push(message);
		for (const waiter of [...waiters]) {
			if (waiter.match(message)) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve(message);
			}
		}
	});
	const next = (match: (m: ServerToClient) => boolean, after = 0) =>
		new Promise<ServerToClient>((resolve) => {
			const seen = received.slice(after).find(match);
			if (seen) resolve(seen);
			else waiters.push({ match, resolve });
		});
	return { socket, received, next, send: (message: unknown) => socket.send(JSON.stringify(message)) };
}

type Opened = Extract<ServerToClient, { type: "opened" }>;
type Summaries = Extract<ServerToClient, { type: "summaries" }>;

async function until(check: () => Promise<boolean>, what: string) {
	for (let i = 0; i < 100; i++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`never: ${what}`);
}

describe("a temporary chat", () => {
	it("answers, but is in no list, search, title, summary or memory; its spend is counted, and its agent is told", async () => {
		const stub = agent("temp-private");
		const optchatRows = () =>
			inside(stub, (_instance, state) => {
				const tables = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'optchat_%'").toArray();
				return Object.fromEntries(tables.map(({ name }) => [name, state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${name}`).one().n]));
			});
		const before = await optchatRows();
		const made = await call(stub, "/conversations", "POST", { kind: "temp" });
		expect(made.status).toBe(201);
		expect(made.body).toMatchObject({ kind: "temp", title: "", model: { provider: "faux", modelId: "chat" } });
		const temp = made.body.id;
		const created = await row(stub, temp);
		expect(created.expiresAt - created.createdAt).toBe(TEMP_TTL_MS);
		await recordPushes(stub);

		faux.setResponses([fauxAssistantMessage("Zanzibar is an archipelago.")]);
		titler.setResponses([fauxAssistantMessage("Never asked for")]);
		await ask(stub, temp, "Tell me about Zanzibar");
		expect(JSON.stringify((await call(stub, `/context?conversation=${temp}`)).body)).toContain("Zanzibar is an archipelago");

		expect((await call(stub, "/conversations")).body.conversations).toEqual([]);
		expect((await call(stub, "/conversations?q=zanzibar")).body.results).toEqual([]);
		expect(await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM pt_thread_text").one().n)).toBe(0);
		const after = await row(stub, temp);
		expect(after).toMatchObject({ kind: "temp", title: "", indexedTo: 0 });
		expect(after.handledTo).toBeGreaterThan(0);
		// Every message keeps it a day more.
		expect(after.expiresAt).toBeGreaterThanOrEqual(after.updatedAt + TEMP_TTL_MS);
		expect(await inside(stub, (instance) => instance.summaries())).toEqual([expect.objectContaining({ id: 1, kind: "main" })]);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`pt.last:${temp}`))).toBeUndefined();
		expect(await optchatRows()).toEqual(before);

		// No title model was asked; the answer is the user's spend, in the chat's name.
		const usage = await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT source, model, conversation_id FROM usage_calls WHERE source != 'memory'").toArray());
		expect(usage).toEqual([{ source: "thread", model: "faux/chat", conversation_id: temp }]);
		// The push says it answered, and nothing of what.
		expect(await inside(stub, (instance) => instance.pushes)).toEqual([{ title: "Your temporary chat answered", body: "", tag: `c${temp}:answer`, url: "/#temp" }]);

		// Its agent is told nothing of it is kept, and gets no memory.
		const names = await inside(stub, async (instance) => {
			const conversation = await instance.harness.conversation(temp, BACKGROUND_CONTEXT);
			return (await conversation.agent(BACKGROUND_CONTEXT)).extensions.map((e: { name: string }) => e.name);
		});
		expect(names).toContain(TEMP_CHAT_EXTENSION);
		expect(names).not.toContain("memory");
		// Its approvals don't park: unanswered, they are denied, as a helper's are.
		expect(await inside(stub, (instance) => [instance.parks(temp), instance.parks(1)])).toEqual([false, true]);
		expect(await inside(stub, (instance) => instance.conversationUrl(temp))).toBe("/");
		// It can't be named or pinned as it is.
		expect((await call(stub, `/conversations/${temp}`, "PATCH", { title: "x" })).status).toBe(400);
	});

	it("opens over a socket as kind temp, and ends on `end`: deleted, queued for the purge, and the socket shows the main chat", async () => {
		const stub = agent("temp-end");
		const client = await openClient(stub);
		await client.next((m) => m.type === "snapshot");
		client.send({ type: "open", conversation: { new: "temp" }, requestId: "t1" });
		const opened = (await client.next((m) => m.type === "opened" && m.requestId === "t1")) as Opened;
		expect(opened).toMatchObject({ kind: "temp", title: "" });
		const temp = opened.conversationId;
		await client.next((m) => m.type === "snapshot" && m.conversationId === temp);
		// The same requestId again (a reconnect) gets the same chat.
		client.send({ type: "open", conversation: { new: "temp" }, requestId: "t1" });
		expect(await client.next((m) => m.type === "opened" && m.requestId === "t1" && client.received.indexOf(m) > client.received.indexOf(opened))).toMatchObject({ conversationId: temp, kind: "temp" });

		// The main chat can't be ended.
		client.send({ type: "end", conversationId: 1, requestId: "e0" });
		expect(await client.next((m) => m.type === "error" && m.requestId === "e0")).toMatchObject({ message: "only a temporary chat can be ended" });

		const mark = client.received.length;
		client.send({ type: "end", requestId: "e1" });
		expect(await client.next((m) => m.type === "ack" && m.requestId === "e1")).toMatchObject({ conversationId: temp });
		expect(await client.next((m) => m.type === "opened" && m.conversationId === 1, mark)).toMatchObject({ kind: "main" });
		// Ended as asked: no error says it was deleted.
		expect(client.received.slice(mark).some((m) => m.type === "error")).toBe(false);
		expect(await row(stub, temp)).toMatchObject({ deletedAt: expect.any(Number) });
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(PURGE_PENDING_KEY))).toEqual([temp]);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(PURGE_SINCE_KEY))).toEqual(expect.any(Number));
		client.send({ type: "open", conversation: temp, requestId: "o2" });
		expect(await client.next((m) => m.type === "error" && m.requestId === "o2")).toMatchObject({ message: expect.stringContaining("was deleted") });
	});

	it("ends once no client has shown it for the grace period; a client back in time keeps it", async () => {
		const stub = agent("temp-grace");
		const first = await openClient(stub);
		first.send({ type: "open", conversation: { new: "temp" }, requestId: "t1" });
		const temp = ((await first.next((m) => m.type === "opened" && m.requestId === "t1")) as Opened).conversationId;
		await first.next((m) => m.type === "snapshot" && m.conversationId === temp);
		const shown = await row(stub, temp);
		expect(shown.expiresAt).toBeGreaterThan(Date.now() + TEMP_TTL_MS - 60_000);

		// The connection drops: the grace period starts, and the alarm is set for its end.
		first.socket.close(1001, "gone");
		await until(async () => (await row(stub, temp)).expiresAt <= Date.now() + TEMP_GRACE_MS, "the grace period starts");
		expect((await row(stub, temp)).unwatchedAt).toEqual(expect.any(Number));
		const alarm = await inside(stub, (_instance, state) => state.storage.getAlarm());
		expect(alarm).toBeLessThanOrEqual(Date.now() + TEMP_GRACE_MS);

		// It comes back within it (the client still holds the id), and the chat lasts.
		const back = await openClient(stub, `?c=${temp}`);
		expect(await back.next((m) => m.type === "opened")).toMatchObject({ conversationId: temp, kind: "temp" });
		await back.next((m) => m.type === "snapshot" && m.conversationId === temp);
		expect((await row(stub, temp)).expiresAt).toBeGreaterThan(Date.now() + TEMP_TTL_MS - 60_000);
		expect((await row(stub, temp)).unwatchedAt).toBeUndefined();

		// A deadline gone by while a client shows it ends nothing: it is in use.
		await inside(stub, (_instance, state) => state.storage.sql.exec("UPDATE pt_conversations SET expires_at = ? WHERE id = ?", Date.now() - 1, temp));
		await inside(stub, (instance) => instance.alarmBy(Date.now()));
		await runDurableObjectAlarm(stub);
		expect(await row(stub, temp)).toMatchObject({ kind: "temp" });
		expect((await row(stub, temp)).deletedAt).toBeUndefined();
		expect((await row(stub, temp)).expiresAt).toBeGreaterThan(Date.now() + TEMP_TTL_MS - 60_000);

		// It leaves for the main chat: the grace period starts again, and once it is over the alarm ends the chat.
		back.send({ type: "open", conversation: "main", requestId: "m1" });
		await back.next((m) => m.type === "opened" && m.requestId === "m1");
		await until(async () => (await row(stub, temp)).expiresAt <= Date.now() + TEMP_GRACE_MS, "the grace period starts again");
		await inside(stub, (_instance, state) => state.storage.sql.exec("UPDATE pt_conversations SET expires_at = ? WHERE id = ?", Date.now() - 1, temp));
		await inside(stub, (instance) => instance.alarmBy(Date.now()));
		await runDurableObjectAlarm(stub);
		expect(await row(stub, temp)).toMatchObject({ deletedAt: expect.any(Number) });
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(PURGE_PENDING_KEY))).toEqual([temp]);
	});

	it("keeps the grace period of a chat left mid-run: the run's end doesn't keep it", async () => {
		const stub = agent("temp-left-mid-run");
		const client = await openClient(stub);
		client.send({ type: "open", conversation: { new: "temp" }, requestId: "t1" });
		const temp = ((await client.next((m) => m.type === "opened" && m.requestId === "t1")) as Opened).conversationId;
		await client.next((m) => m.type === "snapshot" && m.conversationId === temp);
		faux.setResponses([fauxAssistantMessage(`A long answer. ${"More of it. ".repeat(60)}`)]);
		client.send({ type: "submit", text: "go on at length", requestId: "s1" });
		await client.next((m) => m.type === "events" && m.events.some((e) => e.type === "message_update"));
		client.socket.close(1001, "left");
		await until(async () => (await row(stub, temp)).expiresAt <= Date.now() + TEMP_GRACE_MS, "the grace period starts");
		await settle(stub);
		const after = await row(stub, temp);
		expect(after.handledTo).toBeGreaterThan(0);
		expect(after.expiresAt).toBeLessThanOrEqual(Date.now() + TEMP_GRACE_MS);
	});

	it("ends a day after its last message when no client was ever told it closed, and starts the grace period at startup", { timeout: 60_000 }, async () => {
		let stub = agent("temp-day");
		const { body: temp } = await call(stub, "/conversations", "POST", { kind: "temp" });
		const { body: other } = await call(stub, "/conversations", "POST", { kind: "temp" });
		faux.setResponses([fauxAssistantMessage("Noted.")]);
		await ask(stub, temp.id, "remember nothing");
		// Nobody showed either (made over HTTP): their deadline is the day. A day goes by.
		expect((await row(stub, temp.id)).expiresAt).toBeGreaterThan(Date.now() + TEMP_TTL_MS - 60_000);
		await inside(stub, (_instance, state) => state.storage.sql.exec("UPDATE pt_conversations SET expires_at = ? WHERE id = ?", Date.now() - 1, temp.id));
		expect(await inside(stub, (instance) => instance.nextDue())).toBeLessThanOrEqual(Date.now());
		await inside(stub, (instance) => instance.alarmBy(Date.now()));
		await runDurableObjectAlarm(stub);
		expect(await row(stub, temp.id)).toMatchObject({ deletedAt: expect.any(Number) });
		expect((await row(stub, other.id)).deletedAt).toBeUndefined();

		// The instance stops; at startup, no client shows the other one: its grace period starts.
		await abortAllDurableObjects();
		stub = agent("temp-day");
		await call(stub, "/conversations");
		const after = await row(stub, other.id);
		expect(after.expiresAt).toBeLessThanOrEqual(Date.now() + TEMP_GRACE_MS);
	});

	it("is kept as a chat: listed, searchable, titled, parked, told nothing more, and its clients told it is a thread", async () => {
		const stub = agent("temp-keep");
		const client = await openClient(stub);
		client.send({ type: "open", conversation: { new: "temp" }, requestId: "t1" });
		const temp = ((await client.next((m) => m.type === "opened" && m.requestId === "t1")) as Opened).conversationId;
		await client.next((m) => m.type === "snapshot" && m.conversationId === temp);
		faux.setResponses([fauxAssistantMessage("Lisbon has seven hills.")]);
		await ask(stub, temp, "Tell me about Lisbon");
		expect((await call(stub, "/conversations?q=lisbon")).body.results).toEqual([]);

		// Only a temporary chat can be kept.
		client.send({ type: "keep", conversationId: 1, requestId: "k0" });
		expect(await client.next((m) => m.type === "error" && m.requestId === "k0")).toMatchObject({ message: "only a temporary chat can be kept" });

		titler.setResponses([fauxAssistantMessage("Lisbon's hills")]);
		const mark = client.received.length;
		client.send({ type: "keep", requestId: "k1" });
		expect(await client.next((m) => m.type === "ack" && m.requestId === "k1")).toMatchObject({ conversationId: temp });
		expect(await client.next((m) => m.type === "opened" && m.conversationId === temp, mark)).toMatchObject({ kind: "thread" });
		await client.next((m) => m.type === "snapshot" && m.conversationId === temp, mark);
		await settle(stub);

		expect(await row(stub, temp)).toMatchObject({ kind: "thread", title: "Lisbon's hills", titleAuto: true });
		expect((await row(stub, temp)).expiresAt).toBeUndefined();
		expect((await call(stub, "/conversations")).body.conversations).toEqual([expect.objectContaining({ id: temp, kind: "thread", title: "Lisbon's hills" })]);
		expect((await call(stub, "/conversations?q=seven hills")).body.results).toEqual([expect.objectContaining({ conversationId: temp })]);
		expect(await inside(stub, (instance) => [instance.parks(temp), instance.conversationUrl(temp)])).toEqual([true, `/#c/${temp}`]);
		const names = await inside(stub, async (instance) => {
			const conversation = await instance.harness.conversation(temp, BACKGROUND_CONTEXT);
			return (await conversation.agent(BACKGROUND_CONTEXT)).extensions.map((e: { name: string }) => e.name);
		});
		expect(names).not.toContain(TEMP_CHAT_EXTENSION);
		expect(names, JSON.stringify(names)).toContain("thread-reactions");
		const summaries = (await client.next((m) => m.type === "summaries" && m.list.some((c) => c.id === temp), mark)) as Summaries;
		expect(summaries.list.find((c) => c.id === temp)).toMatchObject({ kind: "thread", last: { from: "assistant", text: "Lisbon has seven hills." } });

		// Kept, its next answer is pushed like a thread's, with its words.
		await recordPushes(stub);
		client.send({ type: "open", conversation: "main", requestId: "m1" });
		await client.next((m) => m.type === "opened" && m.requestId === "m1");
		faux.setResponses([fauxAssistantMessage("And trams.")]);
		await ask(stub, temp, "More?");
		expect(await inside(stub, (instance) => instance.pushes)).toEqual([expect.objectContaining({ title: "PiTerm answered", body: "And trams.", url: `/#c/${temp}` })]);
		// Neither ends nor keeps once it is a thread.
		client.send({ type: "end", conversationId: temp, requestId: "e1" });
		expect(await client.next((m) => m.type === "error" && m.requestId === "e1")).toMatchObject({ message: "only a temporary chat can be ended" });
	});

	it("is kept over HTTP with PATCH {kind: thread}, a title given with it being the user's", async () => {
		const stub = agent("temp-keep-http");
		const { body: temp } = await call(stub, "/conversations", "POST", { kind: "temp" });
		expect((await call(stub, `/conversations/${temp.id}`, "PATCH", { kind: "temp" })).status).toBe(400);
		const kept = await call(stub, `/conversations/${temp.id}`, "PATCH", { kind: "thread", title: "Mine" });
		expect(kept.body).toMatchObject({ id: temp.id, kind: "thread", title: "Mine" });
		expect(await row(stub, temp.id)).toMatchObject({ kind: "thread", titleAuto: false });
	});
	it("isn't ended by a sweep that read it as temporary before it was kept", async () => {
		const stub = agent("temp-sweep-kept");
		const { body: a } = await call(stub, "/conversations", "POST", { kind: "temp" });
		const { body: b } = await call(stub, "/conversations", "POST", { kind: "temp" });
		await inside(stub, (_instance, state) => state.storage.sql.exec("UPDATE pt_conversations SET expires_at = ? WHERE id IN (?, ?)", Date.now() - 1, a.id, b.id));
		// While the sweep ends the first it reached, the other is kept (a PATCH arriving between the sweep's awaits).
		const [ended, kept] = await inside(stub, async (instance) => {
			const end = instance.endChat.bind(instance);
			let first: number | undefined;
			instance.endChat = async (id: number) => {
				if (first === undefined) {
					first = id;
					await instance.keepChat(id === a.id ? b.id : a.id);
				}
				return end(id);
			};
			await instance.sweepTemps();
			instance.endChat = end;
			return [first!, first === a.id ? b.id : a.id];
		});
		expect(await row(stub, ended)).toMatchObject({ deletedAt: expect.any(Number) });
		expect(await row(stub, kept)).toMatchObject({ kind: "thread" });
		expect((await row(stub, kept)).deletedAt).toBeUndefined();
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(PURGE_PENDING_KEY))).toEqual([ended]);
	});

	it("lasts a day more for a message in the last minutes of its day when no client left it (used over HTTP)", async () => {
		const stub = agent("temp-late-message");
		const { body: temp } = await call(stub, "/conversations", "POST", { kind: "temp" });
		// Nearly a day without a message: under two minutes left, though no grace period runs.
		await inside(stub, (_instance, state) => state.storage.sql.exec("UPDATE pt_conversations SET expires_at = ? WHERE id = ?", Date.now() + 60_000, temp.id));
		faux.setResponses([fauxAssistantMessage("Still here.")]);
		await ask(stub, temp.id, "one more thing");
		const after = await row(stub, temp.id);
		expect(after.unwatchedAt).toBeUndefined();
		expect(after.expiresAt).toBeGreaterThan(Date.now() + TEMP_TTL_MS - 60_000);
	});

	it("drops the approvals it waits on when it ends: the cards go at once, with what they would do, and the call is denied", async () => {
		const stub = agent("temp-end-approval");
		const { body: temp } = await call(stub, "/conversations", "POST", { kind: "temp" });
		const client = await openClient(stub);
		await client.next((m) => m.type === "approvals");
		await inside(stub, (instance, state) => {
			// The main chat's, unanswered, and a grant the user gave: neither is the temporary chat's.
			state.storage.kv.put("approval:main-1", { id: "main-1", what: "Push", detail: "git push origin main", conversationId: "1", at: Date.now() });
			state.storage.kv.put("approval-grant:push", { kind: "push", at: Date.now() });
			instance.waiting = instance.approvals.ask("temp-1", String(temp.id), "Push", "git push origin secret-plans", BACKGROUND_CONTEXT);
		});
		expect(await inside(stub, (instance) => instance.approvals.pending().map((a: { id: string }) => a.id))).toEqual(["main-1", "temp-1"]);

		const mark = client.received.length;
		expect((await call(stub, `/conversations/${temp.id}`, "DELETE")).status).toBe(200);
		const outcome = await inside(stub, async (instance, state) => ({
			answer: await Promise.race([instance.waiting, new Promise((resolve) => setTimeout(() => resolve("still waiting"), 200))]),
			pending: instance.approvals.pending().map((a: { id: string }) => a.id),
			record: state.storage.kv.get("approval:temp-1"),
			grant: state.storage.kv.get("approval-grant:push"),
		}));
		expect(outcome).toMatchObject({ answer: "denied", pending: ["main-1"], record: undefined, grant: { kind: "push" } });
		const frame = await client.next((m) => m.type === "approvals", mark);
		expect(JSON.stringify(frame)).not.toContain("secret-plans");

		// A call its run makes before its abort lands asks nobody and keeps nothing; one recorded anyway is never shown.
		const late = await inside(stub, async (instance, state) => {
			const answer = await instance.approvals.ask("temp-2", String(temp.id), "Push", "git push origin more-plans", BACKGROUND_CONTEXT);
			state.storage.kv.put("approval:temp-3", { id: "temp-3", what: "Push", detail: "git push origin late", conversationId: String(temp.id), at: Date.now() });
			return { answer, record: state.storage.kv.get("approval:temp-2"), pending: instance.approvals.pending().map((a: { id: string }) => a.id) };
		});
		expect(late).toEqual({ answer: "denied", record: undefined, pending: ["main-1"] });
	});

	it("finishes a keep cut short when the user tries again: acknowledged, not refused as a thread", async () => {
		const stub = agent("temp-keep-retry");
		const client = await openClient(stub);
		client.send({ type: "open", conversation: { new: "temp" }, requestId: "t1" });
		const temp = ((await client.next((m) => m.type === "opened" && m.requestId === "t1")) as Opened).conversationId;
		await client.next((m) => m.type === "snapshot" && m.conversationId === temp);
		faux.setResponses([fauxAssistantMessage("Porto has bridges.")]);
		await ask(stub, temp, "Tell me about Porto");
		const extensions = () =>
			inside(stub, async (instance) => {
				const conversation = await instance.harness.conversation(temp, BACKGROUND_CONTEXT);
				return (await conversation.agent(BACKGROUND_CONTEXT)).extensions.map((e: { name: string }) => e.name);
			});

		// The keep fails once its words are indexed, before its agent was told (a deploy would stop it there too).
		await inside(stub, (instance) => {
			const harness = instance.harness;
			const original = harness.conversation;
			harness.conversation = async (...args: unknown[]) => {
				harness.conversation = original;
				const conversation = await original.apply(harness, args);
				return new Proxy(conversation, {
					get: (target, key) => (key === "configure" ? async () => { throw new Error("stopped partway"); } : typeof target[key] === "function" ? target[key].bind(target) : target[key]),
				});
			};
		});
		client.send({ type: "keep", requestId: "k1" });
		expect(await client.next((m) => m.type === "error" && m.requestId === "k1")).toMatchObject({ message: "stopped partway" });
		// Temporary still, as the error tells the page: in no list or search, and its deadline runs.
		expect(await row(stub, temp)).toMatchObject({ kind: "temp", keeping: true, expiresAt: expect.any(Number) });
		expect((await call(stub, "/conversations")).body.conversations).toEqual([]);
		expect((await call(stub, "/conversations?q=bridges")).body.results).toEqual([]);
		expect(await extensions()).toContain(TEMP_CHAT_EXTENSION);

		titler.setResponses([fauxAssistantMessage("Porto's bridges")]);
		client.send({ type: "keep", requestId: "k2" });
		expect(await client.next((m) => m.type === "ack" && m.requestId === "k2")).toMatchObject({ conversationId: temp });
		await settle(stub);
		expect(await row(stub, temp)).toMatchObject({ kind: "thread", keeping: false, title: "Porto's bridges" });
		expect(await extensions()).not.toContain(TEMP_CHAT_EXTENSION);
		expect((await call(stub, "/conversations?q=bridges")).body.results).toEqual([expect.objectContaining({ conversationId: temp })]);
		// Done, it is a thread like any other: keeping it again is refused.
		client.send({ type: "keep", requestId: "k3" });
		expect(await client.next((m) => m.type === "error" && m.requestId === "k3")).toMatchObject({ message: "only a temporary chat can be kept" });
	});

	it("ends a keep cut short when the user ends it instead: the page that asked still shows it as temporary", async () => {
		const stub = agent("temp-keep-then-end");
		const client = await openClient(stub);
		client.send({ type: "open", conversation: { new: "temp" }, requestId: "t1" });
		const temp = ((await client.next((m) => m.type === "opened" && m.requestId === "t1")) as Opened).conversationId;
		await client.next((m) => m.type === "snapshot" && m.conversationId === temp);
		faux.setResponses([fauxAssistantMessage("Porto has bridges.")]);
		await ask(stub, temp, "Tell me about Porto");
		await inside(stub, (instance) => {
			const harness = instance.harness;
			const original = harness.conversation;
			harness.conversation = async (...args: unknown[]) => {
				harness.conversation = original;
				const conversation = await original.apply(harness, args);
				return new Proxy(conversation, {
					get: (target, key) => (key === "configure" ? async () => { throw new Error("stopped partway"); } : typeof target[key] === "function" ? target[key].bind(target) : target[key]),
				});
			};
		});
		client.send({ type: "keep", requestId: "k1" });
		await client.next((m) => m.type === "error" && m.requestId === "k1");
		expect(await row(stub, temp)).toMatchObject({ kind: "temp", keeping: true });

		client.send({ type: "end", conversationId: temp, requestId: "e1" });
		expect(await client.next((m) => m.type === "ack" && m.requestId === "e1")).toBeDefined();
		expect((await row(stub, temp))?.deletedAt).toBeDefined();
		await settle(stub);
		expect(await inside(stub, (instance) => instance.conversations.keepingIds())).toEqual([]);
	});

	it("fails a keep whose indexing fails, leaving it temporary and marked, and finishes it on a retry", async () => {
		const stub = agent("temp-keep-index-fails");
		const client = await openClient(stub);
		client.send({ type: "open", conversation: { new: "temp" }, requestId: "t1" });
		const temp = ((await client.next((m) => m.type === "opened" && m.requestId === "t1")) as Opened).conversationId;
		await client.next((m) => m.type === "snapshot" && m.conversationId === temp);
		faux.setResponses([fauxAssistantMessage("Coimbra has a university.")]);
		await ask(stub, temp, "Tell me about Coimbra");
		await inside(stub, (instance) => {
			const original = instance.conversations.indexText;
			instance.conversations.indexText = async () => {
				instance.conversations.indexText = original;
				throw new Error("storage hiccup");
			};
		});
		client.send({ type: "keep", requestId: "k1" });
		expect(await client.next((m) => m.type === "error" && m.requestId === "k1")).toMatchObject({ message: "storage hiccup" });
		expect(await row(stub, temp)).toMatchObject({ kind: "temp", keeping: true, indexedTo: 0 });
		expect(await inside(stub, (instance) => instance.conversations.keepingIds())).toEqual([temp]);

		client.send({ type: "keep", requestId: "k2" });
		expect(await client.next((m) => m.type === "ack" && m.requestId === "k2")).toMatchObject({ conversationId: temp });
		await settle(stub);
		expect(await row(stub, temp)).toMatchObject({ kind: "thread", keeping: false });
		expect((await call(stub, "/conversations?q=university")).body.results).toEqual([expect.objectContaining({ conversationId: temp })]);
	});

	it("finishes a keep cut short at the next start, before its row became a thread", { timeout: 60_000 }, async () => {
		let stub = agent("temp-keep-restart-temp");
		const { body: temp } = await call(stub, "/conversations", "POST", { kind: "temp" });
		faux.setResponses([fauxAssistantMessage("Faro is sunny.")]);
		await ask(stub, temp.id, "Tell me about Faro");
		// The instance stopped right after the keep began.
		await inside(stub, (instance) => instance.conversations.keep(temp.id));
		await abortAllDurableObjects();
		stub = agent("temp-keep-restart-temp");
		titler.setResponses([fauxAssistantMessage("Sunny Faro")]);
		await call(stub, "/conversations");
		await settle(stub);
		expect(await row(stub, temp.id)).toMatchObject({ kind: "thread", keeping: false, title: "Sunny Faro" });
		expect((await row(stub, temp.id)).expiresAt).toBeUndefined();
		expect((await call(stub, "/conversations?q=faro is sunny")).body.results).toEqual([expect.objectContaining({ conversationId: temp.id })]);
	});

	it("treats a row an earlier build made a thread before the rest of its keep as a thread: not ended, not kept, and cleared at the next start", { timeout: 60_000 }, async () => {
		let stub = agent("temp-keep-legacy-thread");
		const { body: temp } = await call(stub, "/conversations", "POST", { kind: "temp" });
		faux.setResponses([fauxAssistantMessage("Braga is old.")]);
		await ask(stub, temp.id, "Tell me about Braga");
		await inside(stub, (_instance, state) => state.storage.sql.exec("UPDATE pt_conversations SET kind = 'thread', expires_at = NULL, keeping = 1 WHERE id = ?", temp.id));
		// End and delete, sent by a page that still showed it as temporary, is refused (and settles there), not a delete;
		// a keep is refused as for any thread, so the page doesn't say it is still temporary.
		const client = await openClient(stub);
		client.send({ type: "end", conversationId: temp.id, requestId: "e1" });
		expect(await client.next((m) => m.type === "error" && m.requestId === "e1")).toMatchObject({ type: "error", message: "only a temporary chat can be ended" });
		expect((await row(stub, temp.id))?.deletedAt).toBeUndefined();
		client.send({ type: "keep", conversationId: temp.id, requestId: "k1" });
		expect(await client.next((m) => m.type === "error" && m.requestId === "k1")).toMatchObject({ type: "error", message: "only a temporary chat can be kept" });
		await abortAllDurableObjects();
		stub = agent("temp-keep-legacy-thread");
		await call(stub, "/conversations");
		await settle(stub);
		expect(await row(stub, temp.id)).toMatchObject({ kind: "thread", keeping: false });
		expect(await inside(stub, (instance) => instance.conversations.keepingIds())).toEqual([]);
	});

	it("answers an end of a chat already ended, purged, or never made with an error that settles it on the page", { timeout: 60_000 }, async () => {
		let stub = agent("temp-end-gone");
		const { body: temp } = await call(stub, "/conversations", "POST", { kind: "temp" });
		let client = await openClient(stub);
		client.send({ type: "end", conversationId: temp.id, requestId: "e1" });
		await client.next((m) => m.type === "ack" && m.requestId === "e1");
		// Sent again (the ack went with a dropped socket), before and after the purge, and for an id never made.
		client.send({ type: "end", conversationId: temp.id, requestId: "e2" });
		const ended = await client.next((m) => m.type === "error" && m.requestId === "e2");
		// The purge runs at the next start.
		await abortAllDurableObjects();
		stub = agent("temp-end-gone");
		client = await openClient(stub);
		expect(await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT id FROM pt_conversations WHERE id = ?", temp.id).toArray())).toEqual([]);
		client.send({ type: "end", conversationId: temp.id, requestId: "e3" });
		const purged = await client.next((m) => m.type === "error" && m.requestId === "e3");
		client.send({ type: "end", conversationId: 9999, requestId: "e4" });
		const never = await client.next((m) => m.type === "error" && m.requestId === "e4");
		client.send({ type: "end", conversationId: -1, requestId: "e5" });
		const malformed = await client.next((m) => m.type === "error" && m.requestId === "e5");
		for (const [requestId, answer] of [["e2", ended], ["e3", purged], ["e4", never], ["e5", malformed]] as const) {
			const ends = new Map();
			queueEnd(ends, temp.id, requestId);
			expect(settleEnd(ends, answer), JSON.stringify(answer)).toBe(temp.id);
		}
	});

	it("arms the alarm for its deadline when made, and for the purge's restart check when ended, on an object with none set", async () => {
		const stub = agent("temp-alarm-armed");
		await call(stub, "/conversations");
		await settle(stub);
		await inside(stub, (_instance, state) => state.storage.deleteAlarm());
		const { body: temp } = await call(stub, "/conversations", "POST", { kind: "temp" });
		const alarm = await inside(stub, (_instance, state) => state.storage.getAlarm());
		expect(alarm).not.toBeNull();
		expect(alarm).toBeLessThanOrEqual((await row(stub, temp.id)).expiresAt);

		// Over a socket too.
		await inside(stub, (_instance, state) => state.storage.deleteAlarm());
		const client = await openClient(stub);
		client.send({ type: "open", conversation: { new: "temp" }, requestId: "t1" });
		const made = ((await client.next((m) => m.type === "opened" && m.requestId === "t1")) as Opened).conversationId;
		expect(await inside(stub, (_instance, state) => state.storage.getAlarm())).toBeLessThanOrEqual((await row(stub, made)).expiresAt);
		client.socket.close(1000, "done");

		// Deleting a chat queues the purge, whose check is due in half a day.
		await inside(stub, (_instance, state) => state.storage.sql.exec("UPDATE pt_conversations SET expires_at = NULL WHERE kind = 'temp'"));
		await inside(stub, (_instance, state) => state.storage.deleteAlarm());
		expect((await call(stub, `/conversations/${temp.id}`, "DELETE")).status).toBe(200);
		const purge = await inside(stub, (_instance, state) => state.storage.getAlarm());
		expect(purge).not.toBeNull();
		expect(purge).toBeLessThanOrEqual(await inside(stub, (instance) => instance.purgeDue()));
	});
});

describe("the purge", () => {
	it("removes an ended chat's rows, and those of a conversation it owned, at the next start; others' rows stay", { timeout: 60_000 }, async () => {
		let stub = agent("purge-restart");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });
		const { body: temp } = await call(stub, "/conversations", "POST", { kind: "temp" });
		faux.setResponses([fauxAssistantMessage("Main answer."), fauxAssistantMessage("Thread answer."), fauxAssistantMessage("Temp answer.")]);
		titler.setResponses([fauxAssistantMessage("Kept")]);
		await ask(stub, undefined, "main question");
		await ask(stub, thread.id, "thread question");
		await ask(stub, temp.id, "temp question");
		await inside(stub, (_instance, state) => {
			const kv = state.storage.kv;
			kv.put(`pinned-runner:${temp.id}`, { runnerId: "mac" });
			kv.put(`approval-resume:${temp.id}:a1`, { until: Date.now() + 1000 });
			kv.put(`approval-resume:${thread.id}:a2`, { until: Date.now() + 1000 });
			kv.put("helper-run:h1", { id: "h1", conversationId: 777_777 });
			kv.put("helper-run:h2", { id: "h2", conversationId: thread.id });
			// Approvals answered already (ending leaves those to the purge), of the chat, of a conversation it owned, and of
			// another chat; and a grant, which is no chat's.
			const decided = { what: "Push", detail: "git push", at: Date.now(), decision: "denied", decidedAt: Date.now() };
			kv.put("approval:p1", { ...decided, id: "p1", conversationId: String(temp.id) });
			kv.put("approval:p2", { ...decided, id: "p2", conversationId: "777777" });
			kv.put("approval:p3", { ...decided, id: "p3", conversationId: String(thread.id) });
			kv.put("approval-grant:push", { kind: "push", at: Date.now() });
		});

		// An inline helper's conversation, owned by one of the temporary chat's tasks, with an entry of its own.
		const child = 777_777;
		await inside(stub, (_instance, state) => {
			const task = state.storage.sql.exec<{ id: number }>("SELECT id FROM tasks WHERE conversation_id = ? LIMIT 1", temp.id).one().id;
			state.storage.sql.exec("INSERT INTO conversations (id, owner_conversation_id, owner_task_id, record) VALUES (?, NULL, ?, '{}')", child, task);
			state.storage.sql.exec("INSERT INTO record_ids (id, record_type) VALUES (?, 'conversation')", child);
			state.storage.sql.exec("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, NULL, 1, '{}')", child + 1, child);
			state.storage.sql.exec("INSERT INTO record_ids (id, record_type) VALUES (?, 'entry')", child + 1);
		});
		const count = (ids: number[]) =>
			inside(stub, (_instance, state) => {
				const list = ids.join(",");
				const n = (query: string) => state.storage.sql.exec<{ n: number }>(query).one().n;
				const tasks = state.storage.sql.exec<{ id: number }>(`SELECT id FROM tasks WHERE conversation_id IN (${list})`).toArray().map((r) => r.id);
				return {
					entries: n(`SELECT COUNT(*) AS n FROM entries WHERE conversation_id IN (${list})`),
					tasks: tasks.length,
					submissions: n(`SELECT COUNT(*) AS n FROM submissions WHERE conversation_id IN (${list})`),
					conversations: n(`SELECT COUNT(*) AS n FROM conversations WHERE id IN (${list})`),
					documents: n(`SELECT COUNT(*) AS n FROM documents WHERE (scope_kind = 'conversation' AND owner_id IN (${list})) OR (scope_kind = 'task' AND owner_id IN (${tasks.join(",") || "NULL"}))`),
					index: n(`SELECT COUNT(*) AS n FROM pt_conversations WHERE id IN (${list})`),
				};
			});
		const before = await count([temp.id, child]);
		expect(before.entries).toBeGreaterThan(1);
		expect(before.documents).toBeGreaterThan(0);
		const keptBefore = await count([1, thread.id]);
		const ids = await inside(stub, (_instance, state) => {
			const conv = state.storage.sql.exec<{ id: number }>("SELECT id FROM entries WHERE conversation_id IN (?, ?) UNION SELECT id FROM tasks WHERE conversation_id IN (?, ?) UNION SELECT id FROM submissions WHERE conversation_id IN (?, ?)", temp.id, child, temp.id, child, temp.id, child).toArray();
			return [temp.id, child, ...conv.map((r) => r.id)];
		});

		expect((await call(stub, `/conversations/${temp.id}`, "DELETE")).status).toBe(200);
		// Hidden at once; its rows stay until the restart.
		expect((await count([temp.id, child])).entries).toBe(before.entries);
		await abortAllDurableObjects();
		stub = agent("purge-restart");
		// Memory's summaries of the main chat ask the same model: an answer for each.
		faux.setResponses(Array.from({ length: 6 }, () => fauxAssistantMessage("Main still answers.")));
		const again = await call(stub, "/submit", "POST", { text: "still there?" });
		const waited = await call(stub, `/wait?submission=${again.body.submissionId}`);
		expect(waited.body.status, JSON.stringify((await call(stub, "/context")).body.filter((m: any) => m.role === "assistant"))).toBe("done");

		expect(await count([temp.id, child])).toEqual({ entries: 0, tasks: 0, submissions: 0, conversations: 0, documents: 0, index: 0 });
		const records = await inside(stub, (_instance, state) => state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM record_ids WHERE id IN (${ids.join(",")})`).one().n);
		expect(records).toBe(0);
		const kept = await count([1, thread.id]);
		expect(kept.entries).toBeGreaterThan(keptBefore.entries); // the main chat answered again
		expect(kept.index).toBe(1);
		expect((await call(stub, "/conversations?q=thread question")).body.results).toHaveLength(1);
		expect(JSON.stringify((await call(stub, "/context")).body)).toContain("Main still answers.");
		const kv = await inside(stub, (_instance, state) => ({
			pending: state.storage.kv.get(PURGE_PENDING_KEY),
			since: state.storage.kv.get(PURGE_SINCE_KEY),
			pin: state.storage.kv.get(`pinned-runner:${temp.id}`),
			resumes: Array.from(state.storage.kv.list({ prefix: "approval-resume:" }), ([key]) => key),
			helpers: Array.from(state.storage.kv.list({ prefix: "helper-run:" }), ([key]) => key),
			approvals: Array.from(state.storage.kv.list({ prefix: "approval:" }), ([key]) => key),
			grant: state.storage.kv.get("approval-grant:push"),
			reset: state.storage.kv.get("forget-reset-runners"),
		}));
		expect(kv).toMatchObject({ pending: undefined, since: undefined, pin: undefined, resumes: [`approval-resume:${thread.id}:a2`], approvals: ["approval:p3"], grant: { kind: "push" }, reset: expect.any(Array) });
		expect(kv.helpers).not.toContain("helper-run:h1");
	});

	it("keeps a chat with work in flight queued, counting the tries, and never drops the queue", async () => {
		const stub = agent("purge-busy");
		await call(stub, "/conversations");
		const outcome = await inside(stub, (_instance, state) => {
			const busy = 888_888;
			state.storage.sql.exec("INSERT INTO conversations (id, owner_conversation_id, owner_task_id, record) VALUES (?, NULL, NULL, '{}')", busy);
			state.storage.sql.exec("INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, ?, NULL, 'queued', '{}')", busy + 1, busy);
			state.storage.kv.put(PURGE_PENDING_KEY, [busy]);
			state.storage.kv.put("test-run:x", { conversationId: busy });
			state.storage.kv.put("test-run:y", { conversationId: 1 });
			state.storage.kv.put(`test-resume:${busy}:1`, true);
			state.storage.kv.put(`test-key:${busy}`, true);
			const kv = {
				keysFor: (id: number) => [`test-key:${id}`],
				prefixesFor: (id: number) => [`test-resume:${id}:`],
				records: [{ prefix: "test-run:", conversationOf: (record: unknown) => (record as { conversationId: number }).conversationId }],
			};
			const runs = [];
			for (let i = 0; i < MAX_PURGE_TRIES + 1; i++) runs.push(applyPendingPurges(state.storage, kv));
			const queued = { pending: state.storage.kv.get(PURGE_PENDING_KEY), tries: state.storage.kv.get(PURGE_TRIES_KEY) };
			// Its work is done: the next start purges it.
			state.storage.sql.exec("UPDATE submissions SET status = 'done' WHERE id = ?", busy + 1);
			const done = applyPendingPurges(state.storage, kv);
			const left = state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM conversations WHERE id = ?", busy).one().n;
			const keys = Array.from(state.storage.kv.list({ prefix: "test-" }), ([key]) => key);
			return { first: runs[0], queued, done, left, keys, tries: state.storage.kv.get(PURGE_TRIES_KEY), pending: state.storage.kv.get(PURGE_PENDING_KEY) };
		});
		expect(outcome.first).toEqual({ purged: [], kept: [888_888], rows: 0 });
		expect(outcome.queued).toEqual({ pending: [888_888], tries: MAX_PURGE_TRIES + 1 });
		expect(outcome.done.purged).toEqual([888_888]);
		expect(outcome).toMatchObject({ left: 0, tries: undefined, pending: undefined, keys: ["test-run:y"] });
		// Its tries spent, the alarm asks for no more restarts for it (it waits for the next start).
		expect(await inside(stub, (instance) => instance.purgeDue())).toBeUndefined();
	});

	it("restarts for the purge from the alarm once the oldest chat waited half a day and no client is connected, or a day with one, when nothing is in flight", async () => {
		// An object of its own each try: a retry (CI) must not start from what a failed try left in storage.
		const stub = agent(`purge-alarm-${crypto.randomUUID()}`);
		const { body: temp } = await call(stub, "/conversations", "POST", { kind: "temp" });
		await call(stub, `/conversations/${temp.id}`, "DELETE");
		await inside(stub, (instance) => {
			instance.restarts = 0;
			instance.restartWhenIdle = () => void instance.restarts++;
		});
		/**
		 * The alarm, run once by hand. It is set an hour off first, never due now: one due now may fire by itself before
		 * it is run here, and then runs twice. `before` changes what the alarm is to find in the same step as that, so no
		 * alarm of the object's own (it sets one a second off while work is in flight) comes between the two.
		 */
		const fire = async (before?: (instance: any, state: DurableObjectState) => void) => {
			await inside(stub, (instance, state) => {
				before?.(instance, state);
				return state.storage.setAlarm(Date.now() + 3_600_000);
			});
			expect(await runDurableObjectAlarm(stub)).toBe(true);
		};
		const due = await inside(stub, (instance) => instance.purgeDue());
		expect(due).toBeGreaterThan(Date.now() + 11 * 3_600_000);
		// Not yet half a day.
		await fire();
		expect(await inside(stub, (instance) => instance.restarts)).toBe(0);

		// Half a day, but a client is connected: it looks again in an hour.
		await inside(stub, (_instance, state) => state.storage.kv.put(PURGE_SINCE_KEY, Date.now() - 13 * 3_600_000));
		const client = await openClient(stub);
		await client.next((m) => m.type === "snapshot");
		await fire();
		expect(await inside(stub, (instance) => instance.restarts)).toBe(0);
		expect(await inside(stub, (instance) => instance.purgeDue())).toBeGreaterThan(Date.now() + 50 * 60_000);

		// Never closed (an app left open), but once the oldest has waited a day the alarm comes for it then...
		await inside(stub, (_instance, state) => state.storage.kv.put(PURGE_SINCE_KEY, Date.now() - 23.5 * 3_600_000));
		expect(await inside(stub, (instance) => instance.purgeDue())).toBeLessThanOrEqual(Date.now() + 30 * 60_000);
		// ...and restarts with the client connected, once nothing is in flight anywhere.
		await fire((_instance, state) => {
			state.storage.kv.put(PURGE_SINCE_KEY, Date.now() - 25 * 3_600_000);
			state.storage.kv.delete("purge-checked");
			state.storage.sql.exec("INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, 1, NULL, 'queued', '{}')", 999_999);
		});
		expect(await inside(stub, (instance) => instance.restarts)).toBe(0);
		// The look just made doesn't put the next off an hour, past the day. (At least once: past the day every alarm
		// asks, an alarm of the object's own as well as this one, and the object's restart is what ends that.)
		await fire((_instance, state) => state.storage.sql.exec("DELETE FROM submissions WHERE id = ?", 999_999));
		expect(await inside(stub, (instance) => instance.restarts)).toBeGreaterThanOrEqual(1);

		// Within the day, a client connected holds it back; none, and it restarts.
		await fire((instance, state) => {
			state.storage.kv.put(PURGE_SINCE_KEY, Date.now() - 13 * 3_600_000);
			state.storage.kv.delete("purge-checked");
			instance.restarts = 0;
		});
		expect(await inside(stub, (instance) => instance.restarts)).toBe(0);
		client.socket.close(1000, "bye");
		await until(async () => inside(stub, (_instance, state) => state.getWebSockets("client").length === 0), "the client is gone");
		// The look just made (the client still connected) isn't what holds this one back: only the hour since it would.
		await fire((_instance, state) => state.storage.kv.delete("purge-checked"));
		expect(await inside(stub, (instance) => instance.restarts)).toBeGreaterThanOrEqual(1);
	});
});

describe("the summaries frame", () => {
	it("lists the main chat first, then the threads, with the last thing said and whether each is working; never a temporary chat", async () => {
		const stub = agent("summaries");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });
		const client = await openClient(stub);
		const first = (await client.next((m) => m.type === "summaries")) as Summaries;
		expect(first.list).toEqual([
			expect.objectContaining({ id: 1, kind: "main", title: "", model: { provider: "faux", modelId: "chat" }, busy: false, pinned: true }),
			expect.objectContaining({ id: thread.id, kind: "thread", busy: false }),
		]);
		expect(first.list[0].last).toBeUndefined();

		// A run in the main chat: a frame says it is working, then one with its answer, and it is idle.
		faux.setResponses([fauxAssistantMessage(`The answer, ${"at some length ".repeat(20)}`)]);
		let mark = client.received.length;
		client.send({ type: "submit", text: "a question", requestId: "q1" });
		const busy = (await client.next((m) => m.type === "summaries" && m.list[0].busy, mark)) as Summaries;
		expect(busy.list[0]).toMatchObject({ kind: "main", busy: true });
		const done = (await client.next((m) => m.type === "summaries" && !m.list[0].busy && m.list[0].last?.from === "assistant", mark)) as Summaries;
		const last = done.list[0].last!;
		expect(last).toMatchObject({ from: "assistant", at: expect.any(Number), entryId: expect.any(Number) });
		expect(last.text.startsWith("The answer, at some length")).toBe(true);
		expect(last.text.length).toBeLessThanOrEqual(140);
		expect(last.text.endsWith("…")).toBe(true);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get("pt.last:1"))).toEqual(last);
		// The user's message came first, and was the last thing said for a while.
		expect(client.received.slice(mark).some((m) => m.type === "summaries" && m.list[0].last?.from === "user" && m.list[0].last.text === "a question")).toBe(true);

		// A thread's run: its row says what was said, the answer last.
		faux.setResponses([fauxAssistantMessage("Thread reply.")]);
		titler.setResponses([fauxAssistantMessage("A thread")]);
		mark = client.received.length;
		await ask(stub, thread.id, "thread message");
		const threaded = (await client.next((m) => m.type === "summaries" && m.list.some((c) => c.id === thread.id && c.last?.text === "Thread reply."), mark)) as Summaries;
		expect(threaded.list.find((c) => c.id === thread.id)).toMatchObject({ busy: false, last: { from: "assistant", text: "Thread reply." } });

		// A temporary chat's run: no row of it in any frame, and nothing kept of it.
		const { body: temp } = await call(stub, "/conversations", "POST", { kind: "temp" });
		faux.setResponses([fauxAssistantMessage("Temporary reply.")]);
		mark = client.received.length;
		await ask(stub, temp.id, "temporary message");
		await new Promise((resolve) => setTimeout(resolve, 50));
		const later = client.received.slice(mark);
		expect(later.filter((m) => m.type === "summaries" || m.type === "conversations").some((m) => JSON.stringify(m).includes("emporary") || (m as Summaries).list.some((c) => c.id === temp.id))).toBe(false);
	});

	it("shows a thread's own new message as its last as its run starts, and an answer's words without their markdown", async () => {
		const stub = agent("summaries-user-first");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });
		// This client shows the main chat; the message comes from elsewhere (HTTP, as another device's would).
		const client = await openClient(stub);
		await client.next((m) => m.type === "summaries");
		faux.setResponses([fauxAssistantMessage(`# Rain\n**Smokey** and \`grey\`, see [the list](https://example.com). ${"More. ".repeat(80)}`)]);
		titler.setResponses([fauxAssistantMessage("Cats")]);
		const mark = client.received.length;
		const submitted = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text: "name my cat" });
		const asked = (await client.next((m) => m.type === "summaries" && m.list.some((c) => c.id === thread.id && c.last?.from === "user"), mark)) as Summaries;
		expect(asked.list.find((c) => c.id === thread.id)?.last).toMatchObject({ from: "user", text: "name my cat" });
		expect((await call(stub, `/wait?submission=${submitted.body.submissionId}`)).body.status).toBe("done");
		await settle(stub);
		const answered = (await client.next((m) => m.type === "summaries" && m.list.some((c) => c.id === thread.id && c.last?.from === "assistant"), mark)) as Summaries;
		expect(answered.list.find((c) => c.id === thread.id)?.last?.text.startsWith("Rain Smokey and grey, see the list. More.")).toBe(true);
	});

	it("sends one build at a time, so an older list never lands after a newer one, and an unchanged list once", async () => {
		const stub = agent("summaries-order");
		const client = await openClient(stub);
		await client.next((m) => m.type === "summaries");
		await settle(stub);
		const mark = client.received.length;
		await inside(stub, async (instance) => {
			let builds = 0;
			instance.clients.summaries = async () => {
				const n = ++builds;
				// The first build is slow: a second asked for meanwhile must not overtake it.
				await new Promise((resolve) => setTimeout(resolve, n === 1 ? 80 : 0));
				return [{ id: 1, kind: "main", title: String(n), updatedAt: 0, pinned: true, busy: false }];
			};
			instance.clients.broadcastSummaries();
			await new Promise((resolve) => setTimeout(resolve, 10));
			instance.clients.broadcastSummaries();
			await new Promise((resolve) => setTimeout(resolve, 150));
			// Nothing changed: no frame.
			instance.clients.summaries = async () => [{ id: 1, kind: "main", title: "2", updatedAt: 0, pinned: true, busy: false }];
			instance.clients.broadcastSummaries();
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		const titles = client.received.slice(mark).flatMap((m) => (m.type === "summaries" ? [m.list[0].title] : []));
		expect(titles).toEqual(["1", "2"]);
	});

	it("reads the last thing said from the transcript once for a conversation from before it was kept", async () => {
		const stub = agent("summaries-backfill");
		faux.setResponses([fauxAssistantMessage("From before.")]);
		await ask(stub, undefined, "old question");
		await inside(stub, (_instance, state) => state.storage.kv.delete("pt.last:1"));
		const rows = await inside(stub, (instance) => instance.summaries());
		expect(rows[0]).toMatchObject({ id: 1, last: { from: "assistant", text: "From before." } });
		expect(await inside(stub, (_instance, state) => state.storage.kv.get("pt.last:1"))).toMatchObject({ text: "From before." });
		// One with nothing said is remembered as such, and not read again.
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });
		await inside(stub, (instance) => instance.summaries());
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`pt.last:${thread.id}`))).toEqual({ none: true });
	});
});

describe("a temporary chat sweep that fails", () => {
	it("is not tried again, nor the alarm brought back for it, until a minute on, whatever threw", async () => {
		const stub = agent("temp-sweep-fails");
		await call(stub, "/conversations");
		const outcome = await inside(stub, async (instance) => {
			const past = Date.now() - 1_000;
			let listed = 0;
			let ends = 0;
			instance.conversations.nextExpiry = () => past;
			instance.conversations.live = () => ({ kind: "temp", expiresAt: past });
			instance.endChat = async () => {
				ends++;
				throw new Error("storage hiccup");
			};
			// A chat that won't end: the floor is set, and the sweeps meanwhile skip.
			instance.conversations.liveTemps = () => (listed++, [{ id: 5 }]);
			await instance.sweepTemps();
			const floor = instance.tempsRetryAt - Date.now();
			await instance.sweepTemps();
			const skipped = { listed, ends };
			const due = instance.nextDue() - Date.now();
			// A throw outside endChat (listing the chats) sets it too.
			instance.tempsRetryAt = 0;
			instance.conversations.liveTemps = () => {
				listed++;
				throw new Error("sql hiccup");
			};
			const threw = await instance.sweepTemps().then(
				() => false,
				() => true,
			);
			return { floor, skipped, due, threw, floorAfterThrow: instance.tempsRetryAt - Date.now() };
		});
		expect(outcome.floor).toBeGreaterThan(55_000);
		expect(outcome.skipped).toEqual({ listed: 1, ends: 1 });
		expect(outcome.due).toBeGreaterThan(55_000);
		expect(outcome.threw).toBe(true);
		expect(outcome.floorAfterThrow).toBeGreaterThan(55_000);
	});
});
