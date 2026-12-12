// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useNow } from "../../public/app/lib/time.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Clock({ every }: { every: number }) {
	return createElement("span", null, useNow(every));
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it("shares clocks by interval, suspends hidden tabs and catches up on return", () => {
	vi.useFakeTimers();
	vi.setSystemTime(0);
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
	const host = document.createElement("div");
	const root = createRoot(host);
	const show = (...periods: number[]) => act(() => root.render(periods.map((every, key) => createElement(Clock, { key, every }))));
	const times = () => Array.from(host.children, (el) => Number(el.textContent));
	try {
		show(60000, 60000, 30000);
		expect(vi.getTimerCount()).toBe(2);
		act(() => { vi.advanceTimersByTime(30000); });
		expect(times()).toEqual([0, 0, 30000]);
		hidden.mockReturnValue(true);
		document.dispatchEvent(new Event("visibilitychange"));
		expect(vi.getTimerCount()).toBe(0);
		act(() => { vi.advanceTimersByTime(90000); });
		expect(times()).toEqual([0, 0, 30000]);
		hidden.mockReturnValue(false);
		act(() => { document.dispatchEvent(new Event("visibilitychange")); });
		expect(times()).toEqual([120000, 120000, 120000]);
		show(60000);
		expect(vi.getTimerCount()).toBe(1);
		act(() => { vi.advanceTimersByTime(60000); });
		expect(times()).toEqual([180000]);
	} finally {
		act(() => root.unmount());
	}
	document.dispatchEvent(new Event("visibilitychange"));
	expect(vi.getTimerCount()).toBe(0);
});
