// @vitest-environment jsdom
/** Settings → Sandbox (public/app/ui/settings/Sandbox.tsx): which provider is in use, setting one up, and going back. */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../public/app/store/app.ts";
import { queryClient } from "../../public/app/store/queries.ts";
import { confirming, confirmNow } from "../../public/app/ui/common/confirm.ts";
import { commandWith, movingWords, resizingWords, SandboxSection } from "../../public/app/ui/settings/Sandbox.tsx";
import { hourlyWords, type SandboxAnswer, type SandboxProvider } from "../../public/app/ui/settings/types.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sandbox = Extract<SandboxAnswer, { configured: true }>;
const provider = (id: string, label: string, more: Partial<SandboxProvider> = {}): SandboxProvider => ({ id, label, about: "Somewhere", size: "2 CPUs", lifetime: "2 hours", hourly: { floorUsd: 0.04, atMostUsd: 0.04 }, state: "ready", ...more });
const setup = {
	fields: [{ name: "app", label: "App", placeholder: "my-sandbox" }],
	key: { label: "Deploy token", placeholder: "FlyV1", hint: "Stored encrypted." },
	steps: [{ text: "Create the app.", command: "fly apps create {app} --network {app}" }],
};
const SIZES = [
	{ id: "tiny", size: "1 CPU", hourly: { floorUsd: 0.011, atMostUsd: 0.083 }, mostUsd: 0.166 },
	{ id: "standard", size: "2 CPUs", hourly: { floorUsd: 0.038, atMostUsd: 0.182 }, mostUsd: 0.364 },
	{ id: "large", size: "4 CPUs", hourly: { floorUsd: 0.113, atMostUsd: 0.401 }, mostUsd: 0.802 },
];
const sandbox = (more: Partial<Sandbox> = {}): Sandbox => ({ configured: true, chosen: "cloudflare", running: null, canStoreKeys: true, hasImage: true, providers: [provider("cloudflare", "Cloudflare"), provider("fly", "Fly.io", { state: "off", setup })], size: "standard", runningSize: null, sizes: SIZES, ...more });
const ready = provider("fly", "Fly.io", { setup: { ...setup, fields: [{ ...setup.fields[0]!, value: "my-box" }] } });

let host: HTMLDivElement;
let root: Root;
let calls: { path: string; method: string; body?: unknown }[];
let answer: SandboxAnswer;
let refusal: string | undefined;

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
/** An answer is drawn a timer or two after it is in: wait for what it shows, not for a number of them. */
async function until(shown: () => unknown) {
	for (let i = 0; i < 200 && !shown(); i++) await act(async () => await new Promise((resolve) => setTimeout(resolve, 5)));
	expect(shown()).toBeTruthy();
}
const button = (name: string) => [...host.querySelectorAll("button")].find((each) => (each.getAttribute("aria-label") ?? each.textContent) === name);
const press = async (name: string) => {
	act(() => button(name)!.click());
	await settle();
};
const type = (name: string, value: string) =>
	act(() => {
		const input = host.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
async function draw(first: SandboxAnswer) {
	answer = first;
	act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(SandboxSection, { open: true }))));
	await until(() => host.querySelector("#sandbox-list") ?? host.textContent!.includes("no cloud machine"));
}

