// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentMessageFor, agentRunsBreakdown, claudeMcpCommand, mcpReachText } from "../../public/app/state.js";
import { agentsQuery, queryClient } from "../../public/app/store/queries.ts";
import { McpAccessSection } from "../../public/app/ui/settings/McpAccess.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AGENTS = [{ id: "a1", name: "Growth" }, { id: "a2", name: "Ricky" }];
const TOKEN = `ptmcp_${"0".repeat(10)}_${"1".repeat(64)}`;

describe("Settings' MCP access", () => {
	let host: HTMLDivElement;
	let root: Root;
	let calls: { method: string; path: string; body?: any }[];
	let clients: any[];
	let refuse: string | undefined;

	beforeEach(async () => {
		calls = [];
		refuse = undefined;
		clients = [{ id: "mcp-1", name: "Laptop", all: false, agents: ["a1"], main: false, can: { message: true, pause: true, resume: false }, createdAt: 1 }];
		queryClient.clear();
		vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
		vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
			const method = init.method ?? "GET";
			const body = init.body ? JSON.parse(String(init.body)) : undefined;
			calls.push({ method, path, body });
			if (path === "/agents") return new Response(JSON.stringify({ agents: AGENTS }));
			if (refuse && method !== "GET") return new Response(JSON.stringify({ error: refuse }), { status: 409 });
			let added;
			if (method === "POST") {
				clients = [...clients, { ...body, id: "mcp-2", createdAt: 2 }];
				added = { id: "mcp-2", name: body.name, token: TOKEN };
			} else if (method === "PATCH") clients = clients.map((each) => (path.endsWith(each.id) ? { ...each, ...body } : each));
			return new Response(JSON.stringify({ clients, path: "/runner/mcp", added }));
		});
		queryClient.setQueryData(agentsQuery.queryKey, { agents: AGENTS, offered: [], plugins: [], connectors: [] } as never);
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
		await act(async () => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(McpAccessSection, { open: true }))));
		await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
	});
	afterEach(() => {
		act(() => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	});

	const box = (within: Element, label: string) => [...within.querySelectorAll<HTMLLabelElement>("label.agent-check")].find((each) => each.textContent!.trim().startsWith(label))!.querySelector("input")!;
	const press = (el: HTMLElement) => act(async () => el.click());
	const sent = () => calls.filter((call) => call.method !== "GET");

	it("starts a new client with no agents, Main and resume off, and sends what was picked", async () => {
		const form = host.querySelector("form")!;
		expect(box(form, "Only these").checked).toBe(true);
		for (const label of ["Growth", "Ricky", "Main", "Resume agents"]) expect(box(form, label).checked).toBe(false);
		await press(box(form, "Ricky"));
		form.querySelector<HTMLInputElement>("[name=name]")!.value = " Claude Code ";
		await press(form.querySelector<HTMLElement>("[type=submit]")!);
		expect(sent()).toEqual([{ method: "POST", path: "/mcp-access", body: { name: "Claude Code", all: false, agents: ["a2"], main: false, can: { message: true, pause: true, resume: false } } }]);
		expect(host.querySelector(".event-secret")!.textContent).toContain(claudeMcpCommand(`${location.origin}/runner/mcp`, TOKEN));
		expect(JSON.stringify(queryClient.getQueryCache().getAll().map((each) => each.state.data))).not.toContain(TOKEN);
		expect(box(form, "Ricky").checked).toBe(false);
	});

	it("changes one thing at a time, and shows what holds when a change is refused", async () => {
		const row = host.querySelector("li.connector")!;
		expect(row.textContent).toContain("Growth");
		await press(box(row, "Main"));
		await press(box(row, "Resume agents"));
		expect(sent().map((call) => call.body)).toEqual([{ main: true }, { can: { message: true, pause: true, resume: true } }]);
		expect(row.querySelector("small")!.textContent).toContain("Growth and Main");
		refuse = "no room";
		await press(box(row, "Ricky"));
		expect(box(row, "Ricky").checked).toBe(false);
		expect(host.querySelector("[role=alert]")!.textContent).toBe("Laptop's access wasn't changed: no room");
	});
});

it("says whom a client reaches, and shows its messages and runs as its own", () => {
	expect(mcpReachText({ all: false, agents: ["gone"], main: false }, AGENTS)).toBe("Reaches no agents yet");
	expect(mcpReachText({ all: true, agents: [], main: true }, AGENTS)).toBe("All agents and Main");
	const many = Array.from({ length: 6 }, (_, i) => ({ id: `b${i}`, name: `B${i}` }));
	expect(mcpReachText({ all: false, agents: many.map((each) => each.id), main: false }, many)).toBe("B0, B1, B2 and 3 more");
	expect(agentMessageFor("[Message from MCP client Claude Code (mcp-0123456789), not from the user · ref mcp-0123456789:ab]\n\nhi")).toEqual({ name: "Claude Code", id: "mcp-0123456789", ref: "mcp-0123456789:ab", text: "hi" });
	expect(agentRunsBreakdown({ today: { bySource: { client: 2 } } } as never).sources).toBe("2 from MCP clients");
});
