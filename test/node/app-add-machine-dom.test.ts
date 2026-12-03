// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { AddMachineSheet } from "../../public/app/ui/settings/Machines.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeAll(() => {
	// jsdom has no modal dialogs: showModal and close only open and close it.
	Object.assign(HTMLDialogElement.prototype, {
		showModal(this: HTMLDialogElement) {
			this.setAttribute("open", "");
		},
		close(this: HTMLDialogElement) {
			this.removeAttribute("open");
		},
	});
	vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 0));
});

beforeEach(() => {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const flush = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

function type(field: HTMLInputElement, value: string) {
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
	field.dispatchEvent(new Event("input", { bubbles: true }));
}

const submit = (form: HTMLFormElement) => act(() => void form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));

it("takes a pasted code with spaces round it, and goes back to the code without the review's error or its offer to replace", async () => {
	const claim = { code: "ABCD-2345", host: "studio", os: "linux", createdAt: Date.now(), expiresAt: Date.now() + 600_000, approved: false };
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string) => {
			if (url === "/pairing/check") return json(claim);
			return json({ error: 'Studio is paired as "studio"; approving would replace its credential, so choose another name or replace it', exists: true }, 409);
		}),
	);
	act(() => root.render(createElement(AddMachineSheet, { open: true, onClose: () => {} })));
	const code = host.querySelector<HTMLInputElement>("#add-machine-code input[name=code]")!;
	// The longest way typedCode reads a code, " abcd - 2345 ", fits the field.
	expect(code.maxLength).toBeGreaterThanOrEqual(" abcd - 2345 ".length);
	act(() => type(code, " abcd - 2345 "));
	submit(host.querySelector<HTMLFormElement>("#add-machine-code")!);
	await flush();
	const review = host.querySelector<HTMLFormElement>("#add-machine-review")!;
	expect(review).not.toBeNull();
	act(() => host.querySelector<HTMLInputElement>("input[value=personal]")!.click());
	submit(review);
	await flush();
	const reviewError = host.querySelector<HTMLElement>("#add-machine-review .connector-error")!;
	expect(reviewError.hidden).toBe(false);
	expect(host.querySelector("#add-machine-review button[type=submit]")!.textContent).toBe("Replace and approve");

	act(() => host.querySelector<HTMLButtonElement>("#add-machine-back")!.click());
	expect(host.querySelector<HTMLFormElement>("#add-machine-code")!.hidden).toBe(false);
	expect(host.querySelector<HTMLElement>("#add-machine-code .connector-error")!.hidden).toBe(true);
	// The same code again: a fresh review, with no error and no replace until the server says so again.
	submit(host.querySelector<HTMLFormElement>("#add-machine-code")!);
	await flush();
	expect(host.querySelector<HTMLElement>("#add-machine-review .connector-error")!.hidden).toBe(true);
	expect(host.querySelector("#add-machine-review button[type=submit]")!.textContent).toBe("Approve");
});
