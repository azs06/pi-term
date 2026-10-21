/**
 * pt's live printer and how it prints a transcript's items, kept apart from pt.ts (which signs in and connects as it
 * loads) so tests can drive them.
 */
// @ts-expect-error plain JS module shared with the browser
import { reduce, toolSummary, transcript } from "../public/app/state.js";

/** Where the printer writes, and how it colours: the terminal's, or plain text in tests. */
export type PrinterOutput = { readonly write: (text: string) => void; readonly bold: (text: string) => string; readonly dim: (text: string) => string; readonly amber: (text: string) => string; readonly red: (text: string) => string };

/** The entry a transcript item comes from (`12`, `"12:0"`), or none for the live answer's (`"live:0"`). */
const entryOf = (item: Item): number => (typeof item.id === "number" ? item.id : Number(String(item.id).split(":")[0]));

/** The newest entry's id, `since` if none is newer. */
const newest = (entries: readonly any[], since: number): number => entries.reduce((max: number, entry) => (Number.isInteger(entry?.id) && entry.id > max ? entry.id : max), since);

/**
 * Prints live activity append-only. It applies each event to the shared reducer and prints only what is new since the
 * last event (the unprinted tail of an answer, a tool's new output), so streamed deltas, whole messages committed at
 * once, and replaced tool output all print correctly. Nothing is redrawn; scrollback stays a faithful log.
 */
export class LivePrinter {
	private midLine = false;
	/** Characters of the live answer already printed, per content block. */
	private printedText = new Map<number, number>();
	/** That answer's `timestamp`, which its committed entry keeps: how a resync finds it once it has ended. */
	private printedStamp: number | undefined;
	private printedOutput = new Map<string, number>();
	/** The newest entry printed, or passed by the printer: entries after it came in a resync's gap. */
	private seen = 0;
	private readonly out: PrinterOutput;

	constructor(out: PrinterOutput) {
		this.out = out;
	}

	write(text: string): void {
		if (!text) return;
		this.out.write(text);
		this.midLine = !text.endsWith("\n");
	}

	line(text: string): void {
		if (this.midLine) this.out.write("\n");
		this.out.write(`${text}\n`);
		this.midLine = false;
	}

	/**
	 * A chat's snapshot was just printed whole (on connecting, or on switching to it), its live answer and running tools
	 * with it: what the printer counted belongs to the chat before, so it counts the new one's answer as printed instead.
	 * Without this, a switch made while the last chat streamed would cut the new chat's answer by as much as was printed
	 * of the last one's. A running tool's output isn't in the transcript, so it prints from the start as it grows.
	 */
	shown(state: any): void {
		this.midLine = false;
		this.printedText.clear();
		(state.live?.content ?? []).forEach((block: any, index: number) => {
			if (block?.type === "text" && typeof block.text === "string") this.printedText.set(index, block.text.length);
		});
		this.printedStamp = state.live?.timestamp;
		this.printedOutput.clear();
		this.seen = newest(state.entries ?? [], 0);
	}

	/**
	 * The same chat's snapshot again (a resync, or reopening the chat shown): print what came in the gap. The answer
	 * printed in part is found by its timestamp: still live, its new tail prints; ended in the gap, the rest of its
	 * committed entry prints. Then what else was committed in the gap prints whole (an answer begun and ended there, a
	 * message, a tool's call), as history prints it, and a live answer that began in the gap prints whole.
	 */
	resynced(state: any): void {
		const live = state.live;
		const entries: any[] = state.entries ?? [];
		let ended: any;
		if (this.printedText.size > 0) {
			if (live && (this.printedStamp === undefined || live.timestamp === undefined || live.timestamp === this.printedStamp)) {
				this.flushText(live);
				this.unseen(state, undefined);
				return;
			}
			ended = this.committed(entries);
			if (ended) this.flushText(ended.model[0]);
			this.printedText.clear();
		}
		this.unseen(state, ended?.id);
		this.printedStamp = live?.timestamp;
		if (live) this.flushText(live);
	}

	/** Print the transcript's items from entries after the newest seen, but the text of `partial` (printed as it ended). */
	private unseen(state: any, partial: number | undefined): void {
		const after = this.seen;
		this.seen = newest(state.entries ?? [], after);
		const items = (transcript(state) as Item[]).filter((item) => {
			const entry = entryOf(item);
			if (!(entry > after)) return false;
			return entry !== partial || !(item.kind === "assistant" || item.kind === "thinking" || item.kind === "divider");
		});
		const { bold, dim, amber, red } = this.out;
		for (const item of items) {
			const text = itemText(item, { bold, dim, amber, red });
			if (text !== undefined) this.line(text);
		}
	}

	/** The committed entry of the answer printed in part, among those not seen: the one with its timestamp, or (none known) the last answer. */
	private committed(entries: readonly any[]): any {
		for (let at = entries.length - 1; at >= 0; at--) {
			const entry = entries[at];
			if (!(entry?.id > this.seen)) break;
			const message = entry?.kind === "pi.assistant" ? entry.model?.[0] : undefined;
			if (message && (this.printedStamp === undefined || message.timestamp === this.printedStamp)) return entry;
		}
		return undefined;
	}

