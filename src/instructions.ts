import { type ConversationId, defineExtension, section } from "@earendil-works/pi-durable";
import { type InstructionsFrame, INSTRUCTIONS_FILE, instructionsHash, MAX_INSTRUCTIONS_CHARS, WORKSPACE_FOLDER } from "./runner/protocol.ts";

/**
 * The user's standing instructions: text that goes into every request. The server's copy is the one of record, so
 * they apply, and can be changed (Settings), with no machine at all. Each machine that may change them keeps the same
 * text in a Markdown file in its workspace folder, where the agent edits it with its own file tools when the user asks
 * it to remember something, and the user by hand:
 *
 * - a file edited from the server's version is taken, and sent on to the other machines;
 * - a file that is only behind gets the server's;
 * - a file edited while the server's copy changed too is left as it is, and kept here as that machine's version until
 *   the user says which stands (`pt rules push` on the machine, or Settings). Nothing is overwritten unasked.
 *
 * What a change replaces is kept (`replaced`, the last few), so none is lost for good.
 */

export type Instructions = {
	readonly text: string;
	readonly mtime: number;
	/** Who changed it last: a machine's id, or "app". */
	readonly runnerId: string;
	/** A machine's file was longer than the limit: this is its beginning, and is sent to no other machine. */
	readonly partial?: boolean;
};

/** A machine's version that differs from the server's, both changed. */
export type InstructionsConflict = { readonly machine: string; readonly text: string; readonly at: number };
/** A version another took the place of. */
export type InstructionsReplaced = { readonly text: string; readonly at: number; readonly by: string };

const KEY = "instructions";
const CONFLICT = "instructions-conflict:";
const REPLACED = "instructions-replaced";
const REPLACED_KEPT = 5;
/** The server's version a machine is known to have had (its own, when taken): an edit sent before it heard so is still one from that version. */
const SEEN = "instructions-seen:";
/** A machine's differing version the user dismissed: not listed again while its file stays that. */
const DISMISSED = "instructions-dismissed:";
/** How a runner marks a file it cut (runner/instructions.ts); one from before `cut` says so only this way. */
const CUT_NOTE = /\n\[cut: the file is longer than \d+ characters\]$/;
/** Whether the text is a longer file's beginning: such a copy is written to no machine. */
export const isPartial = (instructions: Instructions | undefined): boolean => instructions !== undefined && (instructions.partial === true || CUT_NOTE.test(instructions.text));
/** Who changed them in Settings. */
export const BY_APP = "app";

export const readInstructions = (kv: SyncKvStorage) => kv.get<Instructions>(KEY);
export const instructionsConflicts = (kv: SyncKvStorage): InstructionsConflict[] => [...kv.list<InstructionsConflict>({ prefix: CONFLICT })].map(([, conflict]) => conflict);
export const instructionsReplaced = (kv: SyncKvStorage) => kv.get<InstructionsReplaced[]>(REPLACED) ?? [];

function put(kv: SyncKvStorage, text: string, by: string, now: number, partial = false): void {
	const kept = kv.get<Instructions>(KEY);
	if (kept !== undefined && kept.text.trim() !== "" && kept.text !== text) {
		kv.put(REPLACED, [{ text: kept.text, at: now, by: kept.runnerId } satisfies InstructionsReplaced, ...instructionsReplaced(kv)].slice(0, REPLACED_KEPT));
	}
	kv.put(KEY, { text, mtime: now, runnerId: by, ...(partial && { partial }) } satisfies Instructions);
}

/** Sets them from the app, or from a machine told to win (`pt rules push`). Whoever had that same text has no conflict left. */
export function setInstructions(kv: SyncKvStorage, text: string, by: string, now = Date.now()): void {
	if (text.length > MAX_INSTRUCTIONS_CHARS) throw new Error(`Standing instructions can be ${MAX_INSTRUCTIONS_CHARS} characters at most; these are ${text.length}.`);
	put(kv, text, by, now);
	for (const conflict of instructionsConflicts(kv)) if (conflict.text === text || conflict.machine === by) kv.delete(CONFLICT + conflict.machine);
	if (by !== BY_APP) kv.put(SEEN + by, instructionsHash(text));
}

/** The user dismissed a machine's differing version: it isn't listed again unless that file changes. */
export function dropConflict(kv: SyncKvStorage, machine: string): void {
	const conflict = kv.get<InstructionsConflict>(CONFLICT + machine);
	if (conflict === undefined) return;
	kv.put(DISMISSED + machine, instructionsHash(conflict.text));
	kv.delete(CONFLICT + machine);
}

/**
 * What a machine's report of its file leads to: `changed`, the agent now sees other text (tell the other machines);
 * `send`, this machine is to be sent the server's copy, which it writes if its file is behind and in any case takes
 * as the version it now has.
 */
export type Received = { readonly changed: boolean; readonly send: boolean };

/**
 * Takes a machine's report. A time in the future (a machine's clock running ahead) counts as `now`, the time it
 * arrived: otherwise, from a runner that still decides by time, that copy would win over every later edit until the
 * clock caught up.
 */
export function storeInstructions(kv: SyncKvStorage, runnerId: string, frame: InstructionsFrame, now = Date.now()): Received {
	const nothing = { changed: false, send: false };
	if (typeof frame.text !== "string" || typeof frame.mtime !== "number" || !Number.isFinite(frame.mtime)) return nothing;
	// The runner cuts the file at MAX_INSTRUCTIONS_CHARS and adds a short note saying so.
	const text = frame.text.slice(0, MAX_INSTRUCTIONS_CHARS + 200);
	const kept = kv.get<Instructions>(KEY);
	if (frame.base === undefined) {
		const mtime = Math.min(frame.mtime, now);
		if (kept !== undefined && mtime < Math.min(kept.mtime, now)) return nothing;
		const changed = kept?.text !== text;
		// As before, the time is the file's: the next report of an older file loses to it.
		if (changed) put(kv, text, runnerId, now);
		kv.put(KEY, { text, mtime, runnerId, ...(CUT_NOTE.test(text) && { partial: true }) } satisfies Instructions);
		return { changed, send: false };
	}
	const server = kept?.text ?? "";
	const [theirs, ours, base] = [instructionsHash(text), instructionsHash(server), frame.base === "" ? instructionsHash("") : frame.base];
	if (frame.missing === true) return { changed: false, send: server !== "" };
	if (theirs === ours) {
		kv.delete(CONFLICT + runnerId);
		kv.put(SEEN + runnerId, ours);
		// Told so, if it doesn't know: its next edit is then one from this version.
		return { changed: false, send: base !== ours };
	}
	const take = (): Received => {
		put(kv, text, runnerId, now, frame.cut === true || CUT_NOTE.test(text));
		kv.delete(CONFLICT + runnerId);
		kv.delete(DISMISSED + runnerId);
		kv.put(SEEN + runnerId, theirs);
		return { changed: true, send: true };
	};
	// Edited from the server's version: the one it says, or the one it is known to have had (an edit made before it
	// heard that its last was taken names an older one).
	if (base === ours || kv.get<string>(SEEN + runnerId) === ours) return take();
	// Not edited since the version it had: only behind. Before the next: instructions cleared in Settings stay cleared.
	if (theirs === base) return { changed: false, send: true };
	// The server has none: the machine's is taken.
	if (server.trim() === "") return take();
	if (kv.get<string>(DISMISSED + runnerId) === theirs) return nothing;
	kv.delete(DISMISSED + runnerId);
	kv.put(CONFLICT + runnerId, { machine: runnerId, text, at: now } satisfies InstructionsConflict);
	return nothing;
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
