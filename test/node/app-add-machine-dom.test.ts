// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import published from "../../cli/release.json";
import { patch } from "../../public/app/store/app.ts";
import { AddMachineSheet, MachinesSection } from "../../public/app/ui/settings/Machines.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** What pairing.ts reads. */
const released: { version: string | null; repo?: string } = published;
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
	submit(host.querySelector<HTMLFormElement>("#add-machine-code")!);
	await flush();
	expect(host.querySelector<HTMLElement>("#add-machine-review .connector-error")!.hidden).toBe(true);
	expect(host.querySelector("#add-machine-review button[type=submit]")!.textContent).toBe("Approve");
});

it("says what to run on the new machine: install and onboard, once there is a release", async () => {
	const show = () => {
		act(() => root.render(createElement(AddMachineSheet, { open: true, onClose: () => {} })));
		return host.querySelector("#add-machine-code")!.closest(".add-machine")!.querySelector(".sheet-note")!.textContent;
	};
	expect(show()).toContain(released.version === null ? "in its PiTerm checkout" : "| sh, then pt onboard ");
	act(() => root.render(null));
	const before = { ...released };
	Object.assign(released, { version: "0.2.0", repo: "example/pt" });
	try {
		expect(show()).toBe(`On the new machine, run curl -fsSL https://github.com/example/pt/releases/download/pt-v0.2.0/install.sh | sh, then pt onboard ${location.origin}. It shows a code for 10 minutes.`);
	} finally {
		Object.assign(released, { repo: undefined }, before);
	}
});

it("makes a machine the default one from its row, says why when the server refuses, and offers it to none that can't be", async () => {
	const runner = (runnerId: string, more: object) => ({ runnerId, hostname: runnerId, name: runnerId, models: [], online: false, state: "asleep" as const, ...more });
	patch("conv", { runners: [runner("studio", { online: true, state: "online", primary: true, version: "0.3.0" }), runner("box", {}), runner("office", { restricted: true }), runner("new", { state: "never" }), runner("cloud", {})] });
	let refuse = true;
	const seen: unknown[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init: RequestInit) => {
			seen.push([url, init.method, JSON.parse(String(init.body))]);
			return refuse ? json({ error: "no machine \"box\"" }, 404) : json({ runnerId: "box", primary: true });
		}),
	);
	act(() => root.render(createElement(MachinesSection)));
	const row = (id: string) => host.querySelector<HTMLElement>(`[data-machine="${id}"]`)!;
	expect(["studio", "box", "office", "new"].map((id) => row(id).querySelector(".runner-default")?.textContent)).toEqual(["Default", "Make default", undefined, undefined]);
	expect(row("cloud")).toBeNull();
	expect(row("studio").textContent).toContain("online · 0.3.0");
	const button = row("box").querySelector<HTMLButtonElement>(".runner-default button")!;
	expect(button.getAttribute("aria-label")).toBe("Make box the default machine");
	act(() => button.click());
	await flush();
	expect(row("box").querySelector("[role=alert]")!.textContent).toBe('no machine "box"');
	refuse = false;
	act(() => button.click());
	await flush();
	expect(row("box").querySelector("[role=alert]")).toBeNull();
	const asked = ["/runner-tokens", "PATCH", { runnerId: "box", primary: true }];
	expect(seen).toEqual([asked, asked]);
});
