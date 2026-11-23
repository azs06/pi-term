// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { receive } from "../../public/app/store/conversation.ts";
import { Row } from "../../public/app/ui/transcript/Rows.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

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

	it("renders a date pill on Main's agent report cards and ignores malformed out-of-range timestamps", () => {
		const at = new Date(2026, 10, 23, 8, 0).getTime();
		receive(
			{
				type: "snapshot",
				snapshot: {
					entries: [
						{ id: 1, kind: "pt.mention-answer", data: { name: "Writer", agentId: "a1", text: "Draft ready.", at } },
						{ id: 2, kind: "pt.job-report", data: { title: "Bad date job", text: "Hello", at: 8_640_000_000_000_001 } },
					],
				},
			},
			{ sync: true },
		);

		act(() => {
			root.render(createElement("ol", null, createElement(Row, { id: "1" }), createElement(Row, { id: "2" })));
		});

		const reportTime = host.querySelector(".item.report .report-head time.card-when");
		expect(reportTime).not.toBeNull();
		expect(reportTime?.getAttribute("dateTime")).toBe(new Date(at).toISOString());
		expect(reportTime?.textContent?.trim()).not.toBe("");
		expect(host.querySelector(".item.job time.card-when")).toBeNull();
	});

	it("updates mounted card dates across New Year midnight so existing and new cards agree", () => {
		vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 50));
		const at = new Date(2026, 11, 31, 2, 0).getTime();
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
		expect(beforeRollover).not.toContain("2026");

		act(() => {
			vi.advanceTimersByTime(15_000);
		});
		act(() => {
			root.render(createElement("ol", null, createElement(Row, { id: "10" }), createElement(Row, { id: "11" })));
		});

		const times = [...host.querySelectorAll(".item.job time.card-when")].map((el) => el.textContent);
		expect(times).toHaveLength(2);
		expect(times[0]).toContain("2026");
		expect(times[0]).toBe(times[1]);
	});

	it("includes the year on a past-year folded CardRun header to match its child cards", () => {
		const d1 = new Date(2025, 10, 19, 8, 0).getTime();
		const d2 = new Date(2025, 10, 20, 8, 0).getTime();
		const d3 = new Date(2025, 10, 21, 8, 0).getTime();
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
		expect(rangeText).toContain("2025");
		expect(childTimes.every((text) => text.includes("2025"))).toBe(true);
	});
});
