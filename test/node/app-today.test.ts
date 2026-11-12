import { expect, it } from "vitest";
import { jobLine, when } from "../../public/app/ui/pages/when.ts";

// Thu 12 Nov 2026, 15:12 in Dhaka (UTC+6).
const now = Date.UTC(2026, 10, 12, 9, 12);
const zone = "Asia/Dhaka";

it("writes a time on Today one way: the time alone today, else the weekday and date too, in the user's locale", () => {
	expect(when(Date.UTC(2026, 10, 12, 9, 12), zone, now, "en-US")).toBe("3:12 PM");
	expect(when(Date.UTC(2026, 10, 13, 3, 0), zone, now, "en-US")).toBe("Fri, Nov 13, 9:00 AM");
	expect(when(Date.UTC(2026, 10, 13, 3, 0), zone, now, "en-GB")).toMatch(/^Fri,? 13 Nov,? 0?9:00$/);
	// Today is the agent's zone's day: 23:30 UTC on the 12th is already the 13th in Dhaka.
	expect(when(Date.UTC(2026, 10, 12, 23, 30), zone, Date.UTC(2026, 10, 13, 1, 0), "en-US")).toBe("5:30 AM");
});

it("draws a job's line from its fields, not the server's own times", () => {
	const job = {
		id: "j1",
		title: "Kyoto daily weather brief",
		summary: 'j1: "Kyoto daily weather brief", daily at 08:00, runs every time; web and GitHub only; next Fri 13 Nov 08:00; last ok Thu 12 Nov 08:00 ($0.0021)',
		status: "active",
		nextAt: Date.UTC(2026, 10, 13, 2, 0),
		last: { at: Date.UTC(2026, 10, 12, 2, 0), outcome: "ok" },
	};
	expect(jobLine(job, zone, now, "en-US")).toBe("daily at 08:00, runs every time · web and GitHub only · next Fri, Nov 13, 8:00 AM · last ok 8:00 AM");
	expect(jobLine({ ...job, status: "paused", last: undefined }, zone, now, "en-US")).toBe("daily at 08:00, runs every time · web and GitHub only · paused");
	// A summary in another shape is shown as it came, past its id.
	expect(jobLine({ ...job, summary: "j1: something else" }, zone, now, "en-US")).toBe("something else");
});
