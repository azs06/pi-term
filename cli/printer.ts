/**
 * pt's live printer, kept apart from pt.ts (which signs in and connects as it loads) so tests can drive it.
 */
// @ts-expect-error plain JS module shared with the browser
import { reduce, toolSummary } from "../public/app/state.js";

/** Where the printer writes, and how it colours: the terminal's, or plain text in tests. */
export type PrinterOutput = { readonly write: (text: string) => void; readonly dim: (text: string) => string; readonly amber: (text: string) => string; readonly red: (text: string) => string };

/**
 * Prints live activity append-only. It applies each event to the shared reducer and prints only what is new since the
 * last event (the unprinted tail of an answer, a tool's new output), so streamed deltas, whole messages committed at
 * once, and replaced tool output all print correctly. Nothing is redrawn; scrollback stays a faithful log.
 */
export class LivePrinter {
	private midLine = false;
	/** Characters of the live answer already printed, per content block. */
	private printedText = new Map<number, number>();
	private printedOutput = new Map<string, number>();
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
		this.printedOutput.clear();
	}

	/** The same chat's snapshot again (a resync): print what streamed in the gap, and forget an answer that ended in it. */
	resynced(state: any): void {
		if (state.live) this.flushText(state.live);
		else this.printedText.clear();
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
		switch (event.type) {
			case "message_update":
				this.flushText(next.live);
				break;
			case "message_end": {
				const message = event.entry?.model?.[0];
				if (event.entry?.kind === "pi.assistant") {
					this.flushText(message);
					this.printedText.clear();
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
