import { localDay, zonedTime } from "../jobs/schedule.ts";

/**
 * What every model call cost, one row each, in the AgentDO's SQLite beside pi-durable's tables. pi-durable keeps only a
 * running total per model for each conversation (UsageDoc), with no dates, so this is what a chart over time reads.
 * Rows are never edited; a call recorded twice (a replayed hook, or the backfill meeting a live row) is kept once.
 */

/**
 * Who made the call: the user's main chat, another chat of theirs (a thread, docs/threads.md), a dedicated agent's
 * conversation (docs/threads.md §18.11), a scheduled job or a helper (a side conversation), or memory's compactor.
 */
export type UsageSource = "chat" | "thread" | "agent" | "side" | "memory";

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
	/** Dollars billed to pi-term's own keys. */
	readonly cost: number;
	/**
	 * What a call answered through the Mac's own pi login (a ChatGPT subscription, say) would have cost at the model's
	 * API prices. pi prices those calls like API calls, but nothing is billed per call, so this stays out of `cost`.
	 */
	readonly listCost?: number;
	/** The provider's id for this response, when it gave one: it tells two identical calls apart, and a live row from its transcript copy. */
	readonly id?: string;
	/** The pi-durable conversation that made the call; none for memory's compactor, and for rows from before it was kept. */
	readonly conversationId?: number;
	/** The agent (`pt_agents.id`) whose conversation made the call; none for anything else. */
	readonly agentId?: string;
	/** The machine that relayed the call (its runner id, the answer's `relayedBy`); none for a call pi-term made itself. */
	readonly machine?: string;
};

/** The fields of a pi-ai assistant message that a call is read from. */
export type Answered = {
	readonly provider?: string;
	readonly model?: string;
	readonly responseId?: string;
	readonly timestamp?: number;
	readonly usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
	/** The machine that relayed it (src/runner/relay-provider.ts stamps it). */
	readonly relayedBy?: string;
};

/**
 * A call from an assistant message; undefined for one that cost nothing (an aborted request has no usage). `viaMac`:
 * the provider is one relayed through the Mac's own login, so its price goes to `listCost`, not `cost`. (A relayed
 * request the Mac couldn't serve is answered by a fallback, whose message names the fallback's provider.)
 */
export function callFrom(message: Answered, source: UsageSource, fallbackAt: number, viaMac: (provider: string) => boolean = () => false): UsageCall | undefined {
	const usage = message.usage;
	if (usage === undefined || message.provider === undefined || message.model === undefined) return undefined;
	const price = usage.cost?.total ?? 0;
	const onMac = viaMac(message.provider);
	const call: UsageCall = {
		at: message.timestamp ?? fallbackAt,
		source,
		model: `${message.provider}/${message.model}`,
		input: usage.input ?? 0,
		output: usage.output ?? 0,
		cacheRead: usage.cacheRead ?? 0,
		cacheWrite: usage.cacheWrite ?? 0,
		cost: onMac ? 0 : price,
		...(onMac ? { listCost: price } : {}),
		...(message.responseId !== undefined && message.responseId !== "" ? { id: message.responseId } : {}),
		...(typeof message.relayedBy === "string" && message.relayedBy !== "" ? { machine: message.relayedBy } : {}),
	};
	return price === 0 && call.input + call.output + call.cacheRead + call.cacheWrite === 0 ? undefined : call;
}

export type UsageTotals = {
	readonly calls: number;
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly cost: number;
	/** API-price value of the calls answered through the Mac's login; not in `cost`. */
	readonly listCost: number;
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
	/** Per machine of the user's that relayed calls (the rows' `machine`, a runner id), dearest first; none for calls pi-term made itself. */
	readonly machines: readonly (UsageTotals & { readonly machine: string })[];
	readonly total: UsageTotals;
	/** When the first call in the ledger was made: nothing before it is counted. */
	readonly since: number | null;
	/** How many of `days` the ledger covers (from the day of `since`): what "per day" divides by. */
	readonly countedDays: number;
};

export const MAX_REPORT_DAYS = 366;
/**
 * How long a call is kept: the longest report, with a month to spare (time zones, a late backfill). Nothing reads
 * further back (agents' caps count today), and there are no totals kept apart, so an older row only grows the table.
 */
