// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { app } from "../../public/app/store/app.ts";
import { receive } from "../../public/app/store/conversation.ts";
import { MachineSheet } from "../../public/app/ui/machines/MachineSheet.tsx";
import { openMachineSheet } from "../../public/app/ui/machines/sheet.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	// jsdom has no modal dialogs: showModal and close only open and close it.
	Object.assign(HTMLDialogElement.prototype, {
		showModal(this: HTMLDialogElement) {
			this.setAttribute("open", "");
		},
		close(this: HTMLDialogElement) {
			this.removeAttribute("open");
		},
	});
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

const MAC = { runnerId: "mac", hostname: "studio", online: true, models: [], primary: true, state: "online" as const, version: "0.3.0" };
const BOX = { runnerId: "box", hostname: "box.lan", name: "Linux box", online: false, models: [], state: "asleep" as const, version: "0.1.0", newVersion: "0.3.0", needsUpdate: true as const };
const VIEW = { machine: "mac", home: "mac", work: "mac", why: "home", pref: "primary", cloud: true, relay: {} };
const PINNED = { ...VIEW, machine: "cloud", home: "cloud", work: "cloud", pref: "pin" };

const machineFrame = (machine: object) => receive({ type: "machine", conversationId: 1, machine }, { sync: true });
/** Opens the sheet, the server answering each move with the next of `answers`; returns what was asked of it. */
function show(machine: object, runners: object[], ...answers: { status?: number; body: object }[]) {
	const sent: { machine: string; approved?: boolean }[] = [];
	receive({ type: "snapshot", conversationId: 1, snapshot: { type: "snapshot", entries: [] }, truncated: 0, runners, choices: [] } as never, { sync: true });
	machineFrame(machine);
	vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => {
		sent.push(JSON.parse(String(init.body)));
		const { status = 200, body } = answers.shift()!;
		return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	}));
	act(() => root.render(createElement(MachineSheet)));
	act(() => openMachineSheet(1));
	return sent;
}
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
const pick = (place: string) => act(() => host.querySelector<HTMLInputElement>(`input[value="${place}"]`)!.click());
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text);
const press = async (text: string) => {
	act(() => button(text)!.click());
	await settle();
};
const status = () => host.querySelector("[role=status]")!.textContent;
const open = () => host.querySelector("dialog")!.hasAttribute("open");

it("lists the places with no versions and no Make primary, and says a move to one that needs an update waits for it", async () => {
	const sent = show(VIEW, [MAC, BOX], { body: { moved: "box" } });
	expect(host.querySelector(".token-title")!.textContent).toBe("Where this chat runs");
	const row = (place: string) => host.querySelector(`input[value="${place}"]`)!.closest("label")!.textContent;
	expect(["auto", "runner:mac", "runner:box", "sandbox"].map(row)).toEqual(["AutoMac while it's awake, else the sandbox.", "MacOnline", "Linux boxNeeds update", "SandboxStarts when needed"]);
	expect(host.textContent).not.toMatch(/0\.\d\.0|primary/i);
	expect(host.querySelector<HTMLInputElement>("input:checked")!.value).toBe("auto");
	pick("runner:box");
	await press("Move");
	expect(sent).toEqual([{ machine: "runner:box" }]);
	expect(app.getState().ui.toast?.text).toBe("This chat uses Linux box from its next run, once it is updated.");
	expect(open()).toBe(false);
});

it("shows no Machines group with none paired", () => {
	show({ ...VIEW, machine: "cloud.workspace", home: "cloud.workspace", work: "cloud.workspace", place: "cloud" }, []);
	expect([...host.querySelectorAll("input")].map((i) => i.value)).toEqual(["auto", "sandbox"]);
	expect(host.querySelector("[role=group]")).toBeNull();
});

