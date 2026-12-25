// @vitest-environment jsdom
// A project's task box (ui/projects/ProjectPage.tsx): one Send, and a GitHub project's session straight from its menu.
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Project } from "../../public/app/store/projects.ts";
import { queryClient } from "../../public/app/store/queries.ts";
import { askAbout, local, startSession } from "../../public/app/ui/projects/data.ts";
import { ProjectPage, TaskBox } from "../../public/app/ui/projects/ProjectPage.tsx";
import { patch } from "../../public/app/store/app.ts";
import { projectsQuery } from "../../public/app/store/projects.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project = { id: "aaaaaaaaaaaaaaaa", kind: "github", name: "app", repo: "me/app", path: "/app", open: false } as Project;
let host: HTMLDivElement;
let root: Root;
let posts: string[];
let phone: boolean;

beforeEach(() => {
	posts = [];
	phone = false;
	vi.stubGlobal("matchMedia", () => ({ get matches() { return phone; }, media: "", addEventListener() {}, removeEventListener() {} }));
	vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
		if (init.method === "POST") posts.push(path);
		return new Response(JSON.stringify({ conversation: { id: 9 }, session: { conversationId: 10 }, projects: [], chats: [], sessions: [] }));
	});
	location.hash = `#p/${project.id}`;
	local.setState({ sessionDrafts: {}, sessionFiles: {}, sessionErrors: {}, starting: {}, askFocus: undefined });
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

const draw = (about = project) => act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(TaskBox, { project: about }))));
const field = () => host.querySelector<HTMLTextAreaElement>(".session-task")!;
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const enter = (init: KeyboardEventInit = {}) => act(() => void field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init })));

it("sends on Enter to a chat, and starts a session only from the project's menu", async () => {
	local.setState({ sessionDrafts: { [project.id]: "How is it built?" } });
	draw();
	enter({ shiftKey: true });
	expect(posts).toEqual([]);
	enter();
	await settle();
	expect(posts).toEqual([`/projects/${project.id}/chats`]);
	local.setState({ sessionDrafts: { [project.id]: "Fix the build" } });
	await settle();
	expect([...host.querySelectorAll(".session-actions button")].map((each) => each.getAttribute("aria-label"))).toEqual(["Add files", "Send"]);
	await act(() => startSession(project, "Fix the build"));
	await settle();
	expect(posts[1]).toBe(`/projects/${project.id}/sessions`);
});

it("asks nothing with nothing typed: the field takes the focus", async () => {
	draw();
	enter();
	act(() => host.querySelector<HTMLButtonElement>(".session-send")!.click());
	await settle();
	expect(posts).toEqual([]);
	expect(document.activeElement).toBe(field());
});

it("leaves Enter a new line on a phone, and to an input method while it composes", async () => {
	phone = true;
	local.setState({ sessionDrafts: { [project.id]: "How?" } });
	draw();
	enter();
	await settle();
	expect(posts).toEqual([]);
	phone = false;
	act(() => root.unmount());
	root = createRoot(host);
	draw();
	enter({ isComposing: true });
	await settle();
	expect(posts).toEqual([]);
});

it("takes the focus when the sidebar's Ask opened the page", async () => {
	draw();
	expect(document.activeElement).not.toBe(field());
	act(() => askAbout(project.id));
	await settle();
	expect(document.activeElement).toBe(field());
	expect(local.getState().askFocus).toBeUndefined();
});

const folder = { id: "bbbbbbbbbbbbbbbb", kind: "folder", name: "Tax papers", path: "~/cloud/projects/tax-papers", open: false, files: 2, bytes: 20, chats: [{ conversationId: 9, title: "When is it due?", updatedAt: Date.now() }] } as Project;

it("is a folder's too: the same box, in words that suit its files", async () => {
	location.hash = `#p/${folder.id}`;
	local.setState({ sessionDrafts: { [folder.id]: "When is it due?" } });
	draw(folder);
	expect(field().placeholder).toBe("Ask about these files, or say what to write");
	expect(field().getAttribute("aria-label")).toContain("Tax papers");
	expect(host.innerHTML).not.toMatch(/coding session|describe a change/);
	enter();
	await settle();
	expect(posts).toEqual([`/projects/${folder.id}/chats`]);
	expect(local.getState().sessionDrafts[folder.id]).toBeUndefined();
	expect(location.hash).toBe("#c/9");
});

it("is on a folder's page above its chats, the one primary button there, with Open in chat second", () => {
	queryClient.setQueryData(projectsQuery.queryKey, { available: true, open: null, github: true, folders: true, limits: {}, list: [folder] });
	patch("ui", { tab: "project", projectShown: folder.id });
	act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(ProjectPage))));
	expect(host.querySelectorAll(".session-task")).toHaveLength(1);
	expect(host.querySelector("#project-chats a.session-row")?.getAttribute("href")).toBe("#c/9");
	expect(host.querySelector<HTMLElement>("#project-sessions")?.hidden).toBe(true);
	expect(host.querySelector("#project-open")?.className).toContain("ghost");
	expect([...host.querySelectorAll("button.primary")].map((each) => each.getAttribute("aria-label"))).toEqual(["Send"]);
	patch("ui", { tab: "agent", projectShown: undefined });
});
