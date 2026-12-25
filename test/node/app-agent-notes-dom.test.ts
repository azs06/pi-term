// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { app } from "../../public/app/store/app.ts";
import { AgentNotesUpkeep } from "../../public/app/ui/agents/AgentNotes.tsx";
import type { Sheet } from "../../public/app/ui/agents/sheet.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const record = { id: "x", name: "Scout", notes: "Some long notes." };
const sheet = { key: 1, id: "x", mode: "settings", record, fields: { notes: record.notes }, errors: {} } as unknown as Sheet;
const none = { agent: record, near: false, history: [], tidy: null };
const tidied = { ...none, tidy: { at: 1, before: record.notes, notes: "## Decisions\n- Short", conflicts: [], restoredLinks: [] } };

let host: HTMLDivElement;
let root: Root;
let answer: (response: Response) => void;
let tidies: number;
const button = (name: string) => [...host.querySelectorAll("button")].find((each) => each.textContent === name);
const click = (name: string) => act(async () => button(name)!.click());
const dialog = () => host.querySelector<HTMLDialogElement>("#agent-notes-tidy")!;
const reply = (body: unknown, status = 200) => act(async () => answer(new Response(JSON.stringify(body), { status })));

beforeEach(async () => {
	tidies = 0;
	HTMLDialogElement.prototype.showModal = function () {
		this.open = true;
	};
	HTMLDialogElement.prototype.close = function () {
		this.open = false;
		this.dispatchEvent(new Event("close"));
	};
	vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
	vi.stubGlobal("fetch", async (path: string) => {
		if (!path.endsWith("/tidy")) return new Response(JSON.stringify(none));
		tidies++;
		return new Promise<Response>((resolve) => (answer = resolve));
	});
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
	await act(async () => root.render(createElement(AgentNotesUpkeep, { sheet })));
});
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
	app.setState((s) => ({ ui: { ...s.ui, toast: undefined } }));
});

it("shows a tidy under way, then why it failed, with a way to try again", async () => {
	await click("Tidy notes");
	expect(dialog().querySelector("progress")).not.toBeNull();
	await reply({ error: "Not tidied: the model took too long." }, 502);
	expect(dialog().querySelector("progress")).toBeNull();
	expect(dialog().textContent).toContain("the model took too long");
	await click("Try again");
	expect(tidies).toBe(2);
	expect(dialog().querySelector("progress")).not.toBeNull();
	await reply(tidied);
	expect(button("Replace notes")).toBeDefined();
	expect(app.getState().ui.toast).toBeUndefined();
});

it("goes on when closed, isn't started twice, and says when it is ready", async () => {
	await click("Tidy notes");
	await act(async () => dialog().close());
	await click("Tidying…");
	expect(tidies).toBe(1);
	expect(dialog().querySelector("progress")).not.toBeNull();
	await act(async () => dialog().close());
	await reply(tidied);
	expect(app.getState().ui.toast?.text).toContain("ready to review");
	expect(button("Review tidy")).toBeDefined();
});

it("says so when it fails after being closed", async () => {
	await click("Tidy notes");
	await act(async () => dialog().close());
	await reply({ error: "Not tidied: the model failed." }, 502);
	expect(app.getState().ui.toast).toMatchObject({ level: "error", text: expect.stringContaining("the model failed") });
});

it("is taken up again, not started twice, after leaving the tab, and through a change of the notes", async () => {
	await click("Tidy notes");
	await act(async () => root.unmount());
	root = createRoot(host);
	await act(async () => root.render(createElement(AgentNotesUpkeep, { sheet })));
	await act(async () => root.render(createElement(AgentNotesUpkeep, { sheet: { ...sheet, record: { ...record, notes: "More." }, fields: { notes: "More." } } as unknown as Sheet })));
	await click("Tidying…");
	expect(tidies).toBe(1);
	expect(dialog().querySelector("progress")).not.toBeNull();
	await act(async () => dialog().close());
	await reply(tidied);
	expect(app.getState().ui.toast?.text).toContain("ready to review");
	expect(button("Review tidy")).toBeDefined();
});
