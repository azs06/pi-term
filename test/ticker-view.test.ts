import { expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { ago, badge, KEEP_ENDED_MS, pinned, view } from "../public/app/ticker.js";
import { KEEP_ENDED_MS as SERVER_KEEP_ENDED_MS } from "../src/ticker/tickers.ts";

const card = { id: "t1", title: "BAN v IND", status: "live", headline: "BAN 182/4 (31.2) v IND", startedAt: 0, intervalSec: 60, failures: 0, updatedAt: 1_000 };

it("says how long ago a card was updated", () => {
	expect([ago(0), ago(4_999), ago(12_000), ago(185_000), ago(2 * 3_600_000 + 5)]).toEqual(["just now", "just now", "12s ago", "3m ago", "2h ago"]);
});

it("names a card's state: live, retrying, final, stopped", () => {
	expect(badge(card)).toEqual({ text: "Live", live: true, tone: "live" });
	expect(badge({ ...card, status: "pre" }).text).toBe("Not started");
	expect(badge({ ...card, status: "break" }).text).toBe("Break");
	expect(badge({ ...card, failures: 2 })).toMatchObject({ text: "Retrying", live: false });
	expect(badge({ ...card, status: "done", ended: { at: 5, reason: "done" } })).toMatchObject({ text: "Final", tone: "final" });
	expect(badge({ ...card, failures: 5, ended: { at: 5, reason: "failed" } })).toMatchObject({ text: "Stopped: can't update", tone: "danger" });
	expect(badge({ ...card, ended: { at: 5, reason: "expired" } }).text).toBe("Ended");
});

it("shows the compact line, and opened, the lines, the latest events and the error", () => {
	const shown = view({ ...card, lines: ["BAN 182/4", "IND yet to bat"], events: Array.from({ length: 8 }, (_, i) => ({ key: `${i}`, text: `e${i}` })) }, 13_000);
	expect(shown).toMatchObject({ title: "BAN v IND", headline: "BAN 182/4 (31.2) v IND", updated: "updated 12s ago", lines: ["BAN 182/4", "IND yet to bat"], error: "", more: true });
	expect(shown.events.map((e: { text: string }) => e.text)).toEqual(["e0", "e1", "e2", "e3", "e4", "e5", "e6", "e7"]);
	expect(shown.teams).toEqual([]);
	expect(view({ ...card, headline: undefined, updatedAt: undefined }, 0)).toMatchObject({ headline: "Waiting for the first update", updated: "", more: false });
	expect(view({ ...card, failures: 5, error: "HTTP 503", ended: { at: 1, reason: "failed" } }, 2_000)).toMatchObject({ error: "HTTP 503", more: true });
});

it("carries the scoreboard, and counts it as something to fold", () => {
	const teams = [{ name: "PAK", score: "73/2", detail: "14.0 ov", active: true }, { name: "SL", score: "yet to bat" }];
	expect(view({ ...card, teams }, 2_000)).toMatchObject({ teams, more: true });
});

it("pins an ended card for as long as the server keeps it", () => {
	expect(KEEP_ENDED_MS).toBe(SERVER_KEEP_ENDED_MS);
	const ended = { ...card, id: "t2", ended: { at: 0, reason: "done" } };
	expect(pinned([card, ended], KEEP_ENDED_MS - 1).map((c: { id: string }) => c.id)).toEqual(["t1", "t2"]);
	expect(pinned([card, ended], KEEP_ENDED_MS).map((c: { id: string }) => c.id)).toEqual(["t1"]);
	expect(pinned(undefined, 0)).toEqual([]);
});
