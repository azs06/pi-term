// @vitest-environment jsdom
/** Which models the pickers offer, on the three screens that have to do with it: Settings, an agent's form, a chat. */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "zustand";
import { app } from "../../public/app/store/app.ts";
import { flush, receive, resetBridge } from "../../public/app/store/conversation.ts";
import { agentsQuery, queryClient } from "../../public/app/store/queries.ts";
import { ConfigureTab, SaveBar } from "../../public/app/ui/agents/AgentFields.tsx";
import { openAgentSheet, sheetStore, submitSheet } from "../../public/app/ui/agents/sheet.ts";
import { ModelPicker } from "../../public/app/ui/composer/ModelPicker.tsx";
import { ModelsSection } from "../../public/app/ui/settings/Models.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SONNET = "anthropic/claude-sonnet-5-6";
const HAIKU = "anthropic/claude-haiku-5-5";
const NEON = "google/gemini-4-neon";
const FLASH = "google/gemini-3.8-flash";
const LABELS: Record<string, string> = { [SONNET]: "Claude Sonnet 5.6", [HAIKU]: "Claude Haiku 5.5", [NEON]: "Gemini 4 Neon", [FLASH]: "Gemini 3.8 Flash" };
const list = (...off: string[]) => Object.entries(LABELS).map(([value, label]) => ({ value, label, viaMac: false, ...(off.includes(value) && { off: true }) }));
const ref = (value: string) => ({ provider: value.split("/")[0]!, modelId: value.split("/")[1]! });
const row = (more: object = {}) => ({ id: 11, kind: "agent", title: "Scout", updatedAt: 1, pinned: false, busy: false, model: ref(HAIKU), agent: { id: "g1", name: "Scout", avatar: "", paused: false, dailyUsd: 0.5, runsPerDay: 24, ...more } });
const mainRow = { id: 1, kind: "main", title: "", updatedAt: 1, pinned: false, busy: false, model: ref(SONNET) };

let host: HTMLDivElement;
let root: Root;
let calls: { path: string; method: string; body?: any }[];
let saved: Record<string, unknown>;
/** What `PATCH /models` answers; the default takes it. */
let patchModels: () => Response | Promise<Response>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
const show = (what: ReactNode) => act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, what)));
const serverSends = (...frames: object[]) =>
	act(() => {
		for (const frame of frames) receive(frame as never, { sync: true });
		flush();
	});

