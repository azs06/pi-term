import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID as MAIN, type EntryId, type EntryRecord, type Storage } from "@earendil-works/pi-durable";
// The pinned pi-durable 1.7 entry point doesn't export these pure algorithms. Keep edits, head selection,
// missing tool results and compaction formatting identical to the local path. Exercise against upgrades.
import { deriveContext } from "../../node_modules/@earendil-works/pi-durable/dist/harness/context.js";
import { serializeConversation } from "../../node_modules/@earendil-works/pi-durable/dist/harness/compaction.js";
import { reference, resolveMessage, sourceOf } from "./references.ts";
import { SUMMARY_CHARS } from "./protocol.ts";

/** The harness needs lengths for its token estimates, plus call IDs, usage and system sections for planning.
 * Produce the length stand-in on demand. No original content is captured by a getter. */
function textSize(length: number) {
	return { type: "text" as const, get text() { return " ".repeat(length); } };
}

function outline(message: Message): Message {
	if (message.role === "system") return message;
	if (message.role === "assistant") {
		let chars = 0;
		const content: typeof message.content = [];
		for (const part of message.content) {
			if (part.type === "toolCall") {
				// Preserve call identity and the estimator's JSON length without retaining large arguments.
				chars += JSON.stringify(part.arguments).length - 2;
				content.push({ type: "toolCall", id: part.id, name: part.name, arguments: {} });
			} else chars += part.type === "thinking" ? part.thinking.length : part.text.length;
		}
		if (chars) content.push(textSize(chars));
		const { role, timestamp, api, provider, model, usage, stopReason } = message;
		return { role, timestamp, api, provider, model, usage, stopReason, content };
	}
	const content = typeof message.content === "string" ? [textSize(message.content.length)] :
		message.content.map((block) => block.type === "image" ? { ...block, data: "" } : textSize(block.text.length));
	if (message.role === "toolResult") return { ...message, content, details: undefined, nestedCalls: undefined };
	return { ...message, content };
}

/** Keep only scalar coordinates. In particular this closure must never capture the row that supplied them. */
function reader(storage: Storage, context: Context, id: EntryId, edit: number | undefined, index: number) {
	return async () => {
		context.abortSignal?.throwIfAborted();
		const row = (await storage.entry(MAIN, id, context))?.entry;
		const message = (edit === undefined ? row?.model : row?.edits?.[edit]?.messages)?.[index];
		if (!message || row?.conversationId !== MAIN) throw new Error("Runtime transcript entry unavailable");
		return message;
	};
}

export async function mainTranscript(storage: Storage, context: Context, at?: EntryId, summary = false) {
	const tail = at ?? (await storage.scanEntries({ conversationId: MAIN, order: "descending" }, 1, undefined, context)).items[0]?.id;
	if (tail === undefined) return deriveContext(storage, MAIN, undefined, context);
	const head = await storage.findLatestHeadMarker(MAIN, tail, context);
	const project = (row: EntryRecord): EntryRecord => {
		const messages = (items: readonly Message[], edit?: number) => items.map((message, index) => {
			if (message.role === "system") return message;
			return reference(outline(message), {
				entry: edit === undefined ? row.id : row.edits![edit].target, index,
				origin: edit === undefined && row.byTaskId !== undefined ? { task: row.byTaskId, kind: row.kind } : undefined,
				load: reader(storage, context, row.id, edit, index),
				summaryChars: summary ? serializeConversation([message]).length : undefined,
			});
		});
		return {
			id: row.id, conversationId: row.conversationId, kind: row.kind, head: row.head,
			model: row.model && messages(row.model),
			edits: row.edits?.map((edit, i) => edit.action === "replace" ? { ...edit, messages: messages(edit.messages, i) } : edit),
		};
	};
	// deriveContext asks only for scanEntries. One immutable SQLite entry per page, including after restart.
	let seen = false;
	const scanEntries: Storage["scanEntries"] = async (query, _limit, cursor, ctx) => {
		ctx.abortSignal?.throwIfAborted();
		const page = await storage.scanEntries(query, 1, cursor, ctx);
		if (page.items[0]?.id === tail) seen = true;
		return { items: page.items.map(project), next: page.next };
	};
	const bounds = { tail, head: head && { ...project(head), head: head.head } };
	const view = await deriveContext({ scanEntries } as Storage, MAIN, bounds, context);
	if (!seen) throw new Error("Runtime transcript cutoff unavailable");
	return view;
}

/** pi-durable constructs its normal prompt around an empty source. Fill the gap with exactly its selected
 * messages, preserving its tool-text truncation and skipping images and thinking. Node joins the pieces. */
export function summarySource(template: string, selected: readonly Message[]) {
	const prefix = "<conversation>\n";
	if (!template.startsWith(prefix + "\n</conversation>")) throw new Error("Unexpected summary template");
	const spoken = selected.filter((m) => (sourceOf(m)?.summaryChars ?? serializeConversation([m]).length) > 0);
	const chars = template.length + Math.max(0, spoken.length - 1) * 2 +
		spoken.reduce((n, m) => n + (sourceOf(m)?.summaryChars ?? serializeConversation([m]).length), 0);
	async function* chunks() {
		let pending = prefix;
		for (const [index, message] of spoken.entries()) {
			if (index) pending += "\n\n";
			pending += serializeConversation([await resolveMessage(message)]);
			while (pending.length >= SUMMARY_CHARS) {
				yield pending.slice(0, SUMMARY_CHARS);
				pending = pending.slice(SUMMARY_CHARS);
			}
		}
		pending += template.slice(prefix.length);
		for (let i = 0; i < pending.length; i += SUMMARY_CHARS) yield pending.slice(i, i + SUMMARY_CHARS);
	}
	return { chars, chunks };
}
