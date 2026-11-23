// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Avatar } from "../../public/app/ui/common/Icon.tsx";

// Tell React this environment supports act().
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Dispatch an animationend event compatible with both standard browsers and jsdom (where React may bind webkitAnimationEnd). */
const dispatchAnimationEnd = (el: HTMLElement, animationName: string) => {
	for (const type of ["animationend", "webkitAnimationEnd"]) {
		const ev = new Event(type, { bubbles: true });
		Object.defineProperty(ev, "animationName", { value: animationName });
		el.dispatchEvent(ev);
	}
};

let host: HTMLDivElement;
let root: Root;

const renderAvatar = (props: Parameters<typeof Avatar>[0]) => {
	act(() => {
		root.render(createElement(Avatar, props));
	});
	return host.firstElementChild as HTMLElement;
};

describe("Avatar one-shot failed wince gating", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		host.remove();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("never arms data-enter when mounting an already-failed agent", () => {
		const el = renderAvatar({ agent: { name: "Scout", face: "pip" }, expression: "failed" });
		expect(el.getAttribute("data-expression")).toBe("failed");
		expect(el.getAttribute("data-enter")).toBeNull();
	});

	it("arms data-enter on a live working -> failed transition for the same agent, and clears on matching animationend", () => {
		let el = renderAvatar({ agent: { name: "Scout", face: "pip" }, expression: "working" });
		expect(el.getAttribute("data-enter")).toBeNull();

		el = renderAvatar({ agent: { name: "Scout", face: "pip" }, expression: "failed" });
		expect(el.getAttribute("data-enter")).toBe("failed");

		// Unrelated animationend (e.g. a sibling layer) does not clear it prematurely.
		act(() => {
			dispatchAnimationEnd(el, "face-perk");
		});
		expect(el.getAttribute("data-enter")).toBe("failed");

		// Matching face-fail-wince animationend clears it cleanly.
		act(() => {
			dispatchAnimationEnd(el, "face-fail-wince");
		});
		expect(el.getAttribute("data-enter")).toBeNull();
	});

	it("clears data-enter via fallback timer when animationend never fires (e.g. hidden drawer)", () => {
		renderAvatar({ agent: { name: "Scout", face: "fox" }, expression: "turn" });
		const el = renderAvatar({ agent: { name: "Scout", face: "fox" }, expression: "failed" });
		expect(el.getAttribute("data-enter")).toBe("failed");

		act(() => {
			vi.advanceTimersByTime(700);
		});
		expect(el.getAttribute("data-enter")).toBeNull();
	});

	it("does not fire when switching from one agent to a different already-failed agent in the same slot", () => {
		renderAvatar({ agent: { name: "Scout", face: "pip" }, expression: "working" });
		const el = renderAvatar({ agent: { name: "Reader", face: "fox" }, expression: "failed" });
		expect(el.getAttribute("data-expression")).toBe("failed");
		expect(el.getAttribute("data-enter")).toBeNull();
	});

	it("does not fire when an already-failed letter tile upgrades to a face after details load", () => {
		renderAvatar({ agent: { name: "Scout" }, expression: "failed" });
		const el = renderAvatar({ agent: { name: "Scout", face: "pip" }, expression: "failed" });
		expect(el.getAttribute("data-expression")).toBe("failed");
		expect(el.getAttribute("data-enter")).toBeNull();
	});

	it("does not arm data-enter when prefers-reduced-motion: reduce is active", () => {
		Object.defineProperty(window, "matchMedia", {
			writable: true,
			configurable: true,
			value: vi.fn().mockReturnValue({ matches: true }),
		});
		renderAvatar({ agent: { name: "Scout", face: "pip" }, expression: "working" });
		const el = renderAvatar({ agent: { name: "Scout", face: "pip" }, expression: "failed" });
		expect(el.getAttribute("data-enter")).toBeNull();
	});
});
