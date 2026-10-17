import { localDay } from "../jobs/schedule.ts";

/**
 * What every model call cost, one row each, in the AgentDO's SQLite beside pi-durable's tables. pi-durable keeps only a
 * running total per model for each conversation (UsageDoc), with no dates, so this is what a chart over time reads.
 * Rows are never edited; a call recorded twice (a replayed hook, or the backfill meeting a live row) is kept once.
 */

/** Who made the call: the user's chat, a scheduled job or a helper (a side conversation), or memory's compactor. */
export type UsageSource = "chat" | "side" | "memory";

export type UsageCall = {
	/** When the request was made (the message's own timestamp), ms since the epoch; a call is counted on the day it started. */
	readonly at: number;
	readonly source: UsageSource;
	/** `provider/modelId`, the key pi-durable uses for the same figures. */
	readonly model: string;
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	/** Dollars. */
	readonly cost: number;
	/** The provider's id for this response, when it gave one: it tells two identical calls apart, and a live row from its transcript copy. */
	readonly id?: string;
};

/** The fields of a pi-ai assistant message that a call is read from. */
export type Answered = {
	readonly provider?: string;
	readonly model?: string;
	readonly responseId?: string;
	readonly timestamp?: number;
	readonly usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
};

/** A call from an assistant message; undefined for one that cost nothing (an aborted request has no usage). */
export function callFrom(message: Answered, source: UsageSource, fallbackAt: number): UsageCall | undefined {
	const usage = message.usage;
	if (usage === undefined || message.provider === undefined || message.model === undefined) return undefined;
	const call: UsageCall = {
		at: message.timestamp ?? fallbackAt,
		source,
		model: `${message.provider}/${message.model}`,
		input: usage.input ?? 0,
		output: usage.output ?? 0,
		cacheRead: usage.cacheRead ?? 0,
		cacheWrite: usage.cacheWrite ?? 0,
		cost: usage.cost?.total ?? 0,
		...(message.responseId !== undefined && message.responseId !== "" ? { id: message.responseId } : {}),
	};
	return call.cost === 0 && call.input + call.output + call.cacheRead + call.cacheWrite === 0 ? undefined : call;
}

export type UsageTotals = {
	readonly calls: number;
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly cost: number;
};

export type UsageReport = {
	readonly timeZone: string;
	/** The days shown, oldest first, as YYYY-MM-DD in `timeZone`. */
	readonly days: readonly string[];
	/** Per model over the days, dearest first. */
	readonly models: readonly (UsageTotals & { readonly model: string })[];
	/** Per day, with what each model cost and used that day (tokens of every kind). */
	readonly daily: readonly (UsageTotals & { readonly day: string; readonly byModel: Readonly<Record<string, { readonly cost: number; readonly tokens: number }>> })[];
	readonly sources: readonly (UsageTotals & { readonly source: UsageSource })[];
	readonly total: UsageTotals;
	/** When the first call in the ledger was made: nothing before it is counted. */
	readonly since: number | null;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS usage_calls (
	key TEXT PRIMARY KEY, at INTEGER NOT NULL, source TEXT NOT NULL, model TEXT NOT NULL,
	input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_calls_at ON usage_calls (at);
`;

const DAY_MS = 86_400_000;
const zero = (): { calls: number; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number } => ({ calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });

function add(into: ReturnType<typeof zero>, row: Row): void {
	into.calls += 1;
	into.input += row.input;
	into.output += row.output;
	into.cacheRead += row.cache_read;
	into.cacheWrite += row.cache_write;
	into.cost += row.cost;
}

type Row = { at: number; source: UsageSource; model: string; input: number; output: number; cache_read: number; cache_write: number; cost: number };

export class UsageLedger {
	constructor(private readonly storage: DurableObjectStorage) {
		storage.sql.exec(SCHEMA);
	}

	/** Keep one call. False when it was already there. Which conversation made it doesn't matter, only the call itself. */
	record(call: UsageCall): boolean {
		// The provider's response id when there is one; otherwise the figures, which only collide for identical calls in one millisecond.
		const key = call.id !== undefined ? `id:${call.model}:${call.id}` : `${call.at}:${call.model}:${call.input}:${call.output}:${call.cacheRead}:${call.cacheWrite}`;
		const result = this.storage.sql.exec(
			"INSERT OR IGNORE INTO usage_calls (key, at, source, model, input, output, cache_read, cache_write, cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			key,
			Math.round(call.at),
			call.source,
			call.model,
			call.input,
			call.output,
			call.cacheRead,
			call.cacheWrite,
			call.cost,
		);
		return result.rowsWritten > 0;
	}

	count(): number {
		return this.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM usage_calls").one().n;
	}

	/** The last `days` calendar days in `timeZone` up to and including today. */
	report(days: number, timeZone: string, now: number): UsageReport {
		const span = Math.min(Math.max(Math.floor(days), 1), 366);
		const labels: string[] = [];
		for (let back = span - 1; back >= 0; back--) {
			const day = localDay(now - back * DAY_MS, timeZone);
			if (labels[labels.length - 1] !== day) labels.push(day);
		}
		const shown = new Set(labels);
		// A day is at most 25 hours long, so one more day than the span reaches back to the first one's start.
		const rows = this.storage.sql.exec<Row>("SELECT at, source, model, input, output, cache_read, cache_write, cost FROM usage_calls WHERE at >= ? ORDER BY at", now - (span + 1) * DAY_MS).toArray();
		const byModel = new Map<string, ReturnType<typeof zero>>();
		const bySource = new Map<UsageSource, ReturnType<typeof zero>>();
		const byDay = new Map<string, { totals: ReturnType<typeof zero>; models: Record<string, { cost: number; tokens: number }> }>(labels.map((day) => [day, { totals: zero(), models: {} }]));
		const total = zero();
		for (const row of rows) {
			const day = localDay(row.at, timeZone);
			if (!shown.has(day)) continue;
			add(total, row);
			add(byModel.get(row.model) ?? byModel.set(row.model, zero()).get(row.model)!, row);
			add(bySource.get(row.source) ?? bySource.set(row.source, zero()).get(row.source)!, row);
			const bucket = byDay.get(day)!;
			add(bucket.totals, row);
			const that = (bucket.models[row.model] ??= { cost: 0, tokens: 0 });
			that.cost += row.cost;
			that.tokens += row.input + row.output + row.cache_read + row.cache_write;
		}
		const first = this.storage.sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM usage_calls").one().at;
		return {
			timeZone,
			days: labels,
			models: [...byModel].map(([model, totals]) => ({ model, ...totals })).sort((a, b) => b.cost - a.cost || a.model.localeCompare(b.model)),
			daily: labels.map((day) => ({ day, ...byDay.get(day)!.totals, byModel: byDay.get(day)!.models })),
			sources: [...bySource].map(([source, totals]) => ({ source, ...totals })).sort((a, b) => b.cost - a.cost || a.source.localeCompare(b.source)),
			total,
			since: first,
		};
	}
}
