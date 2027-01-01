// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProviderKeysAnswer } from "../../public/app/ui/settings/ProviderKeys.tsx";

// Settings → Models → API keys: set, replace or remove a provider's key; the key itself is never shown.

const { qk, queryClient } = await import("../../public/app/store/queries.ts");
const { ProviderKeysSection, keyState, keysPoll } = await import("../../public/app/ui/settings/ProviderKeys.tsx");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
let calls: { path: string; method: string; body?: any }[];
let served: ProviderKeysAnswer;
beforeEach(() => {
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
	calls = [];
	served = { canStore: true, pending: false, providers: [{ id: "anthropic", label: "Anthropic", set: null }, { id: "deepseek", label: "DeepSeek", set: "secret" }, { id: "openai", label: "OpenAI", set: "settings", ends: "wxyz" }] };
	queryClient.clear();
	vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
		calls.push({ path, method: init.method ?? "GET", body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
		return new Response(JSON.stringify(served));
	});
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));
const render = async () => {
	act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(ProviderKeysSection, { open: true }))));
	await settle();
};
const row = (id: string) => host.querySelector<HTMLElement>(`[data-provider="${id}"]`)!;
const button = (within: Element, text: string) => [...within.querySelectorAll("button")].find((each) => each.textContent === text)!;

it("says where each key is set, and never more of one than its end", async () => {
	expect(keyState({ id: "a", label: "A", set: null })).toBe("Not set");
	expect(keyState({ id: "a", label: "A", set: "secret" })).toBe("Set as a Worker secret");
	expect(keyState({ id: "a", label: "A", set: "settings", ends: "wxyz" })).toBe("Set here · ends in wxyz");
	expect(keyState({ id: "a", label: "A", set: "settings", ends: "wxyz", unreadable: true })).toBe("Can't be read · set it again");
	await render();
	expect(row("anthropic").textContent).toContain("Not set");
	expect(button(row("anthropic"), "Remove")).toBeUndefined();
	expect(button(row("openai"), "Remove")).toBeDefined();
	expect(button(row("openai"), "Replace")).toBeDefined();
});

it("sets a key from a password field, and removes one set here", async () => {
	await render();
	await act(async () => button(row("anthropic"), "Set").click());
	const input = host.querySelector<HTMLInputElement>(".provider-key-form input")!;
	expect(input.type).toBe("password");
	act(() => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "sk-ant-test-1234");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	served = { ...served, providers: [{ id: "anthropic", label: "Anthropic", set: "settings", ends: "1234" }, ...served.providers.slice(1)] };
	await act(async () => host.querySelector<HTMLFormElement>(".provider-key-form")!.requestSubmit());
	await settle();
	expect(calls.at(-1)).toEqual({ path: "/provider-keys", method: "PUT", body: { id: "anthropic", key: "sk-ant-test-1234" } });
	expect(host.querySelector(".provider-key-form")).toBeNull();
	expect(row("anthropic").textContent).toContain("ends in 1234");
	await act(async () => button(row("openai"), "Remove").click());
	await settle();
	expect(calls.at(-1)).toMatchObject({ path: "/provider-keys?id=openai", method: "DELETE" });
});

it("offers no way to set one while keys can't be kept", async () => {
	served = { ...served, canStore: false };
	await render();
	expect(host.textContent).toContain("CONNECTORS_KEY");
	expect(button(row("anthropic"), "Set").disabled).toBe(true);
});

it("says a change waits for the current work, keeps asking, and reads the model lists again once the agent has started over it", async () => {
	keysPoll.ms = 30;
	queryClient.setQueryData(qk.advisorModel, { stale: true });
	served = { ...served, pending: true };
	await render();
	expect(host.querySelector('[role="status"]')?.textContent).toBe("Applies when the current work ends.");
	const asked = calls.length;
	await act(async () => void (await new Promise((done) => setTimeout(done, 100))));
	expect(calls.length).toBeGreaterThan(asked);
	expect(queryClient.getQueryState(qk.advisorModel)?.isInvalidated).toBe(false);
	// The agent started again: the note goes, the asking stops, and the advisor's models are read again.
	served = { ...served, pending: false };
	await act(async () => void (await new Promise((done) => setTimeout(done, 100))));
	expect(host.querySelector('[role="status"]')).toBeNull();
	expect(queryClient.getQueryState(qk.advisorModel)?.isInvalidated).toBe(true);
	const after = calls.length;
	await act(async () => void (await new Promise((done) => setTimeout(done, 100))));
	expect(calls.length).toBe(after);
	keysPoll.ms = 3_000;
});
