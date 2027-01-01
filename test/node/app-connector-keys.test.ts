// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GroupedKey } from "../../public/app/ui/settings/ProviderKeys.tsx";

// Settings → Connectors → Keys: the connectors' credentials, set, replaced and removed as the models' API keys are.

const { queryClient } = await import("../../public/app/store/queries.ts");
const { ProviderKeysSection, keyState } = await import("../../public/app/ui/settings/ProviderKeys.tsx");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
let calls: { path: string; method: string; body?: any }[];
let served: { canStore: boolean; providers: GroupedKey[] };
beforeEach(() => {
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
	calls = [];
	served = {
		canStore: true,
		providers: [
			{ id: "anthropic", label: "Anthropic", set: "settings", ends: "abcd" },
			{ id: "telegram-token", label: "Telegram bot token", group: "Telegram", set: null },
			{ id: "telegram-chat", label: "Telegram chat ID", group: "Telegram", set: "secret" },
			{ id: "brave", label: "Brave Search", group: "Web search", set: "settings", ends: "wxyz" },
		],
	};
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
const render = async (page?: "models" | "connectors") => {
	act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(ProviderKeysSection, { open: true, page }))));
	await settle();
};
const rows = () => [...host.querySelectorAll<HTMLElement>("[data-provider]")].map((each) => each.dataset.provider);
const row = (id: string) => host.querySelector<HTMLElement>(`[data-provider="${id}"]`)!;
const button = (within: Element, text: string) => [...within.querySelectorAll("button")].find((each) => each.textContent === text)!;

it("lists the connectors' on the Connectors page and the models' on the Models page, each saying only where it is set", async () => {
	// A short value (a chat's id) comes with no end to show.
	expect(keyState({ id: "a", label: "A", set: "settings" })).toBe("Set here");
	await render("connectors");
	expect(host.querySelector("section")!.dataset.page).toBe("connectors");
	expect(host.querySelector("h2")!.textContent).toBe("Keys");
	expect(rows()).toEqual(["telegram-token", "telegram-chat", "brave"]);
	expect(row("telegram-token").textContent).toContain("Not set");
	expect(row("telegram-chat").textContent).toContain("Set as a Worker secret");
	expect(row("telegram-chat").dataset.group).toBe("Telegram");
	expect(row("brave").textContent).toContain("Set here · ends in wxyz");
	expect(button(row("telegram-chat"), "Remove")).toBeUndefined();
	expect(button(row("brave"), "Remove")).toBeDefined();
	expect(button(row("brave"), "Replace")).toBeDefined();
	await render();
	expect(host.querySelector("section")!.dataset.page).toBe("models");
	expect(host.querySelector("h2")!.textContent).toBe("API keys");
	expect(rows()).toEqual(["anthropic"]);
});

it("sets one from a password field named for it, and removes one set here", async () => {
	await render("connectors");
	await act(async () => button(row("telegram-token"), "Set").click());
	const input = host.querySelector<HTMLInputElement>(".provider-key-form input")!;
	expect(input.type).toBe("password");
	expect(input.getAttribute("aria-label")).toBe("Telegram bot token");
	act(() => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "123456:made-up-bot-token");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	served = { ...served, providers: served.providers.map((each) => (each.id === "telegram-token" ? { ...each, set: "settings", ends: "oken" } : each)) };
	await act(async () => host.querySelector<HTMLFormElement>(".provider-key-form")!.requestSubmit());
	await settle();
	expect(calls.at(-1)).toEqual({ path: "/provider-keys", method: "PUT", body: { id: "telegram-token", key: "123456:made-up-bot-token" } });
	expect(host.querySelector(".provider-key-form")).toBeNull();
	expect(row("telegram-token").textContent).toContain("ends in oken");
	expect(host.textContent).not.toContain("made-up-bot-token");
	await act(async () => button(row("brave"), "Remove").click());
	await settle();
	expect(calls.at(-1)).toMatchObject({ path: "/provider-keys?id=brave", method: "DELETE" });
});

it("offers no way to set one while keys can't be kept", async () => {
	served = { ...served, canStore: false };
	await render("connectors");
	expect(host.textContent).toContain("CONNECTORS_KEY");
	expect(button(row("telegram-token"), "Set").disabled).toBe(true);
});
