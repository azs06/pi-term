// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../public/app/store/app.ts";
import { resetBridge } from "../../public/app/store/conversation.ts";
import type { ToolItem, ToolsItem, TranscriptItem } from "../../public/app/store/types.ts";
import {
	AGENTS_ICON,
	BRAIN_ICON,
	FILE_PLUS_ICON,
	FOLDER_ICON,
	GITHUB_ICON,
	HAMMER_ICON,
	MAIL_ICON,
	MEMORY_ICON,
	NOTE_ICON,
	PENCIL_ICON,
	PLUG_ICON,
	PR_ICON,
	PROMPT_ICON,
	PULSE_ICON,
	ROCKET_ICON,
	SEARCH_ICON,
	STEPS_ICON,
	TOOL_ICON,
	toolIcon,
	workIcon,
} from "../../public/app/ui/common/icons.ts";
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

		// A tool burst container leads with the wrench so it stays distinct from individual tool rows.
		expect(iconOf(host.querySelector(".tool-group > summary > .work-icon"))).toBe(TOOL_ICON);

		const list = host.querySelector<HTMLElement>(".tool-list");
		expect(list?.classList.contains("surface-graphite")).toBe(true);

		const rows = [...host.querySelectorAll<HTMLElement>(".item.tool")];
		expect(rows).toHaveLength(3);
		expect(iconOf(rows[0].querySelector(".tool-prompt"))).toBe(MEMORY_ICON);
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

	it("separates container, thinking, trace, and per-tool icons without duplicating the hammer", () => {
		const thinking: TranscriptItem = { kind: "thinking", id: "th1", text: "Checking remote job notes", live: false };
		const notesBurst: ToolsItem = {
			kind: "tools",
			id: "g3",
			summary: "Used agent_notes · 1 failed",
			active: false,
			failed: true,
			tools: [{ kind: "tool", id: "t6", name: "agent_notes", args: { content: "# Remote jobs" }, status: "done", isError: true, result: "Validation failed" }],
		};
		setItems([thinking, notesBurst]);
		act(() => {
			root.render(
				createElement(
					"ol",
					null,
					createElement(Row, { id: "th1" }),
					createElement(Row, { id: "g3" }),
					createElement(Row, { id: "th1", trace: "th1 g3" }),
				),
			);
		});

		// Thinking keeps the brain icon.
		expect(iconOf(host.querySelector(".item.thinking summary > .work-icon"))).toBe(BRAIN_ICON);
		// Outer tool burst uses the wrench container icon while inner agent_notes uses the note icon.
		expect(iconOf(host.querySelector(".item.tools .tool-group > summary > .work-icon"))).toBe(TOOL_ICON);
		expect(iconOf(host.querySelector(".item.tools .tool-prompt"))).toBe(NOTE_ICON);
		// Combined thinking + tools trace uses the connected steps icon.
		expect(iconOf(host.querySelector(".item.trace summary > .work-icon"))).toBe(STEPS_ICON);
	});

	it("maps diversified tool categories and reserves the hammer for unknown tools", () => {
		expect(toolIcon("agent_notes")).toBe(NOTE_ICON);
		expect(toolIcon("project_notes")).toBe(NOTE_ICON);
		expect(toolIcon("recall")).toBe(MEMORY_ICON);
		expect(toolIcon("ls")).toBe(FOLDER_ICON);
		expect(toolIcon("grep")).toBe(SEARCH_ICON);
		expect(toolIcon("write")).toBe(FILE_PLUS_ICON);
		expect(toolIcon("edit")).toBe(PENCIL_ICON);
		expect(toolIcon("agents")).toBe(AGENTS_ICON);
		expect(toolIcon("github_pr")).toBe(PR_ICON);
		expect(toolIcon("github_api")).toBe(GITHUB_ICON);
		expect(toolIcon("send_email")).toBe(MAIL_ICON);
		expect(toolIcon("deploy")).toBe(ROCKET_ICON);
		expect(toolIcon("ticker")).toBe(PULSE_ICON);
		expect(toolIcon("mcp")).toBe(PLUG_ICON);
		expect(toolIcon("hn_top")).toBe(PLUG_ICON);
		expect(toolIcon("x_search")).toBe(PLUG_ICON);
		expect(toolIcon("reddit_draft")).toBe(PLUG_ICON);
		expect(toolIcon("some_custom_tool")).toBe(HAMMER_ICON);

		expect(workIcon(true, [])).toBe(BRAIN_ICON);
		expect(workIcon(true, [{ name: "bash" }])).toBe(STEPS_ICON);
		expect(workIcon(false, [{ name: "agent_notes" }])).toBe(TOOL_ICON);
	});
});
