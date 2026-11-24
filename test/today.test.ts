import { describe, expect, it } from "vitest";
import { localDate } from "../src/jobs/schedule.ts";
import { todayExtension, todayText } from "../src/today.ts";

const DHAKA = "Asia/Dhaka"; // UTC+6, no DST

describe("today's date in the prompt", () => {
	it("is the zone's day, not UTC's: 01:30 in Dhaka is still the day before in UTC", () => {
		const at = Date.UTC(2026, 10, 23, 19, 30); // Tuesday 01:30 in Dhaka
		expect(todayText(at, DHAKA)).toMatch(/^Today is Tuesday 2026-11-24 \(Asia\/Dhaka\)\. /);
		expect(todayText(at, "UTC")).toMatch(/^Today is Monday 2026-11-23 \(UTC\)\. /);
		expect(todayText(at, DHAKA)).toContain('"now", "latest", "current" and "this year" mean as of today');
	});

	it("names no time, so it is the same all day and changes at the zone's midnight", () => {
		const morning = Date.UTC(2026, 10, 23, 18, 0); // 00:00 Tuesday in Dhaka
		const night = Date.UTC(2026, 10, 24, 17, 59); // 23:59 Tuesday
		expect(todayText(night, DHAKA)).toBe(todayText(morning, DHAKA));
		expect(todayText(night + 60_000, DHAKA)).toContain("Wednesday 2026-11-25");
		expect(todayText(morning, DHAKA)).not.toMatch(/\d{1,2}:\d{2}/);
	});

	it("reads the clock it is given at each render", async () => {
		let now = Date.UTC(2026, 10, 23, 17, 0); // 23:00 Monday in Dhaka
		const [section] = todayExtension(DHAKA, () => now).sections!;
		const render = () => section!.render({} as never, {} as never);
		expect(section!.key).toBe("today");
		expect(await render()).toContain("Monday 2026-11-23");
		now += 2 * 3_600_000;
		expect(await render()).toContain("Tuesday 2026-11-24");
	});

	it("spells the day with its weekday", () => {
		expect(localDate(Date.UTC(2026, 9, 9, 20, 0), DHAKA)).toBe("Saturday 2026-10-10");
		expect(localDate(Date.UTC(2026, 6, 15, 3, 0), "America/New_York")).toBe("Tuesday 2026-07-14");
	});
});
