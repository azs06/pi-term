// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { liveBlocks, markdown } from "../../public/app/lib/markdown.ts";
import { app } from "../../public/app/store/app.ts";
import { receive, resetBridge } from "../../public/app/store/conversation.ts";
import { useApp, useLiveConv } from "../../public/app/store/hooks.ts";
import type { Frame } from "../../public/app/store/types.ts";
import { Row } from "../../public/app/ui/transcript/Rows.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("keeps selected words during an append, then renders formatting and updated destinations", () => {
	resetBridge();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const session = app.getState().session;
	const send = (...events: object[]) => act(() => receive({ type: "events", events: events as Frame["events"] }, { sync: true }));
	const append = (delta: string) => send({ type: "message_update", changes: [{ type: "text_delta", contentIndex: 0, delta }] });
	try {
		send({ type: "run_start" }, { type: "message_start", message: { role: "assistant", content: [{ type: "text", text: "Hello there" }] } });
		act(() => root.render(createElement(Row, { id: "live:0" })));
		const node = host.querySelector(".body p")?.firstChild;
		if (!node) throw new Error("Expected a live paragraph");
		window.getSelection()?.setBaseAndExtent(node, 0, node, 5);
		append(" again.");
		expect(host.querySelector(".body p")?.firstChild).toBe(node);
		expect(node.textContent).toBe("Hello there again.");
		expect(window.getSelection()?.toString()).toBe("Hello");
		append(" **Read** &amp; [open](https://old.example/page)");
		expect(host.querySelector("strong")?.textContent).toBe("Read");
		expect(host.querySelector("p")?.textContent).toBe("Hello there again. Read & open");
		act(() => app.setState({ session: { ...session, formerUrls: { "https://old.example": "https://new.example" } } }));
		expect(host.querySelector("a")?.href).toBe("https://new.example/page");
	} finally {
		act(() => root.unmount());
		host.remove();
		app.setState({ session });
	}
});

it("renders plain live paragraphs and markup like the settled renderer", () => {
	for (const input of ["Hello again.", "Texto 123, 日本語!", "www.example.com", "Tom &amp; Jerry", "a < b", "a\nb", "hello **world**", "hello <img onerror='x'>"]) {
		expect(liveBlocks(input).join(""), input).toBe(markdown(input));
	}
});

it("keeps the live body and preview current across late mounts, corrections and chat changes", () => {
	resetBridge();
	const host = document.createElement("div");
	const root = createRoot(host);
	const send = (...events: object[]) => act(() => receive({ type: "events", events: events as Frame["events"] }, { sync: true }));
	const start = (text: string) => send({ type: "message_start", message: { role: "assistant", content: [{ type: "text", text }] } });
	const append = (delta: string) => send({ type: "message_update", changes: [{ type: "text_delta", contentIndex: 0, delta }] });
	let reads = 0;
	function Tab() {
		return useApp((s) => {
			reads++;
			return s.ui.tab;
		});
	}
	function Preview() {
		return createElement("aside", null, useLiveConv((c) => c.last?.text));
	}
	const body = () => host.querySelector(".body")?.textContent?.trim();
	const session = app.getState().session;
	try {
		start("One");
		append(" two");
		act(() => root.render(createElement("div", null, createElement(Tab), createElement(Preview), createElement(Row, { id: "live:0" }))));
		expect(body()).toBe("One two");
		const before = reads;
		append(" three");
		expect(reads).toBe(before);
		expect(body()).toBe("One two three");
		expect(host.querySelector("aside")?.textContent).toBe("One two three");
		act(() => app.setState({ session: { ...session, connected: !session.connected } }));
		expect(reads).toBeGreaterThan(before);
		start("One");
		expect(body()).toBe("One");
		act(() => resetBridge());
		expect(body()).toBeUndefined();
		start("Another chat");
		append(" **here**");
		expect(body()).toBe("Another chat here");
		expect(host.querySelector("strong")?.textContent).toBe("here");
	} finally {
		act(() => root.unmount());
		app.setState({ session });
		resetBridge();
	}
});
