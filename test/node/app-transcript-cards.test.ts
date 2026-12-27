import { expect, it } from "vitest";
import { emptyState, reduce, transcript } from "../../public/app/state.js";
import { cardRuns as foldRuns, cardWhen, githubCardStatus, reportMask, RUN_MIN, runDigest, runRange as range, validTimestamp } from "../../public/app/ui/transcript/cards.ts";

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

it("always includes the date on every card, including today, and adds the year when it differs", () => {
	const now = new Date(2026, 10, 22, 12, 0).getTime();
	const today = new Date(2026, 10, 22, 8, 0).getTime();
	const before = new Date(2026, 10, 19, 9, 30).getTime();
	const lastYear = new Date(2025, 10, 19, 9, 30).getTime();
	const clock = (at: number, locale?: string) => new Date(at).toLocaleTimeString(locale ? [locale] : [], { hour: "2-digit", minute: "2-digit" });
	const day = (at: number, year: boolean, locale?: string) =>
		new Date(at).toLocaleDateString(locale ? [locale] : [], { day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}) });
	expect(cardWhen(today, now)).toBe(`${day(today, false)} ${clock(today)}`);
	expect(cardWhen(before, now)).toBe(`${day(before, false)} ${clock(before)}`);
	expect(cardWhen(lastYear, now)).toBe(`${day(lastYear, true)} ${clock(lastYear)}`);
	expect(cardWhen(today, now, "en-GB")).toBe(`${day(today, false, "en-GB")} ${clock(today, "en-GB")}`);
	expect(cardWhen(undefined, now)).toBe("");
	expect(cardWhen(0, now)).toBe("");
	expect(cardWhen(-1, now)).toBe("");
	expect(cardWhen(Number.NaN, now)).toBe("");
	expect(cardWhen(Number.POSITIVE_INFINITY, now)).toBe("");
	expect(cardWhen(8_640_000_000_000_001, now)).toBe("");
	expect(validTimestamp(8_640_000_000_000_001)).toBe(false);
	expect(validTimestamp(today)).toBe(true);
});

