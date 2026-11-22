import { QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changedLine, changedWords, rebaseFields } from "../../public/app/state.js";
import { agentsQuery, queryClient } from "../../public/app/store/queries.ts";
import { ProfileTab } from "../../public/app/ui/agents/AgentFields.tsx";
import { SavePill } from "../../public/app/ui/common/SavePill.tsx";
import { change, discardSheetEdits, openAgentSheet, sheetStore, sheetUnsaved, submitSheet } from "../../public/app/ui/agents/sheet.ts";

// An agent's page as two tabs of open fields (Profile, Configure) saved together by the Save pill.

describe("what the Save pill says", () => {
	it("names what changed in the guard's words without their its, and past two says how many", () => {
		const was = { name: "Scout", brief: "", purpose: "p", dailyUsd: "0.50", noDailyLimit: false };
		expect(changedLine(was, was)).toBeUndefined();
		expect(changedLine({ ...was, brief: "Mine." }, was)).toBe("Brief changed");
		expect(changedLine({ ...was, name: "S", brief: "Mine." }, was)).toBe("Name and brief changed");
		expect(changedLine({ ...was, purpose: "q" }, was)).toBe("What it's for changed");
		// Two fields of one setting are one change.
		expect(changedLine({ ...was, dailyUsd: "", noDailyLimit: true }, was)).toBe("Limits changed");
		expect(changedLine({ ...was, name: "S", brief: "Mine.", purpose: "q" }, was)).toBe("3 changes");
		expect(changedWords([])).toBeUndefined();
		expect(changedWords(["instructions"])).toBe("Instructions changed");
	});
});

describe("a record read again under the page", () => {
	it("moves the fields left as they were, and keeps what was typed with what it started from", () => {
		const pristine = { name: "Scout", brief: "Old.", notes: "" };
		const fields = { ...pristine, name: "Scout two" };
		const fresh = { name: "Scout", brief: "Main's newer.", notes: "It wrote these." };
		expect(rebaseFields(fields, pristine, fresh)).toEqual({ fields: { name: "Scout two", brief: "Main's newer.", notes: "It wrote these." }, pristine: { name: "Scout", brief: "Main's newer.", notes: "It wrote these." } });
		// The brief typed over: kept, and what it replaces is still the old one (a save is refused: the conflict flow).
		const typed = { ...pristine, brief: "Mine." };
		expect(rebaseFields(typed, pristine, fresh)).toEqual({ fields: { name: "Scout", brief: "Mine.", notes: "It wrote these." }, pristine: { name: "Scout", brief: "Old.", notes: "It wrote these." } });
	});
});

describe("the Save pill", () => {
	it("draws only its live region with nothing changed; with a change, the words, Discard and Save, busy while saving", () => {
		const none = renderToStaticMarkup(createElement(SavePill, { words: undefined, onDiscard: () => {} }));
		expect(none).not.toContain("save-pill");
		expect(none).toContain('aria-live="polite"');
		const some = renderToStaticMarkup(createElement(SavePill, { words: "Brief changed", onDiscard: () => {}, form: "agent-form" }));
		expect(some).toContain("Unsaved changes");
		expect(some).toContain("Brief changed");
		expect(some).toMatch(/<button type="button" class="save-pill-discard">Discard<\/button>/);
		expect(some).toMatch(/<button type="submit" form="agent-form" class="save-pill-save">Save<\/button>/);
		const busy = renderToStaticMarkup(createElement(SavePill, { words: "Brief changed", busy: true, onDiscard: () => {}, form: "agent-form" }));
		expect(busy).toContain("Saving…");
		expect(busy).toContain('aria-busy="true"');
	});
});

