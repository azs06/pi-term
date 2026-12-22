// @vitest-environment jsdom
// A coding session's card in Main's chat, as the projects' lists say its session stands (ui/transcript/Rows.tsx).
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { receive } from "../../public/app/store/conversation.ts";
import { projectsQuery, type Session } from "../../public/app/store/projects.ts";
import { queryClient } from "../../public/app/store/queries.ts";
import { sessionsQuery } from "../../public/app/ui/projects/data.ts";
import { Row } from "../../public/app/ui/transcript/Rows.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let asked: string[];
let full: Session[];

const session: Session = { conversationId: 12, branch: "pi/drawer", title: "Drawer", pr: 7, prState: "open", updatedAt: 1 };

function list(sessions: Session[]) {
	queryClient.setQueryData(projectsQuery.queryKey, { available: true, open: null, github: true, folders: true, limits: {}, list: [{ id: "app", name: "app", kind: "github", repo: "me/app", path: "/app", open: false, sessions }] });
}

/** Main's coding_session call and its result, as a snapshot's entries, drawn as their row. */
function card(result: string) {
	receive(
		{
			type: "snapshot",
			snapshot: {
				entries: [
					{ id: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "coding_session", arguments: { action: "start", task: "Fix the drawer" } }] }] },
					{ id: 2, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "c1", toolName: "coding_session", content: [{ type: "text", text: result }] }] },
				],
			},
		},
		{ sync: true },
	);
	const id = "1:0";
	act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement("ol", null, createElement(Row, { id })))));
}

const started = 'Session 12 "Drawer" (me/app · pi/drawer, PR #7 open) was already on that work: the task went in there.';
const shown = () => host.querySelector<HTMLElement>(".session-card")!;
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

beforeEach(() => {
	asked = [];
	full = [];
	vi.stubGlobal("fetch", async (url: string) => {
		asked.push(String(url));
		return new Response(JSON.stringify({ sessions: full }), { headers: { "content-type": "application/json" } });
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	queryClient.clear();
	vi.unstubAllGlobals();
});

it("shows the PR while it is open, and settles once it is merged", async () => {
	list([session]);
	card(started);
	expect(shown().textContent).toContain("PR #7");
	expect(shown().dataset.settled).toBeUndefined();

	act(() => list([{ ...session, prState: "merged" }]));
	await settle();
	expect(shown().dataset.settled).toBe("merged");
	expect(shown().textContent).toContain("PR #7 merged");
	expect(shown().querySelector(".session-detail")?.textContent).toBe("me/app · pi/drawer");
	expect(shown().querySelector("a.session-card-pr")?.getAttribute("href")).toBe("https://github.com/me/app/pull/7");
	expect(asked).toEqual([]);
});

it("asks for the full list for an older session, and keeps only that one fresh", async () => {
	full = [{ ...session, prState: "merged" }];
	list([]);
	card(started);
	await settle();
	expect(shown().dataset.settled).toBe("merged");
	expect(asked).toHaveLength(1);

	full = [{ ...session, prState: "closed" }];
	await act(() => queryClient.invalidateQueries({ queryKey: sessionsQuery("app").queryKey }));
	await settle();
	expect(shown().dataset.settled).toBe("closed");
});

it("asks once for a deleted session, not again with every refresh", async () => {
	list([]);
	card(started);
	await settle();
	await act(() => queryClient.invalidateQueries({ queryKey: sessionsQuery("app").queryKey }));
	await settle();
	expect(asked).toHaveLength(1);
	expect(shown().querySelector(".session-card-pr")).toBeNull();
});
