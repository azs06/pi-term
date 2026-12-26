// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "zustand";
import { flush, receive, resetBridge } from "../../public/app/store/conversation.ts";
import { agentsQuery, queryClient } from "../../public/app/store/queries.ts";
import { sandboxQuery } from "../../public/app/ui/settings/types.ts";
import { ConfigureTab, MainForm, ProfileTab, SaveBar } from "../../public/app/ui/agents/AgentFields.tsx";
import { MAIN_ID, openAgentSheet, sheetStore, submitSheet } from "../../public/app/ui/agents/sheet.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CHOICES = [
	{ value: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5", thinkingLevels: ["low", "medium", "high", "xhigh", "max"], viaMac: false },
	{ value: "anthropic/claude-haiku-5-5", label: "Claude Haiku 5.5", thinkingLevels: ["low", "medium", "high"], viaMac: false },
	{ value: "deepseek/deepseek-flash", label: "DeepSeek V4.1 Flash", thinkingLevels: ["off", "low", "high", "max"], viaMac: false },
	{ value: "faux/plain", label: "Plain model", thinkingLevels: ["off"], viaMac: false },
];

function ConfigureHarness() {
	const sheet = useStore(sheetStore, (s) => s.sheet);
	if (!sheet) return null;
	return createElement(
		QueryClientProvider,
		{ client: queryClient },
		createElement("form", { id: "agent-form", onSubmit: (e) => { e.preventDefault(); void submitSheet(); } },
			createElement(ConfigureTab, { sheet }),
			createElement(SaveBar, { sheet }),
		),
	);
}

function OverviewHarness() {
	const sheet = useStore(sheetStore, (s) => s.sheet);
	if (!sheet) return null;
	return createElement(QueryClientProvider, { client: queryClient }, createElement(ProfileTab, { sheet }));
}

function MainHarness() {
	const sheet = useStore(sheetStore, (s) => s.sheet);
	if (!sheet) return null;
	return createElement(
		"form",
		{ id: "agent-form", onSubmit: (e) => { e.preventDefault(); void submitSheet(); } },
		createElement(MainForm, { sheet }),
		createElement(SaveBar, { sheet }),
	);
}

