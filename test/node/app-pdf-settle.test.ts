// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://apps.example/preview/trip-notes/0123456789abcdef0123456789abcdef/" }
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { READY, settleScript } from "../../src/apps/pdf-settle.ts";

const TOKEN = "0123456789abcdef0123456789abcdef";
const PREVIEW = `https://apps.example/preview/trip-notes/${TOKEN}/`;
const OWN = "https://apps.example/trip-notes/";

const ready = () => document.documentElement.hasAttribute(READY);
/** `before`: what the app's own scripts declared, which hides the window's names from a bare one. */
const run = async (before = "") => {
	const done = new Function(`${before}; return ${settleScript(PREVIEW, OWN)}`)() as Promise<void>;
	await vi.runAllTimersAsync();
	await done;
};
const answered = (status: number) => vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ responseStatus: status } as unknown as PerformanceEntry]);
const links = (root: ParentNode = document) => [...root.querySelectorAll("a")].map((a) => a.getAttribute("href") ?? a.getAttribute("xlink:href"));

beforeEach(() => {
	vi.useFakeTimers();
	Object.defineProperty(document, "fonts", { configurable: true, value: { ready: Promise.resolve() } });
	document.documentElement.removeAttribute(READY);
	document.head.innerHTML = "";
	answered(200);
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

it("opens every details, and keeps the render's link out of the PDF's links and title", async () => {
	document.body.innerHTML = `<details name="a"><summary>1</summary></details><details name="a"><summary>2</summary></details>
<a href="more.html?x=1#y">more</a><a href="./">home</a><a href="#here">here</a><a href="https://example.com/">out</a>
<svg><a xlink:href="chart.html"></a></svg>`;
	await run();
	expect([...document.querySelectorAll("details")].map((d) => d.open)).toEqual([true, true]);
	expect(links()).toEqual([`${OWN}more.html?x=1#y`, OWN, "#here", "https://example.com/", `${OWN}chart.html`]);
	expect(document.title).toBe("trip-notes");
	expect(ready()).toBe(true);
});

it("cleans a link that carries the page's address, and drops one that would still hold the token", async () => {
	document.head.innerHTML = `<title>Trip at ${PREVIEW}</title>`;
	document.body.innerHTML = `<a href="mailto:?body=${PREVIEW}">mail</a><a href="https://x.com/share?url=${encodeURIComponent(PREVIEW)}">share</a>
<a href="${PREVIEW.slice(0, -1)}">no slash</a><a href="mailto:?body=${TOKEN}">token alone</a>`;
	await run();
	expect(links()).toEqual([`mailto:?body=${OWN}`, `https://x.com/share?url=${encodeURIComponent(OWN)}`, OWN.slice(0, -1), null]);
	expect(document.title).toBe("trip-notes");
});

it("reaches into shadow trees and frames, and cleans again what was drawn before printing", async () => {
	document.body.innerHTML = `<div id="host"></div><iframe></iframe><div id="late"></div>`;
	const shadow = document.getElementById("host")!.attachShadow({ mode: "open" });
	shadow.innerHTML = `<details></details><a href="shadow.html">s</a>`;
	const frame = document.querySelector("iframe")!.contentDocument!;
	frame.body.innerHTML = `<a href="${PREVIEW}frame.html">f</a>`;
	await run();
	expect(shadow.querySelector("details")!.open).toBe(true);
	expect(links(shadow)).toEqual([`${OWN}shadow.html`]);
	expect(links(frame)).toEqual([`${OWN}frame.html`]);
	document.getElementById("late")!.innerHTML = `<a href="late.html">l</a>`;
	window.dispatchEvent(new Event("beforeprint"));
	expect(links()).toEqual([`${OWN}late.html`]);
});

it("isn't stopped by the app's own names, or by an element named for one of the document's", async () => {
	document.body.innerHTML = `<form name="title"></form><img name="images"><details></details><a href="more.html">m</a>`;
	await run(`const URL = "data.json", performance = [], Promise = 1, setTimeout = 2, getComputedStyle = 3, encodeURIComponent = 4, addEventListener = 5`);
	expect(ready()).toBe(true);
	expect(document.querySelector("details")!.open).toBe(true);
	expect(links()).toEqual([`${OWN}more.html`]);
});

it("never marks a page that answered with an error as ready", async () => {
	answered(500);
	document.body.innerHTML = "<h1>Missing file</h1>";
	await run();
	expect(ready()).toBe(false);
});
