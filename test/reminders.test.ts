import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { entryToMessages } from "../src/memory/log.ts";
import { parseLocal, REMINDER_KIND, reminderRetry, Reminders } from "../src/reminders/reminders.ts";

describe("reminder times", () => {
	it("reads local wall-clock time in the zone", () => {
		expect(parseLocal("2026-10-10 17:30", "Asia/Dhaka")).toBe(Date.UTC(2026, 9, 10, 11, 30));
		expect(parseLocal("2026-10-10T07:05", "UTC")).toBe(Date.UTC(2026, 9, 10, 7, 5));
		expect(parseLocal("2026-02-30 09:00", "UTC")).toBeUndefined();
		expect(parseLocal("tomorrow 9", "UTC")).toBeUndefined();
		expect(parseLocal("2026-10-10 24:00", "UTC")).toBeUndefined();
	});

	it("is remembered as pi-term's words", () => {
		const entry = { kind: REMINDER_KIND, data: { reminderId: "r1", text: "Call the bank", at: 0 } } as never;
		expect(entryToMessages(entry)).toEqual([{ kind: "talk", text: "(reminder the user asked for, delivered on its own) Call the bank" }]);
	});
});

describe("a reminder that fails to deliver", () => {
	it("is tried again later, never at once and never given up on, while the others are delivered", async () => {
		await runInDurableObject(env.STORAGE_PROBE.get(env.STORAGE_PROBE.newUniqueId()), async (_instance, state) => {
			let now = Date.UTC(2026, 10, 1, 9, 0);
			const delivered: string[] = [];
			const failing = new Set(["Stuck", "Flaky"]);
			const root = {
				submit: async (submission: { entry: { data: { text: string } }; requestId: string }) => {
					if (failing.has(submission.entry.data.text)) throw new Error("storage hiccup");
					delivered.push(submission.requestId);
				},
			};
			const reminders = new Reminders({ kv: state.storage.kv, root: () => root as never, timeZone: "UTC", alarmBy: async () => {}, now: () => now });
			const first = await reminders.add("First", now + 1_000);
			const stuck = await reminders.add("Stuck", now + 2_000);
			const flaky = await reminders.add("Flaky", now + 3_000);
			const last = await reminders.add("Last", now + 4_000);
			now += 10_000;
			await reminders.fireDue();
			// The two after a failing one are delivered all the same, in this pass.
			expect(delivered).toEqual([`reminder:${first.id}`, `reminder:${last.id}`]);
			expect(reminders.list().map((r) => [r.text, r.attempts])).toEqual([["Stuck", 1], ["Flaky", 1]]);
			// The next alarm for them is a minute out, not now.
			expect(reminders.nextDue()).toBe(now + reminderRetry.firstMs);
			await reminders.fireDue();
			expect(reminders.list().map((r) => r.attempts)).toEqual([1, 1]);

			// Flaky gets through on its retry, under the same request id (so a write that did land isn't posted twice).
			failing.delete("Flaky");
			now += reminderRetry.firstMs;
			await reminders.fireDue();
			expect(delivered.at(-1)).toBe(`reminder:${flaky.id}`);
			expect(reminders.list().map((r) => [r.text, r.attempts])).toEqual([["Stuck", 2]]);
			// Each wait twice the last, up to an hour, and it is never given up on.
			expect(reminders.nextDue()).toBe(now + 2 * reminderRetry.firstMs);
			const waits: number[] = [];
			for (let attempt = 3; attempt <= 20; attempt++) {
				now = reminders.nextDue()!;
				await reminders.fireDue();
				waits.push(reminders.nextDue()! - now);
			}
			expect(waits.slice(0, 4)).toEqual([4, 8, 16, 32].map((n) => n * reminderRetry.firstMs));
			expect(waits.at(-1)).toBe(reminderRetry.mostMs);
			expect(Math.max(...waits)).toBe(reminderRetry.mostMs);
			expect(reminders.list().map((r) => [r.text, r.attempts])).toEqual([["Stuck", 20]]);
			expect(delivered).not.toContain(`reminder:${stuck.id}`);
			// Once delivery works again it goes out, once.
			failing.delete("Stuck");
			now = reminders.nextDue()!;
			await reminders.fireDue();
			await reminders.fireDue();
			expect(delivered.filter((id) => id === `reminder:${stuck.id}`)).toHaveLength(1);
			expect(reminders.list()).toEqual([]);
			expect(reminders.nextDue()).toBeUndefined();
		});
	});
});

