import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { BrowserConnector } from "../src/browser/browser.ts";
import { purgeConversation } from "../src/conversations/purge.ts";
import { applyForget, planForget } from "../src/memory/erase.ts";
import { entryToMessages } from "../src/memory/log.ts";
import { resultLimitsExtension, withoutOversizedImages } from "../src/result-limits.ts";
import {
	hydrateToolImages,
	MAX_REQUEST_IMAGE_CHARS,
	offloadToolImages,
	planToolImageHydration,
	storedImagePlaceholder,
	TOOL_IMAGES_DETAILS_KEY,
	TOOL_IMAGES_TABLE,
	ToolImageStore,
	toolImageRefs,
} from "../src/tool-images.ts";

/** Make a unique valid base64 payload of roughly `chars` characters with a recognizable prefix. */
function fakeBase64(tag: string, chars: number): string {
	const prefix = btoa(tag.padEnd(12, "_")).replace(/=+$/, "");
	const padLen = Math.max(0, chars - prefix.length);
	const body = "A".repeat(padLen - (padLen % 4));
	return prefix + body;
}

function fakeBrowserConnector(nextShot: () => string): BrowserConnector {
	return {
		async connect() {
			const listeners: ((event: { data: unknown }) => void)[] = [];
			const reply = (message: unknown) => queueMicrotask(() => listeners.forEach((l) => l({ data: JSON.stringify(message) })));
			const socket = {
				send(data: string) {
					const { id, method } = JSON.parse(data);
					if (method === "Target.getTargets") return reply({ id, result: { targetInfos: [{ targetId: "t1", type: "page" }] } });
					if (method === "Target.attachToTarget") return reply({ id, result: { sessionId: "p1" } });
					if (method === "Page.navigate") {
						reply({ id, result: {} });
						return reply({ method: "Page.loadEventFired", params: {} });
					}
					if (method === "Runtime.evaluate") return reply({ id, result: { result: { value: JSON.stringify({ url: "https://example.com/", title: "Example", text: "Hello", items: [] }) } } });
					if (method === "Page.captureScreenshot") return reply({ id, result: { data: nextShot() } });
					reply({ id, result: {} });
				},
				addEventListener(type: string, listener: (event: { data: unknown }) => void) {
					if (type === "message") listeners.push(listener);
				},
				close() {},
			};
			return { sessionId: "s1", socket };
		},
		liveView: async () => "https://live.example/view",
		close: async () => {},
	};
}

const faux = fauxProvider({
	provider: "faux",
	models: [
		{ id: "small", contextWindow: 40_000 },
		{ id: "big", contextWindow: 1_000_000 },
	],
});
const titler = fauxProvider({ provider: "titler", models: [{ id: "haiku" }] });

let shotFactory: () => string = () => fakeBase64("shot-default", 400_000);
let prompts: { messages: Message[] }[] = [];

