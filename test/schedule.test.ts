import { describe, expect, it } from "vitest";
import { pageText } from "../src/jobs/gate.ts";
import { entryToMessages } from "../src/memory/log.ts";
import { describeSchedule, localDay, localTime, nextMidnight, nextRun, scheduleProblem, zonedTime } from "../src/jobs/schedule.ts";

const DHAKA = "Asia/Dhaka"; // UTC+6, no DST
const NEW_YORK = "America/New_York";

describe("schedule times", () => {
	it("finds the next daily time in the zone", () => {
		const at = Date.UTC(2026, 9, 9, 1, 0); // 07:00 in Dhaka, a Friday
		expect(new Date(nextRun({ daily: "08:30" }, at, DHAKA)).toISOString()).toBe("2026-10-09T02:30:00.000Z");
		expect(new Date(nextRun({ daily: "06:00" }, at, DHAKA)).toISOString()).toBe("2026-10-10T00:00:00.000Z"); // passed today
		// Weekdays only (Mon-Fri): Friday 08:00 has passed, so the next is Monday.
		expect(new Date(nextRun({ daily: "06:00", days: [1, 2, 3, 4, 5] }, at, DHAKA)).toISOString()).toBe("2026-10-12T00:00:00.000Z");
	});

	it("runs an interval from the last run", () => {
		expect(nextRun({ every: 15 }, 1_000, DHAKA)).toBe(1_000 + 15 * 60_000);
	});

	it("keeps local times across a DST change", () => {
		// New York leaves DST on 2026-11-01: 09:00 is 13:00 UTC before and 14:00 UTC after.
		expect(new Date(nextRun({ daily: "09:00" }, Date.UTC(2026, 9, 31, 15), NEW_YORK)).toISOString()).toBe("2026-11-01T14:00:00.000Z");
		expect(new Date(zonedTime(2026, 10, 30, 9, 0, NEW_YORK)).toISOString()).toBe("2026-10-30T13:00:00.000Z");
		// 02:30 on 2026-03-08 doesn't exist there: it lands just after the gap.
		expect(new Date(zonedTime(2026, 3, 8, 2, 30, NEW_YORK)).getUTCHours()).toBe(7);
		// 01:30 on 2026-11-01 comes twice there: the first, still on summer time.
		expect(new Date(zonedTime(2026, 11, 1, 1, 30, NEW_YORK)).toISOString()).toBe("2026-11-01T05:30:00.000Z");
	});

	it("starts a day at its first moment where midnight repeats or is skipped", () => {
		// Amman went back from 01:00 to 00:00 on 2021-10-29: that midnight came at 21:00Z, and again at 22:00Z.
		expect(new Date(zonedTime(2021, 10, 29, 0, 0, "Asia/Amman")).toISOString()).toBe("2021-10-28T21:00:00.000Z");
		expect(new Date(nextMidnight(Date.UTC(2021, 9, 28, 12), "Asia/Amman")).toISOString()).toBe("2021-10-28T21:00:00.000Z");
		// Beirut went forward from 00:00 to 01:00 on 2026-03-29: the day began at 01:00, 22:00Z.
		expect(new Date(zonedTime(2026, 3, 29, 0, 0, "Asia/Beirut")).toISOString()).toBe("2026-03-28T22:00:00.000Z");
		expect(localDay(Date.UTC(2026, 2, 28, 22), "Asia/Beirut")).toBe("2026-03-29");
	});

	it("names the zone's day, time, and next midnight", () => {
		const at = Date.UTC(2026, 9, 9, 20, 15); // 02:15 on the 10th in Dhaka
		expect(localDay(at, DHAKA)).toBe("2026-10-10");
		expect(localTime(at, DHAKA)).toBe("2026-10-10 02:15");
		expect(new Date(nextMidnight(at, DHAKA)).toISOString()).toBe("2026-10-10T18:00:00.000Z");
	});

	it("refuses schedules that run too often or make no sense", () => {
		expect(scheduleProblem({ every: 15 }, true)).toBeUndefined();
		expect(scheduleProblem({ every: 14 }, true)).toContain("at least 15");
		expect(scheduleProblem({ every: 30 }, false)).toContain("at least 60");
		expect(scheduleProblem({ daily: "9:05" }, false)).toBeUndefined();
		expect(scheduleProblem({ daily: "24:00" }, false)).toContain("24-hour");
		expect(scheduleProblem({ daily: "09:00", days: [] }, false)).toContain("at least one");
		expect(scheduleProblem({ daily: "09:00", days: [7] }, false)).toContain("0 (Sunday)");
	});

	it("describes schedules plainly", () => {
		expect(describeSchedule({ every: 30 })).toBe("every 30 min");
		expect(describeSchedule({ every: 120 })).toBe("every 2 h");
		expect(describeSchedule({ daily: "08:00", days: [5, 1] })).toBe("daily at 08:00 (Mon, Fri)");
	});
});

describe("gate", () => {
	it("compares page text, not markup or scripts", () => {
		expect(pageText("<p>Hi&nbsp;<b>there</b></p><script>x=1</script><style>p{}</style><!-- c -->")).toBe("Hi there");
	});
});

describe("memory", () => {
	it("reads a job's report as pi-term's own words", () => {
		const entry = { id: 1, conversationId: 0, kind: "pt.job-report", data: { jobId: "a", title: "Status", text: " All green. ", at: 0 } };
		expect(entryToMessages(entry as never)).toEqual([{ kind: "talk", text: '(scheduled job "Status", reported on its own) All green.' }]);
	});
});
