// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { patch } from "../../public/app/store/app.ts";
import { commit } from "../../public/app/store/conversation.ts";
import { gitQuery, projectsQuery } from "../../public/app/store/projects.ts";
import { queryClient } from "../../public/app/store/queries.ts";
import { ChatStatus, PrChip } from "../../public/app/ui/projects/Bar.tsx";
import { ProjectsSection } from "../../public/app/ui/projects/ProjectsSection.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const project = {
	id: "pi-term",
	name: "pi-term",
	kind: "github" as const,
	repo: "azs06/pi-term",
	path: "/code/pi-term",
	open: false,
	sessions: [
		{ conversationId: 40, branch: "pi/replace-gemini", title: "replace gemini hydrogen", updatedAt: Date.now() - 60_000 },
		{ conversationId: 39, branch: "pi/old-task", title: "Fix thread card", pr: 195, prState: "open", updatedAt: Date.now() - 86_400_000 },
	],
};

beforeEach(() => {
	vi.stubGlobal("matchMedia", () => ({
		matches: true,
		media: "",
		addEventListener() {},
		removeEventListener() {},
	}));
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	patch("prefs", { projectsOpen: true, sidebarOpen: true, foldedProjects: ["pi-term"] });
	patch("ui", { projectShown: undefined });
	queryClient.setQueryData(projectsQuery.queryKey, {
		available: true,
		open: null,
		github: true,
		folders: true,
		limits: {},
		list: [project],
	});
	queryClient.setQueryData(gitQuery.queryKey, {
		machine: "mac",
		repos: [{ path: "/code/pi-term", github: "azs06/pi-term", changes: [{ code: "M", path: "a.ts" }], prs: [] }],
		github: [],
	});
	commit((s) => {
		s.focusId = 1;
		s.focus = { kind: "main", title: "" };
		s.busy = false;
		s.approvals = [];
		s.summaries = [
			{ id: 1, kind: "main", title: "", updatedAt: 1, pinned: true, busy: false },
			{ id: 40, kind: "session", title: "replace gemini hydrogen", updatedAt: Date.now(), pinned: false, busy: true, session: { projectId: "pi-term", branch: "pi/replace-gemini" } },
		];
	}, { sync: true });
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	queryClient.clear();
	vi.unstubAllGlobals();
});

function renderSidebar() {
	act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(ProjectsSection))));
}

it("collapses a project even when a session is active, and shows the active session when expanded", () => {
	renderSidebar();
	const item = host.querySelector(".project-item");
	const link = host.querySelector("a.project-link");
	expect(item?.hasAttribute("data-folded")).toBe(true);
	expect(link?.textContent).toContain("pi-term");
	expect(link?.textContent).toContain("1 changed");
	expect(link?.querySelector('.project-rail-dot[data-tone="working"]')).not.toBeNull();

	const foldedList = host.querySelector(".project-sessions") as HTMLElement | null;
	expect(foldedList?.hidden).toBe(true);
	expect(host.querySelectorAll(".project-sessions a.session-link")).toHaveLength(0);

	const foldButton = host.querySelector<HTMLButtonElement>("button.project-row-fold");
	expect(foldButton?.getAttribute("aria-expanded")).toBe("false");
	act(() => foldButton?.click());

	expect(item?.hasAttribute("data-folded")).toBe(false);
	expect(foldButton?.getAttribute("aria-expanded")).toBe("true");
	expect(foldedList?.hidden).toBe(false);
	const sessions = host.querySelectorAll(".project-sessions a.session-link");
	expect(sessions).toHaveLength(2);
	expect(sessions[0]?.getAttribute("data-run")).toBe("working");
	expect(sessions[0]?.getAttribute("href")).toBe("#s/40");
	expect(sessions[0]?.textContent).toContain("replace gemini hydrogen");
	expect(sessions[0]?.textContent).toContain("Working");

	// Collapsing again hides the active session too.
	act(() => foldButton?.click());
	expect(item?.hasAttribute("data-folded")).toBe(true);
	expect(foldedList?.hidden).toBe(true);
	expect(host.querySelectorAll(".project-sessions a.session-link")).toHaveLength(0);
});

