/**
 * The install's time zone: the one scheduled jobs, reminders, "today", daily limits and every date the model is told
 * are in. Set in Settings and kept in the agent's storage, so a change needs no deploy; an install that never set one
 * uses the Worker's TIMEZONE var, and UTC without that.
 *
 * Read once as the agent starts (tools' descriptions and the prompt name it), so a change takes effect at the agent's
 * next start, which the route asks for once nothing is running.
 *
 * A backup of an install that set none carries no key, only its zone in the first line: restoring it keeps that zone
 * (src/backup/restore.ts), so its "09:00" stays 09:00 where the Worker's TIMEZONE is another.
 */

/** Where the zone set in Settings is kept. */
export const TIME_ZONE_KEY = "time-zone";
const KEY = TIME_ZONE_KEY;
/** The zone daily jobs' next runs were last worked out in (src/agent-do.ts works them out again when it changes). */
export const JOBS_ZONE_KEY = "time-zone-jobs";

type Kv = { get<T>(key: string): T | undefined; put(key: string, value: unknown): void };

/**
 * The zone as Intl spells it ("asia/dhaka" is "Asia/Dhaka", and an older name is the one the runtime lists), or
 * nothing if Intl doesn't take it. What the Worker's TIMEZONE, a kept value and a backup's first line are read with.
 */
export function knownTimeZone(name: unknown): string | undefined {
	if (typeof name !== "string" || name.trim() === "" || name.length > 64) return undefined;
	try {
		return new Intl.DateTimeFormat("en-US", { timeZone: name.trim() }).resolvedOptions().timeZone;
	} catch {
		return undefined;
	}
}

let listed: ReadonlySet<string> | undefined;
/**
 * What Settings may set: as `knownTimeZone`, and one of the zones the runtime lists (`Intl.supportedValuesOf`) or UTC.
 * A fixed offset ("+06:00"), which Intl takes, is not one: it has no summer time, and no name a person would pick.
 */
export function listedTimeZone(name: unknown): string | undefined {
	const known = knownTimeZone(name);
	listed ??= new Set(["UTC", ...Intl.supportedValuesOf("timeZone")]);
	return known !== undefined && listed.has(known) ? known : undefined;
}

/** The Worker's TIMEZONE if Intl knows it, else UTC (a bad name would make every scheduled time throw). */
export function defaultTimeZone(fromEnv: string | undefined): string {
	if (!fromEnv) return "UTC";
	const known = knownTimeZone(fromEnv);
	if (known === undefined) console.error(`TIMEZONE ${fromEnv} is not a time zone; scheduled jobs use UTC`);
	return known ?? "UTC";
}

/** The zone in use: the one set in Settings, else the Worker's. */
export function timeZoneOf(kv: Kv, fromEnv: string | undefined): string {
	return knownTimeZone(kv.get<string>(KEY)) ?? defaultTimeZone(fromEnv);
}

/** Keeps `name` as the zone and returns it as Intl spells it. Throws for one the runtime doesn't know. */
export function setTimeZone(kv: Kv, name: unknown): string {
	const known = listedTimeZone(name);
	if (known === undefined) throw new Error("That isn't a time zone.");
	kv.put(KEY, known);
	return known;
}