it("detects year changes in the displayed locale calendar (e.g. Persian New Year in March)", () => {
	// March 15, 2026 is Esfand 1404 in fa-IR; March 25, 2026 is Farvardin 1405.
	const mar15 = new Date(2026, 2, 15, 12, 0).getTime();
	const mar25 = new Date(2026, 2, 25, 12, 0).getTime();
	const faYear15 = new Intl.DateTimeFormat("fa-IR", { year: "numeric" }).format(new Date(mar15));
	const faYear25 = new Intl.DateTimeFormat("fa-IR", { year: "numeric" }).format(new Date(mar25));
	expect(faYear15).not.toBe(faYear25);
	expect(cardWhen(mar15, mar25, "fa-IR")).toContain(faYear15);
	expect(range([mar15, mar25], "fa-IR", mar25)).toContain(faYear15);
	expect(range([mar15, mar25], "fa-IR", mar25)).toContain(faYear25);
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

it("spans a run's days in the locale's own way, with the year across years or outside the current year", () => {
	const at = (y: number, m: number, d: number) => new Date(y, m, d, 8).getTime();
	const now = at(2026, 10, 23);
	// ICU spaces a range with thin spaces: compared as plain ones.
	const runRange = (times: (number | undefined)[], locale?: string) => range(times, locale, now).replace(/\s/g, " ");
	expect(runRange([at(2026, 10, 21), at(2026, 10, 21)], "en-GB")).toBe("21 Nov");
	expect(runRange([at(2026, 10, 21), at(2026, 10, 19), undefined], "en-GB")).toBe("19 – 21 Nov");
	expect(runRange([at(2026, 10, 19), at(2026, 10, 21)], "en-US")).toBe("Nov 19 – 21");
	expect(runRange([at(2026, 10, 30), at(2026, 11, 2)], "en-GB")).toBe("30 Nov – 2 Dec");
	expect(runRange([at(2025, 10, 19), at(2025, 10, 21)], "en-GB")).toBe("19 – 21 Nov 2025");
	expect(runRange([at(2025, 10, 19), at(2026, 10, 19)], "en-GB")).toBe("19 Nov 2025 – 19 Nov 2026");
	expect(runRange([undefined, Number.POSITIVE_INFINITY, 8_640_000_000_000_001])).toBe("");
});

it("sums up a run: how many, each job once with its count in first-seen order, and the newest report's first line", () => {
	const at = (d: number) => new Date(2026, 10, d, 8).getTime();
	const now = at(23);
	const digest = runDigest(
		[
			{ title: "Top news brief at 8am", text: "Top news brief, 19 Nov 2026", at: at(19) },
			{ title: "Email the Remote jobs digest", text: "Sent the digest.", at: at(19) },
			{ title: "Top news brief at 8am", text: "Top news brief, 20 Nov 2026", at: at(20) },
			{ title: "Top news brief at 8am", text: "## Floods close the N1\n\nMore.", at: at(21) },
		],
		now,
	);
	expect(digest.title).toBe("4 scheduled runs");
	expect(digest.range).toBe(range([at(19), at(21)], undefined, now));
	expect(digest.mix).toBe("Top news brief at 8am ×3, Email the Remote jobs digest · latest: Floods close the N1");
	expect(runDigest([{ text: "" }, { text: "" }, { text: "" }], now).mix).toBe("Scheduled job ×3");
});

it("carries timestamps on brief, project-notes, and agent report cards so their dates show too", () => {
	const at = new Date(2026, 10, 23, 8, 0).getTime();
	const state = reduce(emptyState(), {
		type: "snapshot",
		snapshot: {
			entries: [
				{
					id: 1,
					kind: "pi.user",
					model: [{ role: "user", content: "[pi-term, not the user: the user asked for a brief for their new agent Scout (a1b2c), from the New agent form]\n\nWrite a brief.", timestamp: at }],
				},
				{
					id: 2,
					kind: "pi.user",
					model: [{ role: "user", content: "[pi-term, not the user: the user asked, from its project page, for the notes on their project pi-term to be brought up to date]\n\nUpdate notes.", timestamp: at + 60_000 }],
				},
				{
					id: 3,
					kind: "pi.user",
					model: [{ role: "user", content: "[Message from agent Scout (a1b2c), not from the user · ref r1]\n\nFound 3 posts.", timestamp: at + 120_000 }],
				},
				{
					id: 4,
					kind: "pt.mention-answer",
					data: { name: "Writer", agentId: "a2", text: "Draft ready.", at: at + 180_000 },
				},
			],
		},
	});
	const items = transcript(state);
	expect(items).toMatchObject([
		{ kind: "brief", id: 1, at },
		{ kind: "brief", id: 2, at: at + 60_000 },
		{ kind: "report", id: 3, name: "Scout", at: at + 120_000 },
		{ kind: "report", id: 4, name: "Writer", at: at + 180_000 },
	]);
});

it("extracts CI and merged status pills from GitHub cards using event or legacy title fallback, leaving other cards unchanged", () => {
	expect(githubCardStatus({ kind: "github", title: "CI failed: Checks", event: "failed" })).toEqual({ tone: "failed", label: "CI failed", subject: "Checks" });
	expect(githubCardStatus({ kind: "github", title: "CI passes again: Checks", event: "passed" })).toEqual({ tone: "passed", label: "CI passed", subject: "Checks" });
	expect(githubCardStatus({ kind: "github", title: "CI failed", event: "failed" })).toEqual({ tone: "failed", label: "CI failed", subject: "" });
	expect(githubCardStatus({ kind: "github", title: "PR #400 merged", event: "merged" })).toEqual({ tone: "merged", label: "Merged", subject: "PR #400" });
	expect(githubCardStatus({ kind: "github", title: "Merged", event: "merged" })).toEqual({ tone: "merged", label: "Merged", subject: "" });
	// Older entries written before `event` was stored fall back to the webhook title format.
	expect(githubCardStatus({ kind: "github", title: "CI failed: Vercel: build" })).toEqual({ tone: "failed", label: "CI failed", subject: "Vercel: build" });
	expect(githubCardStatus({ kind: "github", title: "CI passes again: Tests" })).toEqual({ tone: "passed", label: "CI passed", subject: "Tests" });
	expect(githubCardStatus({ kind: "github", title: "PR #400 merged" })).toEqual({ tone: "merged", label: "Merged", subject: "PR #400" });
	// Other GitHub events and non-GitHub cards keep their original title.
	expect(githubCardStatus({ kind: "github", title: "PR #7 closed", event: "closed" })).toBeUndefined();
	expect(githubCardStatus({ kind: "github", title: "Review on PR #4: alice requested changes", event: "changes_requested" })).toBeUndefined();
	expect(githubCardStatus({ kind: "github", title: "CI failed: Checks", event: "commented" })).toBeUndefined();
	expect(githubCardStatus({ kind: "github", title: "PR #7 merged", event: "commented" })).toBeUndefined();
	expect(githubCardStatus({ kind: "job", title: "CI failed: Checks", event: "failed" })).toBeUndefined();
	expect(githubCardStatus({ kind: "job", title: "PR #400 merged", event: "merged" })).toBeUndefined();

	const opened = reduce(emptyState(), { type: "opened", conversationId: 2, kind: "session", title: "Work" });
	const state = reduce(opened, {
		type: "snapshot",
		conversationId: 2,
		snapshot: {
			entries: [
				{ id: 1, kind: "pt.github-event", data: { repo: "azs06/pi-term", title: "CI failed: Checks", text: "Checks failed.", url: "https://github.com/azs06/pi-term/runs/1", at: 1000, event: "failed" } },
				{ id: 2, kind: "pt.github-event", data: { repo: "azs06/pi-term", title: "PR #7 merged", text: "Merged.", url: "https://github.com/azs06/pi-term/pull/7", at: 2000, event: "merged" } },
			],
		},
	});
	expect(transcript(state)).toMatchObject([
		{ kind: "github", id: 1, title: "CI failed: Checks", event: "failed" },
		{ kind: "github", id: 2, title: "PR #7 merged", event: "merged" },
	]);
});

it("keeps a partial answer and explains why it stopped", () => {
	const opened = reduce(emptyState(), { type: "opened", conversationId: 2, kind: "session", title: "Work" });
	const message = { role: "assistant", content: [{ type: "text", text: "Halfway through" }], stopReason: "length" };
	const state = reduce(opened, { type: "snapshot", conversationId: 2, snapshot: { entries: [{ id: 1, kind: "pi.assistant", model: [message] }] } });
	expect(transcript(state)).toMatchObject([
		{ kind: "assistant", text: "Halfway through" },
		{ kind: "error", title: "The reply was cut off", hint: expect.stringContaining("output limit") },
	]);
});