it("shows a live count badge and 1-click peeking card when Projects is collapsed", () => {
	patch("prefs", { projectsOpen: false, sidebarOpen: true, foldedProjects: ["pi-term"] });
	renderSidebar();
	const badge = host.querySelector('.projects-live-badge[data-run="working"]');
	expect(badge?.textContent).toContain("1");

	const peek = host.querySelector('.projects-live-peek a.project-peek-link[data-run="working"]');
	expect(peek?.getAttribute("href")).toBe("#s/40");
	expect(peek?.textContent).toContain("replace gemini hydrogen");
	expect(peek?.textContent).toContain("pi-term");
	expect(peek?.textContent).toContain("Working");
});

it("switches to waiting state when an approval holds the coding session", () => {
	patch("prefs", { projectsOpen: true, sidebarOpen: true, foldedProjects: [] });
	commit((s) => {
		s.approvals = [{ id: "ap-1", kind: "shell", conversationId: 40 }];
	}, { sync: true });
	renderSidebar();
	expect(host.querySelector('.project-rail-dot[data-tone="waiting"]')).not.toBeNull();
	const row = host.querySelector('.project-sessions a.session-link[data-run="waiting"]');
	expect(row?.textContent).toContain("Waiting");
});

it("hides the sessions list when folded and no sessions are active", () => {
	commit((s) => {
		s.summaries = [{ id: 1, kind: "main", title: "", updatedAt: 1, pinned: true, busy: false }];
	}, { sync: true });
	renderSidebar();
	const list = host.querySelector(".project-sessions") as HTMLElement | null;
	expect(list?.hidden).toBe(true);
	expect(host.querySelector(".projects-live-peek")).toBeNull();
});

