// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Avatar } from "../../public/app/ui/common/Icon.tsx";
import { FACE_IDS, type FaceExpression } from "../../public/app/ui/common/faces.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("observes only active sidebar faces and clears paused state on reuse", () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const watched = new Set<Element>();
	let report!: (entries: { target: Element; isIntersecting: boolean }[]) => void;
	vi.stubGlobal("IntersectionObserver", class {
		constructor(callback: typeof report) { report = callback; }
		observe(el: Element) { watched.add(el); }
		unobserve(el: Element) { watched.delete(el); }
	});
	const render = (expression: FaceExpression) => {
		const agent = { name: "Main", face: FACE_IDS[0]! };
		act(() => root.render(createElement(Avatar, { agent, expression })));
	};
	try {
		render("ready");
		expect(watched.size).toBe(0);
		render("working");
		const target = host.querySelector(".agent-face")!;
		expect(watched.has(target)).toBe(true);
		report([{ target, isIntersecting: false }]);
		expect(target.hasAttribute("data-offscreen")).toBe(true);
		report([{ target, isIntersecting: true }]);
		expect(target.hasAttribute("data-offscreen")).toBe(false);
		render("turn");
		report([{ target, isIntersecting: false }]);
		render("ready");
		report([{ target, isIntersecting: false }]);
		expect(target.hasAttribute("data-offscreen")).toBe(false);
		expect(watched.size).toBe(0);
	} finally {
		act(() => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});
