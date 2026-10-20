import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { PURGE_PENDING_KEY } from "../src/conversations/conversations.ts";
import { HELPER_THREAD_PREFIX } from "../src/helpers/background.ts";
import { REMINDER_KIND, Reminders, REMINDERS_KEY } from "../src/reminders/reminders.ts";
// @ts-expect-error plain JS module shared with the browser
import { emptyState, reduce } from "../public/app/state.js";
import { TICKER_KIND, TICKERS_KEY } from "../src/ticker/tickers.ts";

// Reminders, tickers and background helpers deliver into the chat that set them (docs/threads.md §16.3).

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
/** The job model: helpers' and the one that names chats, told apart by the title prompt. */
const cheap = fauxProvider({ provider: "cheap", models: [{ id: "small" }] });
let headline = "BAN 10/0 v IND";
let status = "live";

const helperAnswer = (answer: string, delayMs = 0) => async (context: unknown) => {
	if (JSON.stringify(context).includes("You name chats")) return fauxAssistantMessage("A title");
	await new Promise((resolve) => setTimeout(resolve, delayMs));
	return fauxAssistantMessage(answer);
};

beforeEach(() => {
	headline = "BAN 10/0 v IND";
	status = "live";
	faux.setResponses([]);
	cheap.setResponses(Array.from({ length: 6 }, () => helperAnswer("A title")));
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(cheap.provider);
		return {
			models,
			model: { provider: "faux", modelId: "chat" },
			jobModel: { provider: "cheap", modelId: "small" },
			tickerFetch: (async () => Response.json({ headline, status })) as unknown as typeof fetch,
		};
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

/** Send a message and wait for its run; `settled`: and for all else (a background helper too). */
async function ask(stub: DurableObjectStub, id: number | undefined, text: string, settled = true) {
	const submitted = await call(stub, `/submit${id === undefined ? "" : `?conversation=${id}`}`, "POST", { text });
	expect((await call(stub, `/wait?submission=${submitted.body.submissionId}`)).body.status).toBe("done");
	if (settled) await settle(stub);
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
const pushes = (stub: DurableObjectStub) => inside(stub, (instance) => instance.pushes as { title: string; body: string; url: string }[]);

/** Entries of a kind in a conversation (the main chat for none). */
const entries = (stub: DurableObjectStub, id: number | undefined, kind: string) =>
	inside(stub, async (instance) => {
		const conversation = id === undefined ? instance.root : await instance.harness.conversation(id, BACKGROUND_CONTEXT);
		const page = await conversation.entries({}, 500, undefined, BACKGROUND_CONTEXT);
		return page.items.filter((entry: any) => entry.kind === kind) as any[];
	});

/** Make every stored reminder (or ticker poll) due now. */
const dueNow = (stub: DurableObjectStub, key: string, field: "at" | "nextAt") =>
	inside(stub, (_instance, state) => {
		const list = state.storage.kv.get<Record<string, unknown>[]>(key) ?? [];
		state.storage.kv.put(
			key,
			list.map((record) => ({ ...record, [field]: Date.now() - 1 })),
		);
	});

const userText = (message: any) => (Array.isArray(message?.content) ? message.content.map((part: any) => part.text ?? "").join("") : String(message?.content ?? ""));

const newThread = async (stub: DurableObjectStub) => (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;

const extract = `const s = await fetchJson("https://api.example/live"); return { status: s.status, headline: s.headline };`;

describe("deliverTo", () => {
	it("gives threads the tools the main chat had alone, and refuses them in a helper's conversation", async () => {
		const stub = agent("deliver-gates");
		const thread = await newThread(stub);
		const names = await inside(stub, async (instance) => {
			const of = async (id: number) => (await (await instance.harness.conversation(id, BACKGROUND_CONTEXT)).agent(BACKGROUND_CONTEXT)).extensions.map((e: { name: string }) => e.name);
			return { main: await of(1), thread: await of(thread), kinds: [instance.chatOf(1), instance.chatOf(thread), instance.chatOf(999)] };
		});
		for (const name of ["reminders", "ticker", "helpers", "claude-code", "apps"]) {
			if (names.main.includes(name)) expect(names.thread).toContain(name);
		}
		expect(names.thread).toEqual(expect.arrayContaining(["reminders", "ticker", "helpers", "claude-code"]));
		// Scheduling, memory and projects stay the main chat's.
		expect(names.thread).not.toContain("schedule");
		expect(names.kinds).toEqual(["main", "thread", undefined]);
	});

	it("posts a thread's reminder into that thread, pushes it there, and leaves the main chat alone", async () => {
		const stub = agent("deliver-reminder");
		const thread = await newThread(stub);
		await recordPushes(stub);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("remind", { action: "set", text: "Pack the passports", in_minutes: 30 })], { stopReason: "toolUse" }),
			fauxAssistantMessage("I'll remind you."),
		]);
		await ask(stub, thread, "remind me in 30 min to pack the passports");
		const [reminder] = (await call(stub, "/reminders")).body.reminders;
		expect(reminder).toMatchObject({ text: "Pack the passports", deliverTo: thread });

		// The main chat's list doesn't show it, and can't cancel it.
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("remind", { action: "list" }), fauxToolCall("remind", { action: "cancel", id: reminder.id })], { stopReason: "toolUse" }),
			(context) => {
				const results = (context.messages as any[]).filter((m) => m.role === "toolResult").slice(-2).map(userText);
				return fauxAssistantMessage(results.join(" | "));
			},
		]);
		await ask(stub, undefined, "what reminders do I have?");
		const said = await inside(stub, async (instance) => JSON.stringify(await instance.root.entries({}, 500, undefined, BACKGROUND_CONTEXT)));
		expect(said).toContain("No pending reminders.");
		expect(said).toContain(`There is no pending reminder ${reminder.id}`);
		expect((await call(stub, "/reminders")).body.reminders).toHaveLength(1);

		await dueNow(stub, REMINDERS_KEY, "at");
		await runDurableObjectAlarm(stub);
		expect((await entries(stub, thread, REMINDER_KIND)).map((e) => e.data.text)).toEqual(["Pack the passports"]);
		expect(await entries(stub, undefined, REMINDER_KIND)).toEqual([]);
		expect((await pushes(stub)).filter((p) => p.title === "Reminder")).toEqual([expect.objectContaining({ body: "Pack the passports", url: `/#c/${thread}` })]);
		expect((await call(stub, "/reminders")).body.reminders).toEqual([]);
	});

	it("posts a reminder stored without deliverTo (from before threads had them) into the main chat", async () => {
		const stub = agent("deliver-reminder-legacy");
		await newThread(stub);
		await inside(stub, async (_instance, state) => {
			state.storage.kv.put(REMINDERS_KEY, [{ id: "rold", text: "Old one", at: Date.now() - 1, createdAt: Date.now() - 60_000 }]);
			await state.storage.setAlarm(Date.now());
		});
		await runDurableObjectAlarm(stub);
		expect((await entries(stub, undefined, REMINDER_KIND)).map((e) => e.data.text)).toEqual(["Old one"]);
	});

	it("pins a thread's ticker in that thread only, writes its end there, and its push opens it", async () => {
		const stub = agent("deliver-ticker");
		const thread = await newThread(stub);
		await recordPushes(stub);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("ticker", { action: "start", title: "BAN v IND", urls: ["https://api.example/live"], extract, interval_sec: 30, notify: true })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Pinned."),
		]);
		await ask(stub, thread, "follow BAN vs IND");
		const cards = await inside(stub, (instance) => ({ thread: instance.clients.tickers(thread), main: instance.clients.tickers(1) }));
		expect(cards.thread).toMatchObject([{ title: "BAN v IND", headline: "BAN 10/0 v IND" }]);
		expect(cards.main).toEqual([]);

		headline = "BAN won by 4 wickets";
		status = "done";
		await dueNow(stub, TICKERS_KEY, "nextAt");
		await runDurableObjectAlarm(stub);
		expect((await entries(stub, thread, TICKER_KIND)).map((e) => e.data.text)).toEqual(["BAN v IND ticker ended, final: BAN won by 4 wickets"]);
		expect(await entries(stub, undefined, TICKER_KIND)).toEqual([]);
		let final: { url: string }[] = [];
		for (let i = 0; i < 50 && final.length === 0; i++) {
			final = (await pushes(stub)).filter((p) => p.title === "BAN v IND: final");
			if (final.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(final).toEqual([expect.objectContaining({ url: `/#c/${thread}` })]);
	});

	it("keeps the main chat's tickers in the main chat, and a stored one without deliverTo is the main chat's", async () => {
		const stub = agent("deliver-ticker-main");
		const thread = await newThread(stub);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("ticker", { action: "start", title: "Main match", urls: ["https://api.example/live"], extract })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Pinned."),
		]);
		await ask(stub, undefined, "follow it");
		const cards = await inside(stub, (instance) => {
			const stored = instance.ctx.storage.kv.get(TICKERS_KEY);
			return { stored, thread: instance.clients.tickers(thread), main: instance.clients.tickers(1) };
		});
		expect(cards.stored[0]).not.toHaveProperty("deliverTo");
		expect(cards.main).toMatchObject([{ title: "Main match" }]);
		expect(cards.thread).toEqual([]);
	});

	it("brings a thread's background helper's answer into that thread as a follow-up, not into the main chat", async () => {
		const stub = agent("deliver-helper");
		const thread = await newThread(stub);
		const seen: string[] = [];
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("helper", { task: "Count the moons of Mars.", background: true, title: "moons" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("It's running."),
			(context) => {
				seen.push(userText((context.messages as any[]).findLast((m) => m.role === "user")));
				return fauxAssistantMessage("Mars has two moons.");
			},
		]);
		cheap.setResponses([helperAnswer("Two: Phobos and Deimos.", 200), ...Array.from({ length: 4 }, () => helperAnswer("Two: Phobos and Deimos."))]);
		await ask(stub, thread, "how many moons does Mars have? in the background");
		for (let i = 0; i < 200 && seen.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 25));
		await settle(stub);
		expect(seen[0]).toContain('[Background helper "moons" finished.');
		const threadSaid = JSON.stringify((await call(stub, `/context?conversation=${thread}`)).body);
		expect(threadSaid).toContain("Mars has two moons.");
		expect(JSON.stringify((await call(stub, "/context")).body)).not.toContain("Background helper");
	});

	it("refuses reminders, tickers and background helpers in a temporary chat, with why", async () => {
		const stub = agent("deliver-temp");
		const temp = (await call(stub, "/conversations", "POST", { kind: "temp" })).body.id as number;
		let results: string[] = [];
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("remind", { action: "set", text: "x", in_minutes: 5 }),
					fauxToolCall("ticker", { action: "start", title: "x", urls: ["https://api.example/live"], extract }),
					fauxToolCall("helper", { task: "x", background: true }),
				],
				{ stopReason: "toolUse" },
			),
			(context) => {
				results = (context.messages as any[]).filter((m) => m.role === "toolResult").map((m) => `${m.isError ? "error: " : ""}${userText(m)}`);
				return fauxAssistantMessage("Can't here.");
			},
		]);
		await ask(stub, temp, "remind me, follow it, and look it up in the background");
		expect(results).toHaveLength(3);
		expect(results[0]).toMatch(/^error: Reminders can't be set in a temporary chat/);
		expect(results[1]).toMatch(/^error: Tickers can't be started in a temporary chat/);
		expect(results[2]).toMatch(/^error: Background helpers can't be started in a temporary chat/);
		expect((await call(stub, "/reminders")).body.reminders).toEqual([]);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(TICKERS_KEY))).toBeUndefined();
	});

	it("cancels a deleted thread's reminders, tickers and helpers, and drops what is left for it", { timeout: 30_000 }, async () => {
		let stub = agent("deliver-deleted");
		const thread = await newThread(stub);
		await recordPushes(stub);
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("remind", { action: "set", text: "Thread's own", in_minutes: 30 }),
					fauxToolCall("ticker", { action: "start", title: "Thread match", urls: ["https://api.example/live"], extract }),
					fauxToolCall("helper", { task: "Take a while.", background: true, title: "slow" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("All set."),
		]);
		cheap.setResponses([helperAnswer("Late answer.", 1_500), ...Array.from({ length: 4 }, () => helperAnswer("A title"))]);
		await ask(stub, thread, "set everything up", false);
		// The main chat's own reminder is no thread's.
		await call(stub, "/reminders", "POST", { text: "Main's own", at: Date.now() + 3_600_000 });
		const helperConversation = await inside(stub, (instance) => instance.background.running()[0]?.conversationId as number);
		expect(helperConversation).toBeGreaterThan(0);

		expect((await call(stub, `/conversations/${thread}`, "DELETE")).body).toEqual({ deleted: true });
		expect((await call(stub, "/reminders")).body.reminders.map((r: any) => r.text)).toEqual(["Main's own"]);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(TICKERS_KEY))).toBeUndefined();
		// The helper stops, says nothing anywhere, and its conversation goes with the thread at the purge.
		for (let i = 0; i < 100; i++) {
			if ((await inside(stub, (instance) => instance.background.running().length)) === 0) break;
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
		expect(await inside(stub, (instance) => instance.background.running())).toEqual([]);
		expect(JSON.stringify((await call(stub, "/context")).body)).not.toContain("Background helper");
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(PURGE_PENDING_KEY))).toEqual([thread, helperConversation]);

		// One that got in after the delete (a race with it) is dropped when due: not posted to the main chat instead.
		await inside(stub, async (_instance, state) => {
			const list = state.storage.kv.get<object[]>(REMINDERS_KEY) ?? [];
			state.storage.kv.put(REMINDERS_KEY, [...list, { id: "rlate", text: "Too late", at: Date.now() - 1, createdAt: Date.now(), deliverTo: thread }]);
			await state.storage.setAlarm(Date.now());
		});
		await runDurableObjectAlarm(stub);
		expect((await entries(stub, undefined, REMINDER_KIND)).map((e) => e.data.text)).toEqual([]);
		expect((await pushes(stub)).filter((p) => p.title === "Reminder")).toEqual([]);

		// The purge takes what a race left for the thread with it.
		await inside(stub, (_instance, state) => {
			const list = state.storage.kv.get<object[]>(REMINDERS_KEY) ?? [];
			state.storage.kv.put(REMINDERS_KEY, [...list, { id: "rlater", text: "Later still", at: Date.now() + 3_600_000, createdAt: Date.now(), deliverTo: thread }]);
		});
		await settle(stub);
		await abortAllDurableObjects();
		stub = agent("deliver-deleted");
		expect((await call(stub, "/reminders")).body.reminders.map((r: any) => r.text)).toEqual(["Main's own"]);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(PURGE_PENDING_KEY))).toBeUndefined();
	});

	it("pushes a thread's reminder once, and never to Telegram, though the thread's watcher is open when it fires", async () => {
		const stub = agent("deliver-reminder-watched");
		const thread = await newThread(stub);
		await recordPushes(stub);
		await inside(stub, async (instance) => {
			instance.telegramSent = [];
			instance.telegram = { chatId: "1", send: async (text: string) => void instance.telegramSent.push(text) };
			await instance.reminders.add("Stretch", Date.now() + 60_000, thread);
		});
		// A run going when the reminder fires, and a message queued after it: the thread's watcher is open when the card lands.
		const slow = (answer: string) => async () => {
			await new Promise((resolve) => setTimeout(resolve, 400));
			return fauxAssistantMessage(answer);
		};
		faux.setResponses([slow("One."), slow("Two.")]);
		const first = await call(stub, `/submit?conversation=${thread}`, "POST", { text: "think slowly" });
		expect(await inside(stub, (instance) => instance.threads.watching(thread))).toBe(true);
		await dueNow(stub, REMINDERS_KEY, "at");
		await inside(stub, (instance) => instance.reminders.fireDue());
		const second = await call(stub, `/submit?conversation=${thread}`, "POST", { text: "and again" });
		for (const submitted of [first, second]) expect((await call(stub, `/wait?submission=${submitted.body.submissionId}`)).body.status).toBe("done");
		await settle(stub);
		expect((await entries(stub, thread, REMINDER_KIND)).map((e) => e.data.text)).toEqual(["Stretch"]);
		expect((await pushes(stub)).filter((p) => p.title === "Reminder")).toEqual([expect.objectContaining({ body: "Stretch", url: `/#c/${thread}` })]);
		expect(await inside(stub, (instance) => instance.telegramSent)).toEqual([]);
	});

	it("starts a thread's reminder push before letting the reminder go, and never waits on it", async () => {
		const stored = new Map<string, unknown>();
		const kv = {
			get: (key: string) => stored.get(key),
			put: (key: string, value: unknown) => void stored.set(key, value),
			delete: (key: string) => stored.delete(key),
		} as unknown as SyncKvStorage;
		const written: string[] = [];
		const chat = (name: string) => ({ submit: async (input: { entry: { data: { text: string } } }) => void written.push(`${name}: ${input.entry.data.text}`) }) as any;
		const keptAtPush: boolean[] = [];
		const reminders = new Reminders({
			kv,
			root: () => chat("main"),
			target: async () => chat("thread"),
			// A stalled endpoint: the push never settles.
			delivered: (reminder) => {
				keptAtPush.push(reminders.list().some((r) => r.id === reminder.id));
				return new Promise<void>(() => {});
			},
			timeZone: "UTC",
			alarmBy: async () => {},
		});
		await reminders.add("Thread's", Date.now() + 1_000, 7);
		await reminders.add("Main's", Date.now() + 2_000);
		stored.set(
			REMINDERS_KEY,
			reminders.list().map((r) => ({ ...r, at: r.at - 10_000 })),
		);
		const fired = await Promise.race([reminders.fireDue().then(() => "fired"), new Promise((resolve) => setTimeout(() => resolve("stuck"), 1_000))]);
		expect(fired).toBe("fired");
		expect(written).toEqual(["thread: Thread's", "main: Main's"]);
		// A restart after the push started has the reminder still stored, so it is pushed again (under the same tag).
		expect(keptAtPush).toEqual([true]);
		expect(reminders.list()).toEqual([]);
	});

	it("purges a thread's background helpers' conversations with it, those that reported long ago too", { timeout: 30_000 }, async () => {
		let stub = agent("deliver-helper-purge");
		const thread = await newThread(stub);
		const seen: string[] = [];
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("helper", { task: "Look up the secret plan.", background: true, title: "plan" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("It's running."),
			(context) => {
				seen.push(userText((context.messages as any[]).findLast((m) => m.role === "user")));
				return fauxAssistantMessage("Noted.");
			},
		]);
		cheap.setResponses([helperAnswer("The plan is X.", 200), ...Array.from({ length: 4 }, () => helperAnswer("A title"))]);
		await ask(stub, thread, "look it up in the background", false);
		const helper = await inside(stub, (instance) => instance.background.running()[0]?.conversationId as number);
		expect(helper).toBeGreaterThan(0);
		for (let i = 0; i < 200 && seen.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 25));
		await settle(stub);
		expect(seen[0]).toContain('[Background helper "plan" finished.');
		expect(await inside(stub, (instance) => instance.background.running())).toEqual([]);

		expect((await call(stub, `/conversations/${thread}`, "DELETE")).body).toEqual({ deleted: true });
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(PURGE_PENDING_KEY))).toEqual([thread, helper]);
		// Even had the delete been cut short before queuing it, the purge finds the helper from the thread.
		await inside(stub, (_instance, state) => state.storage.kv.put(PURGE_PENDING_KEY, [thread]));
		await settle(stub);
		await abortAllDurableObjects();
		stub = agent("deliver-helper-purge");
		const left = await inside(stub, (_instance, state) => ({
			conversations: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM conversations WHERE id IN (?, ?)", thread, helper).one().n,
			entries: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM entries WHERE conversation_id = ?", helper).one().n,
			links: [...state.storage.kv.list({ prefix: HELPER_THREAD_PREFIX })].length,
			pending: state.storage.kv.get(PURGE_PENDING_KEY),
		}));
		expect(left).toEqual({ conversations: 0, entries: 0, links: 0, pending: undefined });
	});

	it("keeps another chat's ticker frame, still in flight from before a switch, off the chat shown", () => {
		const state = reduce(emptyState(), { type: "opened", conversationId: 5, kind: "thread", title: "B" });
		reduce(state, { type: "tickers", conversationId: 4, tickers: [{ id: "tA" }], now: Date.now() });
		expect(state.tickers ?? []).toEqual([]);
		reduce(state, { type: "tickers", conversationId: 5, tickers: [{ id: "tB" }], now: Date.now() });
		expect(state.tickers).toEqual([{ id: "tB" }]);
	});
});
