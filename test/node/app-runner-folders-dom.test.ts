// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMachine, Runner } from "../../public/app/store/types.ts";
import { confirming, confirmNow, dismissConfirm } from "../../public/app/ui/common/confirm.ts";
import { checkoutWords, folderUse } from "../../public/app/ui/machines/folders.ts";
import { RunnerFolders } from "../../public/app/ui/settings/RunnerFolders.tsx";

/* The folders open on a runner in Settings, and the words for where a coding session works. */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	dismissConfirm();
	host.remove();
	vi.unstubAllGlobals();
});

const MAC: Runner = {
	runnerId: "mac",
	hostname: "studio",
	online: true,
	models: [],
	folders: [
		{ path: "~/workspace", access: "read-write", use: "notes" },
		{ path: "~/pi-term-sessions", access: "read-write", use: "copies" },
		{ path: "~/code", access: "read-write", projects: 12 },
		{ path: "~/code/private", access: "read", projects: 1 },
		{ path: "~/work", access: "read-write", projects: 1 },
		{ path: "~/docs", access: "read-write" },
	],
};
const draw = (runner: Runner) => act(() => root.render(createElement(RunnerFolders, { runner, name: "Studio" })));
const close = (path: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="Close ${path}"]`);

it("lists each folder with what it is for, and closes one after asking", async () => {
	const fetched = vi.fn(async (_path: string, _init: RequestInit) => new Response("{}", { status: 200 }));
	vi.stubGlobal("fetch", fetched);
	draw(MAC);
	expect([...host.querySelectorAll(".runner-folder-use")].map((e) => e.textContent)).toEqual(["Notes", "Task copies", "12 projects", "Read", "1 project", "Read and write"]);
	expect(close("~/workspace")).toBeNull();
	act(() => close("~/work")!.click());
	expect(fetched).not.toHaveBeenCalled();
	await act(async () => void (await confirmNow()));
	expect([fetched.mock.calls[0]![0], fetched.mock.calls[0]![1].method, fetched.mock.calls[0]![1].body]).toEqual(["/machines/mac/folders", "DELETE", '{"path":"~/work"}']);
});

it("shows the server's refusal at the row", async () => {
	vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":"That would open more."}', { status: 400 })));
	draw(MAC);
	act(() => close("~/docs")!.click());
	await act(async () => void (await confirmNow()));
	expect(confirming.getState().ask).toBeUndefined();
	expect(close("~/docs")!.closest("li")!.querySelector("[role=alert]")!.textContent).toBe("That would open more.");
});

it("closes nothing while the runner sleeps, nor a read-only folder inside an open one, and says why", () => {
	draw(MAC);
	expect(close("~/code/private")!.title).toBe("Read only inside ~/code: change it on the device");
	expect(close("~/code")!.getAttribute("aria-disabled")).toBeNull();
	draw({ ...MAC, online: false });
	const button = close("~/code")!;
	expect([button.getAttribute("aria-disabled"), button.title]).toEqual(["true", "Studio is asleep"]);
	act(() => button.click());
	expect(confirming.getState().ask).toBeUndefined();
	expect(button.closest("li")!.querySelector("[role=alert]")!.textContent).toBe("Studio is asleep");
	draw(MAC);
	expect(host.querySelector("[role=alert]")).toBeNull();
});

describe("words", () => {
	it("knows a runner's own folders by path when it doesn't say what they are for", () => {
		expect([folderUse({ path: "~/workspace/", access: "read-write" }), folderUse({ path: "~/pi-term-sessions", access: "read-write" })]).toEqual(["Notes", "Task copies"]);
	});
	it("says where a session works, only on the runner that has its checkout", () => {
		const at = (checkout: ChatMachine["checkout"], machine = "mac"): ChatMachine => ({ machine, home: "mac", work: "mac", why: "home", pref: "pin", relay: {}, checkout });
		expect(checkoutWords(at({ dir: "~/code/x", own: true }))).toBe("~/code/x");
		expect(checkoutWords(at({ dir: "~/c", own: false }))).toBe("A copy");
		expect(checkoutWords(at({ dir: "~/c", own: false, why: "busy" }))).toBe("A copy (another task is in your folder)");
		expect(checkoutWords(at({ dir: "~/c", own: false, why: "later" as never }))).toBe("A copy");
		expect(checkoutWords(at({ dir: "~/c", own: false, why: "busy" }), true)).toBe("A copy");
		expect(checkoutWords(at({ dir: "~/code/x", own: true }, "cloud"))).toBeUndefined();
		expect(checkoutWords(at(undefined))).toBeUndefined();
	});
});
