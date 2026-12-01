// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { app } from "../../public/app/store/app.ts";
import { commit, current, resetBridge } from "../../public/app/store/conversation.ts";
import { queryClient } from "../../public/app/store/queries.ts";
import { MenuHost } from "../../public/app/ui/common/Menu.tsx";
import { ChatMore, ChatTitle, startRename } from "../../public/app/ui/sidebar/Bar.tsx";
import { patchChat } from "../../public/app/ui/sidebar/chats.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeAll(() => {
	// jsdom has no popover API: the menu host opens and closes as a browser's would, with its toggle event.
	const open = new WeakSet<Element>();
	const matches = Element.prototype.matches;
	Element.prototype.matches = function (this: Element, selector: string) {
		return selector === ":popover-open" ? open.has(this) : matches.call(this, selector);
	} as typeof Element.prototype.matches;
	Object.assign(HTMLElement.prototype, {
		showPopover(this: HTMLElement) {
			open.add(this);
		},
		hidePopover(this: HTMLElement) {
			open.delete(this);
			this.dispatchEvent(Object.assign(new Event("toggle"), { newState: "closed" }));
		},
	});
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fetch that answers /projects with no project listed, and hands each PATCH to `patches` to settle. */
function server() {
	const patches: { url: string; body: unknown; settle: (response: Response) => void }[] = [];
	const fetch = vi.fn((url: string, init?: RequestInit) => {
		if (init?.method === "PATCH") return new Promise<Response>((settle) => patches.push({ url, body: JSON.parse(String(init.body)), settle }));
		if (url.startsWith("/projects")) return Promise.resolve(json({ available: true, projects: [] }));
		return Promise.resolve(json({}));
	});
	vi.stubGlobal("fetch", fetch);
	return { fetch, patches };
}

const flush = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

function showSession(id: number, title: string) {
	commit((s) => {
		s.focusId = id;
		s.focus = { kind: "session" as never, title };
	}, { sync: true });
}

function type(field: HTMLInputElement, value: string) {
	// React tracks the value it last set; the native setter and an input event are what a person's typing does.
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
	field.dispatchEvent(new Event("input", { bubbles: true }));
}

const key = (field: HTMLElement, init: KeyboardEventInit) => field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));

beforeEach(() => {
	resetBridge({ schedule: (run) => run() });
	queryClient.clear();
	app.setState({ ui: { ...app.getState().ui, tab: "agent" } });
	showSession(42, "Add a new page");
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

const render = () => act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Fragment, null, createElement(ChatTitle), createElement(ChatMore), createElement(MenuHost)))));
const title = () => host.querySelector("#chat-title")!.textContent;

it("opens Rename from the session's ⋯ menu, even with its project no longer listed, and saves the server's title", async () => {
	const { patches } = server();
	render();
	await flush();
	// No project lists this session: its ⋯ is there all the same, with Rename.
	const more = host.querySelector<HTMLButtonElement>("#chat-more")!;
	expect(more).not.toBeNull();
	act(() => more.click());
	const rename = [...document.querySelectorAll<HTMLButtonElement>(".menu-row")].find((row) => row.textContent === "Rename")!;
	expect(rename).toBeDefined();
	act(() => rename.click());
	const field = host.querySelector<HTMLInputElement>("#chat-title input")!;
	expect(field.value).toBe("Add a new page");
	expect(document.activeElement).toBe(field);
	act(() => type(field, "  Fix   toolbar "));
	act(() => void key(field, { key: "Enter" }));
	expect(title()).toBe("Fix   toolbar");
	expect(patches[0]).toMatchObject({ url: "/conversations/42", body: { title: "Fix   toolbar" } });
	// The server tidies the spaces: the bar shows what it saved.
	await act(async () => patches[0]!.settle(json({ id: 42, title: "Fix toolbar" })));
	await flush();
	expect(title()).toBe("Fix toolbar");
});

it("keeps the name on Escape, and doesn't save on an Enter that picks an input method's candidate", async () => {
	const { patches } = server();
	render();
	act(() => startRename(42));
	let field = host.querySelector<HTMLInputElement>("#chat-title input")!;
	act(() => type(field, "途中"));
	act(() => void key(field, { key: "Enter", isComposing: true }));
	act(() => void key(field, { key: "Enter", keyCode: 229 } as KeyboardEventInit));
	expect(host.querySelector("#chat-title input")).not.toBeNull();
	expect(patches).toHaveLength(0);
	act(() => void key(field, { key: "Escape" }));
	expect(host.querySelector("#chat-title input")).toBeNull();
	expect(title()).toBe("Add a new page");
	expect(patches).toHaveLength(0);
	act(() => startRename(42));
	field = host.querySelector<HTMLInputElement>("#chat-title input")!;
	expect(field.value).toBe("Add a new page");
});

it("puts the old name back when the server refuses the new one", async () => {
	const { patches } = server();
	render();
	act(() => startRename(42));
	const field = host.querySelector<HTMLInputElement>("#chat-title input")!;
	act(() => type(field, "Refused name"));
	act(() => void key(field, { key: "Enter" }));
	await act(async () => patches[0]!.settle(json({ error: "nope" }, 400)));
	await flush();
	expect(title()).toBe("Add a new page");
});

it("lets a newer rename stand when an older one fails after it", async () => {
	const { patches } = server();
	render();
	for (const name of ["First", "Second"]) {
		act(() => startRename(42));
		const field = host.querySelector<HTMLInputElement>("#chat-title input")!;
		act(() => type(field, name));
		act(() => void key(field, { key: "Enter" }));
	}
	expect(patches.map((each) => (each.body as { title: string }).title)).toEqual(["First", "Second"]);
	await act(async () => patches[1]!.settle(json({ id: 42, title: "Second" })));
	await act(async () => patches[0]!.settle(json({ error: "too late" }, 500)));
	await flush();
	expect(title()).toBe("Second");
});

it("saves what was typed when another chat is opened mid-edit, and doesn't open the field again on coming back", async () => {
	const { patches } = server();
	render();
	act(() => startRename(42));
	act(() => type(host.querySelector<HTMLInputElement>("#chat-title input")!, "Typed before leaving"));
	// Back to another session: no blur reaches a field a navigation takes away.
	act(() => showSession(77, "Another session"));
	expect(host.querySelector("#chat-title input")).toBeNull();
	expect(patches).toHaveLength(1);
	expect(patches[0]).toMatchObject({ url: "/conversations/42", body: { title: "Typed before leaving" } });
	await act(async () => patches[0]!.settle(json({ id: 42, title: "Typed before leaving" })));
	act(() => showSession(42, "Typed before leaving"));
	expect(host.querySelector("#chat-title input")).toBeNull();
	expect(title()).toBe("Typed before leaving");
});

it("puts a thread's old name back in the bar too when it was opened while its rename was on its way", async () => {
	const { patches } = server();
	commit((s) => {
		s.focusId = 1;
		s.focus = { kind: "main", title: "" };
		s.conversations = [{ id: 9, kind: "thread", title: "Old", updatedAt: 0, pinned: false, busy: false }];
	}, { sync: true });
	const renamed = patchChat(9, { title: "New" });
	// Opened now: the bar takes the name its row has.
	commit((s) => {
		s.focusId = 9;
		s.focus = { kind: "thread", title: s.conversations[0]!.title };
	}, { sync: true });
	expect(current().focus.title).toBe("New");
	patches[0]!.settle(json({ error: "nope" }, 400));
	await renamed;
	expect(current().conversations[0]!.title).toBe("Old");
	expect(current().focus.title).toBe("Old");
});