	private flushText(message: any): void {
		(message?.content ?? []).forEach((block: any, index: number) => {
			if (block?.type !== "text" || typeof block.text !== "string") return;
			const printed = this.printedText.get(index) ?? 0;
			if (printed === 0 && block.text) this.write(this.midLine ? "\n\n" : "\n");
			this.write(block.text.slice(printed));
			this.printedText.set(index, block.text.length);
		});
	}

	private flushOutput(callId: string, output: string): void {
		const printed = this.printedOutput.get(callId) ?? 0;
		const fresh = output.length >= printed ? output.slice(printed) : output; // replaced wholesale: print it again
		if (fresh) this.write(this.out.dim(fresh.replace(/^(?=.)/gm, "│   ")));
		this.printedOutput.set(callId, output.length);
	}

	/** Apply one event to `state` and print what it adds. Returns the new state. */
	event(state: any, event: any): any {
		const { dim, amber, red } = this.out;
		const next = reduce(state, { type: "events", events: [event] });
		if (Number.isInteger(event.entry?.id)) this.seen = newest([event.entry], this.seen);
		switch (event.type) {
			case "message_start":
				if (event.message?.role === "assistant") this.printedStamp = event.message.timestamp;
				break;
			case "message_update":
				this.flushText(next.live);
				break;
			case "message_end": {
				const message = event.entry?.model?.[0];
				if (event.entry?.kind === "pi.assistant") {
					this.flushText(message);
					this.printedText.clear();
					this.printedStamp = undefined;
					if (message?.stopReason === "error" && message.errorMessage) this.line(red(message.errorMessage));
				}
				break;
			}
			case "tool_execution_start":
				this.line(`${dim("│")} ${amber(event.toolName)} ${toolSummary(event.toolName, event.args)}`);
				break;
			case "tool_execution_update": {
				const tool = next.tools.get(event.toolCallId);
				if (tool) this.flushOutput(event.toolCallId, tool.output);
				break;
			}
			case "tool_execution_end": {
				const result = event.entry?.model?.[0];
				if (!this.printedOutput.has(event.toolCallId) && result) {
					const text = (result.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
					this.flushOutput(event.toolCallId, text.split("\n").slice(-8).join("\n"));
				}
				if (this.midLine) this.write("\n");
				if (result?.isError) this.line(red("│   (failed)"));
				this.printedOutput.delete(event.toolCallId);
				break;
			}
			case "run_end":
				this.line("");
				break;
			case "auto_retry_start":
				this.line(dim(`(retrying: ${event.errorMessage})`));
				break;
			case "submission":
				if (event.record?.status === "unanswered") this.line(red(event.record.detail ?? `not answered (${event.record.reason})`));
				break;
		}
		return next;
	}
}

/** A transcript item (state.js `transcript`), the fields `pt` prints. */
export type Item = { kind: string; id: string | number; text?: string; name?: string; args?: unknown; result?: string; isError?: boolean; reactions?: { emoji: string; user: boolean; agent: boolean }[] };

/** How an item is coloured: the terminal's styles, or plain text in tests. */
export type ItemStyle = { readonly bold: (text: string) => string; readonly dim: (text: string) => string; readonly amber: (text: string) => string; readonly red: (text: string) => string };

/** A transcript item as printed in the conversation `pt` shows, or nothing for a kind it doesn't print. */
export function itemText(item: Item, style: ItemStyle): string | undefined {
	const { bold, dim, amber, red } = style;
	const lines: string[] = [];
	if (item.kind === "user") lines.push(`\n${bold("you")}  ${item.text}`);
	// A message from Main or another agent (src/agents/messages.ts): theirs, not the user's.
	else if (item.kind === "agent-message") lines.push(`\n${bold(`from ${item.name ?? "an agent"}`)}  ${item.text}`);
	else if (item.kind === "assistant") lines.push(`\n${item.text}`);
	else if (item.kind === "thinking") lines.push(dim(`\n(thinking) ${(item.text ?? "").slice(0, 200)}${(item.text ?? "").length > 200 ? "…" : ""}`));
	else if (item.kind === "tool") {
		lines.push(`${dim("│")} ${amber(item.name ?? "tool")} ${toolSummary(item.name, item.args)}`);
		const result = (item.result ?? "").trimEnd();
		if (result) lines.push(dim(result.split("\n").slice(-6).map((line) => `│   ${line}`).join("\n")));
		if (item.isError) lines.push(red("│   (failed)"));
	} else if (item.kind === "divider") lines.push(dim(`\n── ${item.text} ──`));
	// pi-term's own line in an agent's chat: a stop, a skip, a pause (src/agents/caps.ts), how the user answered Main.
	else if (item.kind === "notice") lines.push(dim(`\n${item.text}`));
	else if (item.kind === "error") lines.push(red(`\n${item.text}`));
	if (item.reactions?.length) lines.push(dim(item.reactions.map((r) => `${r.emoji} ${[r.user && "you", r.agent && "agent"].filter(Boolean).join(", ")}`).join("  ")));
	return lines.length === 0 ? undefined : lines.join("\n");
}
