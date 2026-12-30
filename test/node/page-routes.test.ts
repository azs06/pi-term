import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { agentPageHash, leavesPage, pageIdentity, parseRoute, settingsHash, setupTarget, unsavedWords } from "../../public/app/state.js";

const known = { views: ["agent", "files", "today", "artifacts", "memory", "usage"], pages: ["diff", "changes"] };

describe("Settings' URL", () => {
	it("builds each URL as it reads it back", () => {
		for (const [section, plugin] of [["general"], ["models"], ["skills"], ["connectors"], ["runners"], ["sandbox"], ["approvals"], ["token"], ["integration", "hn"]]) {
			const hash = settingsHash(section, plugin);
			expect(parseRoute(hash, known)).toEqual({ kind: "settings", section, ...(plugin ? { plugin } : {}) });
		}
		expect(settingsHash("general")).toBe("#settings");
		expect(settingsHash("runners")).toBe("#settings/runners");
		expect(settingsHash("integration", "x")).toBe("#settings/connectors/x");
		// The setup chip's link and the page's own are the same URL.
		expect(setupTarget(settingsHash("integration", "x"))).toBe("x");
		expect(settingsHash("nope")).toBe("#settings");
	});
});

describe("an agent's page", () => {
	it("names its two tabs, its old edit link (put right by the app), and the New agent form, from Main's card or not", () => {
		expect(parseRoute("#a/a92ce", known)).toEqual({ kind: "agent-page", id: "a92ce", tab: "profile" });
		expect(parseRoute("#a/a92ce/configure", known)).toEqual({ kind: "agent-page", id: "a92ce", tab: "configure" });
		expect(parseRoute("#a/a92ce/edit", known)).toEqual({ kind: "agent-page", id: "a92ce", tab: "profile", legacy: true });
		expect(parseRoute("#a/new", known)).toEqual({ kind: "agent-page", new: true });
		expect(parseRoute("#a/new?from=k1", known)).toEqual({ kind: "agent-page", new: true, from: "k1" });
		// #agent stays the main chat; nothing else under #a/ is a page.
		expect(parseRoute("#agent", known)).toEqual({ kind: "main" });
		for (const hash of ["#a/", "#a/new/edit", "#a/new/configure", "#a/A92CE", "#a/x/y", "#a/x/edit/z"]) expect(parseRoute(hash, known).kind).toBe("unknown");
	});

	it("builds each URL as it reads it back", () => {
		expect(agentPageHash({ id: "a92ce" })).toBe("#a/a92ce");
		expect(agentPageHash({ id: "a92ce", tab: "configure" })).toBe("#a/a92ce/configure");
		expect(parseRoute(agentPageHash({ id: "a92ce", tab: "configure" }), known)).toMatchObject({ tab: "configure" });
		// Main has one page: no tab in its URL.
		expect(agentPageHash({ id: "main", tab: "configure" })).toBe("#a/main");
		expect(agentPageHash({})).toBe("#a/new");
		expect(agentPageHash({ from: "k 1" })).toBe("#a/new?from=k%201");
		expect(parseRoute(agentPageHash({ from: "k 1" }), known)).toEqual({ kind: "agent-page", new: true, from: "k 1" });
	});
});

describe("leaving a page with unsaved edits", () => {
	it("tells the form from Main's card apart from the plain form, and from another card's", () => {
		expect(pageIdentity("#a/new")).toBe("a/new");
		expect(pageIdentity("#a/new?from=k1")).toBe("a/new?from=k1");
		expect(leavesPage(pageIdentity("#a/new?from=k1"), "#a/new?from=k2", known.pages)).toBe(true);
		expect(leavesPage(pageIdentity("#a/new"), "#a/new", known.pages)).toBe(false);
	});

	it("says what would be lost in words, once each, or nothing", () => {
		const pristine = { name: "Scout", face: "fox", extensions: ["web"], connectors: [], dailyUsd: "0.50", runs: "message", days: [0, 1] };
		expect(unsavedWords({ ...pristine }, pristine)).toBeUndefined();
		expect(unsavedWords({ ...pristine, name: "Scout 2" }, pristine)).toBe("its name");
		expect(unsavedWords({ ...pristine, face: "boo", extensions: ["web", "x"] }, pristine)).toBe("its face and its tools");
		// Two fields of one thing are said once.
		expect(unsavedWords({ ...pristine, runs: "daily", days: [0] }, pristine)).toBe("when it runs");
		// In the form's order.
		expect(unsavedWords({ ...pristine, name: "S", dailyUsd: "1", connectors: ["gh"] }, pristine)).toBe("its name, its tools and its limits");
		expect(unsavedWords({ ...pristine, brief: "new", notes: "new" }, { ...pristine, brief: "old", notes: "old" })).toBe("its brief and its notes");
		expect(unsavedWords(undefined, undefined)).toBeUndefined();
	});
});