describe("Reasoning level in Agent Settings (DOM)", () => {
	let host: HTMLDivElement;
	let root: Root;
	let calls: { path: string; method: string; body?: unknown }[];
	let saved: Record<string, unknown>;

	beforeEach(() => {
		calls = [];
		saved = {
			id: "x",
			name: "Reddit scout",
			conversationId: 7,
			avatar: "",
			color: "",
			purpose: "Watch threads",
			brief: "",
			notes: "",
			model: { provider: "anthropic", modelId: "claude-sonnet-5-5" },
			thinkingLevel: "xhigh",
			extensions: ["web"],
			shareUserMd: true,
			whenMacSleeps: "fallback",
			dailyUsd: 0.5,
			runsPerDay: 24,
		};
		resetBridge();
		queryClient.clear();
		sheetStore.setState({ sheet: undefined, deleting: undefined, created: undefined });
		vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
		vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
			const body = init.body ? JSON.parse(String(init.body)) : undefined;
			calls.push({ path, method: init.method ?? "GET", body });
			if (path === "/agents/x/grants") return new Response(JSON.stringify({ grants: [] }));
			if (init.method === "PATCH" && path === "/agents/x") saved = { ...saved, ...body, thinkingLevel: body.thinkingLevel === null ? undefined : (body.thinkingLevel ?? saved.thinkingLevel) };
			return new Response(JSON.stringify(saved));
		});
		queryClient.setQueryData(agentsQuery.queryKey, { agents: [saved], offered: ["web"], plugins: [], connectors: [] } as never);
		receive({ type: "runners", runners: [], choices: CHOICES }, { sync: true });
		flush();
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
	});

	afterEach(() => {
		act(() => root.unmount());
		host.remove();
		document.body.innerHTML = "";
		vi.unstubAllGlobals();
	});

	it("offers the sandbox's sizes with their prices to an agent with a shell, and saves the one picked", async () => {
		const sizes = [
			{ id: "tiny", size: "", hourly: { floorUsd: 0.011, atMostUsd: 0.083 }, mostUsd: 0.17 },
			{ id: "large", size: "", hourly: { floorUsd: 0.113, atMostUsd: 0.401 }, mostUsd: 0.8 },
		];
		queryClient.setQueryData(sandboxQuery(true).queryKey, { configured: true, chosen: "cloudflare", running: null, canStoreKeys: true, hasImage: true, providers: [], size: "standard", runningSize: null, sizes } as never);
		await openAgentSheet({ mode: "settings", agentId: "x" });
		act(() => root.render(createElement(ConfigureHarness)));
		const select = () => host.querySelector<HTMLSelectElement>('select[data-field="sandboxSize"]');
		expect(select()).toBeNull();
		act(() => root.unmount());
		root = createRoot(host);
		saved = { ...saved, extensions: ["web", "coding-tools"] };
		await openAgentSheet({ mode: "settings", agentId: "x" });
		act(() => root.render(createElement(ConfigureHarness)));
		expect([...select()!.options].map((option) => option.textContent)).toEqual(["The one in Settings (Standard), or what a task needs", "Tiny, $0.01 to $0.08 an hour", "Large, $0.11 to $0.40 an hour"]);
		act(() => {
			select()!.value = "large";
			select()!.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(host.textContent).toContain("Unsaved: sandbox size");
	});

	it("renders model-specific reasoning levels, clamps on model switch, and saves changes", async () => {
		await openAgentSheet({ mode: "settings", agentId: "x" });
		act(() => root.render(createElement(ConfigureHarness)));

		const buttons = () => [...host.querySelectorAll<HTMLButtonElement>(".agent-reasoning button")].map((b) => ({ text: b.textContent, pressed: b.getAttribute("aria-pressed") }));
		expect(buttons()).toEqual([
			{ text: "Default", pressed: "false" },
			{ text: "Low", pressed: "false" },
			{ text: "Medium", pressed: "false" },
			{ text: "High", pressed: "false" },
			{ text: "Xhigh", pressed: "true" },
			{ text: "Max", pressed: "false" },
		]);

		// Switching to Haiku clamps Xhigh -> High and hides unsupported levels.
		const select = host.querySelector<HTMLSelectElement>('select[data-field="model"]')!;
		act(() => {
			select.value = "anthropic/claude-haiku-5-5";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(buttons()).toEqual([
			{ text: "Default", pressed: "false" },
			{ text: "Low", pressed: "false" },
			{ text: "Medium", pressed: "false" },
			{ text: "High", pressed: "true" },
		]);
		expect(host.textContent).toContain("Adjusted from Xhigh to High for Claude Haiku 5.5.");
		expect(host.textContent).toContain("Unsaved: model and reasoning");

		// Switching to DeepSeek Flash shows Off instead of Default and keeps High.
		act(() => {
			select.value = "deepseek/deepseek-flash";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(buttons()).toEqual([
			{ text: "Off", pressed: "false" },
			{ text: "Low", pressed: "false" },
			{ text: "High", pressed: "true" },
			{ text: "Max", pressed: "false" },
		]);

		// Clicking Off selects Off and clears the clamped message.
		const offBtn = host.querySelector<HTMLButtonElement>(".agent-reasoning button")!;
		act(() => offBtn.click());
		expect(offBtn.getAttribute("aria-pressed")).toBe("true");
		expect(host.textContent).toContain("Reasoning turned off for faster, cheaper replies.");

		// Saving sends thinkingLevel: null with the new model.
		await act(async () => {
			await submitSheet();
		});
		expect(calls.find((c) => c.method === "PATCH")).toEqual({
			path: "/agents/x",
			method: "PATCH",
			body: { model: { provider: "deepseek", modelId: "deepseek-flash" }, thinkingLevel: null },
		});
	});

	it("shows the reasoning tag in Overview's Setup at a glance row", async () => {
		await openAgentSheet({ mode: "settings", agentId: "x" });
		act(() => root.render(createElement(OverviewHarness)));
		const tag = host.querySelector(".agent-glance-reasoning");
		expect(tag?.textContent).toBe("Xhigh reasoning");
		expect(tag?.getAttribute("data-active")).toBe("true");
	});

	it("supports reasoning level on Main's settings page", async () => {
		receive({ type: "summaries", list: [{ id: 1, kind: "main", title: "", updatedAt: 1, pinned: true, busy: false, model: { provider: "deepseek", modelId: "deepseek-flash" } }] }, { sync: true });
		await openAgentSheet({ mode: "settings", agentId: MAIN_ID });
		act(() => root.render(createElement(MainHarness)));

		const labels = [...host.querySelectorAll<HTMLButtonElement>(".agent-reasoning button")].map((b) => b.textContent);
		expect(labels).toEqual(["Off", "Low", "High", "Max"]);

		const highBtn = [...host.querySelectorAll<HTMLButtonElement>(".agent-reasoning button")].find((b) => b.textContent === "High")!;
		act(() => highBtn.click());
		expect(host.textContent).toContain("Unsaved: reasoning");

		await act(async () => {
			await submitSheet();
		});
		expect(calls.at(-1)).toEqual({ path: "/configure", method: "POST", body: { thinkingLevel: "high" } });
	});
});
