import { expect, it } from "vitest";
import { cardRuns as foldRuns, cardWhen, reportMask, RUN_MIN, runDigest, runRange as range } from "../../public/app/ui/transcript/cards.ts";

type Row = { id: string; kind: string; title?: string };
const cardRuns = (rows: Row[], pinned?: Set<string>) => {
	const byId = new Map(rows.map((r) => [r.id, r]));
	const ids = rows.map((r) => r.id);
	return foldRuns(ids, reportMask(ids, (id) => byId.get(id)), pinned);
};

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

it("marks which rows are reports, one character a row", () => {
	const rows = new Map<string, Row>([["a", { id: "a", kind: "assistant" }], ["j", job("j")], ["r", job("r", "Reminder")]]);
	expect(reportMask(["a", "j", "r", "missing"], (id) => rows.get(id))).toBe(".r..");
});

it("holds off a run while one of its reports is open or in focus, and folds it once the reader leaves", () => {
	const rows = [job("j1"), job("j2"), job("j3"), { id: "u1", kind: "user" }, job("j4"), job("j5"), job("j6")];
	const held = cardRuns(rows, new Set(["j2"]));
	expect(held.merged).toEqual(new Map([["j4", ["j4", "j5", "j6"]]]));
	expect(held.hidden.has("j2")).toBe(false);
	expect(cardRuns(rows, new Set()).merged.size).toBe(2);
});

it("spans a run's days in the locale's own way, with the year across one", () => {
	const at = (y: number, m: number, d: number) => new Date(y, m, d, 8).getTime();
	// ICU spaces a range with thin spaces: compared as plain ones.
	const runRange = (times: (number | undefined)[], locale?: string) => range(times, locale).replace(/\s/g, " ");
	expect(runRange([at(2026, 10, 21), at(2026, 10, 21)], "en-GB")).toBe("21 Nov");
	expect(runRange([at(2026, 10, 21), at(2026, 10, 19), undefined], "en-GB")).toBe("19 – 21 Nov");
	expect(runRange([at(2026, 10, 19), at(2026, 10, 21)], "en-US")).toBe("Nov 19 – 21");
	expect(runRange([at(2026, 10, 30), at(2026, 11, 2)], "en-GB")).toBe("30 Nov – 2 Dec");
	expect(runRange([at(2025, 10, 19), at(2026, 10, 19)], "en-GB")).toBe("19 Nov 2025 – 19 Nov 2026");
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
	expect(digest.range).toBe(range([at(19), at(21)]));
	expect(digest.mix).toBe("Top news brief at 8am ×3, Email the Remote jobs digest · latest: Floods close the N1");
	expect(runDigest([{ text: "" }, { text: "" }, { text: "" }]).mix).toBe("Scheduled job ×3");
});
