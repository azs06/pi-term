// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "zustand";
import { triggerErrors } from "../../public/app/state.js";
import { flush, receive, resetBridge } from "../../public/app/store/conversation.ts";
import { agentsQuery, queryClient } from "../../public/app/store/queries.ts";
import { ConfigureTab, SaveBar } from "../../public/app/ui/agents/AgentFields.tsx";
import { discardSheetEdits, openAgentSheet, setField, sheetStore, sheetUnsaved, submitSheet } from "../../public/app/ui/agents/sheet.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Harness() {
	const sheet = useStore(sheetStore, (s) => s.sheet);
	if (!sheet) return null;
	return createElement(QueryClientProvider, { client: queryClient }, createElement("form", {}, createElement(ConfigureTab, { sheet }), createElement(SaveBar, { sheet })));
}

const FAILED = { source: "github", type: "failed", note: "Fix it." };

describe("an agent's event triggers, on its page", () => {
	let host: HTMLDivElement;
	let root: Root;
	let calls: { path: string; method: string; body?: any }[];
	let server: { triggers: { source: string; type: string; note: string }[]; sources: { id: string; name: string; createdAt: number }[]; types: Record<string, string[]>; events: unknown[] };
	let record: Record<string, unknown>;
	let refuse: "read" | "triggers" | "agent" | undefined;

	beforeEach(() => {
		calls = [];
		refuse = undefined;
		server = { triggers: [FAILED], sources: [{ id: "github", name: "GitHub", createdAt: 0 }, { id: "src_1", name: "Billing", createdAt: 1 }], types: { src_1: ["customer.paid"] }, events: [] };
		record = { id: "x", name: "Builder", conversationId: 7, purpose: "Build", brief: "Old.", notes: "", model: { provider: "faux", modelId: "plain" }, extensions: ["web"], shareUserMd: true, whenMacSleeps: "fallback", dailyUsd: 0.5, runsPerDay: 24, status: "active" };
		resetBridge();
		queryClient.clear();
		sheetStore.setState({ sheet: undefined, deleting: undefined, created: undefined });
		vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
		// jsdom has no modal dialogs.
		Object.assign(HTMLDialogElement.prototype, {
			showModal(this: HTMLDialogElement) {
				this.open = true;
			},
			close(this: HTMLDialogElement) {
				this.open = false;
			},
		});
		vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
			const method = init.method ?? "GET";
			const body = init.body ? JSON.parse(String(init.body)) : undefined;
			calls.push({ path, method, body });
			const no = (error: string) => new Response(JSON.stringify({ error }), { status: 500 });
			if (path === "/agents/x/grants") return new Response(JSON.stringify({ grants: method === "PUT" ? [{ kind: body.kind, label: "Use todo: add", at: 1 }] : [], options: [{ key: "mcp:todo:add", label: "Use todo: add" }], comments: false }));
			if (path === "/connectors") return new Response(JSON.stringify({ servers: [] }));
			if (path === "/events/sources") {
				server = { ...server, sources: [...server.sources, { id: "src_2", name: body.name, createdAt: 1 }] };
				return new Response(JSON.stringify({ sources: server.sources, events: [], path: "/runner/events/", added: { id: "src_2", name: body.name, secret: "s", urlKey: "a".repeat(48) } }));
			}
			if (path === "/agents/x/triggers") {
				if (refuse === "read" && method === "GET") return no("offline");
				if (method === "PUT") {
					if (refuse === "triggers") return no("no room");
					server = { ...server, triggers: body.triggers.map((each: { note: string }) => ({ ...each, note: each.note.trim() })) };
				}
				return new Response(JSON.stringify(server));
			}
			if (method === "PATCH") {
				if (refuse === "agent") return no("no luck");
				record = { ...record, ...body };
			}
			return new Response(JSON.stringify(record));
		});
		queryClient.setQueryData(agentsQuery.queryKey, { agents: [record], offered: ["web"], plugins: [], connectors: [] } as never);
		receive({ type: "runners", runners: [], choices: [{ value: "faux/plain", label: "Plain", thinkingLevels: ["off"], viaMac: false }] }, { sync: true });
		flush();
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
	});

	afterEach(() => {
		act(() => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	});

	const show = async () => {
		await act(async () => {
			await openAgentSheet({ mode: "settings", agentId: "x" });
			root.render(createElement(Harness));
		});
	};
	const sheet = () => sheetStore.getState().sheet!;
	const click = (el: Element | null | undefined) => act(() => (el as HTMLElement).click());
	const button = (text: string) => [...host.querySelectorAll("button")].find((each) => each.textContent === text);
	const puts = () => calls.filter((call) => call.method === "PUT" || call.method === "PATCH").map((call) => `${call.method} ${call.path}`);

	it("adds the next event not used yet with words to start from, counted as an unsaved change of the page", async () => {
		await show();
		expect(host.querySelectorAll(".agent-trigger")).toHaveLength(1);
		expect(sheetUnsaved()).toBeUndefined();
		click(button("GitHub event"));
		expect(sheet().fields.triggers?.[1]).toMatchObject({ source: "github", type: "passed" });
		expect(sheet().fields.triggers?.[1]?.note).not.toBe("");
		expect(sheetUnsaved()).toBe("what wakes it");
		act(() => discardSheetEdits());
		expect(sheet().fields.triggers).toEqual([FAILED]);
	});

	it("saves with the page's Save: the triggers, then what else changed", async () => {
		await show();
		act(() => {
			setField(sheet().key, "triggers", [FAILED, { source: "src_1", type: "customer.paid", note: " Look. " }]);
			setField(sheet().key, "brief", "New.");
		});
		await act(() => submitSheet());
		expect(puts()).toEqual(["PUT /agents/x/triggers", "PATCH /agents/x"]);
		expect(calls.find((call) => call.method === "PATCH")?.body).not.toHaveProperty("triggers");
		expect(sheet().fields.triggers?.[1]?.note).toBe("Look.");
		expect(sheetUnsaved()).toBeUndefined();
	});

	it("leaves the triggers alone when only the rest changed, and the rest when only they did", async () => {
		await show();
		act(() => setField(sheet().key, "brief", "New."));
		await act(() => submitSheet());
		expect(puts()).toEqual(["PATCH /agents/x"]);
		calls.length = 0;
		act(() => setField(sheet().key, "triggers", []));
		await act(() => submitSheet());
		expect(puts()).toEqual(["PUT /agents/x/triggers"]);
		expect(sheetUnsaved()).toBeUndefined();
	});

	it("keeps what is typed when a save fails, and says which part is still unsaved", async () => {
		await show();
		act(() => {
			setField(sheet().key, "triggers", []);
			setField(sheet().key, "brief", "New.");
		});
		refuse = "triggers";
		await act(() => submitSheet());
		expect(puts()).toEqual(["PUT /agents/x/triggers"]);
		expect(host.querySelector(".agent-triggers .agent-error")?.textContent).toContain("no room");
		expect(sheet()).toMatchObject({ busy: false, fields: { triggers: [], brief: "New." } });
		refuse = "agent";
		await act(() => submitSheet());
		expect(sheetUnsaved()).toBe("its brief");
	});

	it("opens a refused trigger with what is wrong by its field, and sends nothing", async () => {
		await show();
		act(() => setField(sheet().key, "triggers", [FAILED, { source: "src_1", type: "", note: "" }]));
		expect(host.querySelector(".agent-trigger-body")).toBeNull();
		await act(() => submitSheet());
		expect(puts()).toEqual([]);
		expect([...host.querySelectorAll('.agent-trigger-body [aria-invalid="true"]')].map((each) => each.tagName)).toEqual(["INPUT", "TEXTAREA"]);
	});

	it("says a read that failed failed, and shows them once read again", async () => {
		refuse = "read";
		await show();
		expect(host.querySelector(".agent-triggers")?.textContent).toContain("Couldn't read its events.");
		refuse = undefined;
		await act(async () => button("Try again")?.click());
		expect(host.querySelectorAll(".agent-trigger")).toHaveLength(1);
	});

	it("makes a webhook here with no source yet, and wakes on anything it sends", async () => {
		server = { triggers: [], sources: [], types: {}, events: [] };
		await show();
		expect(button("GitHub event")).toBeUndefined();
		click(button("Webhook"));
		const name = host.querySelector<HTMLInputElement>("#agent-webhook input")!;
		act(() => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Shop");
			name.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => click(button("Create webhook")));
		expect(host.querySelector("#agent-webhook")?.textContent).toContain(`/runner/events/src_2/${"a".repeat(48)}`);
		expect(sheet().fields.triggers).toEqual([{ source: "src_2", type: "*", note: "" }]);
		expect(host.querySelector(".agent-trigger-head")?.textContent).toContain("Shop");
		expect(sheetUnsaved()).toBe("what wakes it");
	});

	it("starts on a webhook nothing here wakes on yet, before making another", async () => {
		server = { triggers: [], sources: [{ id: "src_1", name: "Billing", createdAt: 1 }], types: {}, events: [] };
		await show();
		click(button("Webhook"));
		expect(sheet().fields.triggers).toEqual([{ source: "src_1", type: "*", note: "" }]);
		expect(triggerErrors([{ source: "src_1", type: "*", note: "Do." }], server.sources)).toEqual({});
	});

	it("shows a long brief's start until it is opened, and an edit or a refusal keeps it open", async () => {
		record = { ...record, brief: "A line.\n\n".repeat(20) } as never;
		queryClient.setQueryData(agentsQuery.queryKey, { agents: [record], offered: ["web"], plugins: [], connectors: [] } as never);
		await show();
		const brief = () => host.querySelector("#agent-sec-knows")!;
		expect(brief().querySelector(".agent-fold")).toBeTruthy();
		act(() => setField(sheet().key, "brief", "Changed.\n\n".repeat(20)));
		expect(brief().querySelector(".agent-fold")).toBeNull();
		act(() => discardSheetEdits());
		expect(brief().querySelector(".agent-fold")).toBeTruthy();
		click(brief().querySelector('[aria-label^="Edit"]'));
		expect(brief().querySelector("textarea")).toBeTruthy();
	});

	it("unticks a watch that was refused, with what was wrong", async () => {
		await show();
		act(() => {
			setField(sheet().key, "runs", "daily");
			setField(sheet().key, "watch", "nope");
			sheetStore.setState({ sheet: { ...sheet(), errors: { gate: "Not a URL." } } });
		});
		const box = () => host.querySelector<HTMLInputElement>('.agent-runs input[type="checkbox"]')!;
		expect(box().checked).toBe(true);
		click(box());
		expect(box().checked).toBe(false);
		expect(sheet().fields.watch).toBe("");
		expect(host.querySelector(".agent-runs .agent-error")).toBeNull();
	});

	it("turns connectors on with the first one ticked, and off with the last", async () => {
		queryClient.setQueryData(agentsQuery.queryKey, { agents: [record], offered: ["web", "connectors"], plugins: [], connectors: ["todo"] } as never);
		await show();
		const tick = () => host.querySelector<HTMLInputElement>(".agent-connectors input")!;
		const before = sheet().fields.extensions;
		click(tick());
		expect(sheet().fields).toMatchObject({ connectors: ["todo"], extensions: [...before, "connectors"] });
		click(tick());
		expect(sheet().fields).toMatchObject({ connectors: [], extensions: before });
	});

	it("adds something always allowed from what the server offers", async () => {
		await show();
		await act(async () => click(host.querySelector('[aria-label="Always allow something"]')));
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(host.querySelector('option[value="mcp:todo:add"]')).toBeTruthy();
		});
		const pick = host.querySelector<HTMLSelectElement>(".agent-grant-add select")!;
		act(() => {
			pick.value = "mcp:todo:add";
			pick.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await act(async () => click(button("Always allow")));
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(host.querySelector(".agent-grant")).toBeTruthy();
		});
		expect(calls.find((call) => call.method === "PUT")).toMatchObject({ path: "/agents/x/grants", body: { kind: "mcp:todo:add" } });
		expect(host.querySelector(".agent-grant")?.textContent).toContain("Use todo: add");
	});
});

it("finds what the server would refuse in a trigger", () => {
	const sources = [{ id: "s" }];
	const good = { source: "s", type: "a.b", note: "Do." };
	expect(triggerErrors([good], sources)).toEqual({});
	expect(Object.keys(triggerErrors([good, good], sources))).toEqual(["trigger-1-type"]);
	expect(Object.keys(triggerErrors([{ ...good, type: "A b" }, { ...good, source: "gone" }, { ...good, type: "c", note: " " }], sources))).toEqual(["trigger-0-type", "trigger-1-type", "trigger-2-note"]);
});
