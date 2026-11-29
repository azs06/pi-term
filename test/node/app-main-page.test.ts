import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentPageHash, mainFormFields, mainLabel, mainName, mainPayload, mainTile, parseRoute, reduce } from "../../public/app/state.js";
import { receive } from "../../public/app/store/conversation.ts";
import { MainForm, SaveBar } from "../../public/app/ui/agents/AgentFields.tsx";
import { change, discardSheetEdits, MAIN_ID, openAgentSheet, sheetStore, sheetUnsaved, submitSheet } from "../../public/app/ui/agents/sheet.ts";
import { emptyTitle } from "../../public/app/ui/transcript/live.ts";

// Main's own page (#a/main): its route, its name (the one the user gave it, else "Main") everywhere a label says it,
// and its edit, which has only what Main has and saves through PATCH /main.

const mainRow = (extra: object = {}): any => ({ id: 1, kind: "main", title: "", updatedAt: 1, pinned: true, busy: false, model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, ...extra });

describe("Main's route", () => {
	it("is #a/main and #a/main/edit, reserved as #a/new is (an agent's id is never main)", () => {
		expect(parseRoute("#a/main")).toEqual({ kind: "agent-page", id: "main", main: true, tab: "profile" });
		// One page, no tabs: its old edit link and a Configure link are it (the app puts #a/main in their place).
		expect(parseRoute("#a/main/edit")).toEqual({ kind: "agent-page", id: "main", main: true, tab: "profile", legacy: true });
		expect(parseRoute("#a/main/configure")).toEqual({ kind: "agent-page", id: "main", main: true, tab: "profile", legacy: true });
		expect(agentPageHash({ id: "main" })).toBe("#a/main");
		expect(parseRoute("#a/a92ce")).toEqual({ kind: "agent-page", id: "a92ce", tab: "profile" });
	});
});

describe("Main's name", () => {
	it("is the one its row carries, else Main; its tile's letter follows it", () => {
		expect(mainName([mainRow()])).toBe("Main");
		expect(mainName([mainRow({ name: "Jarvis" })])).toBe("Jarvis");
		expect(mainName([mainRow({ name: "  " })])).toBe("Main");
		expect(mainName([])).toBe("Main");
		expect(mainTile([mainRow({ name: "Jarvis", face: "fox" })])).toEqual({ name: "Jarvis", face: "fox" });
	});

	it("reaches the words built outside a component once the rows come (mainLabel), and goes back to Main on reset", () => {
		const state = { summaries: [] } as any;
		reduce(state, { type: "summaries", list: [mainRow({ name: "Jarvis" })] });
		expect(mainLabel()).toBe("Jarvis");
		expect(emptyTitle("main", undefined)).toBe("Message Jarvis");
		reduce(state, { type: "summaries", list: [mainRow()] });
		expect(mainLabel()).toBe("Main");
		expect(emptyTitle("main", undefined)).toBe("Message Main");
	});

	it("is checked as an agent's name is, and only what changed is sent (empty or Main is Main again)", () => {
		const started = mainFormFields({ name: "Main", face: "fox", model: { provider: "a", modelId: "b" } });
		expect(started).toEqual({ name: "", avatar: "", color: "", face: "fox", model: "a/b" });
		expect(mainPayload(started, started)).toEqual({ errors: {}, body: {} });
		expect(mainPayload({ ...started, name: "  Jarvis   one " }, started)).toEqual({ errors: {}, body: { name: "Jarvis one" } });
		expect(mainPayload({ ...started, name: "x".repeat(61) }, started).errors.name).toBe("At most 60 characters.");
		const renamed = { ...started, name: "Jarvis" };
		expect(mainPayload({ ...renamed, name: "" }, renamed).body).toEqual({ name: null });
		expect(mainPayload({ ...renamed, name: "main" }, renamed).body).toEqual({ name: null });
		expect(mainPayload({ ...started, face: "" }, started).body).toEqual({ face: null });
		expect(mainPayload({ ...started, model: "c/d" }, started)).toEqual({ errors: {}, body: {}, model: { provider: "c", modelId: "d" } });
	});
});

describe("Main's page", () => {
	let calls: { path: string; method: string; body?: unknown }[] = [];
	beforeEach(() => {
		calls = [];
		sheetStore.setState({ sheet: undefined });
		vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
		vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
			calls.push({ path, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
			return new Response(JSON.stringify({ kind: "main" }), { status: 200 });
		});
		receive({ type: "summaries", list: [mainRow({ name: "Jarvis", face: "fox" })] });
	});
	afterEach(() => vi.unstubAllGlobals());

	it("opens from its row with nothing read, edits its name, face and model only, and saves through PATCH /main", async () => {
		await openAgentSheet({ mode: "settings", agentId: MAIN_ID });
		const sheet = sheetStore.getState().sheet!;
		expect(sheet).toMatchObject({ id: "main", busy: false, record: { name: "Jarvis", face: "fox" } });
		expect(calls).toEqual([]);
		expect(Object.keys(sheetStore.getState().sheet!.fields).sort()).toEqual(["avatar", "color", "face", "model", "name"]);
		change(sheet.key, (s) => ({ fields: { ...s.fields, name: "Ada" } }));
		expect(sheetUnsaved()).toBe("its name");
		await submitSheet();
		expect(calls).toEqual([{ path: "/main", method: "PATCH", body: { name: "Ada" } }]);
		// Saved: what was saved is what the page starts from now, so nothing is unsaved.
		expect(sheetStore.getState().sheet).toMatchObject({ record: { name: "Ada" }, fields: { name: "Ada" }, pristine: { name: "Ada" } });
		expect(sheetUnsaved()).toBeUndefined();
		// Discard puts back what was saved.
		change(sheet.key, (s) => ({ fields: { ...s.fields, name: "Other" } }));
		discardSheetEdits();
		expect(sheetStore.getState().sheet?.fields.name).toBe("Ada");
	});

	it("offers no Delete and no Pause: Main is never deleted or paused", async () => {
		await openAgentSheet({ mode: "settings", agentId: MAIN_ID });
		const sheet = sheetStore.getState().sheet!;
		const html = renderToStaticMarkup(createElement(MainForm, { sheet }));
		expect(html).toContain("never paused or deleted");
		expect(html).not.toMatch(/>Delete agent<|>Delete<|>Pause<|>Resume</);
		// With a change, its Save pill; without, none.
		expect(renderToStaticMarkup(createElement(SaveBar, { sheet }))).not.toContain("save-pill");
		const typed = { ...sheet, fields: { ...sheet.fields, name: "Ada" } };
		expect(renderToStaticMarkup(createElement(SaveBar, { sheet: typed }))).toContain("Unsaved: name");
	});
});
