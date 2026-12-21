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

	it("renders tinted CI and merged status pills on GitHub cards while leaving other GitHub cards unchanged", () => {
		const at = new Date(2026, 10, 23, 17, 26).getTime();
		receive({ type: "opened", conversationId: 2, kind: "session", title: "Work" }, { sync: true });
		receive(
			{
				type: "snapshot",
				conversationId: 2,
				snapshot: {
					entries: [
						{ id: 30, kind: "pt.github-event", data: { repo: "azs06/pi-term", title: "CI failed: Checks", text: "Checks failed on pi/x.", url: "https://github.com/azs06/pi-term/runs/1", at, event: "failed" } },
						{ id: 31, kind: "pt.github-event", data: { repo: "azs06/pi-term", title: "CI passes again: Checks", text: "Checks passes again on pi/x.", url: "https://github.com/azs06/pi-term/runs/2", at: at + 60_000, event: "passed" } },
						{ id: 32, kind: "pt.github-event", data: { repo: "azs06/pi-term", title: "PR #400 merged", text: '#400 "Fix" was merged.', url: "https://github.com/azs06/pi-term/pull/400", at: at + 120_000, event: "merged" } },
						{ id: 33, kind: "pt.github-event", data: { repo: "azs06/pi-term", title: "PR #7 closed", text: '#7 "Old" was closed without merging.', url: "https://github.com/azs06/pi-term/pull/7", at: at + 180_000, event: "closed" } },
					],
				},
			},
			{ sync: true },
		);

		act(() => {
			root.render(createElement("ol", null, createElement(Row, { id: "30" }), createElement(Row, { id: "31" }), createElement(Row, { id: "32" }), createElement(Row, { id: "33" })));
		});

		const rows = [...host.querySelectorAll(".item.github")];
		expect(rows).toHaveLength(4);

		const failPill = rows[0]?.querySelector(".card-status");
		expect(failPill?.getAttribute("data-tone")).toBe("failed");
		expect(failPill?.textContent?.trim()).toBe("CI failed");
		expect(rows[0]?.querySelector(".item-label")?.textContent).toBe("Checks");

		const passPill = rows[1]?.querySelector(".card-status");
		expect(passPill?.getAttribute("data-tone")).toBe("passed");
		expect(passPill?.textContent?.trim()).toBe("CI passed");
		expect(rows[1]?.querySelector(".item-label")?.textContent).toBe("Checks");

		const mergedPill = rows[2]?.querySelector(".card-status");
		expect(mergedPill?.getAttribute("data-tone")).toBe("merged");
		expect(mergedPill?.textContent?.trim()).toBe("Merged");
		expect(rows[2]?.querySelector(".item-label")?.textContent).toBe("PR #400");

		expect(rows[3]?.querySelector(".card-status")).toBeNull();
		expect(rows[3]?.querySelector(".item-label")?.textContent).toBe("PR #7 closed");

		// Restore main conversation focus for any subsequent tests.
		act(() => {
			receive({ type: "opened", conversationId: 1, kind: "main", title: "" }, { sync: true });
		});
	});

	it("renders messages from Main and other agents in an agent chat as full report cards with avatar, time, and Open chat link", () => {
		const at = new Date(2026, 10, 23, 18, 10).getTime();
		location.hash = "#c/9";
		receive(
			{
				type: "summaries",
				list: [
					{ id: 1, kind: "main", title: "", name: "Main", face: "pip", updatedAt: at, pinned: false, busy: false },
					{ id: 8, kind: "agent", title: "Scout", updatedAt: at, pinned: false, busy: false, agent: { id: "a1scout", name: "Scout", avatar: "🔭", color: "blue", paused: false } },
					{ id: 9, kind: "agent", title: "Factory Growth", updatedAt: at, pinned: false, busy: false, agent: { id: "a9fg", name: "Factory Growth", avatar: "📈", color: "green", paused: false } },
				],
			},
			{ sync: true },
		);
		receive({ type: "opened", conversationId: 9, kind: "agent", title: "Factory Growth" }, { sync: true });
		receive(
			{
				type: "snapshot",
				conversationId: 9,
				snapshot: {
					entries: [
						{
							id: 40,
							kind: "pi.user",
							model: [{ role: "user", content: [{ type: "text", text: "[Message from agent Main (main), not from the user · ref 1:t1]\n\nDrafted the page." }], timestamp: at }],
						},
						{
							id: 41,
							kind: "pt.mention-answer",
							data: { name: "Scout", agentId: "a1scout", text: "Found **two** posts.", at: at + 60_000 },
						},
						{
							id: 42,
							kind: "pi.user",
							model: [{ role: "user", content: [{ type: "text", text: "[Message from agent Factory Growth (a9fg), not from the user · ref 9:t2]\n\nSelf note." }], timestamp: at + 120_000 }],
						},
					],
				},
			},
			{ sync: true },
		);

		act(() => {
			root.render(createElement("ol", null, createElement(Row, { id: "40" }), createElement(Row, { id: "41" }), createElement(Row, { id: "42" })));
		});

		const rows = [...host.querySelectorAll(".item.agent-message")];
		expect(rows).toHaveLength(3);

		const mainCard = rows[0]?.querySelector(".report-card");
		expect(mainCard).not.toBeNull();
		expect(mainCard?.querySelector(".report-title")?.textContent).toBe("From Main");
		expect(mainCard?.querySelector(".report-tile")?.getAttribute("data-face")).toBe("pip");
		expect(mainCard?.querySelector(".report-meta time.card-when")?.getAttribute("dateTime")).toBe(new Date(at).toISOString());
		const mainOpen = mainCard?.querySelector<HTMLAnchorElement>("a.report-open");
		expect(mainOpen?.getAttribute("href")).toBe("#agent");
		expect(mainOpen?.hasAttribute("hidden")).toBe(false);
		expect(mainCard?.querySelector(".report-body")?.textContent?.trim()).toBe("Drafted the page.");

		// Its handoff's state (the `handoffs` frame, by the message's ref) shows in its head once there is one.
		expect(mainCard?.querySelector(".handoff-state")).toBeNull();
		act(() => {
			receive({ type: "handoffs", list: [{ id: "1:t1", from: { id: "main", name: "Main" }, to: { id: "a9fg", name: "Factory Growth" }, status: "completed", reached: true, createdAt: at, updatedAt: at, deadline: at }] }, { sync: true });
		});
		const handed = [...host.querySelectorAll(".item.agent-message")];
		expect(handed[0]?.getAttribute("data-handoff")).toBe("completed");
		expect(handed[0]?.querySelector(".report-meta .handoff-state")?.textContent).toBe("completed");
		expect(handed[1]?.querySelector(".handoff-state")).toBeNull();

		const scoutCard = rows[1]?.querySelector(".report-card");
		expect(scoutCard?.querySelector(".report-title")?.textContent).toBe("Scout answered");
		expect(scoutCard?.querySelector("a.report-open")?.getAttribute("href")).toBe("#c/8");
		expect(scoutCard?.querySelector(".report-body strong")?.textContent).toBe("two");

		// A card whose sender is the focused chat hides Open chat and is not marked openable.
		const selfCard = rows[2]?.querySelector(".report-card");
		expect(selfCard?.querySelector(".report-head")?.hasAttribute("data-openable")).toBe(false);
		expect(selfCard?.querySelector("a.report-open")?.hasAttribute("hidden")).toBe(true);

		// Clicking Open chat on Main's card navigates via goToChat without leaving #agent in the URL.
		act(() => {
			mainOpen?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
		});
		expect(location.hash).toBe("");

		act(() => {
			receive({ type: "handoffs", list: [] }, { sync: true });
			receive({ type: "summaries", list: [] }, { sync: true });
			receive({ type: "opened", conversationId: 1, kind: "main", title: "" }, { sync: true });
		});
	});

	it("redraws a card already on screen when only its handoff's state changes", () => {
		const frame = (status: string) => ({ type: "handoffs", list: [{ id: "1:t1", from: { id: "main", name: "Main" }, to: { id: "a9fg", name: "Growth" }, status, reached: true, createdAt: 1, updatedAt: 1, deadline: 1 }] });
		receive({ type: "opened", conversationId: 9, kind: "agent", title: "Growth" }, { sync: true });
		receive(
			{ type: "snapshot", conversationId: 9, snapshot: { entries: [{ id: 50, kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: "[Message from agent Main (main), not from the user · ref 1:t1]\n\nDraft it." }] }] }] } },
			{ sync: true },
		);
		act(() => root.render(createElement("ol", null, createElement(Row, { id: "50" }))));
		const state = () => host.querySelector(".handoff-state")?.textContent ?? "";
		expect(state()).toBe("");
		act(() => void receive(frame("working"), { sync: true }));
		expect(state()).toContain("working");
		act(() => void receive(frame("completed"), { sync: true }));
		expect(state()).toContain("completed");
		act(() => {
			receive({ type: "handoffs", list: [] }, { sync: true });
			receive({ type: "opened", conversationId: 1, kind: "main", title: "" }, { sync: true });
		});
	});
});