beforeEach(() => {
	prompts = [];
	shotFactory = () => fakeBase64("shot-default", 400_000);
	faux.setResponses([]);
	titler.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage("A title")));
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(titler.provider);
		return {
			models,
			model: { provider: "faux", modelId: "big" },
			jobModel: { provider: "titler", modelId: "haiku" },
			browserConnector: fakeBrowserConnector(() => shotFactory()),
			memory: { settleMs: 100 },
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

async function ask(stub: DurableObjectStub, id: number, text: string) {
	const submitted = await call(stub, `/submit?conversation=${id}`, "POST", { text });
	expect(submitted.status).toBe(200);
	const settled = (await call(stub, `/wait?submission=${submitted.body.submissionId}`)).body;
	await settle(stub);
	return settled;
}

const imagesIn = (messages: readonly Message[]) =>
	messages.flatMap((m) => (m.role === "toolResult" ? m.content.filter((b): b is { type: "image"; data: string; mimeType: string } => b.type === "image") : []));

const totalImageChars = (messages: readonly Message[]) => imagesIn(messages).reduce((sum, img) => sum + img.data.length, 0);

const isSummaryPrompt = (ctx: { messages: Message[] }) => JSON.stringify(ctx).includes("context summarization assistant");

describe("pt_tool_images core guarantees", () => {
	it("stores an 8-part full_page result one-per-row, hydrates all 8 parts whole when newest, and drops the entire 8-part result atomically once a newer round exceeds budget", async () => {
		const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("tool-images-8part"));
		await inside(stub, (_instance, state) => {
			const store = new ToolImageStore(state.storage);
			// 8 parts × 900k base64 chars = 7.2M chars (> 6M budget!), each part <= 1.9M SQLite row limit.
			const parts = Array.from({ length: 8 }, (_, i) => ({ type: "image" as const, data: fakeBase64(`part-${i + 1}`, 900_000), mimeType: "image/jpeg" }));
			const eightPartResult: ToolExecutionResult = {
				output: [{ type: "text", text: "The whole page in 8 parts:" }, ...parts],
			};
			const offloaded = offloadToolImages(store, 1, eightPartResult)!;
			expect(offloaded).toBeDefined();
			expect(store.count(1)).toBe(8);
			// Offloaded transcript row has neutral stored placeholder (never "not shown here") and passes withoutOversizedImages().
			expect(withoutOversizedImages(offloaded)).toBeUndefined();
			expect(toolImageRefs(offloaded.details)).toHaveLength(8);
			const textOnly = JSON.stringify(offloaded.output);
			expect(textOnly).toContain("[image: image/jpeg,");
			expect(textOnly).not.toContain("not shown here");
			// Refs live ONLY in details, never in text.
			for (const ref of toolImageRefs(offloaded.details)) expect(textOnly).not.toContain(ref.id);

			const tr8: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "c1",
				toolName: "screenshot",
				content: offloaded.output!,
				details: offloaded.details,
				isError: false,
				timestamp: 1,
			};
			const messages1: Message[] = [{ role: "user", content: "check page", timestamp: 1 }, tr8];
			// Newest tool round: ALL 8 parts hydrated whole even though 7.2M > 6.0M budget!
			const hydrated1 = hydrateToolImages(store, 1, messages1)!;
			const imgs1 = imagesIn(hydrated1);
			expect(imgs1).toHaveLength(8);
			expect(imgs1.map((i) => i.data.slice(0, 12))).toEqual(parts.map((p) => p.data.slice(0, 12)));
			// Stateless & byte-identical on repeated calls (prompt cache holds).
			expect(JSON.stringify(hydrateToolImages(store, 1, messages1))).toBe(JSON.stringify(hydrated1));

			// Now a newer tool round takes a 500k screenshot -> total would be 7.7M > 6M -> ALL 8 parts of tr8 drop whole (never partial!).
			const single = offloadToolImages(store, 1, {
				output: [{ type: "text", text: "New shot:" }, { type: "image", data: fakeBase64("newest", 500_000), mimeType: "image/jpeg" }],
			})!;
			const trNew: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "c2",
				toolName: "screenshot",
				content: single.output!,
				details: single.details,
				isError: false,
				timestamp: 2,
			};
			const messages2: Message[] = [
				{ role: "user", content: "check page", timestamp: 1 },
				tr8,
				{ role: "assistant", content: [{ type: "text", text: "taking another" }], api: "faux", provider: "faux", model: "big", usage: {} as any, stopReason: "toolUse", timestamp: 2 },
				trNew,
			];
			expect([...planToolImageHydration(messages2)]).toEqual([3]);
			const hydrated2 = hydrateToolImages(store, 1, messages2)!;
			expect(imagesIn([hydrated2[1]!])).toHaveLength(0); // dropped whole, 0 of 8 parts
			expect(JSON.stringify(hydrated2[1]!.content)).toContain("not shown here; take it again if you need it");
			expect(imagesIn([hydrated2[3]!])).toHaveLength(1); // newest round whole
		});
	});

	it("enforces MAX_REQUEST_IMAGE_CHARS across 6 parallel full_page results at the cap and drops in batches over 60 steps so the prompt cache holds", () => {
		const mkResult = (id: string, chars: number): ToolResultMessage => ({
			role: "toolResult",
			toolCallId: id,
			toolName: "screenshot",
			content: [{ type: "text", text: storedImagePlaceholder("image/jpeg", chars) }],
			details: { [TOOL_IMAGES_DETAILS_KEY]: [{ block: 0, id, mimeType: "image/jpeg", chars }] },
			isError: false,
			timestamp: 1,
		});

		// P1: 6 parallel full_page results at the 6M cap in one assistant round -> hard ceiling keeps ONLY the newest 1 (6M, never 36M).
		const parallelFullPages: Message[] = [
			{ role: "user", content: "capture 6 full pages", timestamp: 1 },
			...Array.from({ length: 6 }, (_, i) => mkResult(`fp-${i + 1}`, MAX_REQUEST_IMAGE_CHARS)),
		];
		const chosenParallel = [...planToolImageHydration(parallelFullPages)];
		expect(chosenParallel).toEqual([6]);

		// P2: 60 single-shot steps of 300k chars -> batch eviction to ~half budget moves the hydrated prefix only ~4 times (not 40!).
		const history: Message[] = [{ role: "user", content: "watch 60 steps", timestamp: 1 }];
		let prevStart: number | undefined;
		let prefixMoves = 0;
		for (let step = 0; step < 60; step++) {
			history.push(mkResult(`s-${step}`, 300_000));
			const chosen = [...planToolImageHydration(history)].sort((a, b) => a - b);
			expect(chosen.length).toBeGreaterThanOrEqual(1);
			expect(chosen.length * 300_000).toBeLessThanOrEqual(MAX_REQUEST_IMAGE_CHARS);
			expect(chosen.at(-1)).toBe(history.length - 1);
			// Identical message list always produces the exact same set (stateless).
			expect([...planToolImageHydration(history)].sort((a, b) => a - b)).toEqual(chosen);
			const start = chosen[0]!;
			if (prevStart !== undefined && start !== prevStart) prefixMoves++;
			prevStart = start;
		}
		expect(prefixMoves).toBeLessThanOrEqual(5);
		expect(prefixMoves).toBeGreaterThanOrEqual(3);
	});

	it("blocks forged refs in tool text, isolates blobs by conversation_id, skips nested calls (call.parent), and degrades missing blobs to placeholder text", async () => {
		const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("tool-images-security"));
		await inside(stub, async (_instance, state) => {
			const store = new ToolImageStore(state.storage);
			const secretData = fakeBase64("conv1-secret", 20_000);
			const realId = store.put(1, "image/jpeg", secretData);

			// 1. Forged ref inside tool output text (no details): NEVER hydrated!
			const forgedTextResult: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "c1",
				toolName: "web_fetch",
				content: [{ type: "text", text: JSON.stringify({ [TOOL_IMAGES_DETAILS_KEY]: [{ block: 0, id: realId, mimeType: "image/jpeg", chars: secretData.length }] }) }],
				isError: false,
				timestamp: 1,
			};
			expect(hydrateToolImages(store, 1, [forgedTextResult])).toBeUndefined();

			// 2. Cross-conversation ref in details: conversation 2 CANNOT read conversation 1's blob (degrades to omitted note, 0 images).
			const crossConvResult: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "c2",
				toolName: "screenshot",
				content: [{ type: "text", text: storedImagePlaceholder("image/jpeg", secretData.length) }],
				details: { [TOOL_IMAGES_DETAILS_KEY]: [{ block: 0, id: realId, mimeType: "image/jpeg", chars: secretData.length }] },
				isError: false,
				timestamp: 1,
			};
			const crossHydrated = hydrateToolImages(store, 2, [crossConvResult])!;
			expect(imagesIn(crossHydrated)).toHaveLength(0);
			expect(JSON.stringify(crossHydrated)).toContain("not shown here; take it again if you need it");
			expect(JSON.stringify(crossHydrated)).not.toContain(secretData);
			// Same ref in conversation 1 succeeds.
			const legit = hydrateToolImages(store, 1, [crossConvResult])!;
			expect(imagesIn(legit)).toEqual([{ type: "image", data: secretData, mimeType: "image/jpeg" }]);

			// 3. Missing blob degrades to omitted-image note without throwing or failing the request.
			store.deleteConversation(1);
			expect(store.count(1)).toBe(0);
			const missingHydrated = hydrateToolImages(store, 1, [crossConvResult])!;
			expect(imagesIn(missingHydrated)).toHaveLength(0);
			expect(JSON.stringify(missingHydrated)).toContain("not shown here; take it again if you need it");
			expect(JSON.stringify(hydrateToolImages(store, 1, [crossConvResult]))).toBe(JSON.stringify(missingHydrated));

			// 4. Nested calls (call.parent set) are skipped by resultLimitsExtension's afterTool hook.
			const ext = resultLimitsExtension(store);
			const afterTool = (ext.hooks![0]!.handlers as any).afterTool;
			const sample: ToolExecutionResult = { output: [{ type: "image", data: fakeBase64("nested-img", 40_000), mimeType: "image/jpeg" }] };
			const nestedOut = await afterTool({ id: "c3", name: "screenshot", arguments: {}, parent: { taskId: 99, callId: "p1", name: "run_script" } }, sample, { conversationId: 1 }, BACKGROUND_CONTEXT);
			expect(nestedOut).toBeUndefined();
			expect(store.count(1)).toBe(0);
			// Top-level call (no parent) IS offloaded.
			const topOut = await afterTool({ id: "c4", name: "screenshot", arguments: {} }, sample, { conversationId: 1 }, BACKGROUND_CONTEXT);
			expect(topOut).toBeDefined();
			expect(store.count(1)).toBe(1);
			expect(toolImageRefs(topOut.details)).toHaveLength(1);
		});
	});
});

