// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../public/app/store/app.ts";
import { resetBridge } from "../../public/app/store/conversation.ts";
import type { ToolItem, ToolsItem, TranscriptItem } from "../../public/app/store/types.ts";
import { HAMMER_ICON, PROMPT_ICON, SEARCH_ICON } from "../../public/app/ui/common/icons.ts";
import { Row } from "../../public/app/ui/transcript/Rows.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;

/** The icon path a row or line draws (common/Icon.tsx: one <path> per icon). */
const iconOf = (el: Element | null | undefined) => el?.querySelector("path")?.getAttribute("d");
let root: Root;

function setItems(items: TranscriptItem[]): void {
	app.setState((s) => ({
		conv: {
			...s.conv,
			ids: items.map((item) => String(item.id)),
			items: new Map(items.map((item) => [String(item.id), item])),
		},
	}));
}

beforeEach(() => {
	resetBridge();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

describe("Terminal UI for tool calls, bash operations, and traces", () => {
	it("renders tool bursts and traces inside .surface-graphite with each kind of call's icon", () => {
		const tools: ToolsItem = {
			kind: "tools",
			id: "g1",
			summary: "Used recall, ran bash",
			active: false,
			failed: true,
			tools: [
				{ kind: "tool", id: "t1", name: "recall", args: { query: "trip Lisbon" }, status: "done", isError: false, result: "2 messages found" },
				{ kind: "tool", id: "t2", name: "bash", args: { command: "npm run typecheck" }, status: "running", isError: false, output: "checking…" },
				{ kind: "tool", id: "t3", name: "bash", args: { command: "npm test" }, status: "done", isError: true, result: "exit 1: failed" },
			],
		};
		setItems([tools]);
		act(() => {
			root.render(createElement("ol", null, createElement(Row, { id: "g1" })));
		});

		// A burst mixing kinds of call leads with the hammer.
		expect(iconOf(host.querySelector(".tool-group > summary > .work-icon"))).toBe(HAMMER_ICON);

		const list = host.querySelector<HTMLElement>(".tool-list");
		expect(list?.classList.contains("surface-graphite")).toBe(true);

		const rows = [...host.querySelectorAll<HTMLElement>(".item.tool")];
		expect(rows).toHaveLength(3);
		expect(iconOf(rows[0].querySelector(".tool-prompt"))).toBe(SEARCH_ICON);
		expect(rows[0].querySelector(".tool-name")?.textContent).toBe("recall");
		expect(rows[0].querySelector(".tool-state")?.textContent).toBe("done");

		expect(iconOf(rows[1].querySelector(".tool-prompt"))).toBe(PROMPT_ICON);
		expect(rows[1].querySelector(".shell-cursor")).not.toBeNull();
		expect(rows[1].querySelector(".tool-state")?.textContent).toBe("running");

		expect(iconOf(rows[2].querySelector(".tool-prompt"))).toBe(PROMPT_ICON);
		expect(rows[2].dataset.state).toBe("failed");
		expect(rows[2].querySelector(".tool-reason")?.textContent).toBe("exit 1: failed");
	});

	it("renders tools-only traces without an extra outer rail and wraps standalone tool calls in .surface-graphite", () => {
		const burst: ToolsItem = {
			kind: "tools",
			id: "g2",
			summary: "Used agents",
			active: false,
			failed: false,
			tools: [{ kind: "tool", id: "t4", name: "agents", args: { action: "set_brief" }, status: "done", isError: false, result: "saved" }],
		};
		const solo: ToolItem = { kind: "tool", id: "t5", name: "bash", args: { command: "ls" }, status: "done", isError: false, result: "README.md" };
		setItems([burst, solo]);
		act(() => {
			root.render(createElement("ol", null, createElement(Row, { id: "g2", trace: "g2" }), createElement(Row, { id: "t5" })));
		});

		const traceRail = host.querySelector<HTMLElement>(".trace-rail");
		expect(traceRail?.dataset.toolsOnly).toBe("true");
		expect(host.querySelector(".trace-tools")?.classList.contains("surface-graphite")).toBe(true);

		const soloRow = host.querySelector<HTMLElement>(".item.tool.tool-solo");
		expect(soloRow?.classList.contains("surface-graphite")).toBe(true);
		expect(iconOf(soloRow?.querySelector(".tool-prompt"))).toBe(PROMPT_ICON);
	});
});
