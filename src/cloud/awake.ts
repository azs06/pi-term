/*
 * How long the cloud machine has been awake, and what that costs at its provider's list prices (docs/cloud-machine.md,
 * "Awake time and cost"). The Box records it in its own SQLite: one row for each stretch a machine was running, with
 * the size it ran at and where, so past time keeps its price when either changes. At most one row is open (ended_at
 * NULL), so no time is counted twice.
 */
import { localDay, zonedTime } from "../jobs/schedule.ts";
import { type InstanceSize, isProviderId, type ProviderId, PROVIDERS } from "./providers.ts";

/**
 * What `ms` awake at this size costs: `floorUsd` is what the provider bills whatever runs, which is certain;
 * `atMostUsd` adds, where CPU is billed only while busy, every vCPU busy the whole time, since that isn't measured here.
 */
export function awakeCost(size: InstanceSize, ms: number, provider: ProviderId = "cloudflare"): { floorUsd: number; atMostUsd: number } {
	const { memoryGibSecond, diskGbSecond, vcpuSecond, cpu } = PROVIDERS[provider].rates;
	const seconds = ms / 1000;
	const held = seconds * ((size.memoryMib / 1024) * memoryGibSecond + (size.diskMb / 1000) * diskGbSecond);
	const cpus = seconds * size.vcpu * vcpuSecond;
	return { floorUsd: cpu === "provisioned" ? held + cpus : held, atMostUsd: held + cpus };
}

/** One stretch awake; no `endedAt` while the machine still runs, no `provider` on Cloudflare. */
export type AwakeInterval = InstanceSize & { readonly startedAt: number; readonly endedAt?: number; readonly provider?: ProviderId };

/** This month's awake time and its estimated cost (GET /cloud-usage). */
export type CloudUsage = {
	/** YYYY-MM, in `timeZone`. */
	readonly month: string;
	readonly timeZone: string;
	/** When awake time began to be recorded; `partial` when that was inside this month. */
	readonly since: number;
	readonly partial: boolean;
	/** The machine is running now (its time so far is counted). */
	readonly awake: boolean;
	readonly awakeMs: number;
	readonly floorUsd: number;
	readonly atMostUsd: number;
};

/** The calendar month of `now` in the zone, as the instants it runs from and to. */
export function monthOf(now: number, timeZone: string): { month: string; from: number; to: number } {
	const month = localDay(now, timeZone).slice(0, 7);
	const [year, number] = month.split("-").map(Number) as [number, number];
	const next = number === 12 ? { year: year + 1, number: 1 } : { year, number: number + 1 };
	return { month, from: zonedTime(year, number, 1, 0, 0, timeZone), to: zonedTime(next.year, next.number, 1, 0, 0, timeZone) };
}

/** The part of each interval that falls in `now`'s month, added up, each priced at its own size. */
export function monthUsage(intervals: readonly AwakeInterval[], now: number, timeZone: string, since: number): CloudUsage {
	const { month, from, to } = monthOf(now, timeZone);
	let awakeMs = 0;
	let floorUsd = 0;
	let atMostUsd = 0;
	for (const interval of intervals) {
		const ms = Math.min(interval.endedAt ?? now, now, to) - Math.max(interval.startedAt, from);
		if (ms <= 0) continue;
		const cost = awakeCost(interval, ms, interval.provider);
		awakeMs += ms;
		floorUsd += cost.floorUsd;
		atMostUsd += cost.atMostUsd;
	}
	return { month, timeZone, since, partial: since > from, awake: intervals.some((interval) => interval.endedAt === undefined), awakeMs, floorUsd, atMostUsd };
}

type Row = { started_at: number; ended_at: number | null; vcpu: number; memory_mib: number; disk_mb: number; provider: string | null };

const SINCE = "awake-since";

/**
 * The Box's record of awake time, in its storage, so it outlives the object's restarts. `maxUnseenMs` is how long a
 * machine may have gone on running after the object last saw it: a row whose end nobody saw is closed that long after
 * the last sighting, at most, so none stays open for ever.
 */
export class AwakeLog {
	private readonly storage: DurableObjectStorage;
	private readonly maxUnseenMs: number;

	constructor(storage: DurableObjectStorage, maxUnseenMs: number, now: number) {
		this.storage = storage;
		this.maxUnseenMs = maxUnseenMs;
		storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS awake (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, ended_at INTEGER, vcpu REAL NOT NULL, memory_mib INTEGER NOT NULL, disk_mb INTEGER NOT NULL)",
		);
		// Added with the sandbox providers (2026-12-26): a row without one ran on Cloudflare.
		if (!storage.sql.exec<{ name: string }>("PRAGMA table_info(awake)").toArray().some((column) => column.name === "provider")) storage.sql.exec("ALTER TABLE awake ADD COLUMN provider TEXT");
		if (storage.kv.get<number>(SINCE) === undefined) storage.kv.put(SINCE, now);
	}

	/** A machine of this size started (or was found running with nothing recorded) at `at`. */
	open(size: InstanceSize, at: number, provider: ProviderId = "cloudflare"): void {
		this.lost(at);
		this.storage.sql.exec("INSERT INTO awake (started_at, seen_at, vcpu, memory_mib, disk_mb, provider) VALUES (?, ?, ?, ?, ?, ?)", at, at, size.vcpu, size.memoryMib, size.diskMb, provider);
	}

	/** The machine is running at `at`. False when no row is open. */
	seen(at: number): boolean {
		return this.storage.sql.exec("UPDATE awake SET seen_at = ? WHERE ended_at IS NULL RETURNING id", at).toArray().length > 0;
	}

	/** The open row's id, to close that row and no later one. */
	openId(): number | undefined {
		return this.storage.sql.exec<{ id: number }>("SELECT id FROM awake WHERE ended_at IS NULL").toArray()[0]?.id;
	}

	/** Row `id`'s machine stopped at `at`. A row already closed keeps the end it has. */
	close(id: number, at: number): void {
		this.storage.sql.exec("UPDATE awake SET ended_at = MAX(started_at, ?) WHERE id = ? AND ended_at IS NULL", at, id);
	}

	/** The machine is not running and nobody saw it stop: it ended by `now`, and soon after it was last seen. */
	lost(now: number): void {
		this.storage.sql.exec("UPDATE awake SET ended_at = MAX(started_at, MIN(?, seen_at + ?)) WHERE ended_at IS NULL", now, this.maxUnseenMs);
	}

	/** The size of the latest row that ran on Cloudflare. */
	lastSize(): InstanceSize | undefined {
		const row = this.storage.sql.exec<Row>("SELECT * FROM awake WHERE provider IS NULL OR provider = 'cloudflare' ORDER BY id DESC LIMIT 1").toArray()[0];
		return row && { vcpu: row.vcpu, memoryMib: row.memory_mib, diskMb: row.disk_mb };
	}

	usage(now: number, timeZone: string): CloudUsage {
		const rows = this.storage.sql.exec<Row>("SELECT * FROM awake WHERE ended_at IS NULL OR ended_at > ? ORDER BY id", monthOf(now, timeZone).from).toArray();
		const intervals = rows.map((row) => ({ startedAt: row.started_at, ...(row.ended_at !== null && { endedAt: row.ended_at }), vcpu: row.vcpu, memoryMib: row.memory_mib, diskMb: row.disk_mb, ...(isProviderId(row.provider) && { provider: row.provider }) }));
		return monthUsage(intervals, now, timeZone, this.storage.kv.get<number>(SINCE) ?? now);
	}
}
