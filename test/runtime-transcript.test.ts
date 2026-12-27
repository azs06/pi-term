import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { committedRound } from "../src/runtime/receipts.ts";
import { AssistantEntry, ToolResultEntry, ToolTask, type TaskId, ROOT_CONVERSATION_ID as main, type EntryId, type EntryRecord, type Storage } from "@earendil-works/pi-durable";
import { deriveContext } from "../node_modules/@earendil-works/pi-durable/dist/harness/context.js";
import { serializeConversation } from "../node_modules/@earendil-works/pi-durable/dist/harness/compaction.js";
import { expect, it } from "vitest";
import { rewriteRequest } from "../src/memory/extension.ts";
import { resolveMessage, sourceOf } from "../src/runtime/references.ts";
import { mainTranscript, summarySource } from "../src/runtime/transcript.ts";
import { SUMMARY_CHARS } from "../src/runtime/protocol.ts";

const id = (n: number) => n as EntryId;
const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const image = { type: "image" as const, mimeType: "image/png", data: "secret".repeat(50_000) };
const result = (call: string): Message => ({
	role: "toolResult", timestamp: 3, toolName: "read", isError: false, toolCallId: call,
	content: [{ type: "text", text: call.repeat(200_000) }, image], details: { raw: image.data },
});

function fixture() {
	const rows = new Map<EntryId, EntryRecord>();
	const add = (n: number, model: Message[], more?: Partial<EntryRecord>) =>
		rows.set(id(n), { id: id(n), conversationId: main, kind: "example", model, ...more });
	add(1, [user("before head")]);
	add(2, [user("omitted")]);
	add(3, [user("replaced")]);
	add(4, [], { head: id(2) });
	add(5, [{ role: "system", content: "prompt", timestamp: 2 }], { kind: "pi.system" });
	add(6, [fauxAssistantMessage([fauxText("step" + "a".repeat(90_000)), fauxToolCall("read", { arg: image.data }, { id: "a" }),
		fauxToolCall("read", {}, { id: "b" }), fauxToolCall("read", {}, { id: "missing" })], { stopReason: "toolUse" })]);
	add(7, [result("b")], { data: image.data });
	add(8, [result("a")]);
	add(9, [], { edits: [{ target: id(2), action: "omit" }, { target: id(3), action: "replace",
		messages: [{ role: "user", timestamp: 1, content: [image] }] }] });
	add(10, [user("after cutoff")]);
	const loads: EntryId[] = [];
	const limits: number[] = [];
	const storage = {
		findLatestHeadMarker: async () => rows.get(id(4)),
		scanEntries: async (query: { minEntryId?: number; maxEntryId?: number; conversationId: number }, limit: number, cursor = 0) => {
			expect(query.conversationId).toBe(main);
			limits.push(limit);
			const range = [...rows.values()].reverse().filter((row) => row.id >= (query.minEntryId ?? 0) && row.id <= (query.maxEntryId ?? Infinity));
			return { items: range.slice(cursor, cursor + limit), next: cursor + limit < range.length ? cursor + limit : undefined };
		},
		entry: async (conversation: number, key: EntryId) => {
			expect(conversation).toBe(main);
			loads.push(key);
			return { entry: rows.get(key) };
		},
	} as unknown as Storage;
	return { storage, loads, limits, rows };
}

it("keeps only references in Main's active range and resolves exactly the visible, edited messages in call order", async () => {
	const { storage, loads, limits } = fixture();
	const view = await mainTranscript(storage, context, id(9));
	expect(new Set(limits)).toEqual(new Set([1]));
	expect(loads).toEqual([]);
	expect(JSON.stringify(view)).not.toContain("secret");
	const expected = await deriveContext(storage, main, { head: await storage.findLatestHeadMarker(main, id(9), context), tail: id(9) }, context);
	expect(view.messages.map(estimateMessageTokens)).toEqual(expected.messages.map(estimateMessageTokens));
	const first = view.messages.findIndex((m) => sourceOf(m)?.entry === id(3));
	const actual = rewriteRequest(view.messages, first, ["memory"]);
	expect(loads).toEqual([]);
	expect(await Promise.all(actual.map(resolveMessage))).toEqual(rewriteRequest(expected.messages, first, ["memory"]));
	expect(loads).toEqual([9, 6, 8, 7]);
});

