// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { patch } from "../../public/app/store/app.ts";
import { projectsQuery } from "../../public/app/store/projects.ts";
import { qk, queryClient } from "../../public/app/store/queries.ts";
import { SidebarSearch } from "../../public/app/ui/sidebar/SidebarSearch.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const done = vi.fn();

beforeEach(() => {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	patch("prefs", { threadsOn: false, projectsOpen: false });
	queryClient.setQueryData(projectsQuery.queryKey, {
		available: true, open: null, github: true, folders: true, limits: {},
		list: [{
			id: "abc", name: "Visual QA", kind: "github", repo: "team/front-end", path: "/", open: false,
			sessions: [{ conversationId: 55, branch: "fix/sidebar", title: "Fix spacing", updatedAt: 1 }],
		}],
	});
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	queryClient.clear();
});

function search(query: string) {
	act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(SidebarSearch, { query, done }))));
	return host.textContent;
}

it("finds folded projects by name or repository and recent sessions by branch", () => {
	expect(search("VISUAL")).toContain("Visual QA");
	expect(search("front-end")).toContain("Visual QA");
	expect(search("sidebar")).toContain("Fix spacing");
	expect(search("absent")).toBe("No matches");
});

it("finds Main and keeps thread history out of results when disabled", () => {
	expect(search("main")).toContain("Agents");
	expect(queryClient.getQueryState(qk.chatSearch("main"))).toBeUndefined();
	expect(host.querySelector('[aria-label="Chats"]')).toBeNull();
});
