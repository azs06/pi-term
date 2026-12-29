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

it("shows each machine's version, and says a move to one that needs an update waits for it", async () => {
	const runners = [
		{ runnerId: "mac", hostname: "studio", online: true, models: [], primary: true, state: "online" as const, version: "0.3.0" },
		{ runnerId: "box", hostname: "box.lan", name: "Linux box", online: false, models: [], state: "asleep" as const, version: "0.1.0", newVersion: "0.3.0", needsUpdate: true as const },
	];
	receive({ type: "snapshot", conversationId: 1, snapshot: { type: "snapshot", entries: [] }, truncated: 0, runners, choices: [] }, { sync: true });
	receive({ type: "machine", conversationId: 1, machine: { machine: "mac", home: "mac", work: "mac", why: "home", pref: "primary", relay: {} } }, { sync: true });
	vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ moved: "box" }), { headers: { "content-type": "application/json" } })));
	act(() => root.render(createElement(MachineSheet)));
	act(() => openMachineSheet(1));
	const meta = (id: string) => host.querySelector(`input[value=${id}]`)!.closest("label")!.querySelector(".machine-option-meta")!.textContent;
	expect([meta("mac"), meta("box")]).toEqual(["online · 0.3.0", "Needs update · 0.1.0 · 0.3.0 available"]);

	act(() => host.querySelector<HTMLInputElement>("input[value=box]")!.click());
	await act(async () => {
		host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
	expect(app.getState().ui.toast?.text).toBe("This chat uses Linux box from its next run, once it is updated.");
});
