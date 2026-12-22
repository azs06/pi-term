// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://apps.example/preview/trip-notes/0123456789abcdef0123456789abcdef/" }
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SETTLE } from "../../src/apps/pdf-settle.ts";

const ready = () => document.documentElement.hasAttribute("data-piterm-pdf-ready");
const run = async () => {
	const done = new Function(`return ${SETTLE}`)() as Promise<void>;
	await vi.runAllTimersAsync();
	await done;
};
const answered = (status: number) => vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ responseStatus: status } as unknown as PerformanceEntry]);

beforeEach(() => {
	vi.useFakeTimers();
	Object.defineProperty(document, "fonts", { configurable: true, value: { ready: Promise.resolve() } });
	document.documentElement.removeAttribute("data-piterm-pdf-ready");
	document.head.innerHTML = "";
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

it("opens every details, and keeps the render's link out of the PDF's links and title", async () => {
	answered(200);
	document.body.innerHTML = `<details name="a"><summary>1</summary></details><details name="a"><summary>2</summary></details>
<a href="more.html?x=1#y">more</a><a href="./">home</a><a href="#here">here</a><a href="https://example.com/">out</a>
<svg><a xlink:href="chart.html"></a></svg>`;
	await run();
	expect([...document.querySelectorAll("details")].map((d) => d.open)).toEqual([true, true]);
	expect([...document.querySelectorAll("a")].map((a) => a.getAttribute("href") ?? a.getAttribute("xlink:href"))).toEqual([
		"https://apps.example/trip-notes/more.html?x=1#y",
		"https://apps.example/trip-notes/",
		"#here",
		"https://example.com/",
		"https://apps.example/trip-notes/chart.html",
	]);
	expect(document.title).toBe("trip-notes");
	expect(ready()).toBe(true);
});

it("never marks a page that answered with an error as ready", async () => {
	answered(500);
	document.body.innerHTML = "<h1>Missing file</h1>";
	await run();
	expect(ready()).toBe(false);
});
