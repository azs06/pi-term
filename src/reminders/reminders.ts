import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { localTime, zonedTime } from "../jobs/schedule.ts";

/**
 * One-off reminders: at a set time, the reminder's text goes into the chat that set it as a card (and so to the user's
 * devices by push). No model runs when it fires, so a reminder costs nothing and needs no confirmation. One set in a
 * thread keeps its id as `deliverTo` (src/conversations/deliver.ts); one without is the main chat's, as every reminder
 * from before threads had them is.
 */

const context = BACKGROUND_CONTEXT;

/** The entry kind of a reminder in a chat; the main chat's memory reads it as pi-term's own words (src/memory/log.ts). */
export const REMINDER_KIND = "pt.reminder";

/** `attempts`/`retryAt`: deliveries that failed so far, and when it is tried next (its `at` stays what the user set). */
export type Reminder = { readonly id: string; readonly text: string; readonly at: number; readonly createdAt: number; readonly deliverTo?: number; readonly attempts?: number; readonly retryAt?: number };
export type ReminderData = { readonly reminderId: string; readonly text: string; readonly at: number };

export const MAX_REMINDERS = 100;
export const MAX_REMINDER_CHARS = 500;
const MAX_AHEAD_MS = 400 * 24 * 3600_000;

export const REMINDERS_KEY = "reminders";
const KEY = REMINDERS_KEY;

/**
 * A reminder whose delivery failed is tried again `firstMs` later, then twice as long each time up to `mostMs`, for as
 * long as it takes: never dropped (its request id makes a retry free, and MAX_REMINDERS bounds what waits). Not at
 * once: its time would stay past, so the alarm would fire again straight away, again and again.
 */
export const reminderRetry = { firstMs: 60_000, mostMs: 3_600_000 };

const dueAt = (reminder: Reminder) => reminder.retryAt ?? reminder.at;

export type ReminderDeps = {
	readonly kv: SyncKvStorage;
	readonly root: () => Conversation;
	/** A thread to deliver into, or undefined for one deleted since (its reminder is dropped). */
	readonly target?: (deliverTo: number) => Promise<Conversation | undefined>;
	/** A reminder's card was written into a thread: tell the user (the main chat's push comes from its own watcher). */
	readonly delivered?: (reminder: Reminder) => Promise<void>;
	readonly timeZone: string;
	readonly alarmBy: (at: number) => Promise<void>;
	readonly now?: () => number;
};

/** "2026-10-10 17:30" (or with a "T") as wall-clock time in the zone. */
export function parseLocal(text: string, timeZone: string): number | undefined {
	const match = text.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/);
	if (match === null) return undefined;
	const [year, month, day, hour, minute] = match.slice(1).map(Number);
	if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return undefined;
	const at = zonedTime(year, month, day, hour, minute, timeZone);
	// Rejects days a month lacks (Feb 30 would roll over).
	return localTime(at, timeZone).startsWith(`${match[1]}-${match[2]}-${match[3]}`) ? at : undefined;
}

export class Reminders {
	constructor(private readonly deps: ReminderDeps) {}

