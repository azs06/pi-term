// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "zustand";
import { flush, receive, resetBridge } from "../../public/app/store/conversation.ts";
import { agentsQuery, queryClient } from "../../public/app/store/queries.ts";
import { ConfigureTab, SaveBar } from "../../public/app/ui/agents/AgentFields.tsx";
import { openAgentSheet, sheetStore, submitSheet } from "../../public/app/ui/agents/sheet.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CHOICES = [
	{ value: "google/gemini-4-neon", label: "Gemini 4 Neon", thinkingLevels: ["low", "high"], viaMac: false },
	{ value: "google/gemini-3.8-flash", label: "Gemini 3.8 Flash", thinkingLevels: ["off", "low", "high"], viaMac: false },
	{ value: "openai-api/gpt-6.1-sol", label: "GPT-6.1 Sol (API)", thinkingLevels: ["low", "medium", "high"], viaMac: false },
	{ value: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5", thinkingLevels: ["low", "high"], viaMac: false },
];

function ConfigureHarness() {
	const sheet = useStore(sheetStore, (s) => s.sheet);
	if (!sheet) return null;
	return createElement(
		QueryClientProvider,
		{ client: queryClient },
		createElement(
			"form",
			{
				id: "agent-form",
				onSubmit: (e) => {
					e.preventDefault();
					void submitSheet();
				},
			},
			createElement(ConfigureTab, { sheet }),
			createElement(SaveBar, { sheet }),
		),
	);
}

describe("Per-agent provider image generation toggle (DOM)", () => {
	let host: HTMLDivElement;
	let root: Root;
	let calls: { path: string; method: string; body?: unknown }[];
	let saved: Record<string, unknown>;

	beforeEach(() => {
		calls = [];
		saved = {
			id: "g1",
			name: "Design Helper",
			conversationId: 11,
			avatar: "",
			color: "",
			purpose: "Create images",
			brief: "",
			notes: "",
			model: { provider: "google", modelId: "gemini-4-neon" },
			imageGen: false,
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
			if (path === "/agents") {
				return new Response(JSON.stringify({ agents: [saved], offered: ["web", "images"], plugins: [], connectors: [], imageModels: ["flux-2-klein-4b", "nano-banana", "gpt-image"] }));
			}
			if (path === "/agents/g1/grants") return new Response(JSON.stringify({ grants: [] }));
			if (init.method === "PATCH" && path === "/agents/g1") saved = { ...saved, ...body };
			return new Response(JSON.stringify(saved));
		});
		queryClient.setQueryData(agentsQuery.queryKey, {
			agents: [saved],
			offered: ["web", "images"],
			plugins: [],
			connectors: [],
			imageModels: ["flux-2-klein-4b", "nano-banana", "gpt-image"],
		} as never);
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

	it("shows provider-specific toggle for Gemini/GPT, enables images tool on toggle, resets on provider switch, and saves", async () => {
		await openAgentSheet({ mode: "settings", agentId: "g1" });
		act(() => root.render(createElement(ConfigureHarness)));

		const field = () => host.querySelector<HTMLElement>('[data-field="imageGen"]');
		const toggle = () => host.querySelector<HTMLInputElement>('[data-field="imageGen"] input[type="checkbox"]');
		const imagesChip = () => host.querySelector<HTMLButtonElement>('button[data-tool="images"]');
		const select = host.querySelector<HTMLSelectElement>('select[data-field="model"]')!;

		expect(field()?.textContent).toContain("Nano Banana 3 image generation");
		expect(toggle()?.checked).toBe(false);
		expect(imagesChip()?.getAttribute("aria-pressed")).toBe("false");

		// Turning on Nano Banana 3 automatically enables the Images tool chip too.
		act(() => {
			toggle()!.click();
		});
		expect(toggle()?.checked).toBe(true);
		expect(imagesChip()?.getAttribute("aria-pressed")).toBe("true");

		// Switching to another Gemini model preserves imageGen.
		act(() => {
			select.value = "google/gemini-3.8-flash";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(toggle()?.checked).toBe(true);

		// Saving sends imageGen: true + images extension.
		await act(async () => {
			await submitSheet();
		});
		const patch = calls.find((c) => c.method === "PATCH" && c.path === "/agents/g1");
		expect(patch?.body).toMatchObject({
			model: { provider: "google", modelId: "gemini-3.8-flash" },
			imageGen: true,
			extensions: ["web", "images"],
		});

		// Switching to GPT resets imageGen to false and switches label to GPT Image generation.
		act(() => {
			select.value = "openai-api/gpt-6.1-sol";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(field()?.textContent).toContain("GPT Image generation");
		expect(toggle()?.checked).toBe(false);

		// Turning GPT Image on, then turning the Images chip off clears imageGen.
		act(() => {
			toggle()!.click();
		});
		expect(toggle()?.checked).toBe(true);
		act(() => {
			imagesChip()!.click();
		});
		expect(imagesChip()?.getAttribute("aria-pressed")).toBe("false");
		expect(toggle()?.checked).toBe(false);

		// Switching to Anthropic hides the provider toggle.
		act(() => {
			select.value = "anthropic/claude-sonnet-5-5";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(field()).toBeNull();
	});

	it("hides the toggle when the provider's image model is not configured on the deployment", async () => {
		queryClient.setQueryData(agentsQuery.queryKey, {
			agents: [saved],
			offered: ["web", "images"],
			plugins: [],
			connectors: [],
			imageModels: ["flux-2-klein-4b"],
		} as never);
		await openAgentSheet({ mode: "settings", agentId: "g1" });
		act(() => root.render(createElement(ConfigureHarness)));
		expect(host.querySelector('[data-field="imageGen"]')).toBeNull();
	});
});
