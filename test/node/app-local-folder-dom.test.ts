// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flush, receive } from "../../public/app/store/conversation.ts";
import type { Project } from "../../public/app/store/projects.ts";
import { queryClient } from "../../public/app/store/queries.ts";
import { LocalFolder } from "../../public/app/ui/projects/ProjectPage.tsx";

/*
 * A project's Local folder card: typing a path keeps it as a draft. It used to read the input's value inside the state
 * updater, after React had cleared the event's currentTarget, so the first key took the whole project page down with
 * "Cannot read properties of null (reading 'value')".
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const PROJECT: Project = { id: "p1", kind: "github", name: "pi-term", repo: "me/pi-term", path: "pi-term", open: false };

beforeEach(() => {
	queryClient.clear();
	vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }))));
	receive({ type: "runners", runners: [{ runnerId: "mac", hostname: "mac-host", online: true, models: [], primary: true, os: "darwin" }], choices: [] }, { sync: true });
	flush();
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

/** What a keystroke does to a controlled input: the value set through the prototype's setter, then an input event. */
function type(input: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
	setter?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

it("keeps what is typed in a machine's local folder without throwing", async () => {
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	await act(async () => {
		root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(LocalFolder, { project: PROJECT })));
	});
	const input = host.querySelector<HTMLInputElement>(".project-local-controls input");
	expect(input).not.toBeNull();
	// Two keys: the first can be worked out at once, beside the event; a later one waits for the render, after it.
	await act(async () => type(input!, "~"));
	await act(async () => type(input!, "~/code/pi-term"));
	expect(host.querySelector<HTMLInputElement>(".project-local-controls input")?.value).toBe("~/code/pi-term");
	// The path isn't granted yet on an online machine, so saving it would grant it too.
	expect(host.querySelector(".project-local-controls button[type=submit]")?.textContent).toBe("Save & grant");
	expect(errors).not.toHaveBeenCalled();
	errors.mockRestore();
});
