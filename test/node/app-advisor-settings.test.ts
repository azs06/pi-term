// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdvisorModelAnswer } from "../../public/app/ui/settings/types.ts";

const { app } = await import("../../public/app/store/app.ts");
const { queryClient } = await import("../../public/app/store/queries.ts");
const { AdvisorSection, advisorModelOptions, parseAdvisorSelection } = await import("../../public/app/ui/settings/AdvisorSection.tsx");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OPUS = { provider: "anthropic", modelId: "claude-opus-5-5" };
const SONNET = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
const GEMINI = { provider: "google", modelId: "gemini-4-neon" };

const baseChoices = [
	{ value: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5", provider: "anthropic", modelId: "claude-opus-5-5", viaMac: false, isDefault: true },
	{ value: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol", provider: "openai", modelId: "gpt-6.1-sol", viaMac: true },
	{ value: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5", provider: "anthropic", modelId: "claude-sonnet-5-5", viaMac: false },
	{ value: "google/gemini-4-neon", label: "Gemini 4 Neon", provider: "google", modelId: "gemini-4-neon", viaMac: false },
];

describe("advisorModelOptions and parseAdvisorSelection", () => {
	it("marks the default option and relayed models", () => {
		const options = advisorModelOptions(
			{ model: OPUS, custom: false, defaultModel: OPUS, available: true, choices: baseChoices },
			() => "via Mac",
		);
		expect(options.map((o) => [o.value, o.label])).toEqual([
			["anthropic/claude-opus-5-5", "Claude Opus 5.5 (Default)"],
			["openai/gpt-6.1-sol", "GPT-6.1 Sol · via Mac"],
			["anthropic/claude-sonnet-5-5", "Claude Sonnet 5.5"],
			["google/gemini-4-neon", "Gemini 4 Neon"],
		]);
	});

	it("includes an unavailable default entry when ANTHROPIC_API_KEY is missing", () => {
		const options = advisorModelOptions(
			{ model: null, custom: false, defaultModel: null, available: false, choices: [baseChoices[3]] },
			() => "via Mac",
		);
		expect(options[0]).toMatchObject({ value: "", label: "Claude Opus 5.5 (Default · unavailable)" });
		expect(options[1]).toMatchObject({ value: "google/gemini-4-neon", label: "Gemini 4 Neon" });
	});

	it("keeps an unavailable custom model visible in the list", () => {
		const options = advisorModelOptions(
			{ model: GEMINI, custom: true, defaultModel: OPUS, available: false, choices: [baseChoices[0]] },
			() => "via Mac",
		);
		expect(options.at(-1)).toMatchObject({ value: "google/gemini-4-neon", label: "gemini-4-neon (unavailable)" });
	});

	it("parses selections, mapping default or empty back to null", () => {
		expect(parseAdvisorSelection("", OPUS)).toBeNull();
		expect(parseAdvisorSelection("anthropic/claude-opus-5-5", OPUS)).toBeNull();
		expect(parseAdvisorSelection("google/gemini-4-neon", OPUS)).toEqual(GEMINI);
		expect(parseAdvisorSelection("google/gemini-4-neon", null)).toEqual(GEMINI);
	});
});

let host: HTMLDivElement;
let root: Root;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const flush = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

function choose(select: HTMLSelectElement, value: string) {
	Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
	select.dispatchEvent(new Event("change", { bubbles: true }));
}

beforeEach(() => {
	queryClient.clear();
	app.setState((s) => ({ ui: { ...s.ui, tab: "settings", toast: undefined } }));
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

async function renderSection() {
	act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(AdvisorSection, { open: true }))));
	await flush();
	await flush();
}

describe("AdvisorSection", () => {
	it("loads the current advisor model, saves changes, and resets to default when Opus is picked", async () => {
		let state: AdvisorModelAnswer = { model: OPUS, custom: false, defaultModel: OPUS, available: true, choices: baseChoices };
		const puts: unknown[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const method = init?.method ?? "GET";
				if (url === "/advisor-model" && method === "GET") return json(state);
				if (url === "/advisor-model" && method === "PUT") {
					const body = JSON.parse(String(init?.body)) as { model: { provider: string; modelId: string } | null };
					puts.push(body);
					state = body.model === null
						? { ...state, model: OPUS, custom: false, available: true }
						: { ...state, model: body.model, custom: true, available: true };
					return json(state);
				}
				return json({ error: "not found" }, 404);
			}),
		);

		await renderSection();
		const select = host.querySelector<HTMLSelectElement>("#advisor-model")!;
		expect(select.value).toBe("anthropic/claude-opus-5-5");
		expect(select.disabled).toBe(false);

		act(() => choose(select, "anthropic/claude-sonnet-5-5"));
		await flush();
		await flush();
		expect(puts).toEqual([{ model: SONNET }]);
		expect(select.value).toBe("anthropic/claude-sonnet-5-5");

		act(() => choose(select, "anthropic/claude-opus-5-5"));
		await flush();
		await flush();
		expect(puts).toEqual([{ model: SONNET }, { model: null }]);
		expect(select.value).toBe("anthropic/claude-opus-5-5");
	});

	it("shows an error alert if saving fails", async () => {
		const initial: AdvisorModelAnswer = { model: OPUS, custom: false, defaultModel: OPUS, available: true, choices: baseChoices };
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				if (url === "/advisor-model" && (init?.method ?? "GET") === "GET") return json(initial);
				return json({ error: "Model is not available" }, 400);
			}),
		);

		await renderSection();
		const select = host.querySelector<HTMLSelectElement>("#advisor-model")!;
		act(() => choose(select, "google/gemini-4-neon"));
		await flush();
		await flush();

		const alert = host.querySelector<HTMLElement>("#advisor-model-error");
		expect(alert?.textContent).toContain("Model is not available");
		expect(select.value).toBe("anthropic/claude-opus-5-5");
	});
});