it("stays open while the sandbox starts, past what the server said before, until it is ready", async () => {
	const failed = { state: "failed", at: 5, reason: "It never connected." };
	const sent = show({ ...VIEW, sandbox: failed }, [MAC], { status: 202, body: { moved: "cloud", starting: true } });
	// A failure of a chat that isn't there is only the row's.
	expect([status(), button("Try again")]).toEqual(["", undefined]);
	pick("sandbox");
	await press("Move");
	expect(sent).toEqual([{ machine: "sandbox" }]);
	expect([open(), status()]).toEqual([true, "Starting the sandbox… 2 to 3 minutes"]);
	expect(host.querySelector<HTMLInputElement>("input:checked")!.value).toBe("sandbox");
	// The chat's own frame, still with the old failure, isn't the new start's.
	act(() => machineFrame({ ...PINNED, sandbox: failed }));
	expect(status()).toBe("Starting the sandbox… 2 to 3 minutes");
	act(() => machineFrame({ ...PINNED, sandbox: { state: "starting" } }));
	expect(status()).toBe("Starting the sandbox… 2 to 3 minutes");
	act(() => machineFrame({ ...PINNED, sandbox: { state: "restoring" } }));
	expect(status()).toBe("Restoring the sandbox's files…");
	act(() => machineFrame({ ...PINNED, sandbox: { state: "ready" } }));
	expect(status()).toBe("The sandbox is ready");
});

it("says why a start failed, tries again, and leaves for Auto with the server's question asked first", async () => {
	const failed = (at: number) => ({ ...PINNED, place: "cloud", sandbox: { state: "failed", at, reason: "The sandbox never connected.\nCall cloud_machine again." } });
	const sent = show(failed(1), [MAC], { status: 202, body: { moved: "cloud", starting: true } }, { body: { ask: { what: "Move this chat to Auto?", detail: "Files don't move." } } }, { body: { moved: "auto" } });
	// Its first line only.
	expect(status()).toBe("The sandbox never connected.");
	await press("Try again");
	expect(status()).toBe("Starting the sandbox… 2 to 3 minutes");
	act(() => machineFrame(failed(2)));
	expect(status()).toBe("The sandbox never connected.");
	await press("Use Auto");
	expect(host.querySelector(".token-title")!.textContent).toBe("Move this chat to Auto?");
	await press("Move");
	expect(sent).toEqual([{ machine: "sandbox" }, { machine: "auto" }, { machine: "auto", approved: true }]);
	expect(open()).toBe(false);
	expect(app.getState().ui.toast?.text).toBe("This chat uses Auto from its next run.");
});

it("offers a coding session Auto when its sandbox never came up, not once it has work there", () => {
	const failed = { ...PINNED, session: true as const, unfit: [], sandbox: { state: "failed" as const, at: 1 } };
	show(failed, [MAC]);
	expect(status()).toBe("The sandbox didn't start.");
	expect([button("Try again") !== undefined, button("Use Auto") !== undefined]).toEqual([true, true]);
	show({ ...failed, handoff: true }, [MAC]);
	expect([button("Try again") !== undefined, button("Use Auto")]).toEqual([true, undefined]);
});

it("shows a refusal as the server words it, and a failure of the server's in plain words", async () => {
	show(VIEW, [MAC], { status: 409, body: { error: "There is no sandbox." } }, { status: 500, body: { error: "TypeError: x is undefined" } });
	pick("sandbox");
	await press("Move");
	expect(host.querySelector("[role=alert]")!.textContent).toBe("There is no sandbox.");
	await press("Move");
	expect(host.querySelector("[role=alert]")!.textContent).toBe("The chat wasn't moved. Try again.");
});

it("says where a coding session works: the user's folder, or a copy and why", () => {
	const session = { ...VIEW, session: true, pref: "pin" };
	const line = () => host.querySelector(".machine-sheet-checkout")?.textContent;
	show({ ...session, checkout: { dir: "~/code/app", own: true } }, [MAC]);
	expect(line()).toBe("~/code/app");
	act(() => machineFrame({ ...session, checkout: { dir: "~/pi-term-sessions/me/app/x", own: false, why: "dirty" } }));
	expect(line()).toBe("A copy (your folder has uncommitted changes)");
	act(() => machineFrame(session));
	expect(line()).toBeUndefined();
});
