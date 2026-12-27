import type { Message } from "@earendil-works/pi-ai";
import { MAX_REQUEST, SUMMARY_CHARS } from "./protocol.ts";

/** References are positions in this message only. No URL, storage key or user-controlled lookup. */
export function* messageRecords(message: Message) {
	if (message.role !== "user" && message.role !== "toolResult") {
		yield message;
		return;
	}
	const plain = typeof message.content === "string";
	const blocks = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
	const sources: string[] = [];
	let inline = SUMMARY_CHARS;
	const content = blocks.map((block) => {
		const value = block.type === "image" ? block.data : block.text;
		if (block.type === "text" && value.length <= inline) {
			inline -= value.length;
			return block;
		}
		sources.push(value);
		return block.type === "image" ? { ...block, data: value.length } : { ...block, text: value.length };
	});
	if (!sources.length) {
		yield message;
		return;
	}
	yield { blocks: { ...message, content }, plain };
	for (const source of sources) {
		for (let i = 0; i < source.length; i += SUMMARY_CHARS) yield source.slice(i, i + SUMMARY_CHARS);
	}
}

/** Consume the next contiguous chunks before advancing to another message. Only Node joins large fields. */
export async function readBlocks(record: object, input: AsyncIterator<unknown>): Promise<Message> {
	const { blocks, plain } = record as { blocks: Message; plain: boolean };
	if ((blocks?.role !== "user" && blocks?.role !== "toolResult") || !Array.isArray(blocks.content) ||
		typeof plain !== "boolean" || (plain && (blocks.role !== "user" || blocks.content.length !== 1 || blocks.content[0]?.type !== "text"))) {
		throw new Error("Invalid message blocks");
	}
	for (const block of blocks.content) {
		if (block.type !== "image" && block.type !== "text") throw new Error("Invalid block");
		const value: unknown = block.type === "image" ? block.data : block.text;
		if (typeof value === "string") continue;
		if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_REQUEST) throw new Error("Invalid block length");
		const parts: string[] = [];
		for (let left = value; left > 0; left -= SUMMARY_CHARS) {
			const { value: part } = await input.next();
			if (typeof part !== "string" || part.length !== Math.min(left, SUMMARY_CHARS)) throw new Error("Invalid block data");
			parts.push(part);
		}
		if (block.type === "image") block.data = parts.join("");
		else block.text = parts.join("");
	}
	if (plain && blocks.role === "user" && blocks.content[0].type === "text") blocks.content = blocks.content[0].text;
	return blocks;
}