export const USAGE_KEEP_MS = (MAX_REPORT_DAYS + 30) * 86_400_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS usage_calls (
	key TEXT PRIMARY KEY, at INTEGER NOT NULL, source TEXT NOT NULL, model TEXT NOT NULL,
	input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost REAL NOT NULL,
	list_cost REAL NOT NULL DEFAULT 0, conversation_id INTEGER
);
CREATE INDEX IF NOT EXISTS usage_calls_at ON usage_calls (at);
`;
const AGENT_INDEX = "CREATE INDEX IF NOT EXISTS usage_calls_agent ON usage_calls (agent_id, at)";

const zero = (): { calls: number; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; listCost: number } => ({ calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, listCost: 0 });

function add(into: ReturnType<typeof zero>, row: Row): void {
	into.calls += 1;
	into.input += row.input;
	into.output += row.output;
	into.cacheRead += row.cache_read;
	into.cacheWrite += row.cache_write;
	into.cost += row.cost;
	into.listCost += row.list_cost;
}

type Row = { at: number; source: UsageSource; model: string; input: number; output: number; cache_read: number; cache_write: number; cost: number; list_cost: number; machine: string | null };

/** The calendar day `back` days before `day` (YYYY-MM-DD), by date, so a 23- or 25-hour day is neither skipped nor doubled. */
function daysBefore(day: string, back: number): string {
	const [year, month, date] = day.split("-").map(Number);
	return new Date(Date.UTC(year, month - 1, date - back)).toISOString().slice(0, 10);
}

export class UsageLedger {
	constructor(private readonly storage: DurableObjectStorage) {
		storage.sql.exec(SCHEMA);
		// A ledger made before list_cost existed.
		if (!storage.sql.exec("SELECT * FROM usage_calls LIMIT 0").columnNames.includes("list_cost")) {
			storage.sql.exec("ALTER TABLE usage_calls ADD COLUMN list_cost REAL NOT NULL DEFAULT 0");
		}
		// ...or before conversation_id.
		if (!storage.sql.exec("SELECT * FROM usage_calls LIMIT 0").columnNames.includes("conversation_id")) {
			storage.sql.exec("ALTER TABLE usage_calls ADD COLUMN conversation_id INTEGER");
		}
		// ...or before agent_id (docs/threads.md §18.11): per-agent spend is summed over it and the day.
		if (!storage.sql.exec("SELECT * FROM usage_calls LIMIT 0").columnNames.includes("agent_id")) {
			storage.sql.exec("ALTER TABLE usage_calls ADD COLUMN agent_id TEXT");
		}
		// ...or before machine (docs/multi-device.md): which of the user's machines relayed a call.
		if (!storage.sql.exec("SELECT * FROM usage_calls LIMIT 0").columnNames.includes("machine")) {
			storage.sql.exec("ALTER TABLE usage_calls ADD COLUMN machine TEXT");
		}
		storage.sql.exec(AGENT_INDEX);
	}

	/** False when it was already there. Which conversation made it doesn't make it another call. */
	record(call: UsageCall): boolean {
		// The provider's response id when there is one; otherwise the figures, which only collide for identical calls in one millisecond.
		const key = call.id !== undefined ? `id:${call.model}:${call.id}` : `${call.at}:${call.model}:${call.input}:${call.output}:${call.cacheRead}:${call.cacheWrite}`;
		const result = this.storage.sql.exec(
			"INSERT OR IGNORE INTO usage_calls (key, at, source, model, input, output, cache_read, cache_write, cost, list_cost, conversation_id, agent_id, machine) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			key,
			Math.round(call.at),
			call.source,
			call.model,
			call.input,
			call.output,
			call.cacheRead,
			call.cacheWrite,
			call.cost,
			call.listCost ?? 0,
			call.conversationId ?? null,
			call.agentId ?? null,
			call.machine ?? null,
		);
		return result.rowsWritten > 0;
	}

	/** What an agent's calls (its helpers' too, which carry its id) were billed since `since` (§18.11): the caps count this. */
	agentSpent(agentId: string, since: number): number {
		return this.storage.sql.exec<{ usd: number | null }>("SELECT SUM(cost) AS usd FROM usage_calls WHERE agent_id = ? AND at >= ?", agentId, since).one().usd ?? 0;
	}

	/**
	 * What one conversation's own calls cost since `since`, a subscription's at list price: what a task contract's
	 * automatic turns are held to (src/contracts/).
	 */
	conversationSpent(conversationId: number, since: number): number {
		return this.storage.sql.exec<{ usd: number | null }>("SELECT SUM(cost + list_cost) AS usd FROM usage_calls WHERE conversation_id = ? AND at >= ?", conversationId, since).one().usd ?? 0;
	}

	/**
	 * Let go of calls older than any report reaches (USAGE_KEEP_MS), from the AgentDO's daily upkeep; how many went. A
	 * transcript's call the backfill finds again after this (it reads each chat once, by cursor) goes the next day.
	 */
	prune(now: number): number {
		return this.storage.sql.exec("DELETE FROM usage_calls WHERE at < ?", now - USAGE_KEEP_MS).rowsWritten;
	}

	count(): number {
		return this.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM usage_calls").one().n;
	}

	/** The last `days` calendar days in `timeZone` up to and including today. */
	report(days: number, timeZone: string, now: number): UsageReport {
		const span = Math.min(Math.max(Math.floor(days), 1), MAX_REPORT_DAYS);
		const today = localDay(now, timeZone);
		const labels = Array.from({ length: span }, (_, i) => daysBefore(today, span - 1 - i));
		const shown = new Set(labels);
		const [year, month, date] = labels[0].split("-").map(Number);
		const start = zonedTime(year, month, date, 0, 0, timeZone);
		const rows = this.storage.sql
			.exec<Row>("SELECT at, source, model, input, output, cache_read, cache_write, cost, list_cost, machine FROM usage_calls WHERE at >= ? ORDER BY at", start)
			.toArray();
		const byModel = new Map<string, ReturnType<typeof zero>>();
		const bySource = new Map<UsageSource, ReturnType<typeof zero>>();
		const byMachine = new Map<string, ReturnType<typeof zero>>();
		const byDay = new Map<string, { totals: ReturnType<typeof zero>; models: Record<string, { cost: number; tokens: number }> }>(labels.map((day) => [day, { totals: zero(), models: {} }]));
		const total = zero();
		for (const row of rows) {
			const day = localDay(row.at, timeZone);
			if (!shown.has(day)) continue;
			add(total, row);
			add(byModel.get(row.model) ?? byModel.set(row.model, zero()).get(row.model)!, row);
			add(bySource.get(row.source) ?? bySource.set(row.source, zero()).get(row.source)!, row);
			if (row.machine !== null) add(byMachine.get(row.machine) ?? byMachine.set(row.machine, zero()).get(row.machine)!, row);
			const bucket = byDay.get(day)!;
			add(bucket.totals, row);
			const that = (bucket.models[row.model] ??= { cost: 0, tokens: 0 });
			that.cost += row.cost;
			that.tokens += row.input + row.output + row.cache_read + row.cache_write;
		}
		const first = this.storage.sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM usage_calls").one().at;
		const firstDay = first === null ? undefined : localDay(first, timeZone);
		// Models sorted by what was billed, then by API-price value, so the Mac's subscription models aren't all last at $0.
		const dearest = (a: UsageTotals, b: UsageTotals) => b.cost - a.cost || b.listCost - a.listCost;
		return {
			timeZone,
			days: labels,
			models: [...byModel].map(([model, totals]) => ({ model, ...totals })).sort((a, b) => dearest(a, b) || a.model.localeCompare(b.model)),
			daily: labels.map((day) => ({ day, ...byDay.get(day)!.totals, byModel: byDay.get(day)!.models })),
			sources: [...bySource].map(([source, totals]) => ({ source, ...totals })).sort((a, b) => dearest(a, b) || a.source.localeCompare(b.source)),
			machines: [...byMachine].map(([machine, totals]) => ({ machine, ...totals })).sort((a, b) => dearest(a, b) || a.machine.localeCompare(b.machine)),
			total,
			since: first,
			countedDays: firstDay === undefined ? 0 : labels.filter((day) => day >= firstDay).length,
		};
	}
}
