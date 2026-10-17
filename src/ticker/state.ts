/**
 * What a ticker's extract script returns each poll: a small card's worth of state. The script is the agent's code and
 * its input is a web page or API, so nothing in it is trusted: everything is checked, trimmed and cut to size here.
 */

export const STATUSES = ["pre", "live", "break", "done"] as const;
export type TickerStatus = (typeof STATUSES)[number];

/** A moment worth its own line (a wicket, a goal); `key` names it across polls, so it is told once. */
export type TickerEvent = { readonly key: string; readonly text: string; readonly big?: boolean };

export type TickerState = {
	readonly status: TickerStatus;
	/** One line: "BAN 182/4 (31.2) v IND". */
	readonly headline: string;
	readonly lines?: readonly string[];
	/** Latest first. */
	readonly events?: readonly TickerEvent[];
	readonly note?: string;
};

export const HEADLINE_CHARS = 120;
export const MAX_LINES = 4;
export const LINE_CHARS = 80;
export const MAX_EVENTS = 20;
export const EVENT_KEY_CHARS = 64;
export const EVENT_CHARS = 160;
export const NOTE_CHARS = 200;

/** One line of text, at most `max` characters; undefined for anything that isn't a string with something in it. */
function line(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const flat = value.replace(/\s+/g, " ").trim();
	if (flat === "") return undefined;
	return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/**
 * The script's return value as a ticker state, or an error saying what is wrong with it (the agent reads it when it
 * starts the ticker, so it says what was expected). Extra lines and events are dropped; too-long text is cut.
 */
export function validateState(value: unknown): TickerState {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("the script must return an object { status, headline, lines?, events?, note? }");
	const raw = value as Record<string, unknown>;
	if (!(STATUSES as readonly unknown[]).includes(raw.status)) throw new Error(`status must be one of ${STATUSES.map((s) => `"${s}"`).join(", ")}, not ${JSON.stringify(raw.status) ?? "undefined"}`);
	const headline = line(raw.headline, HEADLINE_CHARS);
	if (headline === undefined) throw new Error("headline must be a non-empty string");
	if (raw.lines !== undefined && !Array.isArray(raw.lines)) throw new Error("lines must be an array of strings");
	if (raw.events !== undefined && !Array.isArray(raw.events)) throw new Error("events must be an array of { key, text, big? }");
	const lines = ((raw.lines as unknown[] | undefined) ?? []).flatMap((each) => line(each, LINE_CHARS) ?? []).slice(0, MAX_LINES);
	const seen = new Set<string>();
	const events: TickerEvent[] = [];
	for (const each of (raw.events as unknown[] | undefined) ?? []) {
		if (events.length >= MAX_EVENTS) break;
		const event = (typeof each === "object" && each !== null ? each : {}) as Record<string, unknown>;
		const key = line(typeof event.key === "number" ? String(event.key) : event.key, EVENT_KEY_CHARS);
		const text = line(event.text, EVENT_CHARS);
		if (key === undefined || text === undefined) throw new Error("each event needs a key (stable across polls) and text");
		if (seen.has(key)) continue;
		seen.add(key);
		events.push({ key, text, ...(event.big === true ? { big: true } : {}) });
	}
	const note = line(raw.note, NOTE_CHARS);
	return {
		status: raw.status as TickerStatus,
		headline,
		...(lines.length > 0 ? { lines } : {}),
		...(events.length > 0 ? { events } : {}),
		...(note !== undefined ? { note } : {}),
	};
}

/** The script's returned text (JSON) as a state. */
export function parseState(text: string | undefined): TickerState {
	if (text === undefined) throw new Error("the script returned nothing: return { status, headline, … }");
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error(`the script must return an object, not ${JSON.stringify(text.slice(0, 80))}`);
	}
	return validateState(value);
}

/** Seen event keys a ticker keeps; older ones go first (an event that old has scrolled out of any feed). */
export const SEEN_KEYS = 200;

/** The big events not told yet, oldest first (the order they happened), and the seen keys with all of this state's. */
export function freshEvents(state: TickerState, seen: readonly string[]): { readonly big: TickerEvent[]; readonly seen: string[] } {
	const known = new Set(seen);
	const events = state.events ?? [];
	const big = events.filter((event) => event.big === true && !known.has(event.key)).reverse();
	const added = events.map((event) => event.key).filter((key) => !known.has(key)).reverse();
	return { big, seen: [...seen, ...added].slice(-SEEN_KEYS) };
}
