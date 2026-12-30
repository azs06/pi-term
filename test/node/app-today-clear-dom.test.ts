// @vitest-environment jsdom
// Today's failures can be cleared and their jobs deleted, from the rows that show them (ui/pages/TodayPage.tsx).
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { app } from "../../public/app/store/app.ts";
import { refreshSideListsNow, queryClient } from "../../public/app/store/queries.ts";
import { confirming, confirmNow } from "../../public/app/ui/common/confirm.ts";
import { TodayPage } from "../../public/app/ui/pages/TodayPage.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let sent: string[];
let jobs: object[];
let attention: object[];

const failed = { at: Date.now() - 3_600_000, outcome: "failed", text: "the run failed" };
const job = (id: string, title: string, more: object) => ({ id, title, summary: `${id}: "${title}", daily at 08:00, runs every time; web and GitHub only; next`, last: failed, ...more });
const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label^="${label}"]`);
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

beforeEach(async () => {
	sent = [];
	jobs = [job("a", "Paper", { status: "active", nextAt: Date.now() + 3_600_000 }), job("b", "Digest", { status: "paused" })];
	attention = [
		{ kind: "job", id: "job:b", title: "Digest", text: "Paused after 3 runs in a row went wrong.", jobId: "b", at: 1 },
		{ kind: "pr", id: "pr:me/app#5", title: "#5 Fix", text: "A check is failing", url: "https://github.com/me/app/pull/5", repo: "me/app", pr: 5, at: 1 },
	];
	vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		const path = String(url).replace(/^https?:\/\/[^/]+/, "");
		if (init?.method === "DELETE") {
			sent.push(decodeURIComponent(path));
			attention = attention.filter((item) => !decodeURIComponent(path).endsWith((item as { id: string }).id));
			if (path === "/jobs/b") {
				jobs = jobs.slice(0, 1);
				attention = attention.filter((item) => (item as { jobId?: string }).jobId !== "b");
			}
		}
		const body = path.startsWith("/activity") ? { events: [], attention } : path === "/jobs" ? { jobs } : path === "/reminders" ? { reminders: [] } : path === "/capture" ? { queued: [] } : {};
		return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
	});
	app.setState((s) => ({ ui: { ...s.ui, tab: "today" }, session: { ...s.session, connected: true } }));
	await refreshSideListsNow();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(TodayPage))));
	await settle();
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	queryClient.clear();
	vi.unstubAllGlobals();
});

it("clears each kind of row in Needs attention, and a job's last failure", async () => {
	act(() => button("Clear Digest")!.click());
	await settle();
	expect(host.querySelector(".today-attention")!.textContent).not.toContain("Digest");
	expect(host.querySelector(".today-idle")!.textContent).toContain("Digest");
	act(() => button("Clear #5 Fix")!.click());
	await settle();
	expect(host.querySelector(".today-attention")).toBeNull();
	act(() => button("Clear Paper: Last failed")!.click());
	await settle();
	expect(sent).toEqual(["/activity?id=job:b", "/activity?id=pr:me/app#5", "/activity?id=job:a"]);
});

it("deletes a job from there once confirmed", async () => {
	act(() => button("Delete Digest")!.click());
	expect(confirming.getState().ask?.title).toBe("Delete Digest?");
	expect(sent).toEqual([]);
	await act(() => confirmNow());
	await settle();
	expect(sent).toEqual(["/jobs/b"]);
	expect(host.textContent).not.toContain("Digest");
});
