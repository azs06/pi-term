import { localDay } from "../jobs/schedule.ts";
import { FAILURE_KINDS, type FailureKind } from "../tool-failures/kinds.ts";
import { USAGE_KEEP_MS } from "./ledger.ts";

/**
 * How many tool calls ran each day and how the failed ones failed, beside the usage ledger, so that a failure that keeps
 * coming back shows and can be fixed at its source. A day, a tool, a kind from a fixed set, a count and the last
 * time: no arguments, paths, output or words of an error, and not which chat.
 */
export type ToolReport = {
	readonly calls: number;
	readonly failed: number;
	/** The commonest failures, a tool and a kind each, most first. */
	readonly kinds: readonly { readonly tool: string; readonly kind: FailureKind; readonly label: string; readonly count: number; readonly lastAt: number }[];
};

/** How many of the commonest failures a report names. */
const TOP_KINDS = 6;

/** `kind` is '' on the row that counts every call of the tool that day. A handful of rows a day, however many calls. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS tool_calls (
	day TEXT NOT NULL, tool TEXT NOT NULL, kind TEXT NOT NULL, count INTEGER NOT NULL, last_at INTEGER NOT NULL,
	PRIMARY KEY (day, tool, kind)
) WITHOUT ROWID;
`;

export class ToolLedger {
	constructor(
		private readonly storage: DurableObjectStorage,
		private readonly timeZone: () => string,
	) {
		storage.sql.exec(SCHEMA);
	}

	/** `kind`: how it failed, when it did. A call whose hook runs again after a crash is counted twice, which is rare and harmless. */
	record(tool: string, kind: FailureKind | undefined, at: number): void {
		// A name no tool has is the model's own words.
		const name = kind === "unknown_tool" ? "?" : tool.slice(0, 64);
		const day = localDay(at, this.timeZone());
		for (const each of kind === undefined ? [""] : ["", kind]) {
			this.storage.sql.exec("INSERT INTO tool_calls (day, tool, kind, count, last_at) VALUES (?, ?, ?, 1, ?) ON CONFLICT (day, tool, kind) DO UPDATE SET count = count + 1, last_at = excluded.last_at", day, name, each, Math.round(at));
		}
	}

	/** Over the days from `first` to `last` (YYYY-MM-DD), both included. */
	report(first: string, last: string): ToolReport {
		const sum = (where: string) => this.storage.sql.exec<{ n: number | null }>(`SELECT SUM(count) AS n FROM tool_calls WHERE day BETWEEN ? AND ? AND ${where}`, first, last).one().n ?? 0;
		const kinds = this.storage.sql
			.exec<{ tool: string; kind: FailureKind; n: number; last_at: number }>(
				"SELECT tool, kind, SUM(count) AS n, MAX(last_at) AS last_at FROM tool_calls WHERE day BETWEEN ? AND ? AND kind != '' GROUP BY tool, kind ORDER BY n DESC, last_at DESC, tool, kind LIMIT ?",
				first,
				last,
				TOP_KINDS,
			)
			.toArray();
		return {
			calls: sum("kind = ''"),
			failed: sum("kind != ''"),
			kinds: kinds.map((row) => ({ tool: row.tool, kind: row.kind, label: FAILURE_KINDS[row.kind] ?? FAILURE_KINDS.other, count: row.n, lastAt: row.last_at })),
		};
	}

	/** Kept as long as the usage ledger's calls, from the same daily upkeep. */
	prune(now: number): void {
		this.storage.sql.exec("DELETE FROM tool_calls WHERE last_at < ?", now - USAGE_KEEP_MS);
	}
}
