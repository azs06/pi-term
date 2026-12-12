// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { NavCount } from "../../public/app/ui/common/NavCount.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("dismisses counts immediately without motion and keeps a new count through a cancelled exit", async () => {
	const host = document.createElement("div");
	const root = createRoot(host);
	const render = (count: number) => {
		act(() => root.render(createElement(NavCount, { id: "today-count", count, attention: true })));
	};
	try {
		render(1);
		const badge = host.querySelector("span")!;
		expect(badge.getAttribute("aria-label")).toBe("1 needs attention");
		render(0);
		expect(badge.textContent).toBe("");
		let finish!: () => void;
		const finished = new Promise<void>((resolve) => { finish = resolve; });
		Object.defineProperty(badge, "getAnimations", { value: () => [{ finished }] });
		render(2);
		render(0);
		expect(badge.getAttribute("aria-hidden")).toBe("true");
		expect(badge.textContent).toBe("2");
		render(3);
		await act(async () => {
			finish();
			await finished;
		});
		expect(badge.getAttribute("aria-label")).toBe("3 need attention");
		expect(badge.textContent).toBe("3");
		await act(async () => { render(0); });
		expect(badge.textContent).toBe("");
	} finally {
		act(() => root.unmount());
	}
});