beforeEach(() => {
	calls = [];
	patchModels = () => json({ models: [] });
	saved = { id: "g1", name: "Scout", conversationId: 11, avatar: "", color: "", purpose: "Find ideas", brief: "", notes: "", model: ref(HAIKU), extensions: ["web"], shareUserMd: true, whenMacSleeps: "fallback", dailyUsd: 0.5, runsPerDay: 24 };
	resetBridge();
	queryClient.clear();
	sheetStore.setState({ sheet: undefined, deleting: undefined, created: undefined });
	app.setState((s) => ({ ui: { ...s.ui, toast: undefined }, session: { ...s.session, connected: true } }));
	// The store shows the last test's list until something new is published.
	receive({ type: "runners", runners: [], choices: [] } as never, { sync: true });
	vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
	vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
		const method = init.method ?? "GET";
		const body = init.body ? JSON.parse(String(init.body)) : undefined;
		calls.push({ path, method, ...(body === undefined ? {} : { body }) });
		if (path === "/models") return patchModels();
		if (path === "/agents") return json({ agents: [saved], offered: ["web"], plugins: [], connectors: [] });
		if (path === "/agents/g1/grants") return json({ grants: [] });
		if (path === "/agents/g1" && method === "PATCH") {
			saved = { ...saved, ...body };
			if (body.pickerModels === null) delete saved.pickerModels;
		}
		return json(saved);
	});
	queryClient.setQueryData(agentsQuery.queryKey, { agents: [saved], offered: ["web"], plugins: [], connectors: [] } as never);
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("Settings → Models", () => {
	const rowOf = (value: string) => [...host.querySelectorAll<HTMLElement>("label.setting")].find((each) => each.querySelector(".setting-text > span")?.textContent === LABELS[value])!;
	const switchOf = (value: string) => rowOf(value).querySelector<HTMLInputElement>('input[role="switch"]')!;
	const small = (value: string) => rowOf(value).querySelector("small")?.textContent ?? "";
	const patches = () => calls.filter((call) => call.path === "/models");

	it("lists every model under its provider, on or off, with who uses it", () => {
		serverSends({ type: "runners", runners: [], choices: list(HAIKU, NEON) }, { type: "summaries", list: [mainRow, row()] });
		show(createElement(ModelsSection));
		expect([...host.querySelectorAll(".models-group")].map((group) => [group.querySelector("h3")!.textContent, group.querySelectorAll("label.setting").length])).toEqual([["Claude", 2], ["Gemini", 2]]);
		expect(Object.keys(LABELS).map((value) => switchOf(value).checked)).toEqual([true, false, false, true]);
		expect([SONNET, HAIKU, NEON].map(small)).toEqual(["Used by Main", "Still used by Scout", ""]);
	});

	it("turns one at once, sends only that one, and follows the server's list, another device's change included", async () => {
		serverSends({ type: "runners", runners: [], choices: list() });
		show(createElement(ModelsSection));
		let answer!: (response: Response) => void;
		patchModels = () => new Promise((resolve) => (answer = resolve));
		act(() => switchOf(NEON).click());
		expect(switchOf(NEON).checked).toBe(false);
		expect(switchOf(NEON).getAttribute("aria-busy")).toBe("true");
		// Turned again before the answer: waits for it, so the two can't cross.
		act(() => switchOf(NEON).click());
		expect(patches()).toEqual([{ path: "/models", method: "PATCH", body: { models: { [NEON]: false } } }]);
		answer(json({ models: list(NEON) }));
		await settle();
		expect(switchOf(NEON).checked).toBe(false);
		expect(switchOf(NEON).hasAttribute("aria-busy")).toBe(false);
		expect(app.getState().conv.choices.filter((choice) => (choice as { off?: boolean }).off).map((choice) => choice.value)).toEqual([NEON]);
		serverSends({ type: "runners", runners: [], choices: list(FLASH) });
		expect([switchOf(NEON).checked, switchOf(FLASH).checked]).toEqual([true, false]);
	});

	it("turns back and says why when the server refuses", async () => {
		serverSends({ type: "runners", runners: [], choices: list() });
		show(createElement(ModelsSection));
		patchModels = () => json({ error: "at least one model must stay on" }, 400);
		act(() => switchOf(FLASH).click());
		expect(switchOf(FLASH).checked).toBe(false);
		await settle();
		expect(switchOf(FLASH).checked).toBe(true);
		expect(app.getState().ui.toast).toMatchObject({ level: "error", text: "Couldn't turn Gemini 3.8 Flash off: at least one model must stay on" });
	});

	it("doesn't let the last one go off", () => {
		serverSends({ type: "runners", runners: [], choices: list(HAIKU, NEON, FLASH) });
		show(createElement(ModelsSection));
		expect(switchOf(SONNET).disabled).toBe(true);
		expect(small(SONNET)).toContain("At least one stays on");
		expect(switchOf(HAIKU).disabled).toBe(false);
	});

	it("says it is loading until the list has come", () => {
		show(createElement(ModelsSection));
		expect(host.querySelector('[role="status"]')?.textContent).toContain("Loading models");
	});
});

