import { expect, it } from "vitest";
import { cardRuns, cardWhen, RUN_MIN, runDigest, runRange } from "../../public/app/ui/transcript/cards.ts";

const job = (id: string, title = "Top news brief at 8am") => ({ id, kind: "job", title });

it("folds three or more job reports in a row into one run held by its first row", () => {
	const rows = [{ id: "a1", kind: "assistant" }, job("j1"), job("j2", "Email the Remote jobs digest"), job("j3"), job("j4"), { id: "u1", kind: "user" }];
	const { merged, hidden } = cardRuns(rows);
	expect(merged).toEqual(new Map([["j1", ["j1", "j2", "j3", "j4"]]]));
	expect(hidden).toEqual(new Set(["j2", "j3", "j4"]));
});

it("leaves fewer than RUN_MIN reports, reminders and other cards as they are, and lets them end a run", () => {
	expect(RUN_MIN).toBe(3);
	expect(cardRuns([job("j1"), job("j2")]).merged.size).toBe(0);
	// A reminder is a nudge to be seen: it never folds, and it splits the reports around it.
	expect(cardRuns([job("j1"), job("j2"), job("r1", "Reminder"), job("j3")]).merged.size).toBe(0);
	// pi-term's request to Main, a note or a GitHub event ends a run too.
	const split = cardRuns([job("j1"), job("j2"), job("j3"), { id: "b1", kind: "brief" }, job("j4"), job("j5"), { id: "g1", kind: "github" }]);
	expect(split.merged).toEqual(new Map([["j1", ["j1", "j2", "j3"]]]));
	expect(split.hidden).toEqual(new Set(["j2", "j3"]));
	// A run at the very end of the chat folds as well.
	expect(cardRuns([{ id: "u1", kind: "user" }, job("j1"), job("j2"), job("j3")]).merged.get("j1")).toEqual(["j1", "j2", "j3"]);
});

it("says when a card came: the time alone today, the day and time before", () => {
	const now = new Date(2026, 10, 22, 12, 0).getTime();
	const today = new Date(2026, 10, 22, 8, 0).getTime();
	const before = new Date(2026, 10, 19, 9, 30).getTime();
	const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	const day = (at: number) => new Date(at).toLocaleDateString([], { day: "numeric", month: "short" });
	expect(cardWhen(today, now)).toBe(clock(today));
	expect(cardWhen(before, now)).toBe(`${day(before)} ${clock(before)}`);
	expect(cardWhen(undefined, now)).toBe("");
});

it("spans a run's days: one day, days in a month, and across months", () => {
	const at = (m: number, d: number) => new Date(2026, m, d, 8).getTime();
	const day = (t: number) => new Date(t).toLocaleDateString([], { day: "numeric", month: "short" });
	expect(runRange([at(10, 21), at(10, 21)])).toBe(day(at(10, 21)));
	expect(runRange([at(10, 21), at(10, 19), undefined])).toBe(`19–${day(at(10, 21))}`);
	expect(runRange([at(10, 30), at(11, 2)])).toBe(`${day(at(10, 30))} – ${day(at(11, 2))}`);
	expect(runRange([undefined])).toBe("");
});

it("sums up a run: how many, each job once with its count in first-seen order, and the newest report's first line", () => {
	const at = (d: number) => new Date(2026, 10, d, 8).getTime();
	const digest = runDigest([
		{ title: "Top news brief at 8am", text: "Top news brief, 19 Nov 2026", at: at(19) },
		{ title: "Email the Remote jobs digest", text: "Sent the digest.", at: at(19) },
		{ title: "Top news brief at 8am", text: "Top news brief, 20 Nov 2026", at: at(20) },
		{ title: "Top news brief at 8am", text: "## Floods close the N1\n\nMore.", at: at(21) },
	]);
	expect(digest.title).toBe("4 scheduled runs");
	expect(digest.range).toBe(runRange([at(19), at(21)]));
	expect(digest.mix).toBe("Top news brief at 8am ×3, Email the Remote jobs digest · latest: Floods close the N1");
	expect(runDigest([{ text: "" }, { text: "" }, { text: "" }]).mix).toBe("Scheduled job ×3");
});
