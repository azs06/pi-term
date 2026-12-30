import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentPageHash, mainFormFields, mainLabel, mainName, mainPayload, mainTile, parseRoute, reduce } from "../../public/app/state.js";
import { receive } from "../../public/app/store/conversation.ts";
import { MainForm, SaveBar } from "../../public/app/ui/agents/AgentFields.tsx";
import { change, discardSheetEdits, followMainRow, MAIN_ID, openAgentSheet, sheetStore, sheetUnsaved, submitSheet } from "../../public/app/ui/agents/sheet.ts";
import { emptyTitle } from "../../public/app/ui/transcript/live.ts";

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
		expect(started).toEqual({ name: "", avatar: "", color: "", face: "fox", place: "", model: "a/b", thinkingLevel: "" });
		expect(mainPayload(started, started)).toEqual({ errors: {}, body: {} });
		expect(mainPayload({ ...started, name: "  Jarvis   one " }, started)).toEqual({ errors: {}, body: { name: "Jarvis one" } });
		expect(mainPayload({ ...started, name: "x".repeat(61) }, started).errors.name).toBe("At most 60 characters.");
		const renamed = { ...started, name: "Jarvis" };
		expect(mainPayload({ ...renamed, name: "" }, renamed).body).toEqual({ name: null });
		expect(mainPayload({ ...renamed, name: "main" }, renamed).body).toEqual({ name: null });
		expect(mainPayload({ ...started, face: "" }, started).body).toEqual({ face: null });
		expect(mainPayload({ ...started, model: "c/d" }, started)).toEqual({ errors: {}, body: {}, model: { provider: "c", modelId: "d" } });
		expect(mainPayload({ ...started, thinkingLevel: "high" }, started)).toEqual({ errors: {}, body: {}, thinkingLevel: "high" });
		const withHigh = { ...started, thinkingLevel: "high" };
		expect(mainPayload({ ...withHigh, thinkingLevel: "" }, withHigh)).toEqual({ errors: {}, body: {}, thinkingLevel: null });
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
		expect(Object.keys(sheetStore.getState().sheet!.fields).sort()).toEqual(["avatar", "color", "face", "model", "name", "place", "thinkingLevel"]);
		change(sheet.key, (s) => ({ fields: { ...s.fields, name: "Ada" } }));
		expect(sheetUnsaved()).toBe("its name");
		await submitSheet();
		expect(calls).toEqual([{ path: "/main", method: "PATCH", body: { name: "Ada" } }]);
		expect(sheetStore.getState().sheet).toMatchObject({ record: { name: "Ada" }, fields: { name: "Ada" }, pristine: { name: "Ada" } });
		expect(sheetUnsaved()).toBeUndefined();
		change(sheet.key, (s) => ({ fields: { ...s.fields, name: "Other" } }));
		discardSheetEdits();
		expect(sheetStore.getState().sheet?.fields.name).toBe("Ada");
	});

	it("sets where it works, to the cloud or the primary again", async () => {
		await openAgentSheet({ mode: "settings", agentId: MAIN_ID });
		const sheet = sheetStore.getState().sheet!;
		const html = renderToStaticMarkup(createElement(MainForm, { sheet }));
		for (const each of ["Where it works", ">Cloud workspace<"]) expect(html).toContain(each);
		change(sheet.key, (s) => ({ fields: { ...s.fields, place: "cloud" } }));
		expect(sheetUnsaved()).toBe("where it works");
		await submitSheet();
		expect(calls.at(-1)).toEqual({ path: "/main", method: "PATCH", body: { place: "cloud" } });
		expect(sheetStore.getState().sheet).toMatchObject({ record: { place: "cloud" }, fields: { place: "cloud" } });
		change(sheet.key, (s) => ({ fields: { ...s.fields, place: "" } }));
		await submitSheet();
		expect(calls.at(-1)).toEqual({ path: "/main", method: "PATCH", body: { place: null } });
	});

	it("keeps what is typed while a save is out, though Main's row comes meanwhile", async () => {
		await openAgentSheet({ mode: "settings", agentId: MAIN_ID });
		const sheet = sheetStore.getState().sheet!;
		change(sheet.key, (s) => ({ fields: { ...s.fields, place: "cloud" } }));
		const saving = submitSheet();
		change(sheet.key, (s) => ({ fields: { ...s.fields, name: "Ada" } }));
		receive({ type: "summaries", list: [mainRow({ name: "Jarvis", face: "fox", place: "cloud" })] });
		followMainRow();
		expect(sheetStore.getState().sheet).toMatchObject({ busy: true, fields: { name: "Ada", place: "cloud" } });
		await saving;
		expect(sheetStore.getState().sheet).toMatchObject({ busy: false, fields: { name: "Ada", place: "cloud" }, pristine: { name: "Jarvis", place: "cloud" } });
	});

	it("keeps a choice put back while its save is out", async () => {
		await openAgentSheet({ mode: "settings", agentId: MAIN_ID });
		const sheet = sheetStore.getState().sheet!;
		change(sheet.key, (s) => ({ fields: { ...s.fields, place: "cloud" } }));
		const saving = submitSheet();
		change(sheet.key, (s) => ({ fields: { ...s.fields, place: "" } }));
		receive({ type: "summaries", list: [mainRow({ name: "Jarvis", face: "fox", place: "cloud" })] });
		followMainRow();
		await saving;
		expect(sheetStore.getState().sheet).toMatchObject({ busy: false, fields: { place: "" }, pristine: { place: "cloud" } });
	});

	it("shows what was saved when only its model failed, before its row comes back", async () => {
		await openAgentSheet({ mode: "settings", agentId: MAIN_ID });
		const sheet = sheetStore.getState().sheet!;
		change(sheet.key, (s) => ({ fields: { ...s.fields, place: "cloud", model: "openai/gpt-x" } }));
		vi.stubGlobal("fetch", async (path: string) => (path === "/configure" ? new Response(JSON.stringify({ error: "no such model" }), { status: 400 }) : new Response("{}", { status: 200 })));
		await submitSheet();
		expect(sheetStore.getState().sheet).toMatchObject({ busy: false, fields: { place: "cloud", model: "openai/gpt-x" }, pristine: { place: "cloud" } });
		expect(sheetUnsaved()).toBe("its model");
	});

	it("offers no Delete and no Pause: Main is never deleted or paused", async () => {
		await openAgentSheet({ mode: "settings", agentId: MAIN_ID });
		const sheet = sheetStore.getState().sheet!;
		const html = renderToStaticMarkup(createElement(MainForm, { sheet }));
		expect(html).toContain("never paused or deleted");
		expect(html).not.toMatch(/>Delete agent<|>Delete<|>Pause<|>Resume</);
		expect(renderToStaticMarkup(createElement(SaveBar, { sheet }))).not.toContain("save-pill");
		const typed = { ...sheet, fields: { ...sheet.fields, name: "Ada" } };
		expect(renderToStaticMarkup(createElement(SaveBar, { sheet: typed }))).toContain("Unsaved: name");
		expect(html).toContain("agent-reasoning");
	});

	it("saves and clears Main's reasoning level via POST /configure", async () => {
		receive({ type: "summaries", list: [mainRow({ name: "Jarvis", thinkingLevel: "medium" })] });
		await openAgentSheet({ mode: "settings", agentId: MAIN_ID });
		const sheet = sheetStore.getState().sheet!;
		expect(sheet.fields.thinkingLevel).toBe("medium");
		change(sheet.key, (s) => ({ fields: { ...s.fields, thinkingLevel: "high" } }));
		expect(sheetUnsaved()).toBe("its reasoning");
		await submitSheet();
		expect(calls).toEqual([{ path: "/configure", method: "POST", body: { thinkingLevel: "high" } }]);
		expect(sheetStore.getState().sheet?.fields.thinkingLevel).toBe("high");
		change(sheet.key, (s) => ({ fields: { ...s.fields, thinkingLevel: "" } }));
		await submitSheet();
		expect(calls.at(-1)).toEqual({ path: "/configure", method: "POST", body: { thinkingLevel: null } });
		expect(sheetStore.getState().sheet?.fields.thinkingLevel).toBe("");
	});
});
