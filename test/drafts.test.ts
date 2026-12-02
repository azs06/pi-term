import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { ServerToClient } from "../src/clients.ts";
import { cleanDraft, DRAFT_MAX_AGE_MS, draftKey, Drafts, MAX_DRAFT_CHARS, MAX_DRAFT_FILES, MAX_DRAFT_TAGS, MAX_DRAFTS } from "../src/drafts.ts";

// Draft handoff between devices (docs/multi-device.md, PR 9): src/drafts.ts and the `draft` frames of src/clients.ts.

/** A SyncKvStorage in memory, with list by prefix. */
function memoryKv() {
	const map = new Map<string, unknown>();
	return {
		map,
		get: (key: string) => structuredClone(map.get(key)),
		put: (key: string, value: unknown) => void map.set(key, structuredClone(value)),
		delete: (key: string) => map.delete(key),
		list: ({ prefix }: { prefix: string }) => [...map.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key, structuredClone(value)]),
	};
}

describe("what a draft keeps", () => {
	it("keeps the text, well-formed tags and uploaded files, and nothing else", () => {
		const draft = cleanDraft({
			text: "ask @Writer about notes.pdf",
			mentions: [{ kind: "agent", id: "a1", label: "Writer", extra: "dropped" }, { kind: "chat", id: 7, label: "Trip" }, { kind: "agent", label: "no id" }, { kind: "bogus", label: "x" }, "junk"],
			attachments: [{ id: "f1", name: "notes.pdf", size: 2048, url: "dropped" }, { id: "f2", name: "bad.txt", size: -1 }, { name: "no id", size: 1 }],
			images: [{ data: "AAAA", mimeType: "image/jpeg" }],
		});
		expect(draft).toEqual({
			text: "ask @Writer about notes.pdf",
			mentions: [
				{ kind: "agent", id: "a1", label: "Writer" },
				{ kind: "chat", id: 7, label: "Trip" },
			],
			attachments: [{ id: "f1", name: "notes.pdf", size: 2048 }],
		});
		// Never photos.
		expect(draft).not.toHaveProperty("images");
	});

	it("takes blank words and no files for an emptied draft, and drops tags without words", () => {
		expect(cleanDraft({ text: "  \n", mentions: [{ kind: "agent", id: "a1", label: "Writer" }] })).toEqual({ text: "" });
		expect(cleanDraft({ text: "", attachments: [{ id: "f1", name: "a.pdf", size: 1 }], mentions: [{ kind: "agent", id: "a1", label: "W" }] })).toEqual({ text: "", attachments: [{ id: "f1", name: "a.pdf", size: 1 }] });
	});

	it("refuses one too long to hand on, or with more files or tags than it keeps, rather than keeping it cut", () => {
		expect(cleanDraft({ text: "x".repeat(MAX_DRAFT_CHARS) })?.text).toHaveLength(MAX_DRAFT_CHARS);
		expect(cleanDraft({ text: "x".repeat(MAX_DRAFT_CHARS + 1) })).toBeUndefined();
		expect(cleanDraft({})).toBeUndefined();
		const files = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `f${i}`, name: `${i}.txt`, size: i }));
		expect(cleanDraft({ text: "x", attachments: files(MAX_DRAFT_FILES) })?.attachments).toHaveLength(MAX_DRAFT_FILES);
		expect(cleanDraft({ text: "x", attachments: files(MAX_DRAFT_FILES + 1) })).toBeUndefined();
		const tags = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: "agent", id: `a${i}`, label: `A${i}` }));
		expect(cleanDraft({ text: "x", mentions: tags(MAX_DRAFT_TAGS) })?.mentions).toHaveLength(MAX_DRAFT_TAGS);
		expect(cleanDraft({ text: "x", mentions: tags(MAX_DRAFT_TAGS + 1) })).toBeUndefined();
	});
});

