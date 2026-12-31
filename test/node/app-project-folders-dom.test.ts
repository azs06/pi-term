// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flush, receive } from "../../public/app/store/conversation.ts";
import type { Project } from "../../public/app/store/projects.ts";
import { queryClient } from "../../public/app/store/queries.ts";
import { ProjectFolders } from "../../public/app/ui/projects/ProjectFolders.tsx";

/* A project's Folders card: per runner the folder its sessions use or a copy, as GET /projects/<id>/folders says it. */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const PROJECT: Project = { id: "p1", kind: "github", name: "pi-term", repo: "me/pi-term", path: "pi-term", open: false };
const MAC = { runnerId: "mac", hostname: "studio", online: true, models: [], primary: true };
const BOX = { runnerId: "box", hostname: "box", name: "Linux box", online: false, state: "asleep", models: [] };
const answer = (more: object) => ({ runnerId: "mac", name: "Mac", online: true, guardsGit: true, clones: [], copy: false, ...more });

beforeEach(() => {
	queryClient.clear();
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
type Reply = { status?: number; body: object };
/** Draws the card; `folders` is what the server says of them, `patch` its answer to a change. Returns the changes sent. */
async function show(folders: Reply, { project = PROJECT, runners = [MAC], patch = { body: {} } }: { project?: Project; runners?: object[]; patch?: Reply } = {}) {
	const sent: unknown[] = [];
	vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
		if (init.method === "PATCH") sent.push([path, JSON.parse(String(init.body))]);
		const { status = 200, body } = init.method === "PATCH" ? patch : folders;
		return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	}));
	receive({ type: "runners", runners, choices: [] } as never, { sync: true });
	flush();
	act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(ProjectFolders, { project, unfolded: true, onFold: () => {} }))));
	await settle();
	return sent;
}
const row = (n = 0) => host.querySelectorAll<HTMLElement>(".project-folder")[n]!;
const toggle = () => host.querySelector<HTMLInputElement>("[role=switch]")!;

it("shows the folder a session uses, and turns on a copy without dropping the other runners", async () => {
	const sent = await show({ body: { runners: [answer({ folder: "~/code/pi-term", clones: [{ path: "~/code/pi-term" }] })] } }, { project: { ...PROJECT, copyOn: ["box"] } });
	expect(row().querySelector("code")!.textContent).toBe("~/code/pi-term");
	expect(host.querySelector("select, input[type=text]")).toBeNull();
	expect(toggle().getAttribute("aria-label")).toBe("Always use a copy on Mac");
	act(() => toggle().click());
	await settle();
	expect(sent).toEqual([["/projects/p1", { copyOn: ["box", "mac"] }]]);
});

it("says why it is a copy when the clone has changes, and turns the copy off again", async () => {
	await show({ body: { runners: [answer({ clones: [{ path: "~/code/pi-term", dirty: true }] })] } });
	expect(row().textContent).toContain("A copy (your folder has uncommitted changes)");
	queryClient.clear();
	const sent = await show({ body: { runners: [answer({ copy: true, clones: [{ path: "~/code/pi-term", dirty: true }] })] } }, { project: { ...PROJECT, id: "p2", copyOn: ["mac"] } });
	expect(row().querySelector(".project-folder-copy")!.textContent).toBe("A copy");
	act(() => toggle().click());
	await settle();
	expect(sent).toEqual([["/projects/p2", { copyOn: [] }]]);
});

it("offers the clones when there are several, keeping the other runners' folders", async () => {
	const clones = [{ path: "~/code/pi-term" }, { path: "~/work/pi-term" }];
	const sent = await show({ body: { runners: [answer({ folder: "~/code/pi-term", clones })] } }, { project: { ...PROJECT, localPaths: { box: "~/x" } } });
	const select = host.querySelector("select")!;
	expect([select.value, [...select.options].map((o) => o.value)]).toEqual(["~/code/pi-term", ["~/code/pi-term", "~/work/pi-term"]]);
	await act(async () => {
		select.value = "~/work/pi-term";
		select.dispatchEvent(new Event("change", { bubbles: true }));
	});
	await settle();
	expect(sent).toEqual([["/projects/p1", { localPaths: { box: "~/x", mac: "~/work/pi-term" } }]]);
});

it("asks for an update on a runner that doesn't guard git, and shows a refusal at its row", async () => {
	const box = { ...answer({ folder: "~/src/pi-term" }), runnerId: "box", online: false };
	await show({ body: { runners: [answer({ guardsGit: undefined, clones: [{ path: "~/code/pi-term" }] }), box] } }, { runners: [MAC, BOX], patch: { status: 409, body: { error: "Not now." } } });
	expect(row(0).textContent).toBe("MacA copyUpdate it to work in your folder: pt update");
	expect(row(0).querySelector("input, select")).toBeNull();
	act(() => toggle().click());
	await settle();
	expect(row(1).querySelector("[role=alert]")!.textContent).toBe("Not now.");
	expect(row(0).querySelector("[role=alert]")).toBeNull();
});

it("says why a runner that is up to date can't guard git, without asking for an update", async () => {
	await show({ body: { runners: [answer({ guardsGit: false, why: "many", clones: [{ path: "~/code/pi-term", dirty: true }] })] } });
	expect(row().textContent).toBe("MacA copy (too many repos on the machine to protect them)");
	expect(row().querySelector("input, select")).toBeNull();
});

it("shows which clones aren't protected, and offers them no more", async () => {
	const clones = [{ path: "~/code/a", why: "planted" }, { path: "~/code/b" }];
	await show({ body: { runners: [answer({ folder: "~/code/b", clones })] } });
	expect([...host.querySelectorAll("option")].map((o) => [o.textContent, o.disabled])).toEqual([
		["~/code/b", false],
		["~/code/a (a repo in your folder could run programs on your machine)", true],
	]);
	queryClient.clear();
	await show({ body: { runners: [answer({ clones: [clones[0]] })] } }, { project: { ...PROJECT, id: "p2" } });
	expect(row().querySelector(".project-folder-copy")!.textContent).toBe("A copy (a repo in your folder could run programs on your machine)");
});

it("with a server without the route, shows the folder set on the project, else a copy, and no controls", async () => {
	await show({ status: 404, body: { error: "not found" } }, { runners: [MAC, BOX], project: { ...PROJECT, localPaths: { mac: "~/code/pi-term" } } });
	expect([row(0).textContent, row(1).textContent]).toEqual(["Mac~/code/pi-term", "Linux box asleepA copy"]);
	expect(host.querySelector("input, select, [role=alert]")).toBeNull();
});

it("claims nothing when the server fails", async () => {
	await show({ status: 500, body: { error: "boom" } });
	expect(row().textContent).toBe("Mac");
});

it("says a task is in the folder, which can still be picked, unlike one whose git isn't protected", async () => {
	const clones = [{ path: "~/code/a", why: "busy" }, { path: "~/code/b", dirty: true, why: "dirty" }, { path: "~/code/c", why: "planted" }];
	await show({ body: { runners: [answer({ clones })] } }, { project: { ...PROJECT, localPaths: { mac: "~/code/a" } } });
	expect(row().querySelector(".project-folder-copy")!.textContent).toBe("A copy (another task is in your folder)");
	expect([...host.querySelectorAll("option")].map((o) => o.disabled)).toEqual([false, false, true]);
	expect(host.querySelector(".project-fold-summary")!.textContent).toBe("a copy");
});