describe("an agent's own list, in its form", () => {
	function Form() {
		const sheet = useStore(sheetStore, (s) => s.sheet);
		return sheet ? createElement("form", { id: "agent-form" }, createElement(ConfigureTab, { sheet }), createElement(SaveBar, { sheet })) : null;
	}
	const field = () => host.querySelector<HTMLElement>('[data-field="pickerModels"]')!;
	const button = (name: string) => [...field().querySelectorAll("button")].find((each) => each.textContent === name)!;
	const picked = () => [...field().querySelectorAll('.agent-chip[aria-pressed="true"]')].map((chip) => chip.textContent);
	const models = () => [...host.querySelectorAll<HTMLOptionElement>('select[data-field="model"] option')].map((option) => option.value);
	const save = () =>
		act(async () => {
			await submitSheet();
			flush();
		});
	const patch = () => calls.filter((call) => call.method === "PATCH").at(-1);

	async function open(...off: string[]) {
		serverSends({ type: "runners", runners: [], choices: list(...off) }, { type: "summaries", list: [mainRow, row()] });
		await openAgentSheet({ mode: "settings", agentId: "g1" });
		show(createElement(Form));
	}

	it("starts on the list in Settings; its own starts as what its picker offers now, and is saved as picked", async () => {
		await open(HAIKU, NEON);
		expect(button("Same as Settings").getAttribute("aria-pressed")).toBe("true");
		expect(field().textContent).toContain("offers the 2 models turned on in Settings");
		expect(models()).toEqual([SONNET, HAIKU, FLASH]);

		act(() => button("Its own").click());
		// Haiku is off in Settings, but it is the one the agent is on.
		expect(picked()).toEqual([LABELS[SONNET], LABELS[HAIKU], LABELS[FLASH]]);
		act(() => button(LABELS[SONNET]!).click());
		act(() => button(LABELS[NEON]!).click());
		expect(models()).toEqual([HAIKU, NEON, FLASH]);
		await save();
		expect(patch()).toMatchObject({ path: "/agents/g1", body: { pickerModels: [HAIKU, NEON, FLASH] } });
		expect(Object.keys(patch()!.body)).toEqual(["pickerModels"]);
		// Its chat's picker has it at once, from its row, before the server's next list of rows.
		expect(app.getState().conv.summaries.find((each) => each.id === 11)?.agent?.pickerModels).toEqual([HAIKU, NEON, FLASH]);

		act(() => button("Same as Settings").click());
		await save();
		expect(patch()!.body).toEqual({ pickerModels: null });
		expect(app.getState().conv.summaries.find((each) => each.id === 11)?.agent).not.toHaveProperty("pickerModels");
	});

	it("asks for at least one, and sends nothing until there is", async () => {
		saved = { ...saved, pickerModels: [HAIKU] };
		await open();
		expect(picked()).toEqual([LABELS[HAIKU]]);
		act(() => button(LABELS[HAIKU]!).click());
		await save();
		expect(field().querySelector('[role="alert"]')?.textContent).toBe("Pick at least one, or use the list in Settings.");
		expect(patch()).toBeUndefined();
		// What the page focuses, and so scrolls to, after a refused save: something that can take focus, in this field.
		const refused = host.querySelector<HTMLElement>(sheetStore.getState().sheet!.focus!.selector)!;
		refused.focus();
		expect(field().contains(document.activeElement)).toBe(true);
		act(() => button(LABELS[FLASH]!).click());
		await save();
		expect(patch()!.body).toEqual({ pickerModels: [FLASH] });
		expect(field().querySelector('[role="alert"]')).toBeNull();
	});
});

describe("a chat's model picker", () => {
	const options = () => [...host.querySelectorAll<HTMLOptionElement>("#model option")].map((option) => option.value);
	const opened = (conversationId: number, model: string, agentId?: string) => [
		{ type: "opened", conversationId, kind: agentId ? "agent" : "main", title: agentId ? "Scout" : "", ...(agentId && { agentId }) },
		{ type: "snapshot", conversationId, snapshot: { entries: [], agent: { model: ref(model) }, inbox: [] }, choices: list(HAIKU, NEON) },
	];

	it("offers the models on in Settings, and in an agent's chat the agent's own list, as each changes", () => {
		// The select measures its text to fit it; jsdom has no canvas.
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
		serverSends({ type: "summaries", list: [mainRow, row()] }, ...opened(1, SONNET));
		show(createElement(ModelPicker));
		expect(options()).toEqual([SONNET, FLASH]);
		// The scout has no list of its own yet: Settings', and the model it is on.
		serverSends(...opened(11, HAIKU, "g1"));
		expect(options()).toEqual([SONNET, HAIKU, FLASH]);
		serverSends({ type: "summaries", list: [mainRow, row({ pickerModels: [HAIKU, NEON] })] });
		expect(options()).toEqual([HAIKU, NEON]);
		expect(host.querySelector<HTMLSelectElement>("#model")!.value).toBe(HAIKU);
		serverSends(...opened(1, SONNET));
		expect(options()).toEqual([SONNET, FLASH]);
	});
});
