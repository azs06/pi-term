import type { Message } from "@earendil-works/pi-ai";
import type { EntryId, TaskId } from "@earendil-works/pi-durable";

/** Identity is local to a task invocation. Neither JSON in a message nor a runtime request can mint a reference. */
export type Reference = {
	entry: EntryId;
	origin?: { task: TaskId; kind: string };
	index: number;
	load: () => Promise<Message>;
	summaryChars?: number;
};
const references = new WeakMap<Message, Reference>();

export function reference(message: Message, source: Reference) {
	references.set(message, source);
	return message;
}

export function sourceOf(message: Message) {
	return references.get(message);
}

export async function resolveMessage(message: Message) {
	return references.get(message)?.load() ?? message;
}

/** Apply the memory hook's prefix only when the uploader reaches this user message. */
export function withMemory(first: Message, view: readonly string[]): Message {
	if (first.role !== "user") throw new Error("Expected a user message");
	const source = sourceOf(first);
	if (source) {
		return reference({ ...first }, { ...source, load: async () => withMemory(await source.load(), view) });
	}
	const original = typeof first.content === "string" ? [{ type: "text" as const, text: first.content }] : first.content;
	return { ...first, content: [...view.map((text) => ({ type: "text" as const, text })), ...original] };
}
