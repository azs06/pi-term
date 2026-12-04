// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Summary, SummaryAgent } from "../../public/app/state.js";
import { patch } from "../../public/app/store/app.ts";
import { commit, receive, resetBridge } from "../../public/app/store/conversation.ts";
import { agentsQuery, queryClient } from "../../public/app/store/queries.ts";
import type { Frame } from "../../public/app/store/types.ts";
import { AgentNext, BarAgentNext } from "../../public/app/ui/agents/AgentNext.tsx";

// A scheduled agent's next check, after its chat and at the bar's end: with no transcript drawn yet (a skeleton, an
// empty partial snapshot, or a load that failed) the line waits, so it never sits under placeholders; a chat with rows
// already drawn keeps it steady. The bar keeps its live "Checking now…" while the chat's own line waits.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const row = (agent: Partial<SummaryAgent> = {}): Summary => ({
	id: 7,
	kind: "agent",
	title: "Scout",
	updatedAt: 1,
	pinned: false,
	busy: false,
	agent: {
		id: "a1",
		name: "Scout",
		avatar: "",
		paused: false,
		dailyUsd: 0.5,
		runsPerDay: 24,
		today: { usd: 0, runs: 0, overLimit: false },
		schedule: { daily: "08:00" },
		nextAt: Date.now() + 3_600_000,
		checking: false,
		...agent,
	},
});

/** The agent's chat shown, as its row has it; the loading state is the session's (below). */
function showChat(agent: Partial<SummaryAgent> = {}): void {
	commit((state) => {
		state.focusId = 7;
		state.focus = { kind: "agent", title: "Scout", agentId: "a1" };
		state.summaries = [row(agent)];
	}, { sync: true });
}

const snapshot = (entries: object[]): Frame => ({ type: "snapshot", snapshot: { entries, tools: [], agent: {}, usage: { models: {}, tools: {} } }, runners: [], choices: [] });

/** A transcript row drawn (what a cached revisit or a partial snapshot keeps), so the chat isn't "waiting". */
function drawRow(): void {
	receive(snapshot([{ id: 1, kind: "pi.user", model: [{ role: "user", content: "hi" }] }]), { sync: true });
}

function draw(): void {
	act(() => {
		root.render(createElement(QueryClientProvider, { client: queryClient }, createElement("div", null, createElement(AgentNext), createElement(BarAgentNext))));
	});
}

const line = (id: string): HTMLElement => host.querySelector<HTMLElement>(`#${id}`)!;
const hidden = (id: string): boolean => line(id).hasAttribute("hidden");

beforeEach(() => {
	resetBridge({ schedule: (run) => run() });
	queryClient.clear();
	queryClient.setQueryData(agentsQuery.queryKey, { agents: [], offered: [], plugins: [], connectors: [] } as never);
	patch("session", { loadedFocus: undefined, partial: false, attachFailed: undefined, tokenAsk: undefined, connected: true });
	patch("ui", { tab: "agent" });
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	document.body.innerHTML = "";
	queryClient.clear();
});

describe("a scheduled agent's next check while its chat has no transcript yet", () => {
	it("waits behind the skeleton while the chat first loads", () => {
		showChat();
		draw();
		expect(hidden("agent-next")).toBe(true);
		expect(line("agent-next").textContent).toBe("");
		expect(hidden("bar-agent-next")).toBe(true);
	});

	it("keeps the bar's live Checking now while the chat's own line waits with the skeleton", () => {
		showChat({ checking: true });
		draw();
		expect(hidden("agent-next")).toBe(true);
		expect(line("agent-next").textContent).toBe("");
		expect(hidden("bar-agent-next")).toBe(false);
		expect(line("bar-agent-next").textContent).toBe("Checking now…");
	});

	it("waits under an empty partial snapshot, whose whole copy is still on its way", () => {
		showChat();
		patch("session", { loadedFocus: 7, partial: true });
		draw();
		expect(hidden("agent-next")).toBe(true);
		expect(hidden("bar-agent-next")).toBe(true);
	});

	it("stays put on a cached revisit that already has its rows", () => {
		showChat();
		drawRow();
		// Drawn from what was kept (store/seen.ts): its fresh snapshot is still to come.
		patch("session", { loadedFocus: undefined });
		draw();
		expect(hidden("agent-next")).toBe(false);
		expect(line("agent-next").textContent).toMatch(/^Next check /);
		expect(hidden("bar-agent-next")).toBe(false);
		expect(line("bar-agent-next").textContent).toMatch(/^Next check /);
	});

	it("waits when the chat couldn't be loaded and has no rows", () => {
		showChat();
		patch("session", { attachFailed: 7 });
		draw();
		expect(hidden("agent-next")).toBe(true);
		expect(hidden("bar-agent-next")).toBe(true);
	});

	it("shows once the chat is loaded", () => {
		showChat();
		patch("session", { loadedFocus: 7 });
		draw();
		expect(hidden("agent-next")).toBe(false);
		expect(line("agent-next").textContent).toMatch(/^Next check /);
		expect(hidden("bar-agent-next")).toBe(false);
		expect(line("bar-agent-next").textContent).toMatch(/^Next check /);
	});
});