beforeEach(() => {
	calls = [];
	refusal = undefined;
	queryClient.clear();
	app.setState((s) => ({ ui: { ...s.ui, toast: undefined }, session: { ...s.session, connected: true } }));
	vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
	vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
		calls.push({ path, method: init.method ?? "GET", ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
		return new Response(JSON.stringify(refusal === undefined ? answer : { error: refusal }), { status: refusal === undefined ? 200 : 400, headers: { "content-type": "application/json" } });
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

describe("its words", () => {
	it("gives a price as a range only where CPU is billed by use", () => {
		expect(hourlyWords({ floorUsd: 0.038, atMostUsd: 0.182 })).toBe("$0.04 to $0.18 an hour");
		expect(hourlyWords({ floorUsd: 0.1656, atMostUsd: 0.1656 })).toBe("about $0.17 an hour");
	});

	it("says where the machine still is, only while that isn't where it starts next", () => {
		const providers = [provider("cloudflare", "Cloudflare"), ready];
		expect(movingWords(sandbox({ providers }))).toBeUndefined();
		expect(movingWords(sandbox({ providers, chosen: "fly", running: "fly" }))).toBeUndefined();
		expect(movingWords(sandbox({ providers, chosen: "fly", running: "cloudflare" }))).toBe("The cloud machine is still running on Cloudflare. Its next start is on Fly.io.");
	});

	it("puts what is typed into a command, and the field's name where nothing is", () => {
		expect(commandWith("fly apps create {app} --network {app}", { app: " pi-box " })).toBe("fly apps create pi-box --network pi-box");
		expect(commandWith("fly apps create {app}", { app: "" })).toBe("fly apps create APP");
	});
});

it("sets a provider up with what was typed, and forgets the key at once", async () => {
	await draw(sandbox());
	expect(host.querySelector("#sandbox-list")!.textContent).toContain("In use");
	type("app", "my-box");
	expect(host.textContent).toContain("fly apps create my-box --network my-box");
	type("key", "FlyV1 secret");
	const key = host.querySelector<HTMLInputElement>('input[name="key"]')!;
	expect(key.type).toBe("password");
	answer = sandbox({ providers: [provider("cloudflare", "Cloudflare"), ready] });
	await press("Set up Fly.io");
	expect(calls.at(-1)).toEqual({ path: "/sandbox/providers/fly", method: "PUT", body: { config: { app: "my-box" }, key: "FlyV1 secret" } });
	await until(() => key.value === "");
	// Set up is not in use: that is its own choice.
	await until(() => button("Use Fly.io"));
});

it("keeps what was typed when the provider refuses it, and says why", async () => {
	await draw(sandbox());
	type("app", "my-box");
	type("key", "FlyV1 secret");
	refusal = "Fly.io refused the key: unauthorized";
	await press("Set up Fly.io");
	await until(() => host.querySelector('[role="alert"]'));
	expect(host.querySelector('[role="alert"]')!.textContent).toBe(refusal);
	expect(host.querySelector<HTMLInputElement>('input[name="key"]')!.value).toBe("FlyV1 secret");
});

it("picks a provider, and asks before removing the one in use", async () => {
	const providers = [provider("cloudflare", "Cloudflare"), ready];
	await draw(sandbox({ providers }));
	answer = sandbox({ providers, chosen: "fly" });
	await press("Use Fly.io");
	expect(calls.at(-1)).toEqual({ path: "/sandbox", method: "PUT", body: { provider: "fly" } });
	await until(() => button("Use Cloudflare"));
	await press("Remove Fly.io");
	expect(confirming.getState().ask!.body).toContain("The cloud machine starts on Cloudflare from now on.");
	expect(calls.at(-1)!.method).toBe("PUT");
	await act(async () => void (await confirmNow()));
	expect(calls.at(-1)).toMatchObject({ path: "/sandbox/providers/fly", method: "DELETE" });
});

it("explains that a one-message size tag moves the chat until moved back", async () => {
	await draw(sandbox());
	const note = host.querySelector("#setting-sandbox-size .sheet-note")!.textContent;
	expect(note).toContain("one message with @sandbox-tiny, @sandbox-standard or @sandbox-large");
	expect(note).toContain("moves the chat to the cloud machine until you move it back");
	expect(note).toContain("If you tag agents, only their chats move");
});

it("shows what each size costs, an hour and at most, and picks one", async () => {
	await draw(sandbox());
	const row = (id: string) => host.querySelector(`[data-size="${id}"]`)!.textContent;
	expect(row("tiny")).toContain("$0.01 to $0.08 an hour, up to about $0.17 a start");
	expect(row("standard")).toContain("$0.04 to $0.18 an hour, up to about $0.36 a start");
	expect(row("standard")).toContain("In use");
	expect(row("large")).toContain("$0.11 to $0.40 an hour, up to about $0.80 a start");
	answer = sandbox({ size: "large", runningSize: "standard" });
	await press("Use Large");
	expect(calls.at(-1)).toEqual({ path: "/sandbox", method: "PUT", body: { size: "large" } });
	await until(() => button("Use Standard"));
	expect(host.textContent).toContain("The one running now is Standard. It stops once nothing uses it, and the next start is Large.");
	expect(resizingWords({ size: "large", runningSize: "large" })).toBeUndefined();
});

it("offers no size where the provider has one", async () => {
	await draw(sandbox({ sizes: [SIZES[1]!] }));
	expect(host.querySelector("#sandbox-sizes")).toBeNull();
});

it("tries a failed build again with the key the server has", async () => {
	await draw(sandbox({ providers: [provider("cloudflare", "Cloudflare"), { ...ready, state: "failed", reason: "could not pull" }] }));
	expect(host.textContent).toContain("couldn't be made: could not pull");
	expect(button("Use Fly.io")).toBeUndefined();
	await press("Try again");
	expect(calls.at(-1)).toEqual({ path: "/sandbox/providers/fly", method: "PUT", body: { config: { app: "my-box" } } });
});

it("says an update failed while the last copy still serves, and tries again", async () => {
	await draw(sandbox({ chosen: "fly", providers: [provider("cloudflare", "Cloudflare"), { ...ready, update: { failed: "could not pull" } }] }));
	expect(host.textContent).toContain("couldn't be updated: could not pull. It still starts from the last one.");
	expect(host.querySelector('[data-provider="fly"]')!.textContent).toContain("In use");
	answer = sandbox({ chosen: "fly", providers: [provider("cloudflare", "Cloudflare"), { ...ready, update: {} }] });
	await press("Try updating Fly.io again");
	expect(calls.at(-1)).toEqual({ path: "/sandbox/providers/fly", method: "PUT", body: { config: { app: "my-box" } } });
	await until(() => host.textContent!.includes("Getting a newer copy of the machine ready."));
	expect(button("Try updating Fly.io again")).toBeUndefined();
});

it("offers no form until the image is published, nor takes a key that can't be stored", async () => {
	await draw(sandbox({ hasImage: false }));
	expect(host.querySelector("form")).toBeNull();
	expect(host.textContent).toContain("npm run image -- --public ghcr.io/OWNER/pi-term-runner");
	queryClient.clear();
	act(() => root.unmount());
	root = createRoot(host);
	await draw(sandbox({ canStoreKeys: false }));
	expect(host.querySelector<HTMLInputElement>('input[name="key"]')!.disabled).toBe(true);
	expect(host.textContent).toContain("wrangler secret put CONNECTORS_KEY");
});

it("says when there is no cloud machine", async () => {
	await draw({ configured: false });
	expect(host.textContent).toContain("This deployment has no cloud machine.");
	expect(host.querySelector("#sandbox-list")).toBeNull();
});