describe("one Save for both tabs", () => {
	let calls: { path: string; method: string; body?: any }[] = [];
	const record = (extra: object = {}) => ({ id: "x", name: "X", conversationId: 7, extensions: ["web"], purpose: "p", model: { provider: "a", modelId: "b" }, color: "", avatar: "", brief: "Old.", notes: "", dailyUsd: 0.5, runsPerDay: 24, shareUserMd: true, whenMacSleeps: "fallback", ...extra });
	let saved = record();
	beforeEach(() => {
		calls = [];
		saved = record();
		queryClient.clear();
		sheetStore.setState({ sheet: undefined });
		vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
		vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
			const body = init.body ? JSON.parse(String(init.body)) : undefined;
			calls.push({ path, method: init.method ?? "GET", body });
			if (path === "/agents/x/grants") return new Response(JSON.stringify({ grants: [] }));
			if (init.method === "PATCH") saved = { ...saved, ...body };
			return new Response(JSON.stringify(saved));
		});
		queryClient.setQueryData(agentsQuery.queryKey, { agents: [record()], offered: ["web"], plugins: [], connectors: [] } as never);
	});
	afterEach(() => vi.unstubAllGlobals());

	it("saves a name typed on Profile and a brief on Configure in one PATCH, then nothing is unsaved", async () => {
		await openAgentSheet({ mode: "settings", agentId: "x" });
		const { key } = sheetStore.getState().sheet!;
		change(key, (s) => ({ fields: { ...s.fields, name: "X two" } }));
		change(key, (s) => ({ fields: { ...s.fields, brief: "Mine." } }));
		expect(sheetUnsaved()).toBe("its name and its brief");
		await submitSheet();
		const patches = calls.filter((c) => c.method === "PATCH");
		expect(patches).toEqual([{ path: "/agents/x", method: "PATCH", body: { name: "X two", brief: "Mine.", briefBefore: "Old." } }]);
		expect(sheetUnsaved()).toBeUndefined();
		expect(sheetStore.getState().sheet).toMatchObject({ fields: { name: "X two", brief: "Mine." }, pristine: { name: "X two", brief: "Mine." } });
	});

	it("Discard puts back what was saved, on both tabs", async () => {
		await openAgentSheet({ mode: "settings", agentId: "x" });
		const { key } = sheetStore.getState().sheet!;
		change(key, (s) => ({ fields: { ...s.fields, name: "Other", brief: "Typed." } }));
		discardSheetEdits();
		expect(sheetStore.getState().sheet?.fields).toMatchObject({ name: "X", brief: "Old." });
		expect(sheetUnsaved()).toBeUndefined();
	});

	it("renders Overview with unified Identity Hero, Today bento metrics, Setup at a glance, and inline Delete", async () => {
		saved = record({
			name: "Remote jobs",
			purpose: "Find remote engineering jobs daily.",
			dailyUsd: 1,
			runsPerDay: 4,
			today: { usd: 0.01, runs: 1, overLimit: false },
			schedule: { daily: "09:00" },
			extensions: ["web", "browser"],
		});
		queryClient.setQueryData(agentsQuery.queryKey, { agents: [saved], offered: ["web", "browser"], plugins: [], connectors: [] } as never);
		await openAgentSheet({ mode: "settings", agentId: "x" });
		const sheet = sheetStore.getState().sheet!;
		const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: queryClient }, createElement(ProfileTab, { sheet, onOpenConfigure: () => {} })));
		expect(html).toContain("agent-hero-card");
		expect(html).toContain("avatar-edit-badge");
		expect(html).toContain("Remote jobs");
		expect(html).toContain("Find remote engineering jobs daily.");
		expect(html).toContain("$0.01");
		expect(html).toContain("/ $1.00");
		expect(html).toContain("1 of 4");
		expect(html).toContain("agent-pips");
		expect(html).toContain("Setup at a glance");
		expect(html).toContain("Model &amp; fallback");
		expect(html).toContain("Brief &amp; memory");
		expect(html).toContain("Tools &amp; permissions");
		expect(html).toContain("agent-danger-footer");
		expect(html).toContain("Delete agent");
	});
});
