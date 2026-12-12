// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useComposerViewport } from "../../public/app/ui/composer/useComposerViewport.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let viewport: EventTarget & { height: number; offsetTop: number; scale: number };

function Draft({ tab }: { tab: "agent" | "today" }) {
	const ref = useRef<HTMLTextAreaElement>(null);
	useComposerViewport(ref, tab, "Draft");
	return createElement("textarea", { ref });
}

beforeEach(() => {
	viewport = Object.assign(new EventTarget(), { height: innerHeight, offsetTop: 0, scale: 1 });
	vi.stubGlobal("visualViewport", viewport);
	root = createRoot(document.body.appendChild(document.createElement("div")));
	act(() => root.render(createElement(Draft, { tab: "agent" })));
});

afterEach(() => {
	act(() => root.unmount());
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

it("keeps the focused composer above a visual keyboard, then restores the page on navigation", () => {
	const input = document.querySelector("textarea")!;
	input.focus();
	viewport.height -= 300;
	viewport.dispatchEvent(new Event("resize"));
	expect(document.body.style.height).toBe(`${viewport.height}px`);
	viewport.offsetTop = 42;
	viewport.dispatchEvent(new Event("scroll"));
	expect(document.body.style.height).toBe(`${viewport.height + 42}px`);
	act(() => root.render(createElement(Draft, { tab: "today" })));
	expect(document.body.style.height).toBe("");
	expect(document.body.hasAttribute("data-chat-keyboard")).toBe(false);
});

it("leaves browser toolbar changes, pinch zoom and an already resized layout alone", () => {
	const input = document.querySelector("textarea")!;
	input.focus();
	for (const [delta, scale] of [[0, 1], [80, 1], [300, 2]] as const) {
		viewport.height = innerHeight - delta;
		viewport.scale = scale;
		viewport.dispatchEvent(new Event("resize"));
		expect(document.body.style.height).toBe("");
	}
	viewport.scale = 1;
	viewport.dispatchEvent(new Event("resize"));
	expect(document.body.style.height).not.toBe("");
	input.blur();
	expect(document.body.style.height).toBe("");
});

it.each([true, false])("uses JavaScript sizing only as a fallback (native support %s)", (native) => {
	vi.stubGlobal("CSS", { supports: (feature: string) => feature === "field-sizing: content" && native });
	act(() => root.render(createElement(Draft, { tab: "today" })));
	const input = document.querySelector("textarea")!;
	input.style.height = "";
	const read = vi.fn(() => 92);
	Object.defineProperty(input, "scrollHeight", { get: read });
	act(() => root.render(createElement(Draft, { tab: "agent" })));
	expect(read).toHaveBeenCalledTimes(native ? 0 : 1);
	expect(input.style.height).toBe(native ? "" : "92px");
});

it("writes the keyboard state and height only when they change", () => {
	document.querySelector("textarea")!.focus();
	const observer = new MutationObserver(() => {});
	observer.observe(document.body, { attributes: true });
	try {
		viewport.height -= 300;
		viewport.dispatchEvent(new Event("resize"));
		expect(observer.takeRecords()).toHaveLength(2);
		viewport.offsetTop = 0.1;
		viewport.dispatchEvent(new Event("scroll"));
		viewport.dispatchEvent(new Event("resize"));
		expect(observer.takeRecords()).toHaveLength(0);
		viewport.offsetTop = 32;
		viewport.dispatchEvent(new Event("scroll"));
		expect(observer.takeRecords()).toHaveLength(1);
	} finally {
		observer.disconnect();
	}
});