it("links the branch name to GitHub in the session header and renders the PR pill via PrChip", () => {
	patch("ui", { tab: "agent" });
	queryClient.setQueryData(projectsQuery.queryKey, {
		available: true,
		open: null,
		github: true,
		folders: true,
		limits: {},
		list: [
			{
				...project,
				sessions: [
					{ conversationId: 40, branch: "pi/replace-gemini", title: "replace gemini hydrogen", pr: 391, prState: "open", updatedAt: Date.now() },
					{ conversationId: 41, branch: "pi/done-task", title: "already merged", pr: 392, prState: "merged", updatedAt: Date.now() },
					{ conversationId: 42, branch: "pi/closed-task", title: "closed pr", pr: 393, prState: "closed", updatedAt: Date.now() },
					{ conversationId: 43, branch: "pi/no-pr-yet", title: "in progress", updatedAt: Date.now() },
				],
			},
		],
	});
	commit((s) => {
		s.focusId = 40;
		s.focus = { kind: "session", title: "replace gemini hydrogen" };
	}, { sync: true });

	act(() =>
		root.render(
			createElement(
				QueryClientProvider,
				{ client: queryClient },
				createElement("div", null, createElement(ChatStatus), createElement(PrChip)),
			),
		),
	);
	const openStatus = host.querySelector("#chat-status");
	expect(openStatus?.getAttribute("data-settled")).toBeNull();
	expect(openStatus?.querySelector(".chat-status-pr, .session-card-pr")).toBeNull();
	const openBranchLink = openStatus?.querySelector("a.chat-status-branch-link") as HTMLAnchorElement | null;
	expect(openBranchLink?.getAttribute("href")).toBe("https://github.com/azs06/pi-term/pull/391");
	expect(openBranchLink?.getAttribute("title")).toContain("azs06/pi-term");
	expect(openBranchLink?.textContent).toBe("pi/replace-gemini");
	const openPrChip = host.querySelector("a.changes-chip.pr-chip.pr-open") as HTMLAnchorElement | null;
	expect(openPrChip?.getAttribute("href")).toBe("https://github.com/azs06/pi-term/pull/391");
	expect(openPrChip?.textContent).toContain("PR #391");

	// Off the chat tab, both the header status and the PR pill stay hidden.
	act(() => patch("ui", { tab: "project" }));
	expect(host.querySelector("#chat-status")).toBeNull();
	expect(host.querySelector(".pr-chip")).toBeNull();
	act(() => patch("ui", { tab: "agent" }));

	act(() => {
		commit((s) => {
			s.focusId = 41;
			s.focus = { kind: "session", title: "already merged" };
		}, { sync: true });
	});
	const mergedStatus = host.querySelector("#chat-status");
	expect(mergedStatus?.getAttribute("data-settled")).toBe("merged");
	const mergedBranchLink = mergedStatus?.querySelector("a.chat-status-branch-link") as HTMLAnchorElement | null;
	expect(mergedBranchLink?.getAttribute("href")).toBe("https://github.com/azs06/pi-term/pull/392");
	expect(mergedBranchLink?.textContent).toBe("pi/done-task");
	const mergedPrChip = host.querySelector("a.changes-chip.pr-chip.pr-merged") as HTMLAnchorElement | null;
	expect(mergedPrChip?.getAttribute("href")).toBe("https://github.com/azs06/pi-term/pull/392");
	expect(mergedPrChip?.textContent).toContain("PR #392 merged");

	act(() => {
		commit((s) => {
			s.focusId = 42;
			s.focus = { kind: "session", title: "closed pr" };
		}, { sync: true });
	});
	const closedStatus = host.querySelector("#chat-status");
	expect(closedStatus?.getAttribute("data-settled")).toBe("closed");
	const closedPrChip = host.querySelector("a.changes-chip.pr-chip.pr-done") as HTMLAnchorElement | null;
	expect(closedPrChip?.getAttribute("href")).toBe("https://github.com/azs06/pi-term/pull/393");
	expect(closedPrChip?.textContent).toContain("PR #393 closed");

	act(() => {
		commit((s) => {
			s.focusId = 43;
			s.focus = { kind: "session", title: "in progress" };
		}, { sync: true });
	});
	const noPrStatus = host.querySelector("#chat-status");
	expect(noPrStatus?.querySelector("a.chat-status-branch-link")).toBeNull();
	expect(noPrStatus?.querySelector("span.chat-status-branch")?.textContent).toBe("pi/no-pr-yet");
	expect(host.querySelector(".pr-chip")).toBeNull();

	// Without a GitHub repo on the project, the header branch stays plain text and PrChip renders a non-link span.
	act(() => {
		queryClient.setQueryData(projectsQuery.queryKey, {
			available: true,
			open: null,
			github: true,
			folders: true,
			limits: {},
			list: [
				{
					...project,
					repo: undefined,
					sessions: [{ conversationId: 44, branch: "pi/local-only", title: "no repo", pr: 394, prState: "open", updatedAt: Date.now() }],
				},
			],
		});
		commit((s) => {
			s.focusId = 44;
			s.focus = { kind: "session", title: "no repo" };
		}, { sync: true });
	});
	expect(host.querySelector("a.chat-status-branch-link")).toBeNull();
	expect(host.querySelector("span.chat-status-branch")?.textContent).toBe("pi/local-only");
	expect(host.querySelector("a.pr-chip")).toBeNull();
	const staticPrChip = host.querySelector("span.changes-chip.pr-chip.pr-open");
	expect(staticPrChip?.textContent).toContain("PR #394");
});

it("marks merged sessions in the sidebar with data-pr=merged and compact violet #pr badge", () => {
	patch("prefs", { projectsOpen: true, sidebarOpen: true, foldedProjects: [] });
	queryClient.setQueryData(projectsQuery.queryKey, {
		available: true,
		open: null,
		github: true,
		folders: true,
		limits: {},
		list: [
			{
				...project,
				sessions: [
					{ conversationId: 41, branch: "pi/done-task", title: "already merged", pr: 391, prState: "merged", updatedAt: Date.now() },
				],
			},
		],
	});
	commit((s) => {
		s.summaries = [{ id: 1, kind: "main", title: "", updatedAt: 1, pinned: true, busy: false }];
	}, { sync: true });
	renderSidebar();
	const row = host.querySelector('a.session-link[data-pr="merged"]');
	expect(row).not.toBeNull();
	const meta = row?.querySelector(".session-pr-meta.pr-merged");
	expect(meta?.textContent).toBe("#391");
});
