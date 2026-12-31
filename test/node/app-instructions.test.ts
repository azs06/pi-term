// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InstructionsAnswer } from "../../public/app/ui/settings/Instructions.tsx";

// Settings → Standing instructions: edit the server's copy, and choose when a machine's file differs.

const { queryClient } = await import("../../public/app/store/queries.ts");
const { InstructionsSection, canSave } = await import("../../public/app/ui/settings/Instructions.tsx");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const answer = (over: Partial<InstructionsAnswer> = {}): InstructionsAnswer => ({ text: "- Answer briefly.", hash: "h1", at: 1, by: "app", partial: false, max: 16_000, conflicts: [], ...over });
let host: HTMLElement;
let root: Root;
let calls: { path: string; method: string; body?: any }[];
let served: InstructionsAnswer;
beforeEach(() => {
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
	calls = [];
	served = answer();
	queryClient.clear();
	vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
		const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
		calls.push({ path, method: init.method ?? "GET", body });
		if (init.method === "PUT") served = answer({ text: body.text, hash: "h2" });
		if (init.method === "DELETE") served = answer({ conflicts: [] });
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
	act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(InstructionsSection, { open: true }))));
	await settle();
};
const type = (text: string) =>
	act(() => {
		const area = host.querySelector<HTMLTextAreaElement>("#instructions-text")!;
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
		area.dispatchEvent(new Event("input", { bubbles: true }));
	});

it("saves only what changed and fits", () => {
	expect(canSave("- Answer briefly.", answer())).toBe(false);
	expect(canSave("- Other.", answer())).toBe(true);
	expect(canSave("x".repeat(11), answer({ max: 10 }))).toBe(false);
	expect(canSave("anything", undefined)).toBe(false);
});

it("shows the server's copy and saves an edit from the version it began from", async () => {
	await render();
	const area = host.querySelector<HTMLTextAreaElement>("#instructions-text")!;
	const save = host.querySelector<HTMLButtonElement>("#instructions-save")!;
	expect(area.value).toBe("- Answer briefly.");
	expect(save.disabled).toBe(true);
	type("- Answer briefly.\n- In Bangla.");
	expect(save.disabled).toBe(false);
	await act(async () => save.click());
	await settle();
	expect(calls.at(-1)).toEqual({ path: "/instructions", method: "PUT", body: { text: "- Answer briefly.\n- In Bangla.", base: "h1" } });
	expect(area.value).toBe("- Answer briefly.\n- In Bangla.");
	expect(save.disabled).toBe(true);
});

it("lists a machine whose file differs, to use or to dismiss", async () => {
	served = answer({ conflicts: [{ machine: "pi", name: "Raspberry Pi", text: "- As the Pi has it.", at: 2 }] });
	await render();
	expect(host.textContent).toContain("Raspberry Pi has another version");
	const [use, dismiss] = [...host.querySelectorAll<HTMLButtonElement>(".instructions-conflict button")];
	await act(async () => use!.click());
	await settle();
	expect(calls.at(-1)).toEqual({ path: "/instructions", method: "PUT", body: { text: "- As the Pi has it.", machine: "pi" } });
	served = answer({ conflicts: [{ machine: "pi", name: "Raspberry Pi", text: "x", at: 2 }] });
	queryClient.clear();
	await render();
	await act(async () => host.querySelectorAll<HTMLButtonElement>(".instructions-conflict button")[1]!.click());
	await settle();
	expect(calls.at(-1)).toMatchObject({ path: "/instructions?machine=pi", method: "DELETE" });
	expect(dismiss).toBeDefined();
	expect(host.querySelector(".instructions-conflict")).toBeNull();
});
