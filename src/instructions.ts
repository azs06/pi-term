import { type ConversationId, defineExtension, section } from "@earendil-works/pi-durable";
import { type InstructionsFrame, INSTRUCTIONS_FILE, MAX_INSTRUCTIONS_CHARS, WORKSPACE_FOLDER } from "./runner/protocol.ts";

/**
 * The user's standing instructions: a Markdown file in the workspace folder (so every machine has it, and git keeps its
 * history) that goes into every request. Runners report it; the AgentDO keeps the newest copy, so it applies while every
 * machine is asleep too. The agent edits it with its own file tools when the user asks it to remember something.
 */

export type Instructions = { readonly text: string; readonly mtime: number; readonly runnerId: string };

const KEY = "instructions";

/**
 * Returns whether it changed what the agent sees. A time in the future (a machine's clock running ahead) counts as
 * `now`, the time it arrived: otherwise that copy would win over every later edit until the clock caught up.
 */
export function storeInstructions(kv: SyncKvStorage, runnerId: string, frame: InstructionsFrame, now = Date.now()): boolean {
	if (typeof frame.text !== "string" || typeof frame.mtime !== "number" || !Number.isFinite(frame.mtime)) return false;
	// The runner cuts the file at MAX_INSTRUCTIONS_CHARS and adds a short note saying so.
	const text = frame.text.slice(0, MAX_INSTRUCTIONS_CHARS + 200);
	const mtime = Math.min(frame.mtime, now);
	const kept = kv.get<Instructions>(KEY);
	if (kept !== undefined && mtime < Math.min(kept.mtime, now)) return false;
	kv.put(KEY, { text, mtime, runnerId } satisfies Instructions);
	return kept?.text !== text;
}

/** `workspace`: the synced folder as the agent should name it (`~/workspace` unless the Mac syncs another). */
export function instructionsText(instructions: Instructions | undefined, workspace = `~/${WORKSPACE_FOLDER}`, writable = true): string {
	const PATH = `${workspace}/${INSTRUCTIONS_FILE}`;
	const text = instructions?.text.trim() ?? "";
	const editing = !writable ? "You can't change them from this chat: when the user asks you to remember something for every chat, tell them to ask in a chat that works on one of their machines." : `When the user asks you to remember a preference or a rule for the future, add it to ${PATH} (create it if needed) with your file tools, keep it short and organized, and tell them you did. Change it only when the user asks.`;
	if (text === "" && !writable) return `Standing instructions: the user has none for now. ${editing}`;
	if (text === "") return `Standing instructions: the user keeps standing instructions for you in ${PATH}; it is empty or missing for now. ${editing}`;
	const safe = text.replaceAll("</user_instructions>", "</user_instructions_>");
	return [
		`Standing instructions from the user${writable ? `, from ${PATH} (synced to every machine)` : ""}. Follow them unless the user says otherwise in the chat. ${editing}`,
		`<user_instructions>\n${safe}\n</user_instructions>`,
	].join("\n");
}

/**
 * `shares`: whether a conversation gets them. A dedicated agent whose "Share my USER.md" switch is off, and the helpers
 * and readers working for it, don't (docs/threads.md §18.10): their prompt has no such section at all. `writable`: its
 * file tools reach the file; in the cloud workspace they don't.
 */
export function instructionsExtension(kv: SyncKvStorage, workspace: () => string = () => `~/${WORKSPACE_FOLDER}`, shares: (conversationId: ConversationId) => boolean = () => true, writable: (conversationId: ConversationId) => boolean | Promise<boolean> = () => true) {
	return defineExtension({
		name: "standing-instructions",
		sections: [section("standing-instructions", async ({ conversationId }) => (shares(conversationId) ? instructionsText(kv.get<Instructions>(KEY), workspace(), await writable(conversationId)) : undefined))],
	});
}
