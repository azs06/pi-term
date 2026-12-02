// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Git, Project } from "../../public/app/store/projects.ts";
import { qk, queryClient } from "../../public/app/store/queries.ts";
import { RepoCard } from "../../public/app/ui/projects/ProjectPage.tsx";

/*
 * A project's Repository card with several machines (docs/multi-device.md, PR4): a repo cloned only on another machine
 * is listed there, and the card doesn't also say no machine has a clone of it.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const PROJECT: Project = { id: "p1", kind: "github", name: "app", repo: "me/app", path: "app", open: false };
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

beforeEach(() => {
	queryClient.clear();
	// No open pull requests, and nothing else the card asks for.
	vi.stubGlobal("fetch", vi.fn((url: string) => Promise.resolve(json(String(url).endsWith("/prs") ? { prs: [], openCount: 0 } : {}))));
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

async function render(git: Git) {
	queryClient.setQueryData(qk.git, git);
	await act(async () => {
		root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(RepoCard, { project: PROJECT, open: true, onFold: () => {} })));
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	return host.textContent ?? "";
}

it("lists a clone on another machine without saying no machine has one", async () => {
	const text = await render({ machine: "MacBook-Pro", runnerId: "mac", name: "Mac", repos: [], github: [], others: [{ runnerId: "work", name: "Work laptop", repos: [{ path: "~/src/app", github: "me/app", branch: "main", changes: [] }] }] });
	expect(text).toContain("On your other machines");
	expect(text).toContain("Work laptop · ~/src/app");
	expect(text).not.toContain("No machine has a clone of it yet");
});

it("says no machine has a clone when none has", async () => {
	const text = await render({ machine: "MacBook-Pro", runnerId: "mac", name: "Mac", repos: [], github: [], others: [{ runnerId: "work", name: "Work laptop", repos: [] }] });
	expect(text).toContain("No machine has a clone of it yet, and there are no open pull requests.");
	expect(text).not.toContain("On your other machines");
});
