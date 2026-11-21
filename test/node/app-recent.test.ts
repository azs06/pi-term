import { expect, it } from "vitest";
import type { ActivityEvent } from "../../public/app/store/activity.ts";
import { outcomeTone, pastDayLabel, recentDays } from "../../public/app/ui/pages/recent.ts";

// Fri 20 Nov 2026, 21:00 in Dhaka (UTC+6).
const now = Date.UTC(2026, 10, 20, 15, 0);
const zone = "Asia/Dhaka";
const hour = 3_600_000;
const event = (id: string, at: number, kind: ActivityEvent["kind"], outcome: ActivityEvent["outcome"], extra: Partial<ActivityEvent> = {}): ActivityEvent => ({ id, at, kind, outcome, title: id, text: "", ...extra });

it("names past days Today, Yesterday, then the weekday and date", () => {
	expect(pastDayLabel(now - hour, zone, now, "en-US")).toBe("Today");
	expect(pastDayLabel(now - 24 * hour, zone, now, "en-US")).toBe("Yesterday");
	expect(pastDayLabel(now - 72 * hour, zone, now, "en-US")).toBe("Tuesday, Nov 17");
});

it("groups by day, leaves quiet runs out, and folds a day's merges in one repo into one line", () => {
	const events = [
		event("m3", now - 1 * hour, "pr", "merged", { repo: "azs06/pi-term", pr: 255 }),
		event("ci", now - 2 * hour, "ci", "failed", { repo: "azs06/pi-term", branch: "pi/x" }),
		event("m2", now - 3 * hour, "pr", "merged", { repo: "azs06/pi-term", pr: 254 }),
		event("q", now - 4 * hour, "job", "quiet", { jobId: "j" }),
		event("c1", now - 5 * hour, "pr", "closed", { repo: "azs06/pi-term", pr: 250 }),
		event("other", now - 6 * hour, "pr", "merged", { repo: "me/blog", pr: 3 }),
		event("r", now - 26 * hour, "job", "reported", { jobId: "j" }),
	];
	const days = recentDays(events, zone, now, "en-US");
	expect(days.map((day) => day.label)).toEqual(["Today", "Yesterday"]);
	expect(days[0]!.rows.map((row) => (row.kind === "fold" ? `fold:${row.title}:${row.events.map((e) => e.id).join(",")}` : row.event.id))).toEqual(["fold:pi-term · 2 PRs merged, 1 closed:m3,m2,c1", "ci", "other"]);
	expect(days[1]!.rows.map((row) => (row.kind === "event" ? row.event.id : ""))).toEqual(["r"]);
});

it("marks each outcome: passed things a tick, failures a cross, changes asked a ring, the rest none", () => {
	expect(outcomeTone(event("a", 0, "pr", "merged"))).toBe("ok");
	expect(outcomeTone(event("a", 0, "ci", "failed"))).toBe("fail");
	expect(outcomeTone(event("a", 0, "job", "paused"))).toBe("fail");
	expect(outcomeTone(event("a", 0, "review", "changes_requested"))).toBe("wait");
	expect(outcomeTone(event("a", 0, "review", "commented"))).toBeUndefined();
	expect(outcomeTone(event("a", 0, "pr", "closed"))).toBeUndefined();
});
