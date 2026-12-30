import { describe, expect, it } from "vitest";
import {
	agentEditRows,
	agentFormFields,
	agentPayload,
	agentProposalRows,
	agentState,
	agentStatusLine,
	cardWait,
	// @ts-expect-error plain JS module shared with the browser
} from "../../public/app/state.js";

const choices = [{ value: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5" }];
const proposed = {
	name: "Inbox manager",
	avatar: "I",
	color: "blue",
	purpose: "Sort new mail; draft replies, never send.",
	model: { provider: "anthropic", modelId: "claude-sonnet-5-5" },
	extensions: ["connectors", "reminders"],
	connectors: ["gmail"],
	dailyUsd: 0.5,
	runsPerDay: 24,
	whenMacSleeps: "fallback",
	shareUserMd: true,
	brief: "Replies to investors within a day.",
};

describe("a proposed agent's card", () => {
	it("has the mockup's rows: Model, Runs, Tools as chips, Limits and Preferences", () => {
		expect(agentProposalRows(proposed, choices)).toEqual([
			{ label: "Model", text: "Claude Sonnet 5.5" },
			{ label: "Runs", text: "When you message it" },
			{ label: "Tools", chips: ["Connectors", "Reminders", "gmail"] },
			{ label: "Limits", text: "$0.50 a day · 24 runs a day" },
			{ label: "Preferences", text: "Shares your USER.md" },
		]);
	});

	it("says where one with a shell works", () => {
		const works = (agent: object) => agentProposalRows({ ...proposed, ...agent }, choices).find((row: { label: string }) => row.label === "Works on")?.text;
		expect(works({ extensions: ["claude-code"], place: "cloud" })).toBe("Cloud workspace");
		expect(works({ extensions: ["coding-tools"], place: "cloud" })).toBe("Cloud workspace");
		expect(works({ extensions: ["coding-tools"] })).toBe("Primary machine");
		expect(works({ place: "cloud" })).toBeUndefined();
	});

	it("names the default model when Main gives none", () => {
		const { model: _model, ...unset } = proposed;
		expect(agentProposalRows(unset, choices)[0]).toEqual({ label: "Model", text: "The default model" });
	});

	it("says no limit, no tools, waiting for the Mac, an unshared USER.md, and a model the picker lacks by its id", () => {
		const rows = agentProposalRows({ ...proposed, model: { provider: "x", modelId: "y-1" }, extensions: [], connectors: [], dailyUsd: null, runsPerDay: 1, whenMacSleeps: "wait", shareUserMd: false }, choices);
		expect(rows).toEqual([
			{ label: "Model", text: "y-1" },
			{ label: "Runs", text: "When you message it" },
			{ label: "Tools", text: "None" },
			{ label: "Limits", text: "No spend limit · 1 run a day · waits for the Mac" },
			{ label: "Preferences", text: "Doesn't share your USER.md" },
		]);
	});

	it("says a proposed schedule in the Runs row, and Edit's form keeps it", () => {
		const scheduled = { ...proposed, schedule: { every: 120 }, gate: { url: "https://x.dev" }, scheduleText: "Every 2 h, when https://x.dev changes" };
		expect(agentProposalRows(scheduled, choices)[1]).toEqual({ label: "Runs", text: "Every 2 hours, when https://x.dev changes" });
		const fields = agentFormFields(scheduled);
		expect(fields).toMatchObject({ runs: "every", everyCount: "2", everyUnit: "hours", watch: "https://x.dev" });
		expect(agentPayload(fields).body).toMatchObject({ schedule: { every: 120 }, gate: { url: "https://x.dev" } });
		expect(agentProposalRows({ ...proposed, schedule: null, gate: null }, choices)[1]).toEqual({ label: "Runs", text: "When you message it" });
	});

	it("prefills the New agent form (Edit), whose payload keeps Main's choices and asks Main for no brief", () => {
		const fields = agentFormFields(proposed);
		expect(fields).toMatchObject({ name: "Inbox manager", model: "anthropic/claude-sonnet-5-5", extensions: ["connectors", "reminders"], dailyUsd: "0.50", runsPerDay: "24", noDailyLimit: false });
		expect(fields.briefFromMain).toBeUndefined();
		const { body } = agentPayload(fields);
		expect(body).toMatchObject({ name: "Inbox manager", color: "blue", dailyUsd: 0.5, runsPerDay: 24 });
		expect(body).not.toHaveProperty("briefFromMain");
	});
});

describe("a proposed edit's card", () => {
	it("is a diff of the settings it changes, in the card's words", () => {
		const edit = {
			agentId: "a1",
			name: "Reddit scout",
			before: { dailyUsd: 0.5, extensions: ["web"], connectors: [], model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, runsPerDay: 24 },
			after: { dailyUsd: null, extensions: ["web", "browser"], connectors: ["gmail"], model: { provider: "x", modelId: "y" }, runsPerDay: 48 },
		};
		expect(agentEditRows(edit, choices)).toEqual([
			{ label: "A day, at most", before: "$0.50 a day", after: "No spend limit" },
			{ label: "Tools", before: "Web", after: "Web, Browser" },
			{ label: "Connectors", before: "None", after: "gmail" },
			{ label: "Model", before: "Claude Sonnet 5.5", after: "y" },
			{ label: "Runs a day", before: "24 runs a day", after: "48 runs a day" },
		]);
		expect(agentEditRows({ before: { purpose: "Scout" }, after: { purpose: "Scout and post" } })).toEqual([{ label: "What it's for", before: "Scout", after: "Scout and post" }]);
	});

	it("has one Runs row for a changed schedule or watch, in the words settings uses", () => {
		const added = { before: { schedule: null, gate: null, scheduleText: "When you message it" }, after: { schedule: { daily: "08:00", days: [1, 2, 3, 4, 5] }, gate: { url: "https://x.dev" }, scheduleText: "Daily at 08:00 (Mon, Tue, Wed, Thu, Fri), when https://x.dev changes" } };
		expect(agentEditRows(added)).toEqual([{ label: "Runs", before: "When you message it", after: "Every day at 8:00, Mon–Fri, when https://x.dev changes" }]);
		const watch = { before: { gate: null, scheduleText: "Every 2 h" }, after: { gate: { github: "/repos/o/r" }, scheduleText: "Every 2 h, when GitHub /repos/o/r changes" } };
		expect(agentEditRows(watch, [], { schedule: { every: 120 }, gate: null })).toEqual([{ label: "Runs", before: "Every 2 hours", after: "Every 2 hours, when GitHub /repos/o/r changes" }]);
		// Without the agent at hand, the server's words.
		expect(agentEditRows(watch)).toEqual([{ label: "Runs", before: "Every 2 h", after: "Every 2 h, when GitHub /repos/o/r changes" }]);
		expect(agentEditRows({ before: { ...added.before, runsPerDay: 24 }, after: { ...added.after, runsPerDay: 48 } }).map((row: { label: string }) => row.label)).toEqual(["Runs a day", "Runs"]);
	});

	it("leaves the agent's row saying what it is doing: Main's proposal holds nobody's task", () => {
		const row = { id: 7, kind: "agent", title: "Reddit scout", updatedAt: 1, pinned: false, busy: false, agent: { id: "a1", name: "Reddit scout", avatar: "", paused: false } };
		expect(agentState(row, [{ id: "agent:abc", kind: "agent", edit: { agentId: "a1" } }])).toBeUndefined();
		expect(agentState(row, [{ id: "agent:def", kind: "agent", agent: proposed }])).toBeUndefined();
	});
});

it("says when Main paused an agent", () => {
	expect(agentStatusLine({ id: "a1", name: "x", avatar: "", paused: true, pausedReason: "main" })).toBe("Paused by Main");
	expect(agentStatusLine({ id: "a1", name: "x", avatar: "", paused: true, pausedReason: "user" })).toBe("Paused");
});

it("times a proposal card's day from now, so one opened late in its day doesn't wait another day", () => {
	const at = Date.UTC(2026, 9, 20, 8);
	const card = { at, expiresAt: at + 24 * 3_600_000 };
	expect(cardWait(card, at + 23 * 3_600_000)).toBe(3_600_000);
	expect(cardWait(card, at + 25 * 3_600_000)).toBe(0);
});