describe("the draft store", () => {
	it("writes each record later than the one before, and keeps an emptied or sent draft without its words", () => {
		const kv = memoryKv();
		let now = 1_000;
		const drafts = new Drafts(kv as unknown as SyncKvStorage, () => now);
		expect(drafts.put(5, { text: "hello" }, { device: "laptop-001" })).toEqual({ text: "hello", at: 1_000, device: "laptop-001" });
		// Same millisecond: still later.
		expect(drafts.put(5, { text: "hello there" }).at).toBe(1_001);
		// A clock set back doesn't take a write back in time.
		now = 500;
		expect(drafts.put(5, { text: "", mentions: [] }, { device: "phone-0001" })).toEqual({ text: "", at: 1_002, device: "phone-0001" });
		now = 2_000;
		expect(drafts.put(5, { text: "" }, { sent: true })).toEqual({ text: "", at: 2_000, sent: true });
		expect(drafts.get(5)).toEqual({ text: "", at: 2_000, sent: true });
		drafts.delete(5);
		expect(drafts.get(5)).toBeUndefined();
	});

	it("forgets a record past its age, and keeps the most recently written as it makes room", () => {
		const kv = memoryKv();
		let now = 1_000;
		const drafts = new Drafts(kv as unknown as SyncKvStorage, () => now);
		drafts.put(1, { text: "old" });
		now += DRAFT_MAX_AGE_MS + 1;
		expect(drafts.get(1)).toBeUndefined();
		expect(kv.map.has(draftKey(1))).toBe(false);

		for (let id = 10; id < 10 + MAX_DRAFTS; id++) drafts.put(id, { text: `draft ${id}` }), now++;
		expect([...kv.map.keys()]).toHaveLength(MAX_DRAFTS);
		// Writing one already kept makes no room.
		drafts.put(10, { text: "draft 10 again" });
		now++;
		expect([...kv.map.keys()]).toHaveLength(MAX_DRAFTS);
		// A new chat's draft: the least recently written (11, since 10 was written again) goes.
		drafts.put(500, { text: "new" });
		expect([...kv.map.keys()]).toHaveLength(MAX_DRAFTS);
		expect(drafts.get(11)).toBeUndefined();
		expect(drafts.get(10)?.text).toBe("draft 10 again");
		expect(drafts.get(500)?.text).toBe("new");
	});

	it("removes a draft past its age that no one reads, while another chat's is written every day", () => {
		const kv = memoryKv();
		let now = 1_000;
		const drafts = new Drafts(kv as unknown as SyncKvStorage, () => now);
		drafts.put(7, { text: "abandoned" });
		drafts.put(1, { text: "day 0" });
		for (let day = 1; day <= 35; day++) {
			now += 24 * 60 * 60_000;
			drafts.put(1, { text: `day ${day}` });
			drafts.prune();
		}
		// Read from the storage itself: reading through the store would remove it as it read.
		expect(kv.map.has(draftKey(7))).toBe(false);
		expect(kv.map.has(draftKey(1))).toBe(true);
	});
});

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });

beforeEach(() => {
	faux.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "chat" } };
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

it("removes drafts past their age in the daily upkeep in the alarm", async () => {
	const stub = agent("drafts-upkeep");
	await inside(stub, async (_instance, state) => {
		state.storage.kv.put(draftKey(7), { text: "abandoned", at: Date.now() - DRAFT_MAX_AGE_MS - 60_000 });
		state.storage.kv.put(draftKey(1), { text: "current", at: Date.now() - 60_000 });
		state.storage.kv.delete("upkeep-done");
		await state.storage.setAlarm(Date.now() + 3_600_000);
	});
	expect(await runDurableObjectAlarm(stub)).toBe(true);
	expect(await inside(stub, (_instance, state) => [state.storage.kv.get(draftKey(7)), state.storage.kv.get<{ text: string }>(draftKey(1))?.text])).toEqual([undefined, "current"]);
});

const PHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const LAPTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

type DraftFrame = Extract<ServerToClient, { type: "draft" }>;

