import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import type { RemoteExecutionEnv } from "./runner/remote-env.ts";
import { localTime } from "./jobs/schedule.ts";

/**
 * Quick capture: a thought the user jots down from the app goes into the main chat as a note (no model call, so it is
 * instant and free) and is appended to `workspace/inbox.md` in the cloud workspace when Main works there, else on one of the user's machines (the primary when it is awake),
 * which the workspace sync then carries to every machine. While they all sleep, captures wait in a queue and are written
 * when one connects.
 */

const context = BACKGROUND_CONTEXT;

/** The entry kind of a capture in the main chat; memory reads it as the user's own note (src/memory/log.ts). */
export const CAPTURE_KIND = "pt.capture";
export type CaptureData = { readonly captureId: string; readonly text: string; readonly at: number };

/** The inbox file, relative to the workspace folder. */
export const INBOX_FILE = "inbox.md";
export const MAX_CAPTURE_CHARS = 8_000;
const QUEUE_KEY = "capture-queue";
/** Ids of captures already written, so a retried request does not write one twice. */
const WRITTEN_KEY = "capture-written";
/** Captures kept waiting for a machine at most; past this the oldest are dropped from the queue (they stay in the chat). */
const MAX_QUEUED = 500;

export type CaptureDeps = {
	readonly kv: SyncKvStorage;
	readonly root: () => Conversation;
	readonly timeZone: string;
	/** The cloud workspace when Main works there; else a machine of the user's that is awake, with the folder it syncs (the inbox goes there); never the cloud machine. */
	readonly machine: () => { env: Pick<RemoteExecutionEnv, "appendFile">; home: string; workspace: string } | undefined;
	readonly now?: () => number;
};

/** One inbox line: "- 2026-10-10 09:12 text", with later lines of the text indented under it. */
export function inboxLine(text: string, at: number, timeZone: string): string {
	const [first, ...rest] = text.trim().split(/\r?\n/);
	return `- ${localTime(at, timeZone)} ${first}${rest.map((line) => `\n  ${line}`).join("")}\n`;
}

export class Captures {
	private flushing: Promise<number> | undefined;

	constructor(private readonly deps: CaptureDeps) {}

	queued(): CaptureData[] {
		return this.deps.kv.get<CaptureData[]>(QUEUE_KEY) ?? [];
	}

	async capture(text: string, requestId?: string): Promise<{ id: string; written: boolean }> {
		const trimmed = text.trim();
		if (trimmed === "") throw new Error("nothing to capture");
		if (trimmed.length > MAX_CAPTURE_CHARS) throw new Error(`a capture is at most ${MAX_CAPTURE_CHARS} characters`);
		const id = requestId ?? crypto.randomUUID();
		const data: CaptureData = { captureId: id, text: trimmed, at: this.deps.now?.() ?? Date.now() };
		await this.deps.root().submit({ type: "write", entry: { kind: CAPTURE_KIND, data }, requestId: `capture:${id}` }, context);
		// A retried request finds its first submission; queue it once.
		const queue = this.queued();
		const written = this.deps.kv.get<string[]>(WRITTEN_KEY) ?? [];
		if (!queue.some((c) => c.captureId === id) && !written.includes(id)) this.deps.kv.put(QUEUE_KEY, [...queue, data].slice(-MAX_QUEUED));
		await this.flush();
		return { id, written: !this.queued().some((c) => c.captureId === id) };
	}

	/**
	 * Append queued captures to the machine's inbox, oldest first; one that fails stays queued with all after it. Flushes run
	 * one after another, each a full pass: one that joined a pass about to end would miss what was just queued.
	 */
	flush(): Promise<number> {
		const pass = (this.flushing ?? Promise.resolve(0)).catch(() => 0).then(() => this.write());
		this.flushing = pass;
		void pass.finally(() => {
			if (this.flushing === pass) this.flushing = undefined;
		});
		return pass;
	}

	private async write(): Promise<number> {
		let written = 0;
		for (;;) {
			const next = this.queued()[0];
			const machine = this.deps.machine();
			if (next === undefined || machine === undefined) return written;
			const path = `${machine.workspace}/${INBOX_FILE}`;
			const result = await machine.env.appendFile(path, inboxLine(next.text, next.at, this.deps.timeZone), context).catch((error: unknown) => ({ ok: false as const, error }));
			if (!result.ok) {
				const why = result.error instanceof Error ? result.error.message : String((result.error as { message?: string })?.message ?? result.error);
				console.warn(`capture: could not write ${path}: ${why}`);
				return written;
			}
			this.deps.kv.put(QUEUE_KEY, this.queued().filter((c) => c.captureId !== next.captureId));
			this.deps.kv.put(WRITTEN_KEY, [...(this.deps.kv.get<string[]>(WRITTEN_KEY) ?? []), next.captureId].slice(-200));
			written++;
		}
	}
}
