import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { localTime, zonedTime } from "../jobs/schedule.ts";

/**
 * One-off reminders: at a set time, the reminder's text goes into the main chat as a card (and so to the user's
 * devices by push). No model runs when it fires, so a reminder costs nothing and needs no confirmation.
 */

const context = BACKGROUND_CONTEXT;

/** The entry kind of a reminder in the main chat; memory reads it as pi-term's own words (src/memory/log.ts). */
export const REMINDER_KIND = "pt.reminder";

export type Reminder = { readonly id: string; readonly text: string; readonly at: number; readonly createdAt: number };
export type ReminderData = { readonly reminderId: string; readonly text: string; readonly at: number };

export const MAX_REMINDERS = 100;
export const MAX_REMINDER_CHARS = 500;
/** How far ahead a reminder may be set. */
const MAX_AHEAD_MS = 400 * 24 * 3600_000;

const KEY = "reminders";

export type ReminderDeps = {
	readonly kv: SyncKvStorage;
	readonly root: () => Conversation;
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

	async add(text: string, at: number): Promise<Reminder> {
		const trimmed = text.trim();
		if (trimmed === "") throw new Error("a reminder needs text");
		if (trimmed.length > MAX_REMINDER_CHARS) throw new Error(`a reminder is at most ${MAX_REMINDER_CHARS} characters`);
		if (!Number.isFinite(at)) throw new Error("not a time");
		const now = this.now();
		if (at < now - 60_000) throw new Error(`${localTime(at, this.deps.timeZone)} has passed (it is ${localTime(now, this.deps.timeZone)} now)`);
		if (at > now + MAX_AHEAD_MS) throw new Error("that is more than 400 days ahead");
		const list = this.list();
		if (list.length >= MAX_REMINDERS) throw new Error(`at most ${MAX_REMINDERS} reminders are pending`);
		const id = `r${[...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
		const reminder: Reminder = { id, text: trimmed, at: Math.max(at, now), createdAt: now };
		this.save([...list, reminder]);
		await this.deps.alarmBy(reminder.at);
		return reminder;
	}

	cancel(id: string): Reminder | undefined {
		const list = this.list();
		const found = list.find((r) => r.id === id);
		if (found !== undefined) this.save(list.filter((r) => r.id !== id));
		return found;
	}

	nextDue(): number | undefined {
		return this.list()[0]?.at;
	}

	/** Post every reminder that is due; the request id keeps a retry after a crash from posting one twice. */
	async fireDue(): Promise<void> {
		const now = this.now();
		for (const reminder of this.list().filter((r) => r.at <= now)) {
			const data: ReminderData = { reminderId: reminder.id, text: reminder.text, at: reminder.at };
			await this.deps.root().submit({ type: "write", entry: { kind: REMINDER_KIND, data }, requestId: `reminder:${reminder.id}` }, context);
			this.save(this.list().filter((r) => r.id !== reminder.id));
		}
	}
}