	get timeZone(): string {
		return this.deps.timeZone;
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	list(): Reminder[] {
		return [...(this.deps.kv.get<Reminder[]>(KEY) ?? [])].sort((a, b) => a.at - b.at);
	}

	private save(list: readonly Reminder[]): void {
		this.deps.kv.put(KEY, list);
	}

	describe(reminder: Reminder): string {
		return `${reminder.id}: ${localTime(reminder.at, this.deps.timeZone)} "${reminder.text}"`;
	}

	/** A reminder's words and time as they are kept, or an error to say. */
	private checked(text: string, at: number): { text: string; at: number } {
		const trimmed = text.trim();
		if (trimmed === "") throw new Error("a reminder needs text");
		if (trimmed.length > MAX_REMINDER_CHARS) throw new Error(`a reminder is at most ${MAX_REMINDER_CHARS} characters and this is ${trimmed.length}, so it was not set: cut at least ${trimmed.length - MAX_REMINDER_CHARS}`);
		if (!Number.isFinite(at)) throw new Error("not a time");
		const now = this.now();
		if (at < now - 60_000) throw new Error(`${localTime(at, this.deps.timeZone)} has passed (it is ${localTime(now, this.deps.timeZone)} now)`);
		if (at > now + MAX_AHEAD_MS) throw new Error("that is more than 400 days ahead");
		return { text: trimmed, at: Math.max(at, now) };
	}

	/** `deliverTo`: the thread setting it; none for the main chat. */
	async add(text: string, at: number, deliverTo?: number): Promise<Reminder> {
		const checked = this.checked(text, at);
		const list = this.list();
		if (list.length >= MAX_REMINDERS) throw new Error(`at most ${MAX_REMINDERS} reminders are pending`);
		const id = `r${[...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
		const reminder: Reminder = { id, ...checked, createdAt: this.now(), ...(deliverTo === undefined ? {} : { deliverTo }) };
		this.save([...list, reminder]);
		await this.deps.alarmBy(reminder.at);
		return reminder;
	}

	/** The user's new words and time for one still pending; it stays in its chat. */
	async edit(id: string, text: string, at: number): Promise<Reminder | undefined> {
		const checked = this.checked(text, at);
		const list = this.list();
		const found = list.find((r) => r.id === id);
		if (found === undefined) return undefined;
		const edited: Reminder = { ...found, ...checked, attempts: undefined, retryAt: undefined };
		this.save(list.map((r) => (r.id === id ? edited : r)));
		await this.deps.alarmBy(edited.at);
		return edited;
	}

	cancel(id: string): Reminder | undefined {
		const list = this.list();
		const found = list.find((r) => r.id === id);
		if (found !== undefined) this.save(list.filter((r) => r.id !== id));
		return found;
	}

	cancelFor(deliverTo: number): Reminder[] {
		const list = this.list();
		const gone = list.filter((r) => r.deliverTo === deliverTo);
		if (gone.length > 0) this.save(list.filter((r) => r.deliverTo !== deliverTo));
		return gone;
	}

	nextDue(): number | undefined {
		const times = this.list().map(dueAt);
		return times.length === 0 ? undefined : Math.min(...times);
	}

	/**
	 * Post every reminder that is due, into the chat that set it; the request id keeps a retry (after a crash, or a
	 * failed delivery) from posting one twice. One whose thread was deleted since is dropped. One that fails waits for
	 * its retry (reminderRetry), however many it takes, and the rest are still posted.
	 */
	async fireDue(): Promise<void> {
		const now = this.now();
		for (const reminder of this.list().filter((r) => dueAt(r) <= now)) {
			try {
				const data: ReminderData = { reminderId: reminder.id, text: reminder.text, at: reminder.at };
				const into = reminder.deliverTo === undefined ? this.deps.root() : await this.deps.target?.(reminder.deliverTo);
				if (into === undefined) console.warn(`reminder ${reminder.id} dropped: chat ${reminder.deliverTo} is gone`);
				else await into.submit({ type: "write", entry: { kind: REMINDER_KIND, data }, requestId: `reminder:${reminder.id}` }, context);
				// The push is started before the reminder is let go (a restart in between pushes it again, under the same tag),
				// and not waited for: a stalled endpoint must not hold up the alarm's other work.
				if (into !== undefined && reminder.deliverTo !== undefined) void this.deps.delivered?.(reminder).catch((error: unknown) => console.error(`reminder push: ${String(error)}`));
				this.save(this.list().filter((r) => r.id !== reminder.id));
			} catch (error) {
				this.failed(reminder.id, error);
			}
		}
	}

	/** A delivery failed: tried again later (read again: it may have been cancelled meanwhile). */
	private failed(id: string, error: unknown): void {
		const list = this.list();
		const reminder = list.find((r) => r.id === id);
		if (reminder === undefined) return;
		const attempts = (reminder.attempts ?? 0) + 1;
		const wait = Math.min(reminderRetry.firstMs * 2 ** Math.min(attempts - 1, 30), reminderRetry.mostMs);
		console.error(`reminder ${id} not delivered (try ${attempts}), again in ${Math.round(wait / 1000)} s: ${String(error)}`);
		this.save(list.map((r) => (r.id === id ? { ...r, attempts, retryAt: this.now() + wait } : r)));
	}
}