it("rebuilds after restart and fails closed on missing or revoked rows", async () => {
	const { storage, rows } = fixture();
	const find = async () => (await mainTranscript(storage, context, id(9))).messages.find((m) => sourceOf(m)?.entry === id(8))!;
	const before = await find();
	const after = await find();
	expect(after).not.toBe(before);
	expect(await resolveMessage(after)).toEqual(result("a"));
	rows.delete(id(8));
	await expect(resolveMessage(before)).rejects.toThrow("unavailable");
	await expect(mainTranscript(storage, context, id(12))).rejects.toThrow("cutoff");
});

it("streams the same compaction source, preserving truncation, instructions and missing results", async () => {
	const { storage, loads } = fixture();
	const view = await mainTranscript(storage, context, id(9), true);
	const template = "<conversation>\n\n</conversation>\n\nKeep the dates";
	const source = summarySource(template, view.messages);
	expect(loads).toEqual([]);
	const chunks = [];
	for await (const chunk of source.chunks()) {
		expect(chunk.length).toBeLessThanOrEqual(SUMMARY_CHARS);
		chunks.push(chunk);
	}
	expect(loads).toEqual([6, 8, 7]); // An image-only user message is absent from the summarizer.
	const expected = await deriveContext(storage, main, { head: await storage.findLatestHeadMarker(main, id(9), context), tail: id(9) }, context);
	const text = template.replace("\n\n", () => "\n" + serializeConversation(expected.messages) + "\n");
	expect(chunks.join("")).toBe(text);
	expect(source.chars).toBe(text.length);
});


it("does not read referenced content after cancellation", async () => {
	const { storage, loads } = fixture();
	const controller = new AbortController();
	const view = await mainTranscript(storage, withAbortSignal(controller.signal, context), id(9));
	controller.abort();
	const imageMessage = view.messages.find((m) => sourceOf(m)?.entry === id(3))!;
	await expect(resolveMessage(imageMessage)).rejects.toThrow();
	expect(loads).toEqual([]);
});

it("requires the original tool tasks and their terminal entry links, even after rebuilding the transcript", async () => {
	const { storage, rows, loads } = fixture();
	const assistant = fauxAssistantMessage([fauxToolCall("read", { arg: image.data }, { id: "a" }),
		fauxToolCall("read", {}, { id: "b" })], { stopReason: "toolUse" });
	for (const n of [6, 7, 8]) {
		rows.set(id(n), { ...rows.get(id(n))!, byTaskId: (10 + n) as TaskId,
			kind: n === 6 ? AssistantEntry.kind : ToolResultEntry.kind,
			model: [n === 6 ? assistant : result(n === 7 ? "b" : "a")] });
	}
	const round = { first: 6, turn: 1, cutoff: 9, head: 4 }; // Continue without new input starts at the assistant.
	async function read(change?: object) {
		const view = await mainTranscript(storage, context, id(9));
		const tasks = { task: async (task: number) => ({
			id: task, owner: 16, conversationId: main, kind: ToolTask.definition.name,
			input: { kind: "model", assistant: 6, callId: task === 17 ? "b" : "a" },
			state: { status: "terminal", outcome: { status: "completed", result: { kind: "model", entryId: task - 10 } } },
			...(task === 17 ? change : {}),
		}) } as unknown as Storage;
		return committedRound(tasks, context, round, view.messages);
	}
	const step = await read();
	expect(step.receipt?.results).toEqual([{ task: 18, entry: 8, error: false }, { task: 17, entry: 7, error: false }]);
	expect(loads).toEqual([6]);
	expect(JSON.stringify(step)).not.toContain("secret");
	for (const change of [
		{ owner: 15 }, { state: { status: "waiting" } }, { input: { kind: "nested" } },
		{ input: { kind: "model", assistant: 6, callId: "a" } },
		{ state: { status: "terminal", outcome: { status: "completed", result: { kind: "model", entryId: 8 } } } },
	]) await expect(read(change)).rejects.toThrow(/tool task/);
	rows.set(id(9), { ...rows.get(id(9))!, edits: [{ action: "replace", target: id(7), messages: [result("b")] }] });
	await expect(read()).rejects.toThrow("Uncommitted tool result");
});