/** A client socket on `/client?<query>`, once its first snapshot came. */
async function openClient(stub: DurableObjectStub, query: string, userAgent = LAPTOP_UA) {
	const response = await stub.fetch(`https://agent/client?${query}`, { headers: { upgrade: "websocket", "user-agent": userAgent } });
	const socket = response.webSocket!;
	socket.accept();
	const received: ServerToClient[] = [];
	socket.addEventListener("message", (event) => {
		if (event.data !== "pong") received.push(JSON.parse(event.data as string) as ServerToClient);
	});
	const until = async (check: () => boolean) => {
		for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(check()).toBe(true);
	};
	// The server handles one socket's messages in order: once a status request is answered, what came before it was handled.
	const settle = async () => {
		const before = received.filter((m) => m.type === "runners").length;
		socket.send(JSON.stringify({ type: "status" }));
		await until(() => received.filter((m) => m.type === "runners").length > before);
	};
	const drafts = () => received.filter((m): m is DraftFrame => m.type === "draft");
	await until(() => received.some((m) => m.type === "snapshot"));
	return {
		received,
		drafts,
		until,
		settle,
		send: (message: unknown) => socket.send(JSON.stringify(message)),
		close: () => socket.close(),
	};
}

describe("drafts between devices", () => {
	it("passes a draft to the other devices showing its chat, naming the one it came from, and answers the writer", async () => {
		const stub = agent("drafts-handoff");
		const laptop = await openClient(stub, "drafts=1&device=laptop-001&kind=web");
		const phone = await openClient(stub, "drafts=1&device=phone-0001&kind=pwa", PHONE_UA);
		// The chat shown's draft comes on attach: none yet.
		expect(phone.drafts()).toEqual([{ type: "draft", conversationId: 1, at: 0, draft: null }]);
		const old = await openClient(stub, "device=old-web-01&kind=web");
		const pt = await openClient(stub, "device=pt-host-01&kind=pt&label=pt%20on%20studio");

		laptop.send({ type: "draft", conversationId: 1, text: "half a thought", mentions: [{ kind: "agent", id: "a1", label: "Writer" }], attachments: [{ id: "f1", name: "notes.pdf", size: 2048 }], images: [{ data: "AAAA" }] });
		await laptop.settle();
		const [mine] = laptop.drafts().slice(-1);
		expect(mine).toMatchObject({ type: "draft", conversationId: 1, draft: null, mine: true });
		expect(mine?.at).toBeGreaterThan(0);
		await phone.until(() => phone.drafts().length === 2);
		expect(phone.drafts()[1]).toEqual({
			type: "draft",
			conversationId: 1,
			at: mine?.at,
			draft: { text: "half a thought", mentions: [{ kind: "agent", id: "a1", label: "Writer" }], attachments: [{ id: "f1", name: "notes.pdf", size: 2048 }], device: "laptop-001", from: "Mac · Chrome" },
		});
		// A client that doesn't take drafts (an old app, pt) hears nothing of them.
		await old.settle();
		await pt.settle();
		expect(old.drafts()).toEqual([]);
		expect(pt.drafts()).toEqual([]);

		// Renamed in Settings, the device is named so in what comes next.
		await stub.fetch("https://agent/devices/laptop-001", { method: "PATCH", body: JSON.stringify({ name: "Work Mac" }) });
		const late = await openClient(stub, "drafts=1&device=tablet-001&kind=web");
		expect(late.drafts()).toEqual([{ type: "draft", conversationId: 1, at: mine?.at, draft: expect.objectContaining({ text: "half a thought", from: "Work Mac" }) }]);
		for (const c of [laptop, phone, old, pt, late]) c.close();
	});

	it("tells only the sockets showing that chat, and a chat's own draft comes when it is opened", async () => {
		const stub = agent("drafts-focus");
		const laptop = await openClient(stub, "drafts=1&device=laptop-001&kind=web");
		const phone = await openClient(stub, "drafts=1&device=phone-0001&kind=pwa", PHONE_UA);
		laptop.send({ type: "open", conversation: { new: "thread" }, requestId: "o1" });
		await laptop.until(() => laptop.received.some((m) => m.type === "opened" && m.requestId === "o1"));
		const thread = (laptop.received.find((m) => m.type === "opened" && m.requestId === "o1") as { conversationId: number }).conversationId;
		await laptop.until(() => laptop.drafts().some((d) => d.conversationId === thread));

		laptop.send({ type: "draft", conversationId: thread, text: "for the thread" });
		await laptop.settle();
		await phone.settle();
		// The phone shows the main chat.
		expect(phone.drafts().filter((d) => d.conversationId === thread)).toEqual([]);
		phone.send({ type: "open", conversation: thread, requestId: "o2" });
		await phone.until(() => phone.drafts().some((d) => d.conversationId === thread));
		expect(phone.drafts().find((d) => d.conversationId === thread)?.draft?.text).toBe("for the thread");
		laptop.close();
		phone.close();
	});

	it("empties a chat's draft everywhere when a message is sent from its composer, and not for a message from pt", async () => {
		const stub = agent("drafts-sent");
		faux.setResponses([fauxAssistantMessage("Noted."), fauxAssistantMessage("Noted again.")]);
		const laptop = await openClient(stub, "drafts=1&device=laptop-001&kind=web");
		const phone = await openClient(stub, "drafts=1&device=phone-0001&kind=pwa", PHONE_UA);
		const pt = await openClient(stub, "device=pt-host-01&kind=pt");

		laptop.send({ type: "draft", conversationId: 1, text: "remind me to call" });
		await phone.until(() => phone.drafts().some((d) => d.draft?.text === "remind me to call"));
		// pt sends what it sends without any draft: the draft stays.
		pt.send({ type: "submit", text: "what's the weather?", requestId: "p1", conversationId: 1 });
		await pt.until(() => pt.received.some((m) => m.type === "ack" && m.requestId === "p1"));
		expect((await inside(stub, (instance) => instance.clients.drafts.get(1)))?.text).toBe("remind me to call");

		// A draft written just before the message, then the message: the message wins, whatever its awaits, though the phone
		// hadn't heard its write was kept.
		phone.send({ type: "draft", conversationId: 1, text: "remind me to call mum" });
		phone.send({ type: "submit", text: "remind me to call mum", requestId: "s1", conversationId: 1, clearsDraft: 0 });
		await phone.until(() => phone.received.some((m) => m.type === "ack" && m.requestId === "s1"));
		const sent = phone.drafts().at(-1);
		expect(sent).toMatchObject({ conversationId: 1, draft: null, sent: true, mine: true });
		await laptop.until(() => laptop.drafts().some((d) => d.sent === true));
		expect(laptop.drafts().at(-1)).toEqual({ type: "draft", conversationId: 1, at: sent?.at, draft: null, sent: true });
		// A device back later hears it went.
		const tablet = await openClient(stub, "drafts=1&device=tablet-001&kind=web");
		expect(tablet.drafts()).toEqual([{ type: "draft", conversationId: 1, at: sent?.at, draft: null, sent: true }]);

		// A draft after the message is kept after it.
		phone.send({ type: "submit", text: "and the plumber", requestId: "s2", conversationId: 1, clearsDraft: sent?.at });
		phone.send({ type: "draft", conversationId: 1, text: "next" });
		await phone.until(() => phone.received.some((m) => m.type === "ack" && m.requestId === "s2"));
		await phone.settle();
		expect((await inside(stub, (instance) => instance.clients.drafts.get(1)))?.text).toBe("next");
		await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
		for (const c of [laptop, phone, pt, tablet]) c.close();
	});

	it("keeps a draft written on another device after the one a message was sent from, as when it is replayed", async () => {
		const stub = agent("drafts-replayed");
		faux.setResponses([fauxAssistantMessage("Noted."), fauxAssistantMessage("Noted again.")]);
		const laptop = await openClient(stub, "drafts=1&device=laptop-001&kind=web");
		const phone = await openClient(stub, "drafts=1&device=phone-0001&kind=pwa", PHONE_UA);
		laptop.send({ type: "draft", conversationId: 1, text: "call the bank" });
		await laptop.settle();
		const heard = laptop.drafts().at(-1)?.at ?? 0;
		laptop.send({ type: "submit", text: "call the bank", requestId: "r1", conversationId: 1, clearsDraft: heard });
		await laptop.until(() => laptop.received.some((m) => m.type === "ack" && m.requestId === "r1"));
		expect((await inside(stub, (instance) => instance.clients.drafts.get(1)))?.sent).toBe(true);

		// The phone writes the next draft; the laptop's socket closed before its ack, and its new one sends the message again.
		phone.send({ type: "draft", conversationId: 1, text: "follow up" });
		await phone.settle();
		laptop.close();
		const again = await openClient(stub, "drafts=1&device=laptop-001&kind=web");
		again.send({ type: "submit", text: "call the bank", requestId: "r1", conversationId: 1, clearsDraft: heard });
		await again.until(() => again.received.some((m) => m.type === "ack" && m.requestId === "r1"));
		expect((await inside(stub, (instance) => instance.clients.drafts.get(1)))?.text).toBe("follow up");
		expect(phone.drafts().filter((d) => d.sent === true)).toHaveLength(1);

		// Sent offline after the laptop last heard the draft, and only sent on reconnecting: the phone's newer draft stays too.
		phone.send({ type: "draft", conversationId: 1, text: "follow up, then lunch" });
		await phone.settle();
		again.send({ type: "submit", text: "one more", requestId: "r2", conversationId: 1, clearsDraft: heard });
		await again.until(() => again.received.some((m) => m.type === "ack" && m.requestId === "r2"));
		expect((await inside(stub, (instance) => instance.clients.drafts.get(1)))?.text).toBe("follow up, then lunch");
		await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
		again.close();
		phone.close();
	});

	it("leaves the draft where it was when the message sent from it is refused, and tells the page that emptied its box", async () => {
		const stub = agent("drafts-refused-submit");
		const laptop = await openClient(stub, "drafts=1&device=laptop-001&kind=web");
		const phone = await openClient(stub, "drafts=1&device=phone-0001&kind=pwa", PHONE_UA);
		laptop.send({ type: "draft", conversationId: 1, text: "call the bank" });
		await laptop.settle();
		const heard = laptop.drafts().at(-1)?.at ?? 0;
		await phone.until(() => phone.drafts().some((d) => d.draft?.text === "call the bank"));
		await inside(stub, (instance) => {
			instance.clients.beforeInput = async () => {
				throw new Error("not taken");
			};
		});
		laptop.send({ type: "submit", text: "call the bank", requestId: "s1", conversationId: 1, clearsDraft: heard });
		await laptop.until(() => laptop.received.some((m) => m.type === "error" && (m as { requestId?: string }).requestId === "s1"));
		await laptop.settle();
		expect(await inside(stub, (instance) => instance.clients.drafts.get(1))).toMatchObject({ text: "call the bank", at: heard });
		// The error, then the draft as it is, for the box the send emptied.
		const after = laptop.received.slice(laptop.received.findIndex((m) => m.type === "error" && (m as { requestId?: string }).requestId === "s1"));
		expect(after.find((m) => m.type === "draft")).toEqual({ type: "draft", conversationId: 1, at: heard, draft: expect.objectContaining({ text: "call the bank" }) });
		await phone.settle();
		expect(phone.drafts().filter((d) => d.sent === true)).toEqual([]);
		await inside(stub, (instance) => {
			instance.clients.beforeInput = async () => {};
		});
		// Refused for its photos, before anything else: the page hears the draft again too.
		laptop.send({ type: "submit", text: "call the bank", requestId: "s2", conversationId: 1, clearsDraft: heard, images: [{ data: "AA", mimeType: "text/plain" }] });
		await laptop.until(() => laptop.received.some((m) => m.type === "error" && (m as { requestId?: string }).requestId === "s2"));
		await laptop.settle();
		const refused = laptop.received.findIndex((m) => m.type === "error" && (m as { requestId?: string }).requestId === "s2");
		expect(laptop.received.slice(refused).find((m) => m.type === "draft")).toMatchObject({ conversationId: 1, at: heard, draft: { text: "call the bank" } });
		laptop.close();
		phone.close();
	});

	it("leaves an emptied draft as it is when a message is sent with nothing in it to use up", async () => {
		const stub = agent("drafts-sent-empty");
		faux.setResponses([fauxAssistantMessage("Noted.")]);
		const laptop = await openClient(stub, "drafts=1&device=laptop-001&kind=web");
		laptop.send({ type: "draft", conversationId: 1, text: "" });
		await laptop.settle();
		const emptied = laptop.drafts().at(-1)?.at ?? 0;
		laptop.send({ type: "submit", text: "quick one", requestId: "q1", conversationId: 1, clearsDraft: emptied });
		await laptop.until(() => laptop.received.some((m) => m.type === "ack" && m.requestId === "q1"));
		// Its time still matches a write from before a reload based on it.
		expect((await inside(stub, (instance) => instance.clients.drafts.get(1)))?.at).toBe(emptied);
		await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
		laptop.close();
	});

	it("keeps a draft written on another device while the message was on its way in", async () => {
		const stub = agent("drafts-during-submit");
		faux.setResponses([fauxAssistantMessage("Noted.")]);
		const laptop = await openClient(stub, "drafts=1&device=laptop-001&kind=web");
		const phone = await openClient(stub, "drafts=1&device=phone-0001&kind=pwa", PHONE_UA);
		laptop.send({ type: "draft", conversationId: 1, text: "call the bank" });
		await laptop.settle();
		const heard = laptop.drafts().at(-1)?.at ?? 0;
		// The message waits on its way in (a coding session being named, photos described) until the test lets it go.
		await inside(stub, (instance) => {
			const opened = new Promise<void>((resolve) => (instance.letIn = resolve));
			instance.clients.beforeInput = () => opened;
		});
		laptop.send({ type: "submit", text: "call the bank", requestId: "s1", conversationId: 1, clearsDraft: heard });
		// Answered once the message is read and waiting: what comes next comes after the draft it uses up was read.
		await laptop.settle();
		phone.send({ type: "draft", conversationId: 1, text: "and then the dentist" });
		await phone.settle();
		await inside(stub, (instance) => {
			instance.clients.beforeInput = async () => {};
			instance.letIn();
		});
		await laptop.until(() => laptop.received.some((m) => m.type === "ack" && m.requestId === "s1"));
		expect((await inside(stub, (instance) => instance.clients.drafts.get(1)))?.text).toBe("and then the dentist");
		await phone.settle();
		expect(phone.drafts().filter((d) => d.sent === true)).toEqual([]);
		await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
		laptop.close();
		phone.close();
	});

	it("keeps a write from before a reload only if the chat's draft is no newer than the one it was changed from", async () => {
		const stub = agent("drafts-based");
		const laptop = await openClient(stub, "drafts=1&device=laptop-001&kind=web");
		const phone = await openClient(stub, "drafts=1&device=phone-0001&kind=pwa", PHONE_UA);
		laptop.send({ type: "draft", conversationId: 1, text: "hello" });
		await laptop.settle();
		const first = laptop.drafts().at(-1)?.at ?? 0;
		// No newer: kept.
		phone.send({ type: "draft", conversationId: 1, text: "hello, offline", base: first });
		await phone.settle();
		const kept = phone.drafts().at(-1);
		expect(kept).toMatchObject({ mine: true, draft: null });
		expect(kept).not.toHaveProperty("refused");
		// Newer than its base: refused, and the draft as it is follows.
		laptop.send({ type: "draft", conversationId: 1, text: "hello, offline", base: first });
		await laptop.settle();
		expect(laptop.drafts().slice(-2)).toEqual([
			{ type: "draft", conversationId: 1, at: kept?.at, draft: null, mine: true, refused: expect.any(String) },
			{ type: "draft", conversationId: 1, at: kept?.at, draft: expect.objectContaining({ text: "hello, offline", device: "phone-0001" }) },
		]);
		expect((await inside(stub, (instance) => instance.clients.drafts.get(1)))?.device).toBe("phone-0001");
		// Newer, but the same device's own write (one it never heard was kept): kept.
		phone.send({ type: "draft", conversationId: 1, text: "hello, offline, more", base: first });
		await phone.settle();
		expect(phone.drafts().at(-1)).not.toHaveProperty("refused");
		expect((await inside(stub, (instance) => instance.clients.drafts.get(1)))?.text).toBe("hello, offline, more");
		// Not over a send from that device, though: it may be another tab's, of what this one held.
		await inside(stub, (instance) => void instance.clients.drafts.put(1, { text: "" }, { device: "phone-0001", sent: true }));
		phone.send({ type: "draft", conversationId: 1, text: "hello, offline, more", base: first });
		await phone.settle();
		expect(phone.drafts().at(-2)).toMatchObject({ mine: true, refused: expect.any(String) });
		laptop.close();
		phone.close();
	});

	it("keeps no draft for a temporary chat, a deleted chat, or one too long, and says so to the writer", async () => {
		const stub = agent("drafts-refused");
		const laptop = await openClient(stub, "drafts=1&device=laptop-001&kind=web");
		laptop.send({ type: "open", conversation: { new: "temp" }, requestId: "t1" });
		await laptop.until(() => laptop.received.some((m) => m.type === "opened" && m.requestId === "t1"));
		const temp = (laptop.received.find((m) => m.type === "opened" && m.requestId === "t1") as { conversationId: number }).conversationId;
		await laptop.settle();
		// None comes on attach either.
		expect(laptop.drafts().filter((d) => d.conversationId === temp)).toEqual([]);
		laptop.send({ type: "draft", conversationId: temp, text: "off the record" });
		await laptop.settle();
		expect(laptop.drafts().at(-1)).toMatchObject({ conversationId: temp, mine: true, refused: expect.any(String) });
		expect(await inside(stub, (instance) => instance.clients.drafts.get(temp))).toBeUndefined();

		laptop.send({ type: "draft", conversationId: 1, text: "x".repeat(MAX_DRAFT_CHARS + 1) });
		laptop.send({ type: "draft", conversationId: 999, text: "nobody's" });
		await laptop.settle();
		expect(laptop.drafts().slice(-2)).toEqual([
			{ type: "draft", conversationId: 1, at: 0, draft: null, mine: true, refused: expect.any(String) },
			{ type: "draft", conversationId: 999, at: 0, draft: null, mine: true, refused: expect.any(String) },
		]);
		laptop.close();
	});

	it("deletes a chat's draft with the chat", async () => {
		const stub = agent("drafts-deleted");
		const laptop = await openClient(stub, "drafts=1&device=laptop-001&kind=web");
		laptop.send({ type: "open", conversation: { new: "thread" }, requestId: "o1" });
		await laptop.until(() => laptop.received.some((m) => m.type === "opened" && m.requestId === "o1"));
		const thread = (laptop.received.find((m) => m.type === "opened" && m.requestId === "o1") as { conversationId: number }).conversationId;
		laptop.send({ type: "draft", conversationId: thread, text: "about to go" });
		await laptop.settle();
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(draftKey(thread)))).toMatchObject({ text: "about to go" });
		expect((await stub.fetch(`https://agent/conversations/${thread}`, { method: "DELETE" })).status).toBe(200);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(draftKey(thread)))).toBeUndefined();
		laptop.send({ type: "draft", conversationId: thread, text: "too late" });
		await laptop.settle();
		expect(laptop.drafts().at(-1)).toMatchObject({ conversationId: thread, mine: true, refused: expect.any(String) });
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(draftKey(thread)))).toBeUndefined();
		laptop.close();
	});
});