describe("reminders in the agent", () => {
	const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
	let pushes: number;

	beforeEach(() => {
		pushes = 0;
		main.setResponses([]);
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(main.provider);
			return {
				models,
				model: { provider: "faux", modelId: "tools" },
				pushFetch: (async () => {
					pushes++;
					return new Response(null, { status: 201 });
				}) as unknown as typeof fetch,
			};
		});
	});

	const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
	async function call(stub: DurableObjectStub, path: string, init?: RequestInit) {
		const response = await stub.fetch(`https://agent${path}`, init);
		return { status: response.status, body: (await response.json()) as any };
	}
	async function cards(stub: DurableObjectStub): Promise<{ text: string }[]> {
		const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any) => Promise<string>) => Promise<string>;
		return JSON.parse(
			await run(stub, async (instance) => {
				const page = await instance.root.entries({}, 500, undefined, BACKGROUND_CONTEXT);
				return JSON.stringify(page.items.filter((entry: any) => entry.kind === REMINDER_KIND).map((entry: any) => entry.data));
			}),
		);
	}

	it("posts a due reminder once, as a card and a push, with no model call", async () => {
		const stub = agent("reminders-fire");
		const subscription = { endpoint: "https://push.example/1", keys: await browserKeys() };
		await call(stub, "/push/subscribe", { method: "POST", body: JSON.stringify({ subscription }) });

		expect((await call(stub, "/reminders", { method: "POST", body: JSON.stringify({ text: "x", at: Date.now() - 3_600_000 }) })).status).toBe(400);
		const later = (await call(stub, "/reminders", { method: "POST", body: JSON.stringify({ text: "Much later", at: Date.now() + 3_600_000 }) })).body;
		const soon = (await call(stub, "/reminders", { method: "POST", body: JSON.stringify({ text: "Stretch", at: Date.now() + 50 }) })).body;
		expect((await call(stub, "/reminders")).body.reminders.map((r: any) => r.id)).toEqual([soon.id, later.id]);

		await new Promise((resolve) => setTimeout(resolve, 100));
		await runDurableObjectAlarm(stub);
		await runDurableObjectAlarm(stub);
		expect((await cards(stub)).map((card) => card.text)).toEqual(["Stretch"]);
		expect((await call(stub, "/reminders")).body.reminders.map((r: any) => r.id)).toEqual([later.id]);
		for (let i = 0; i < 50 && pushes === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(pushes).toBe(1);

		expect((await call(stub, `/reminders/${later.id}`, { method: "DELETE" })).body).toEqual({ cancelled: true });
		expect((await call(stub, "/reminders")).body.reminders).toEqual([]);
	});

	it("edits a pending reminder's words and time, checked as a new one's are", async () => {
		const stub = agent("reminders-edit");
		const send = (path: string, method: string, body: object) => call(stub, path, { method, body: JSON.stringify(body) });
		const set = (await send("/reminders", "POST", { text: "Tomorrow: report cards", at: Date.now() + 3_600_000 })).body;
		const year = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
		const edited = await send(`/reminders/${set.id}`, "PATCH", { text: " Report cards, 10am ", at: `${year}T19:30` });
		expect(edited).toMatchObject({ status: 200, body: { id: set.id, text: "Report cards, 10am", createdAt: set.createdAt } });
		expect((await call(stub, "/reminders")).body.reminders).toEqual([edited.body]);
		expect(edited.body.at).toBeGreaterThan(set.at);
		for (const wrong of [{ text: " ", at: set.at }, { text: "x", at: "soon" }, { text: "x", at: Date.now() - 3_600_000 }]) expect((await send(`/reminders/${set.id}`, "PATCH", wrong)).status).toBe(400);
		expect((await call(stub, "/reminders")).body.reminders).toEqual([edited.body]);

		// Brought forward, it is sent at its new time.
		await send(`/reminders/${set.id}`, "PATCH", { text: "Now", at: Date.now() + 50 });
		await new Promise((resolve) => setTimeout(resolve, 100));
		await runDurableObjectAlarm(stub);
		expect((await cards(stub)).map((card) => card.text)).toEqual(["Now"]);
		expect((await send(`/reminders/${set.id}`, "PATCH", { text: "Late", at: Date.now() + 60_000 })).status).toBe(404);
	});

	it("lets the agent set a reminder in the main chat", async () => {
		const stub = agent("reminders-tool");
		main.setResponses([
			fauxAssistantMessage([fauxToolCall("remind", { action: "set", text: "Take the laundry out", in_minutes: 45 })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done."),
		]);
		const { body } = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text: "remind me in 45 min to take the laundry out" }) });
		await stub.fetch(`https://agent/wait?submission=${body.submissionId}`);
		const [reminder] = (await call(stub, "/reminders")).body.reminders;
		expect(reminder.text).toBe("Take the laundry out");
		expect(Math.abs(reminder.at - (Date.now() + 45 * 60_000))).toBeLessThan(60_000);

		// Too long: the refusal says by how much, and nothing is set.
		let result = "";
		main.setResponses([
			fauxAssistantMessage([fauxToolCall("remind", { action: "set", text: "x".repeat(520), in_minutes: 45 })], { stopReason: "toolUse" }),
			(context) => {
				result = JSON.stringify((context.messages as unknown as { role: string; content: unknown }[]).findLast((m) => m.role === "toolResult")?.content);
				return fauxAssistantMessage("Shorter, then.");
			},
		]);
		const long = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text: "and remind me of all this" }) });
		await stub.fetch(`https://agent/wait?submission=${long.body.submissionId}`);
		expect(result).toContain("a reminder is at most 500 characters and this is 520, so it was not set: cut at least 20.");
		expect((await call(stub, "/reminders")).body.reminders).toHaveLength(1);
	});
});

async function browserKeys() {
	const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
	const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
	const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
	return { p256dh: b64(raw), auth: b64(crypto.getRandomValues(new Uint8Array(16))) };
}