describe("pt_tool_images end-to-end in AgentDO", () => {
	it("keeps a failed run's screenshots for its retry, which sees them, and prunes them after it", { timeout: 60_000 }, async () => {
		const stub = agent("tool-images-retry");
		shotFactory = () => fakeBase64("shot-r", 10_000);
		const see = (reply: ReturnType<typeof fauxAssistantMessage>) => (ctx: { messages: Message[] }) => (prompts.push(JSON.parse(JSON.stringify(ctx))), reply);
		faux.setResponses([
			see(fauxAssistantMessage([fauxToolCall("browser", { action: "open", url: "https://example.com/" })], { stopReason: "toolUse" })),
			see(fauxAssistantMessage([fauxToolCall("browser", { action: "screenshot" })], { stopReason: "toolUse" })),
			see(fauxAssistantMessage([], { stopReason: "error", errorMessage: "invalid_request_error: no" })),
			see(fauxAssistantMessage("Seen.")),
		]);
		const blobs = () => inside(stub, (_instance, state) => state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${TOOL_IMAGES_TABLE} WHERE conversation_id = 1`).one().n);
		await ask(stub, 1, "Look at it");
		await inside(stub, (instance) => instance.pruneToolImages(instance.root.id));
		expect(await blobs()).toBe(1);
		await inside(stub, async (instance) => {
			await instance.clients.onRetry(instance.root);
			await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
		});
		expect(imagesIn(prompts.at(-1)!.messages)).toHaveLength(1);
		await inside(stub, (instance) => instance.pruneToolImages(instance.root.id));
		expect(await blobs()).toBe(0);
	});

	it("keeps one budget's worth for the last failed run alone, however many fail or however much one took", { timeout: 60_000 }, async () => {
		const stub = agent("tool-images-failing");
		let shot = 0;
		shotFactory = () => fakeBase64(`fail-${++shot}`, 1_000_000);
		const blobs = () => inside(stub, (_instance, state) => state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${TOOL_IMAGES_TABLE} WHERE conversation_id = 1`).one().n);
		const see = (reply: ReturnType<typeof fauxAssistantMessage>) => (ctx: { messages: Message[] }) => (prompts.push(JSON.parse(JSON.stringify(ctx))), reply);
		const counts: number[] = [];
		for (const shots of [2, 2, 9]) {
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("browser", { action: "open", url: "https://example.com/" })], { stopReason: "toolUse" }),
				...Array.from({ length: shots }, () => fauxAssistantMessage([fauxToolCall("browser", { action: "screenshot" })], { stopReason: "toolUse" })),
				see(fauxAssistantMessage([], { stopReason: "error", errorMessage: "invalid_request_error: no" })),
				see(fauxAssistantMessage("Seen.")),
			]);
			await ask(stub, 1, `Look, ${shots} times`);
			await inside(stub, (instance) => instance.pruneToolImages(instance.root.id));
			counts.push(await blobs());
		}
		// The last run's alone each time, and just what its failed request had, which the retry is sent again.
		const failedWith = imagesIn(prompts.at(-1)!.messages).map((image) => image.data);
		expect(counts).toEqual([2, 2, failedWith.length]);
		expect(failedWith.length).toBeGreaterThan(2);
		expect(failedWith.length).toBeLessThan(9);
		await inside(stub, async (instance) => {
			await instance.clients.onRetry(instance.root);
			await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
		});
		expect(imagesIn(prompts.at(-1)!.messages).map((image) => image.data)).toEqual(failedWith);
	});

	it("handles 50 large screenshots in one run with tiny transcript rows, bounded request images, and idle pruning", { timeout: 60_000 }, async () => {
		const stub = agent("tool-images-50-shots");
		let shotNum = 0;
		shotFactory = () => fakeBase64(`shot-${++shotNum}`, 1_000_000); // 1 MB base64 per shot -> 50 MB total across 50 shots!
		let step = 0;
		const handler = (ctx: { messages: Message[] }) => {
			prompts.push(JSON.parse(JSON.stringify(ctx)));
			if (step === 0) {
				step++;
				return fauxAssistantMessage([fauxToolCall("browser", { action: "open", url: "https://example.com/" })], { stopReason: "toolUse" });
			}
			if (step <= 50) {
				step++;
				return fauxAssistantMessage([fauxToolCall("browser", { action: "screenshot" })], { stopReason: "toolUse" });
			}
			return fauxAssistantMessage("Inspected all 50 screenshots.");
		};
		faux.setResponses(Array.from({ length: 55 }, () => handler));

		// Before finishing, verify blobs accumulate in pt_tool_images and never blow up request size or transcript rows.
		const done = await ask(stub, 1, "Take 50 screenshots in one run");
		expect(done).toMatchObject({ status: "done" });
		expect(shotNum).toBe(50);
		expect(prompts.length).toBe(52); // initial + after open + 50 after each screenshot

		// Every single request stayed within MAX_REQUEST_IMAGE_CHARS (6 MB, never 50 MB!), and the final request hydrated the newest 6 screenshots.
		for (const req of prompts) {
			expect(totalImageChars(req.messages)).toBeLessThanOrEqual(MAX_REQUEST_IMAGE_CHARS);
		}
		const lastImgs = imagesIn(prompts.at(-1)!.messages);
		expect(lastImgs).toHaveLength(6); // 6 × 1M = 6M <= 6M budget
		expect(lastImgs.at(-1)!.data.startsWith(btoa("shot-50".padEnd(12, "_")).replace(/=+$/, ""))).toBe(true);
		// Older screenshots in the same run get the request-only omission note, while stored entries and memory log keep the neutral placeholder.
		const firstShotResult = prompts.at(-1)!.messages.filter((m): m is ToolResultMessage => m.role === "toolResult")[1]!;
		expect(imagesIn([firstShotResult])).toHaveLength(0);
		expect(JSON.stringify(firstShotResult.content)).toContain("not shown here; take it again if you need it");

		// Stored pi.tool-result rows have NO inline base64 images (every row is tiny), carry the neutral placeholder
		// (shown in tool cards and Main's memory log), and once Main is idle pt_tool_images is pruned to 0!
		const stats = await inside(stub, (_instance, state) => {
			const rows = state.storage.sql
				.exec<{ record: string }>("SELECT record FROM entries WHERE conversation_id = 1 AND instr(record, '\"kind\":\"pi.tool-result\"') > 0")
				.toArray();
			const maxToolRowLen = Math.max(...rows.map((r) => r.record.length));
			const sampleShot = JSON.parse(rows[1]!.record);
			const logText = entryToMessages(sampleShot).map((m) => m.text).join("\n");
			const blobCount = state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${TOOL_IMAGES_TABLE} WHERE conversation_id = 1`).one().n;
			return { maxToolRowLen, sampleShotText: JSON.stringify(sampleShot.model[0].content), logText, blobCount };
		});
		expect(stats.maxToolRowLen).toBeLessThan(2_000);
		expect(stats.sampleShotText).toContain("[image: image/jpeg,");
		expect(stats.sampleShotText).not.toContain("not shown here");
		expect(stats.logText).toContain("[image: image/jpeg,");
		expect(stats.logText).not.toContain("not shown here");
		expect(stats.blobCount).toBe(0);
	});

	it("caps 18 parallel 1.89M browser screenshots within MAX_REQUEST_IMAGE_CHARS in Main and in a thread across a follow-up message", { timeout: 60_000 }, async () => {
		const stub = agent("tool-images-18-parallel");
		let shotNum = 0;
		shotFactory = () => fakeBase64(`par-${++shotNum}`, 1_890_000);
		const parallelCalls = () => Array.from({ length: 18 }, () => fauxToolCall("browser", { action: "screenshot" }));

		// 1. In Main: 18 parallel shots in one assistant turn -> request stays <= 6M (3 shots = 5.67M, NOT 34.02M!).
		const mainReqs: Message[][] = [];
		faux.setResponses([
			() => fauxAssistantMessage([fauxToolCall("browser", { action: "open", url: "https://example.com/" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage(parallelCalls(), { stopReason: "toolUse" }),
			(ctx: { messages: Message[] }) => {
				mainReqs.push(JSON.parse(JSON.stringify(ctx.messages)));
				return fauxAssistantMessage("Saw the parallel screenshots in Main.");
			},
		]);
		expect(await ask(stub, 1, "Take 18 screenshots in parallel in Main")).toMatchObject({ status: "done" });
		expect(mainReqs).toHaveLength(1);
		expect(totalImageChars(mainReqs[0]!)).toBeLessThanOrEqual(MAX_REQUEST_IMAGE_CHARS);
		expect(imagesIn(mainReqs[0]!)).toHaveLength(3); // 3 × 1.89M = 5.67M <= 6M

		// 2. In a thread: 18 parallel shots, then idle prune keeps the exact same 3 blobs, and a follow-up ("just say hi") sends those exact 3 (<= 6M, NOT 34M!).
		const threadId = (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;
		const threadReqs: Message[][] = [];
		faux.setResponses([
			() => fauxAssistantMessage([fauxToolCall("browser", { action: "open", url: "https://example.com/" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage(parallelCalls(), { stopReason: "toolUse" }),
			(ctx: { messages: Message[] }) => {
				threadReqs.push(JSON.parse(JSON.stringify(ctx.messages)));
				return fauxAssistantMessage("Saw the parallel screenshots in thread.");
			},
			(ctx: { messages: Message[] }) => {
				threadReqs.push(JSON.parse(JSON.stringify(ctx.messages)));
				return fauxAssistantMessage("Hi!");
			},
		]);
		expect(await ask(stub, threadId, "Take 18 screenshots in parallel in a thread")).toMatchObject({ status: "done" });
		const keptAfterIdle = await inside(stub, (_instance, state) =>
			state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${TOOL_IMAGES_TABLE} WHERE conversation_id = ?`, threadId).one().n,
		);
		expect(keptAfterIdle).toBe(3); // active-mode prune used the same window and dropped the other 15

		expect(await ask(stub, threadId, "just say hi")).toMatchObject({ status: "done" });
		expect(threadReqs).toHaveLength(2);
		for (const req of threadReqs) {
			expect(totalImageChars(req)).toBeLessThanOrEqual(MAX_REQUEST_IMAGE_CHARS);
			expect(imagesIn(req)).toHaveLength(3);
		}
		// Follow-up hydrated the exact same 3 images that survived idle pruning.
		expect(imagesIn(threadReqs[1]!).map((i) => i.data.slice(0, 12))).toEqual(imagesIn(threadReqs[0]!).map((i) => i.data.slice(0, 12)));
	});

	it("preserves blobs across a mid-run restart, sends the exact same hydrated request after restart, and prunes once idle", { timeout: 60_000 }, async () => {
		let stub = agent("tool-images-restart");
		let shotNum = 0;
		shotFactory = () => fakeBase64(`restart-${++shotNum}`, 400_000);
		let waiting = false;
		let preRestartMsgs: Message[] | undefined;

		faux.setResponses([
			() => fauxAssistantMessage([fauxToolCall("browser", { action: "open", url: "https://example.com/" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage([fauxToolCall("browser", { action: "screenshot" })], { stopReason: "toolUse" }),
			(ctx: { messages: Message[] }) => {
				preRestartMsgs = JSON.parse(JSON.stringify(ctx.messages));
				waiting = true;
				return new Promise<never>(() => {});
			},
		]);

		await call(stub, "/submit?conversation=1", "POST", { text: "Screenshot across restart" });
		for (let i = 0; i < 200 && !waiting; i++) await new Promise((r) => setTimeout(r, 20));
		expect(waiting).toBe(true);
		expect(imagesIn(preRestartMsgs!)).toHaveLength(1);

		const blobsBeforeRestart = await inside(stub, (_instance, state) =>
			state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${TOOL_IMAGES_TABLE} WHERE conversation_id = 1`).one().n,
		);
		expect(blobsBeforeRestart).toBe(1);

		// Crash / restart DO mid-run!
		await abortAllDurableObjects();
		let postRestartMsgs: Message[] | undefined;
		faux.setResponses([
			(ctx: { messages: Message[] }) => {
				postRestartMsgs = JSON.parse(JSON.stringify(ctx.messages));
				return fauxAssistantMessage("Finished after restart.");
			},
		]);
		stub = agent("tool-images-restart");
		await call(stub, "/conversations");
		await settle(stub);

		// Boot did NOT prune the live run's blob, and the resumed request hydrated the EXACT same image bytes!
		expect(postRestartMsgs).toBeDefined();
		expect(imagesIn(postRestartMsgs!)).toEqual(imagesIn(preRestartMsgs!));
		// Once idle after completing, the blob IS pruned!
		const blobsAfterIdle = await inside(stub, (_instance, state) =>
			state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${TOOL_IMAGES_TABLE} WHERE conversation_id = 1`).one().n,
		);
		expect(blobsAfterIdle).toBe(0);
	});

	it("never resurrects an agent's older run images after shortenOldResults runs (hook order + details strip)", { timeout: 60_000 }, async () => {
		const stub = agent("tool-images-agent-old");
		let shotNum = 0;
		shotFactory = () => fakeBase64(`agent-shot-${++shotNum}`, 300_000);

		const made = await call(stub, "/agents", "POST", {
			name: "BrowserScout",
			avatar: "🔭",
			purpose: "Check pages",
			model: { provider: "faux", modelId: "big" },
			extensions: ["browser"],
		});
		expect(made.status).toBe(201);
		const agentConvId = made.body.conversationId as number;

		// Run 1: open + take screenshot 1.
		faux.setResponses([
			() => fauxAssistantMessage([fauxToolCall("browser", { action: "open", url: "https://example.com/" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage([fauxToolCall("browser", { action: "screenshot" })], { stopReason: "toolUse" }),
			(ctx: { messages: Message[] }) => {
				prompts.push(JSON.parse(JSON.stringify(ctx)));
				return fauxAssistantMessage("Saw screenshot 1.");
			},
		]);
		await ask(stub, agentConvId, "Run 1: take a screenshot");
		expect(imagesIn(prompts[0]!.messages)).toHaveLength(1);

		// Re-insert the Run 1 blob into pt_tool_images manually so we prove hook order + shortenResult (NOT merely idle
		// pruning!) prevents resurrecting Run 1's image in Run 2!
		await inside(stub, async (instance, state) => {
			const conv = await instance.harness.conversation(agentConvId, BACKGROUND_CONTEXT);
			const page = await conv.entries({}, 50, undefined, BACKGROUND_CONTEXT);
			const shotEntry = (page.items as any[]).find((e) => e.kind === "pi.tool-result" && toolImageRefs(e.model?.[0]?.details).length > 0);
			expect(shotEntry).toBeDefined();
			const ref = toolImageRefs(shotEntry.model[0].details)[0]!;
			state.storage.sql.exec(
				`INSERT OR REPLACE INTO ${TOOL_IMAGES_TABLE} (id, conversation_id, mime_type, data, chars, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
				ref.id,
				agentConvId,
				ref.mimeType,
				fakeBase64("resurrect-trap", ref.chars),
				ref.chars,
				Date.now(),
			);
		});

		// Run 2: check Run 1's screenshot is dropped by shortenOldResults (0 images from Run 1), while Run 2's new screenshot IS hydrated!
		const run2Requests: Message[][] = [];
		faux.setResponses([
			(ctx: { messages: Message[] }) => {
				run2Requests.push(JSON.parse(JSON.stringify(ctx.messages)));
				return fauxAssistantMessage([fauxToolCall("browser", { action: "screenshot" })], { stopReason: "toolUse" });
			},
			(ctx: { messages: Message[] }) => {
				run2Requests.push(JSON.parse(JSON.stringify(ctx.messages)));
				return fauxAssistantMessage("Saw screenshot 2.");
			},
		]);
		await ask(stub, agentConvId, "Run 2: take another screenshot");

		expect(run2Requests).toHaveLength(2);
		// First request of Run 2: Run 1's screenshot was NOT resurrected (0 images, shortened note present).
		expect(imagesIn(run2Requests[0]!)).toHaveLength(0);
		const oldShotInRun2 = run2Requests[0]!.filter((m): m is ToolResultMessage => m.role === "toolResult").at(-1)!;
		expect(JSON.stringify(oldShotInRun2.content)).toContain("1 image dropped");
		// Second request of Run 2: still 0 images from Run 1, and Run 2's own screenshot IS hydrated!
		expect(imagesIn(run2Requests[1]!)).toHaveLength(1);
		expect(imagesIn(run2Requests[1]!)[0]!.data.startsWith(btoa("agent-shot-2").replace(/=+$/, ""))).toBe(true);
	});

	it("works with mid-run compaction in Main: behind-summary refs are not sent, newest tool round stays whole, and blobs are not deleted while the run is live", { timeout: 60_000 }, async () => {
		const stub = agent("tool-images-compaction");
		expect((await call(stub, "/configure", "POST", { model: { provider: "faux", modelId: "small" } })).status).toBe(200);
		let shotNum = 0;
		shotFactory = () => fakeBase64(`compact-${++shotNum}`, 300_000);
		const PART = "words to keep in mind ".repeat(2_000); // ~11k tokens, sized with the prompt and tools to compact mid-run
		let step = 0;
		let compacted = false;

		const handler = async (ctx: { messages: Message[] }) => {
			prompts.push(JSON.parse(JSON.stringify(ctx)));
			if (isSummaryPrompt(ctx)) {
				compacted = true;
				return fauxAssistantMessage("## Goal\nCompacted earlier screenshot step.");
			}
			step++;
			if (step === 1) return fauxAssistantMessage([fauxToolCall("browser", { action: "open", url: "https://example.com/" })], { stopReason: "toolUse" });
			if (step === 2) return fauxAssistantMessage([fauxText(`step1 ${PART}`), fauxToolCall("browser", { action: "screenshot" })], { stopReason: "toolUse" });
			if (step === 3) return fauxAssistantMessage([fauxText(`step2 ${PART}`), fauxToolCall("browser", { action: "screenshot" })], { stopReason: "toolUse" });
			return fauxAssistantMessage("Done after compaction.");
		};
		faux.setResponses(Array.from({ length: 10 }, () => handler));

		// Intercept right after compaction while the run is still live by checking blobs inside the final turn via a helper flag.
		let sawPostCompaction = false;
		let goFinal = false;
		const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
		const pausingHandler = async (ctx: { messages: Message[] }) => {
			if (compacted && !isSummaryPrompt(ctx) && !sawPostCompaction) {
				prompts.push(JSON.parse(JSON.stringify(ctx)));
				sawPostCompaction = true;
				while (!goFinal) await sleep(10);
				return fauxAssistantMessage("Done after compaction.");
			}
			return await handler(ctx);
		};
		faux.setResponses(Array.from({ length: 10 }, () => pausingHandler));

		const sub = await call(stub, "/submit?conversation=1", "POST", { text: "Take screenshots through compaction" });
		await expect.poll(() => sawPostCompaction, { timeout: 15_000 }).toBe(true);
		const blobsWhileLiveAfterCompaction = await inside(stub, (_instance, state) =>
			state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${TOOL_IMAGES_TABLE} WHERE conversation_id = 1`).one().n,
		);
		goFinal = true;
		const done = (await call(stub, `/wait?submission=${sub.body.submissionId}`)).body;
		await settle(stub);
		expect(done).toMatchObject({ status: "done" });

		// 1. Mid-run compaction actually ran.
		expect(prompts.some(isSummaryPrompt)).toBe(true);
		// 2. While the run was still live after compaction, NONE of the run's blobs were deleted yet (both shots still stored).
		expect(blobsWhileLiveAfterCompaction).toBe(2);
		// 3. Post-compaction request did NOT send shot #1 (behind summary), and DID send shot #2 (newest tool round) whole!
		const postCompaction = prompts.at(-1)!;
		const postImgs = imagesIn(postCompaction.messages);
		expect(postImgs).toHaveLength(1);
		expect(postImgs[0]!.data.startsWith(btoa("compact-2".padEnd(12, "_")).replace(/=+$/, ""))).toBe(true);
		expect(JSON.stringify(postCompaction.messages)).not.toContain(btoa("compact-1".padEnd(12, "_")).replace(/=+$/, ""));
		// 4. Once Main went idle, blobs were pruned cleanly to 0.
		const blobsAfterIdle = await inside(stub, (_instance, state) =>
			state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${TOOL_IMAGES_TABLE} WHERE conversation_id = 1`).one().n,
		);
		expect(blobsAfterIdle).toBe(0);
	});

	it("deletes blobs on forget (Main, helper, and job conversations) before redactEntry blanks details, and leaves user threads untouched until purged", { timeout: 60_000 }, async () => {
		const stub = agent("tool-images-forget");
		const SECRET = "super-secret-cobalt-flamingo-9182";
		faux.setResponses([
			() => fauxAssistantMessage([fauxToolCall("browser", { action: "open", url: "https://example.com/" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage([fauxToolCall("browser", { action: "screenshot" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage(`Done checking ${SECRET}.`),
		]);
		await ask(stub, 1, `Check this secret page: ${SECRET}`);

		// Create a user thread too so we verify Main's forget leaves user thread blobs untouched while purge removes them.
		const threadId = (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;

		// Seed realistic blobs & entries across:
		// (a) Main's forgotten tool-result entry (re-insert blob as if still stored before idle prune)
		// (b) A helper conversation owned by Main's forgotten task (with its own screenshot blob)
		// (c) A job conversation whose entry repeats SECRET (with its own screenshot blob)
		// (d) The user thread (with its own screenshot blob — must NOT be deleted by Main's forget!)
		const seeded = await inside(stub, async (instance, state) => {
			const store = new ToolImageStore(state.storage);
			const mainRows = state.storage.sql.exec<{ id: number; record: string }>("SELECT id, record FROM entries WHERE conversation_id = 1").toArray();
			const shotRow = mainRows.find((r) => toolImageRefs(JSON.parse(r.record).model?.[0]?.details).length > 0)!;
			const shotRecord = JSON.parse(shotRow.record);
			const mainRef = toolImageRefs(shotRecord.model[0].details)[0]!;
			// Restore Main's blob so we can observe forget deleting it.
			state.storage.sql.exec(
				`INSERT OR REPLACE INTO ${TOOL_IMAGES_TABLE} (id, conversation_id, mime_type, data, chars, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
				mainRef.id,
				1,
				"image/jpeg",
				fakeBase64("main-secret", 20_000),
				20_000,
				Date.now(),
			);

			// Helper conversation owned by Main's shotRow.byTaskId (even without repeating SECRET in the helper's screenshot caption!)
			const helperConvId = 9001;
			state.storage.sql.exec(
				"INSERT INTO conversations (id, owner_conversation_id, owner_task_id, record) VALUES (?, 1, ?, ?)",
				helperConvId,
				shotRecord.byTaskId,
				JSON.stringify({ id: helperConvId }),
			);
			const helperBlobId = store.put(helperConvId, "image/jpeg", fakeBase64("helper-shot", 20_000));

			// Job conversation whose tool-result repeats Main's forgotten string and holds a blob ref in details (plus a second
			// unrelated-caption screenshot in the same job conversation, which is also wiped with the job conversation).
			const jobConvId = 9002;
			const jobBlobId = store.put(jobConvId, "image/jpeg", fakeBase64("job-shot", 20_000));
			const jobExtraBlobId = store.put(jobConvId, "image/jpeg", fakeBase64("job-shot-2", 20_000));
			state.storage.sql.exec(
				"INSERT INTO conversations (id, owner_conversation_id, owner_task_id, record) VALUES (?, NULL, NULL, ?)",
				jobConvId,
				JSON.stringify({ id: jobConvId }),
			);
			const jobEntry = {
				id: 900_001,
				conversationId: jobConvId,
				kind: "pi.tool-result",
				model: [
					{
						role: "toolResult",
						toolCallId: "j1",
						toolName: "screenshot",
						content: [{ type: "text", text: `Done checking ${SECRET}.` }, { type: "text", text: storedImagePlaceholder("image/jpeg", 20_000) }],
						details: { [TOOL_IMAGES_DETAILS_KEY]: [{ block: 1, id: jobBlobId, mimeType: "image/jpeg", chars: 20_000 }] },
						isError: false,
						timestamp: Date.now(),
					},
				],
			};
			state.storage.sql.exec("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, NULL, 1, ?)", jobEntry.id, jobConvId, JSON.stringify(jobEntry));
			void jobExtraBlobId;

			// User thread blob (must survive Main's forget, then be deleted by purgeConversation).
			const threadBlobId = store.put(threadId, "image/jpeg", fakeBase64("thread-shot", 20_000));

			// Plan and apply forget over Main's first message range!
			await instance.memory.index();
			const plan = planForget(state.storage, instance.memory.store, 0, instance.memory.store.total);
			applyForget(state.storage, instance.memory.store, plan);

			const remaining = state.storage.sql.exec<{ id: string; conversation_id: number }>(`SELECT id, conversation_id FROM ${TOOL_IMAGES_TABLE}`).toArray();
			const redactedMain = JSON.parse(state.storage.sql.exec<{ record: string }>("SELECT record FROM entries WHERE id = ?", shotRow.id).one().record);
			const redactedJob = JSON.parse(state.storage.sql.exec<{ record: string }>("SELECT record FROM entries WHERE id = ?", jobEntry.id).one().record);

			// Purging the user thread removes the thread's blob too.
			purgeConversation(state.storage, threadId, { keysFor: () => [], rows: [{ table: TOOL_IMAGES_TABLE, column: "conversation_id" }] });
			const afterPurge = state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${TOOL_IMAGES_TABLE}`).one().n;

			return { mainRef, helperBlobId, jobBlobId, threadBlobId, remaining, redactedMain, redactedJob, afterPurge };
		});

		// Main, helper, and job blobs are ALL gone after forget; only the user thread's blob remained!
		expect(seeded.remaining).toEqual([{ id: seeded.threadBlobId, conversation_id: threadId }]);
		expect(seeded.redactedMain.model[0].details).toBeUndefined();
		expect(seeded.redactedJob.model[0].details).toBeUndefined();
		// After purging the user thread, 0 blobs remain.
		expect(seeded.afterPurge).toBe(0);
	});
});
