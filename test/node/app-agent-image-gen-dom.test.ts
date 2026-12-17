// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "zustand";
import { flush, receive, resetBridge } from "../../public/app/store/conversation.ts";
import { agentsQuery, queryClient } from "../../public/app/store/queries.ts";
import { ConfigureTab, MainForm, SaveBar } from "../../public/app/ui/agents/AgentFields.tsx";
import { MAIN_ID, openAgentSheet, sheetStore, sheetUnsaved, submitSheet } from "../../public/app/ui/agents/sheet.ts";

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

function MainHarness() {
	const sheet = useStore(sheetStore, (s) => s.sheet);
	if (!sheet) return null;
	return createElement(
		"form",
		{
			id: "agent-form",
			onSubmit: (e) => {
				e.preventDefault();
				void submitSheet();
			},
		},
		createElement(MainForm, { sheet }),
		createElement(SaveBar, { sheet }),
	);
}

describe("Per-agent provider image generation toggle (DOM)", () => {
	let host: HTMLDivElement;
	let root: Root;
	let calls: { path: string; method: string; body?: unknown }[];
	let saved: Record<string, unknown>;
	let defaultImageModels: string[];

	beforeEach(() => {
		calls = [];
		defaultImageModels = ["flux-2-klein-4b"];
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
				return new Response(
					JSON.stringify({
						agents: [saved],
						offered: ["web", "images"],
						plugins: [],
						connectors: [],
						imageModels: ["flux-2-klein-4b", "nano-banana", "gpt-image"],
						defaultImageModels,
					}),
				);
			}
			if (path === "/agents/g1/grants") return new Response(JSON.stringify({ grants: [] }));
			if (init.method === "PATCH" && path === "/agents/g1") {
				saved = { ...saved, ...body, ...(body.imageGen === null ? { imageGen: undefined } : {}) };
			}
			return new Response(JSON.stringify(saved));
		});
		queryClient.setQueryData(agentsQuery.queryKey, {
			agents: [saved],
			offered: ["web", "images"],
			plugins: [],
			connectors: [],
			imageModels: ["flux-2-klein-4b", "nano-banana", "gpt-image"],
			defaultImageModels,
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

	it("shows provider-specific toggle for Gemini/GPT, enables images tool on toggle, preserves on round-trip, and sends imageGen after provider switch + re-enable", async () => {
		await openAgentSheet({ mode: "settings", agentId: "g1" });
		act(() => root.render(createElement(ConfigureHarness)));

		const field = () => host.querySelector<HTMLElement>('[data-field="imageGen"]');
		const toggle = () => host.querySelector<HTMLInputElement>('[data-field="imageGen"] input[type="checkbox"]');
		const imagesChip = () => host.querySelector<HTMLButtonElement>('button[data-tool="images"]');
		const select = host.querySelector<HTMLSelectElement>('select[data-field="model"]')!;

		expect(field()?.textContent).toContain("Nano Banana 3 image generation");
		expect(field()?.textContent).toContain("Currently only used if asked for by name.");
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
		const firstPatch = calls.find((c) => c.method === "PATCH" && c.path === "/agents/g1");
		expect(firstPatch?.body).toMatchObject({
			model: { provider: "google", modelId: "gemini-3.8-flash" },
			imageGen: true,
			extensions: ["web", "images"],
		});

		// Switching Gemini -> Anthropic -> Gemini restores imageGen: true and leaves the form clean.
		act(() => {
			select.value = "anthropic/claude-sonnet-5-5";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(field()).toBeNull();
		act(() => {
			select.value = "google/gemini-3.8-flash";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(toggle()?.checked).toBe(true);
		expect(sheetUnsaved()).toBeUndefined();

		// Switching Gemini (imageGen: true) -> GPT resets toggle to false, then re-enabling GPT Image sends imageGen: true with the model PATCH.
		calls = [];
		act(() => {
			select.value = "openai-api/gpt-6.1-sol";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(field()?.textContent).toContain("GPT Image generation");
		expect(toggle()?.checked).toBe(false);
		act(() => {
			toggle()!.click();
		});
		expect(toggle()?.checked).toBe(true);
		await act(async () => {
			await submitSheet();
		});
		const secondPatch = calls.find((c) => c.method === "PATCH" && c.path === "/agents/g1");
		expect(secondPatch?.body).toEqual({
			model: { provider: "openai-api", modelId: "gpt-6.1-sol" },
			imageGen: true,
		});

		// Turning the Images chip off clears imageGen.
		act(() => {
			imagesChip()!.click();
		});
		expect(imagesChip()?.getAttribute("aria-pressed")).toBe("false");
		expect(toggle()?.checked).toBe(false);
	});

	it("reflects a deployment keyed default when imageGen is unset and lets the agent turn it off", async () => {
		defaultImageModels = ["nano-banana", "flux-2-klein-4b"];
		saved = { ...saved, extensions: ["web", "images"] };
		queryClient.setQueryData(agentsQuery.queryKey, {
			agents: [saved],
			offered: ["web", "images"],
			plugins: [],
			connectors: [],
			imageModels: ["nano-banana", "flux-2-klein-4b"],
			defaultImageModels,
		} as never);

		await openAgentSheet({ mode: "settings", agentId: "g1" });
		act(() => root.render(createElement(ConfigureHarness)));

		const toggle = host.querySelector<HTMLInputElement>('[data-field="imageGen"] input[type="checkbox"]')!;
		expect(toggle.checked).toBe(true);

		act(() => {
			toggle.click();
		});
		expect(toggle.checked).toBe(false);
		expect(host.querySelector('[data-field="imageGen"]')?.textContent).toContain("Disabled for this agent.");
		await act(async () => {
			await submitSheet();
		});
		const patch = calls.find((c) => c.method === "PATCH" && c.path === "/agents/g1");
		expect(patch?.body).toEqual({ imageGen: false });
	});

	it("hides the toggle when the provider's image model is not configured on the deployment", async () => {
		queryClient.setQueryData(agentsQuery.queryKey, {
			agents: [saved],
			offered: ["web", "images"],
			plugins: [],
			connectors: [],
			imageModels: ["flux-2-klein-4b"],
			defaultImageModels: ["flux-2-klein-4b"],
		} as never);
		await openAgentSheet({ mode: "settings", agentId: "g1" });
		act(() => root.render(createElement(ConfigureHarness)));
		expect(host.querySelector('[data-field="imageGen"]')).toBeNull();
	});

	it("does not dirty Main's settings form when switching model families", async () => {
		receive(
			{
				type: "summaries",
				list: [{ id: 1, kind: "main", title: "", updatedAt: 1, pinned: true, busy: false, model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } }],
			},
			{ sync: true },
		);
		flush();
		await openAgentSheet({ mode: "settings", agentId: MAIN_ID });
		act(() => root.render(createElement(MainHarness)));

		const select = host.querySelector<HTMLSelectElement>('select[data-field="model"]')!;
		expect(sheetUnsaved()).toBeUndefined();

		act(() => {
			select.value = "google/gemini-4-neon";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(sheetStore.getState().sheet?.fields).not.toHaveProperty("imageGen");
		expect(sheetUnsaved()).toBe("its model");

		act(() => {
			select.value = "anthropic/claude-sonnet-5-5";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(sheetUnsaved()).toBeUndefined();
	});
});
