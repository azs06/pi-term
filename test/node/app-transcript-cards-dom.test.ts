// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { receive } from "../../public/app/store/conversation.ts";
import { Row } from "../../public/app/ui/transcript/Rows.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const localYear = (date: Date) => new Intl.DateTimeFormat(undefined, { year: "numeric" }).format(date);

/** Find the first day in 2026 whose following calendar day starts a new year in the active runtime locale/calendar. */
function findYearBoundary(): { lastDay: Date; nextDay: Date; oldYear: string; newYear: string } {
	const base = new Date(2026, 0, 1, 12, 0);
	for (let offset = 0; offset < 400; offset++) {
		const lastDay = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset, 12, 0);
		const nextDay = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset + 1, 12, 0);
		const oldYear = localYear(lastDay);
		const newYear = localYear(nextDay);
		if (oldYear !== newYear) return { lastDay, nextDay, oldYear, newYear };
	}
	throw new Error("Could not find a calendar year boundary within 400 days");
}

describe("Transcript card dates in the DOM", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 10, 23, 20, 0));
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		host.remove();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("renders a date pill on Main's agent report cards, strips leading + on expanded years, and ignores out-of-range timestamps", () => {
		const at = new Date(2026, 10, 23, 8, 0).getTime();
		const expandedYearAt = Date.UTC(10_000, 0, 1, 0, 0);
		receive(
			{
				type: "snapshot",
				snapshot: {
					entries: [
						{ id: 1, kind: "pt.mention-answer", data: { name: "Writer", agentId: "a1", text: "Draft ready.", at } },
						{ id: 2, kind: "pt.job-report", data: { title: "Bad date job", text: "Hello", at: 8_640_000_000_000_001 } },
						{ id: 3, kind: "pt.job-report", data: { title: "Far future job", text: "Hello", at: expandedYearAt } },
					],
				},
			},
			{ sync: true },
		);

		act(() => {
			root.render(createElement("ol", null, createElement(Row, { id: "1" }), createElement(Row, { id: "2" }), createElement(Row, { id: "3" })));
		});

		const reportTime = host.querySelector(".item.report .report-head .report-meta time.card-when");
		expect(reportTime).not.toBeNull();
		expect(reportTime?.getAttribute("dateTime")).toBe(new Date(at).toISOString());
		expect(reportTime?.textContent?.trim()).not.toBe("");

		const jobTimes = [...host.querySelectorAll(".item.job time.card-when")];
		expect(jobTimes).toHaveLength(1);
		expect(jobTimes[0]?.getAttribute("dateTime")).toBe("010000-01-01T00:00:00.000Z");
	});

	it("updates mounted card dates across calendar year rollover even when another card mounts between midnight and the timer callback", () => {
		const { lastDay, oldYear } = findYearBoundary();
		vi.setSystemTime(new Date(lastDay.getFullYear(), lastDay.getMonth(), lastDay.getDate(), 23, 59, 50));
		const at = new Date(lastDay.getFullYear(), lastDay.getMonth(), lastDay.getDate(), 2, 0).getTime();
		receive(
			{
				type: "snapshot",
				snapshot: {
					entries: [
						{ id: 10, kind: "pt.job-report", data: { title: "Morning brief", text: "News", at } },
						{ id: 11, kind: "pt.job-report", data: { title: "Second brief", text: "More news", at } },
					],
				},
			},
			{ sync: true },
		);

		act(() => {
			root.render(createElement("ol", null, createElement(Row, { id: "10" })));
		});
		const beforeRollover = host.querySelector(".item.job time.card-when")?.textContent ?? "";
		expect(beforeRollover).not.toContain(oldYear);

		// Move past midnight (10s + 50ms) BEFORE the scheduled midnight callback (+100ms) and mount a second card:
		// neither card should tear, and mounting the second card must not swallow the pending rollover update.
		act(() => {
			vi.advanceTimersByTime(10_050);
		});
		act(() => {
			root.render(createElement("ol", null, createElement(Row, { id: "10" }), createElement(Row, { id: "11" })));
		});
		const midTransition = [...host.querySelectorAll(".item.job time.card-when")].map((el) => el.textContent);
		expect(midTransition).toHaveLength(2);
		expect(midTransition[0]).toBe(midTransition[1]);

		// Now let the scheduled midnight callback fire: both cards must update together and include the prior year.
		act(() => {
			vi.advanceTimersByTime(1_000);
		});
		const afterRollover = [...host.querySelectorAll(".item.job time.card-when")].map((el) => el.textContent);
		expect(afterRollover).toHaveLength(2);
		expect(afterRollover[0]).toContain(oldYear);
		expect(afterRollover[0]).toBe(afterRollover[1]);
	});

	it("includes the year on a past-year folded CardRun header to match all of its child cards", () => {
		const d1 = new Date(2025, 10, 19, 8, 0).getTime();
		const d2 = new Date(2025, 10, 20, 8, 0).getTime();
		const d3 = new Date(2025, 10, 21, 8, 0).getTime();
		const expectedYear = localYear(new Date(d1));
		receive(
			{
				type: "snapshot",
				snapshot: {
					entries: [
						{ id: 20, kind: "pt.job-report", data: { title: "Brief", text: "One", at: d1 } },
						{ id: 21, kind: "pt.job-report", data: { title: "Brief", text: "Two", at: d2 } },
						{ id: 22, kind: "pt.job-report", data: { title: "Brief", text: "Three", at: d3 } },
					],
				},
			},
			{ sync: true },
		);

		act(() => {
			root.render(createElement("ol", null, createElement(Row, { id: "20", run: "20 21 22" })));
		});

		const rangeText = host.querySelector(".card-run-range")?.textContent ?? "";
		const childTimes = [...host.querySelectorAll(".card-run-rows time.card-when")].map((el) => el.textContent ?? "");
		expect(rangeText).toContain(expectedYear);
		expect(childTimes).toHaveLength(3);
		expect(childTimes.every((text) => text.includes(expectedYear))).toBe(true);
	});
});
