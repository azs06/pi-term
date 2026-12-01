// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { app } from "../../public/app/store/app.ts";
import { commit, resetBridge } from "../../public/app/store/conversation.ts";
import { ChatTitle, startRename } from "../../public/app/ui/sidebar/Bar.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	resetBridge({ schedule: (run) => run() });
	app.setState({ ui: { ...app.getState().ui, tab: "agent" } });
	commit((s) => {
		s.focusId = 42;
		s.focus = { kind: "session" as never, title: "Add a new page" };
	}, { sync: true });
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

it("renames a coding session in its bar: Enter saves through PATCH, Escape keeps the name", async () => {
	const fetch = vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
	vi.stubGlobal("fetch", fetch);
	act(() => root.render(createElement(ChatTitle)));
	expect(host.textContent).toBe("Add a new page");

	act(() => startRename(42));
	let field = host.querySelector("input")!;
	expect(field.value).toBe("Add a new page");
	expect(document.activeElement).toBe(field);
	// Escape: the old name, nothing sent.
	act(() => void field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
	expect(host.querySelector("input")).toBeNull();
	expect(fetch).not.toHaveBeenCalled();

	act(() => startRename(42));
	field = host.querySelector("input")!;
	field.value = "  AI software page  ";
	await act(async () => void field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
	expect(host.querySelector("input")).toBeNull();
	expect(host.textContent).toBe("AI software page");
	expect(fetch).toHaveBeenCalledTimes(1);
	const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
	expect(url).toBe("/conversations/42");
	expect(init.method).toBe("PATCH");
	expect(JSON.parse(String(init.body))).toEqual({ title: "AI software page" });
});

it("offers no field on a thread or when another chat's rename was asked", () => {
	act(() => root.render(createElement(ChatTitle)));
	act(() => startRename(7));
	expect(host.querySelector("input")).toBeNull();
});

it("puts the session's old name back when the server refuses the new one", async () => {
	vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "nope" }), { status: 400, headers: { "content-type": "application/json" } })));
	act(() => root.render(createElement(ChatTitle)));
	act(() => startRename(42));
	const field = host.querySelector("input")!;
	field.value = "Refused name";
	await act(async () => void field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
	await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
	expect(host.textContent).toBe("Add a new page");
});
