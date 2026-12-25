import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What a codemode script fetched, kept for a short while so that a script cut off part way (its time ran out, it threw,
 * the Durable Object restarted under it) goes on instead of starting over. Resuming runs the script again from its first
 * line; a call it already finished is answered from here, and only the others are made.
 *
 * A kept result is found by its tool, its arguments and the account it came from, never by its position among the
 * script's other calls: corrected code makes others in another order, and a script that reads the clock or a random
 * number may take another path. The same call made more than once is told apart by which time it is, counted as the
 * script asks (`callText`), before anything can overtake: each time gets its own result back, whichever finished first.
 * One that failed, or whose result was too large, isn't kept, and leaves a gap: that time is made afresh, never answered
 * with the next one's result.
 *
 * Only what comes over the network is kept (extension.ts `KEPT`): files and memory are quick to read again, and the agent
 * may have changed a file in between. These are raw results the chat never showed, so they go soon: with the script's
 * success, `KEEP_MS` after its first start, or with any forget (docs/memory.md).
 */

/** How long after a script's first start its results are kept, however often it is resumed. */
export const KEEP_MS = 15 * 60_000;
/** How often one script is started in all: its first time, each resume and each restart. */
export const MAX_STARTS = 5;
/** Restarts in a row that a script may be run again after without fetching anything new in between. */
export const MAX_STALLED = 2;
/** How long a task's count of restarts outlives its last start: far longer than its results, and it holds none of them. */
export const TASK_KEEP_MS = 24 * 60 * 60_000;
/** A larger result isn't kept, and is fetched again (a SQLite value here holds 2 MB). */
export const MAX_RESULT_BYTES = 1_000_000;
/** What one script's results may hold together; past it, later ones aren't kept. */
export const MAX_RUN_BYTES = 4_000_000;
/** Scripts kept at once: a new one drops the oldest. */
export const MAX_RUNS = 8;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pt_script_runs (
	id TEXT PRIMARY KEY,
	conversation TEXT NOT NULL,
	task TEXT NOT NULL,
	code TEXT NOT NULL,
	at INTEGER NOT NULL,
	starts INTEGER NOT NULL,
	bytes INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pt_script_results (
	run TEXT NOT NULL,
	call TEXT NOT NULL,
	nth INTEGER NOT NULL,
	text TEXT NOT NULL,
	hosts TEXT,
	PRIMARY KEY (run, call, nth)
);
CREATE TABLE IF NOT EXISTS pt_script_tasks (
	task TEXT PRIMARY KEY,
	at INTEGER NOT NULL,
	starts INTEGER NOT NULL,
	stalled INTEGER NOT NULL,
	best INTEGER NOT NULL
);
`;

/** `hosts`: set when the call marked its run untrusted (`readIn`), with the hosts it linked to; giving it back marks again. */
export type KeptResult = { readonly text: string; readonly hosts?: readonly string[] };
export type ScriptStart = { readonly id: string; readonly code: string; readonly kept: number; readonly note?: string };

type RunRow = { id: string; code: string; at: number; starts: number };

const reading = new AsyncLocalStorage<{ hosts?: string[] }>();

/** `call`, and the hosts of the untrusted-run mark it made itself (undefined: it made none), whatever ran beside it. */
export async function withMarks<T>(call: () => Promise<T>): Promise<{ result: T; hosts?: readonly string[] }> {
	const seen: { hosts?: string[] } = {};
	const result = await reading.run(seen, call);
	return { result, ...(seen.hosts === undefined ? {} : { hosts: seen.hosts }) };
}

/** A result is marking its run untrusted (src/agent-do.ts `readIn`): noted for the script's call that brought it, if one did. */
export function noteMark(hosts: readonly string[]): void {
	const seen = reading.getStore();
	if (seen !== undefined) seen.hosts = [...new Set([...(seen.hosts ?? []), ...hosts])];
}

/** The value with every object's keys in order, so that arguments written in another order are the same call. */
function ordered(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(ordered);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, each]) => [key, ordered(each)]));
}

/** A call as the script asked for it, read at once: what its times are counted by, before any check or digest is waited for. */
export function callText(name: string, args: unknown): string {
	return JSON.stringify([name, ordered(args)]);
}

/** A call's identity: its tool, its arguments, and `account`, what it reads as (another sign-in's results are another call's). */
export async function callKey(name: string, args: unknown, account = ""): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([name, ordered(args), account]))));
	return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class ScriptJournal {
	constructor(
		private readonly storage: DurableObjectStorage,
		private readonly now: () => number = Date.now,
	) {
		storage.sql.exec(SCHEMA);
	}

	/**
	 * Count a tool task's start, on disk before its script runs: a script may be what brings the Durable Object down (its
	 * memory, say), and the task is then run again at the next start, script and all. False once that has gone on too long:
	 * `MAX_STALLED` restarts in a row without a result more than it ever had, or `MAX_STARTS` starts in all. Counted by
	 * the task and apart from the results, so it holds past their expiry; results fetched again after it are no progress.
	 * (pi-durable ends a task cut off five times in a row too: `restartLimit`.)
	 */
	async admit(task: string): Promise<boolean> {
		const before = this.storage.sql.exec<{ starts: number; stalled: number; best: number }>("SELECT starts, stalled, best FROM pt_script_tasks WHERE task = ?", task).toArray()[0];
		const held = this.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM pt_script_results r JOIN pt_script_runs s ON s.id = r.run WHERE s.task = ?", task).one().n;
		const starts = (before?.starts ?? 0) + 1;
		const stalled = before === undefined ? 0 : held > before.best ? 1 : before.stalled + 1;
		const allowed = stalled <= MAX_STALLED && starts <= MAX_STARTS;
		this.storage.sql.exec("INSERT OR REPLACE INTO pt_script_tasks (task, at, starts, stalled, best) VALUES (?, ?, ?, ?, ?)", task, this.now(), starts, stalled, Math.max(held, before?.best ?? 0));
		if (!allowed) for (const { id } of this.storage.sql.exec<{ id: string }>("SELECT id FROM pt_script_runs WHERE task = ?", task).toArray()) this.drop(id);
		// Writes are held back and flushed together: without this, a crash early in the script could take the count with it.
		await this.storage.sync();
		return allowed;
	}

	/** The task's script ended by itself, whatever came of it: no restart is counted against it any more. */
	settled(task: string): void {
		this.storage.sql.exec("DELETE FROM pt_script_tasks WHERE task = ?", task);
	}

	/**
	 * A script starts: a new one, one resumed by its id, or the same tool task run again after a restart, which finds its
	 * run by itself. Throws what to tell the agent when there is nothing to run. An id is good only in the conversation
	 * that got it; one unknown, another conversation's or too old reads the same, and code sent with it runs afresh.
	 */
	begin(call: { readonly task: string; readonly conversation: string; readonly code?: string; readonly resume?: string }): ScriptStart {
		this.sweep();
		const again = this.find("task = ? AND conversation = ?", call.task, call.conversation);
		if (again !== undefined) return this.restart(again, call.task, again.code);
		if (call.resume !== undefined) {
			const run = this.find("id = ? AND conversation = ?", call.resume, call.conversation);
			if (run !== undefined) {
				return this.restart(run, call.task, call.code ?? run.code);
			}
			if (call.code === undefined) throw new Error(`Nothing is kept under ${call.resume} (results last ${KEEP_MS / 60_000} minutes): send the script's code to run it from the start.`);
		}
		if (call.code === undefined) throw new Error("codemode needs code, or resume with a stopped script's id.");
		const id = crypto.randomUUID().slice(0, 8);
		this.storage.sql.exec("INSERT INTO pt_script_runs (id, conversation, task, code, at, starts, bytes) VALUES (?, ?, ?, ?, ?, 1, 0)", id, call.conversation, call.task, call.code, this.now());
		for (const { id: old } of this.storage.sql.exec<{ id: string }>("SELECT id FROM pt_script_runs ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ?", MAX_RUNS).toArray()) this.drop(old);
		return { id, code: call.code, kept: 0, ...(call.resume === undefined ? {} : { note: `Nothing was kept under ${call.resume} any more, so every call was made again.` }) };
	}

	private find(where: string, ...bindings: string[]): RunRow | undefined {
		return this.storage.sql.exec<RunRow>(`SELECT id, code, at, starts FROM pt_script_runs WHERE ${where}`, ...bindings).toArray()[0];
	}

	/** Start a run again, by a resume or a restart: both count to `MAX_STARTS` (`admit` counts one task's starts only). */
	private restart(run: RunRow, task: string, code: string): ScriptStart {
		if (run.starts >= MAX_STARTS) throw new Error(`This script was started ${run.starts} times, which is the most. Start a smaller one, without resume.`);
		this.storage.sql.exec("UPDATE pt_script_runs SET task = ?, code = ?, starts = starts + 1 WHERE id = ?", task, code, run.id);
		return { id: run.id, code, kept: this.count(run.id) };
	}

	private count(run: string): number {
		return this.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM pt_script_results WHERE run = ?", run).one().n;
	}

	/** The result kept for the `nth` time (from 0) the script asks for this call, or undefined: that time wasn't kept. */
	get(run: string, call: string, nth: number): KeptResult | undefined {
		const row = this.storage.sql.exec<{ text: string; hosts: string | null }>(
			"SELECT r.text, r.hosts FROM pt_script_results r JOIN pt_script_runs s ON s.id = r.run WHERE r.run = ? AND r.call = ? AND r.nth = ? AND s.at > ?",
			run,
			call,
			nth,
			this.now() - KEEP_MS,
		).toArray()[0];
		return row === undefined ? undefined : { text: row.text, ...(row.hosts === null ? {} : { hosts: JSON.parse(row.hosts) as string[] }) };
	}

	/** Keep the result of the `nth` time (from 0) the script asked for this call, if there is room. Never the script's problem: one not kept is fetched again. */
	put(run: string, call: string, nth: number, result: KeptResult): void {
		try {
			const bytes = new TextEncoder().encode(result.text).byteLength;
			if (bytes > MAX_RESULT_BYTES) return;
			if (this.storage.sql.exec("SELECT 1 FROM pt_script_results WHERE run = ? AND call = ? AND nth = ?", run, call, nth).toArray().length > 0) return;
			// No row: the run was dropped or swept meanwhile, and nothing is kept for it any more.
			const room = this.storage.sql.exec("UPDATE pt_script_runs SET bytes = bytes + ? WHERE id = ? AND bytes + ? <= ? RETURNING id", bytes, run, bytes, MAX_RUN_BYTES).toArray();
			if (room.length === 0) return;
			this.storage.sql.exec("INSERT INTO pt_script_results (run, call, nth, text, hosts) VALUES (?, ?, ?, ?, ?)", run, call, nth, result.text, result.hosts === undefined ? null : JSON.stringify(result.hosts));
		} catch (error) {
			console.warn(`codemode: a result wasn't kept: ${String(error)}`);
		}
	}

	/** A script failed: how the agent goes on from what is kept, or undefined (and nothing kept) when it can't. */
	resumable(run: string): string | undefined {
		const row = this.find("id = ?", run);
		const kept = this.count(run);
		const left = row === undefined ? 0 : Math.floor((row.at + KEEP_MS - this.now()) / 60_000);
		if (row === undefined || kept === 0 || left < 1 || row.starts >= MAX_STARTS) {
			this.drop(run);
			return undefined;
		}
		return `Kept for ${left} more minute${left === 1 ? "" : "s"}: ${kept} result${kept === 1 ? "" : "s"} it fetched. To go on, call codemode with resume: "${run}", and code only if the script needs correcting: it runs from the top, the same calls are answered from what is kept (as it was when fetched), and only the others are made.`;
	}

	drop(run: string): void {
		this.storage.sql.exec("DELETE FROM pt_script_results WHERE run = ?", run);
		this.storage.sql.exec("DELETE FROM pt_script_runs WHERE id = ?", run);
	}

	/** Everything, for a forget: a kept result may hold what is forgotten, and none is worth searching. */
	clear(): void {
		this.storage.sql.exec("DELETE FROM pt_script_results");
		this.storage.sql.exec("DELETE FROM pt_script_runs");
	}

	sweep(): void {
		for (const { id } of this.storage.sql.exec<{ id: string }>("SELECT id FROM pt_script_runs WHERE at <= ?", this.now() - KEEP_MS).toArray()) this.drop(id);
		// Counts of tasks that never settled here (stopped, or given up on).
		this.storage.sql.exec("DELETE FROM pt_script_tasks WHERE at <= ?", this.now() - TASK_KEEP_MS);
	}

	/** When the oldest is due to go, for the alarm. */
	nextExpiry(): number | undefined {
		const at = this.storage.sql.exec<{ at: number | null }>("SELECT min(at) AS at FROM pt_script_runs").one().at;
		return at === null ? undefined : at + KEEP_MS;
	}
}
