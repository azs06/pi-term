// @vitest-environment jsdom
/** Settings → Sandbox (public/app/ui/settings/Sandbox.tsx): overview, provider grid & setup drawer, size cards, and waking. */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../public/app/store/app.ts";
import { queryClient } from "../../public/app/store/queries.ts";
import { confirming, confirmNow } from "../../public/app/ui/common/confirm.ts";
import { CloudStorageSection } from "../../public/app/ui/settings/CloudStorage.tsx";
import { commandWith, lastStartWords, movingWords, resizingWords, SandboxSection } from "../../public/app/ui/settings/Sandbox.tsx";
import { type CloudStorageAnswer, type CloudUsageAnswer, hourlyRate, hourlyWords, type SandboxAnswer, type SandboxProvider } from "../../public/app/ui/settings/types.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sandbox = Extract<SandboxAnswer, { configured: true }>;
const provider = (id: string, label: string, more: Partial<SandboxProvider> = {}): SandboxProvider => ({
	id,
	label,
	about: "Somewhere",
	size: "2 CPUs, 4 GiB memory, 8 GB disk",
	lifetime: "2 hours",
	hourly: { floorUsd: 0.04, atMostUsd: 0.04 },
	state: "ready",
	...more,
});
const setup = {
	fields: [{ name: "app", label: "App", placeholder: "my-sandbox" }],
	key: { label: "Deploy token", placeholder: "FlyV1", hint: "Stored encrypted." },
	steps: [{ text: "Create the app.", command: "fly apps create {app} --network {app}" }],
};
const SIZES = [
	{ id: "tiny", size: "1 CPU, 1 GiB memory, 8 GB disk", hourly: { floorUsd: 0.011, atMostUsd: 0.083 }, mostUsd: 0.166 },
	{ id: "standard", size: "2 CPUs, 4 GiB memory, 8 GB disk", hourly: { floorUsd: 0.038, atMostUsd: 0.182 }, mostUsd: 0.364 },
	{ id: "large", size: "4 CPUs, 12 GiB memory, 20 GB disk", hourly: { floorUsd: 0.113, atMostUsd: 0.401 }, mostUsd: 0.802 },
];
const sandbox = (more: Partial<Sandbox> = {}): Sandbox => ({
	configured: true,
	chosen: "cloudflare",
	running: null,
	canStoreKeys: true,
	hasImage: true,
	providers: [provider("cloudflare", "Cloudflare"), provider("fly", "Fly.io", { state: "off", setup })],
	size: "standard",
	runningSize: null,
	sizes: SIZES,
	...more,
});
const ready = provider("fly", "Fly.io", { setup: { ...setup, fields: [{ ...setup.fields[0]!, value: "my-box" }] } });

let host: HTMLDivElement;
let root: Root;
let calls: { path: string; method: string; body?: unknown }[];
let answer: SandboxAnswer;
let storageAnswer: CloudStorageAnswer | "pending" | { error: string };
let usageAnswer: CloudUsageAnswer | { error: string };
let wakeError: string | undefined;
let refusal: string | undefined;

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
/** An answer is drawn a timer or two after it is in: wait for what it shows, not for a number of them. */
async function until(shown: () => unknown) {
	for (let i = 0; i < 200 && !shown(); i++) await act(async () => await new Promise((resolve) => setTimeout(resolve, 5)));
	expect(shown()).toBeTruthy();
}
const accessibleName = (el: HTMLElement): string => {
	const by = el.getAttribute("aria-labelledby");
	if (by) return by.split(/\s+/).map((id) => host.querySelector(`#${id}`)?.textContent?.trim() ?? "").join(" ").trim();
	return (el.getAttribute("aria-label") ?? el.textContent ?? "").trim();
};
const button = (name: string) => [...host.querySelectorAll("button")].find((each) => accessibleName(each) === name);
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
async function draw(first: SandboxAnswer, withStorage = false) {
	answer = first;
	const node = withStorage
		? createElement(Fragment, null, createElement(SandboxSection, { open: true }), createElement(CloudStorageSection, { open: true }))
		: createElement(SandboxSection, { open: true });
	act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, node)));
	await until(() => host.querySelector("#sandbox-list") ?? host.textContent!.includes("no cloud machine"));
}

beforeEach(() => {
	calls = [];
	refusal = undefined;
	wakeError = undefined;
	storageAnswer = { configured: false };
	usageAnswer = { configured: false };
	queryClient.clear();
	app.setState((s) => ({ ui: { ...s.ui, toast: undefined }, session: { ...s.session, connected: true } }));
	vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
	vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
		const method = init.method ?? "GET";
		calls.push({ path, method, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
		if (path === "/sandbox/storage") {
			if (storageAnswer === "pending") return await new Promise<Response>(() => {});
			if ("error" in storageAnswer) return new Response(JSON.stringify(storageAnswer), { status: 500, headers: { "content-type": "application/json" } });
			return new Response(JSON.stringify(storageAnswer), { status: 200, headers: { "content-type": "application/json" } });
		}
		if (path === "/sandbox/storage/wake" && method === "POST") {
			if (wakeError) return new Response(JSON.stringify({ error: wakeError }), { status: 500, headers: { "content-type": "application/json" } });
			storageAnswer = {
				configured: true,
				keepsWorkspace: true,
				awake: true,
				restoring: false,
				restoreIncomplete: false,
				busy: false,
				lastSave: null,
				lastFailure: null,
				report: null,
				stale: false,
			};
			return new Response(JSON.stringify(storageAnswer), { status: 200, headers: { "content-type": "application/json" } });
		}
		if (path === "/cloud-usage") {
			if ("error" in usageAnswer) return new Response(JSON.stringify(usageAnswer), { status: 500, headers: { "content-type": "application/json" } });
			return new Response(JSON.stringify(usageAnswer), { status: 200, headers: { "content-type": "application/json" } });
		}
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
		expect(hourlyRate({ floorUsd: 0.038, atMostUsd: 0.182 })).toBe("$0.04\u2013$0.18/hr");
		expect(hourlyRate({ floorUsd: 0.1656, atMostUsd: 0.1656 })).toBe("~$0.17/hr");
	});

	it("says where the machine still is, only while that isn't where it starts next", () => {
		const providers = [provider("cloudflare", "Cloudflare"), ready];
		expect(movingWords(sandbox({ providers }))).toBeUndefined();
		expect(movingWords(sandbox({ providers, chosen: "fly", running: "fly" }))).toBeUndefined();
		expect(movingWords(sandbox({ providers, chosen: "fly", running: "cloudflare" }))).toBe("Still running on Cloudflare. Next start uses Fly.io.");
	});

	it("distinguishes successful and failed start timings", () => {
		const base = { configured: true as const, month: "2026-12", timeZone: "UTC", since: 0, partial: false, awake: false, awakeMs: 0, floorUsd: 0, atMostUsd: 0 };
		expect(lastStartWords({ ...base, timings: [{ kind: "start", at: 1, totalMs: 18_000, ok: true, stages: [] }] })).toBe("Last start 18s");
		expect(lastStartWords({ ...base, timings: [{ kind: "start", at: 1, totalMs: 180_000, ok: false, stages: [] }] })).toBe("Last start failed after 3m");
	});

	it("puts what is typed into a command, and the field's name where nothing is", () => {
		expect(commandWith("fly apps create {app} --network {app}", { app: " pi-box " })).toBe("fly apps create pi-box --network pi-box");
		expect(commandWith("fly apps create {app}", { app: "" })).toBe("fly apps create APP");
	});
});

it("sets a provider up via the inline drawer with focus management, and forgets the key at once", async () => {
	await draw(sandbox());
	expect(host.querySelector('[data-provider="cloudflare"]')!.textContent).toContain("In use");
	const trigger = button("Set up Fly.io")!;
	act(() => trigger.click());
	await until(() => host.querySelector('input[name="app"]'));
	// Opening moves focus into the inline form's first input and marks trigger expanded.
	expect(document.activeElement).toBe(host.querySelector('input[name="app"]'));
	expect(trigger.getAttribute("aria-expanded")).toBe("true");
	type("app", "my-box");
	expect(host.querySelector('[data-drawer-provider="fly"]')!.textContent).toContain("fly apps create my-box --network my-box");
	type("key", "FlyV1 secret");
	const key = host.querySelector<HTMLInputElement>('input[name="key"]')!;
	expect(key.type).toBe("password");
	answer = sandbox({ providers: [provider("cloudflare", "Cloudflare"), ready] });
	act(() => host.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click());
	await settle();
	expect(calls.find((each) => each.path === "/sandbox/providers/fly")).toEqual({ path: "/sandbox/providers/fly", method: "PUT", body: { config: { app: "my-box" }, key: "FlyV1 secret" } });
	// Set up is not in use: that is its own choice.
	await until(() => button("Use Fly.io"));
	expect(host.querySelector("form")).toBeNull();
});

it("supports Details → Cancel, Details → Save, and closes the drawer if the provider is removed", async () => {
	const providers = [provider("cloudflare", "Cloudflare"), ready];
	await draw(sandbox({ providers }));
	const detailsBtn = button("Fly.io details")!;
	act(() => detailsBtn.click());
	await until(() => host.querySelector('[data-drawer-provider="fly"]'));
	expect(document.activeElement).toBe(host.querySelector('input[name="app"]'));
	// Cancel returns focus to the trigger button.
	await press("Cancel");
	expect(host.querySelector('[data-drawer-provider="fly"]')).toBeNull();
	expect(document.activeElement).toBe(detailsBtn);

	// Details → Save updates config and closes the drawer.
	act(() => detailsBtn.click());
	await until(() => host.querySelector('input[name="app"]'));
	type("app", "renamed-box");
	act(() => host.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click());
	await settle();
	expect(calls.find((each) => each.path === "/sandbox/providers/fly")).toEqual({ path: "/sandbox/providers/fly", method: "PUT", body: { config: { app: "renamed-box" }, key: "" } });
	await until(() => host.querySelector('[data-drawer-provider="fly"]') === null);

	// Removing while Details is open closes the drawer rather than turning it into "Set up Fly.io".
	act(() => button("Fly.io details")!.click());
	await until(() => host.querySelector('[data-drawer-provider="fly"]'));
	answer = sandbox();
	await press("Remove Fly.io");
	await act(async () => void (await confirmNow()));
	await until(() => host.querySelector('[data-drawer-provider="fly"]') === null);
});

it("keeps what was typed when the provider refuses it, and says why", async () => {
	await draw(sandbox());
	await press("Set up Fly.io");
	await until(() => host.querySelector('input[name="app"]'));
	type("app", "my-box");
	type("key", "FlyV1 secret");
	refusal = "Fly.io refused the key: unauthorized";
	act(() => host.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click());
	await settle();
	await until(() => host.querySelector('[role="alert"]'));
	expect(host.querySelector('[role="alert"]')!.textContent).toBe(refusal);
	expect(host.querySelector<HTMLInputElement>('input[name="key"]')!.value).toBe("FlyV1 secret");
});

it("picks a provider, and asks before removing the one in use", async () => {
	const providers = [provider("cloudflare", "Cloudflare"), ready];
	await draw(sandbox({ providers }));
	answer = sandbox({ providers, chosen: "fly" });
	await press("Use Fly.io");
	expect(calls.find((each) => each.path === "/sandbox" && each.method === "PUT")).toEqual({ path: "/sandbox", method: "PUT", body: { provider: "fly" } });
	await until(() => button("Use Cloudflare"));
	await press("Remove Fly.io");
	expect(confirming.getState().ask!.body).toContain("The cloud machine starts on Cloudflare from now on.");
	await act(async () => void (await confirmNow()));
	expect(calls.find((each) => each.path === "/sandbox/providers/fly" && each.method === "DELETE")).toBeTruthy();
});

it("explains size overrides and that a tag moves the chat until moved back", async () => {
	await draw(sandbox());
	const note = host.querySelector("#setting-sandbox-size .sheet-note")!.textContent;
	expect(note).toContain("Default machine size");
	expect(note).toContain("@sandbox-tiny");
	expect(note).toContain("@sandbox-standard");
	expect(note).toContain("@sandbox-large");
	expect(note).toContain("moves the chat to the cloud machine until you move it back");
});

it("shows each size's rate, per-start max, and exact GiB/GB specs, and picks one", async () => {
	await draw(sandbox());
	const card = (id: string) => host.querySelector(`[data-size="${id}"]`)!.textContent;
	expect(card("tiny")).toContain("$0.01\u2013$0.08/hr");
	expect(card("tiny")).toContain("max $0.17");
	expect(card("tiny")).toContain("1 vCPU");
	expect(card("tiny")).toContain("1 GiB");
	expect(card("standard")).toContain("$0.04\u2013$0.18/hr");
	expect(card("standard")).toContain("max $0.36");
	expect(card("standard")).toContain("In use");
	expect(card("large")).toContain("$0.11\u2013$0.40/hr");
	expect(card("large")).toContain("max $0.80");
	expect(card("large")).toContain("12 GiB");
	expect(card("large")).toContain("20 GB");
	// Valid HTML: no <ul> nested inside <button>.
	expect(host.querySelector("#sandbox-sizes button ul")).toBeNull();
	answer = sandbox({ size: "large", runningSize: "standard" });
	await press("Use Large");
	expect(calls.find((each) => each.path === "/sandbox" && each.method === "PUT")).toEqual({ path: "/sandbox", method: "PUT", body: { size: "large" } });
	await until(() => card("large")!.includes("In use"));
	expect(host.querySelector("#setting-sandbox-size .sheet-note")!.textContent).toContain("Running at Standard now. Next start uses Large.");
	expect(resizingWords({ size: "large", runningSize: "large" })).toBeUndefined();
});

it("still shows machine specs on the provider row and 5m idle when there is only one size (E2B)", async () => {
	const e2b = provider("e2b", "E2B", { size: "2 CPUs, 4 GiB memory, 10 GB disk", lifetime: "45 minutes" });
	await draw(sandbox({ chosen: "e2b", providers: [e2b], sizes: [SIZES[1]!] }));
	expect(host.querySelector("#sandbox-sizes")).toBeNull();
	expect(host.querySelector('[data-provider="e2b"]')!.textContent).toContain("2 vCPU, 4 GiB RAM, 10 GB disk");
	expect(host.querySelector("#setting-sandbox-overview")!.textContent).toContain("Stops after 5m idle");
});

it("shows the running provider/size in overview when moving, and Checking… while storage is pending", async () => {
	storageAnswer = "pending";
	const providers = [provider("cloudflare", "Cloudflare"), ready];
	await draw(sandbox({ chosen: "fly", running: "cloudflare", size: "large", runningSize: "standard", providers }));
	const overview = host.querySelector("#setting-sandbox-overview")!.textContent!;
	expect(overview).toContain("Cloudflare · Standard");
	expect(overview).toContain("Running");
	expect(overview).toContain("Checking…");
	expect(overview).not.toContain("Machine asleep");
	expect(overview).not.toContain("Not yet");
});

it("shows partial month estimate caveats, failed start timing, usage error, and keepsWorkspace:false", async () => {
	storageAnswer = {
		configured: true,
		keepsWorkspace: false,
		awake: false,
		restoring: false,
		restoreIncomplete: false,
		busy: false,
		lastSave: null,
		lastFailure: null,
		report: null,
		stale: false,
	};
	usageAnswer = {
		configured: true,
		month: "2026-12",
		timeZone: "UTC",
		since: Date.UTC(2026, 11, 12),
		partial: true,
		awake: false,
		awakeMs: 134 * 60_000,
		floorUsd: 0.09,
		atMostUsd: 0.4,
		timings: [{ kind: "start", at: 1, totalMs: 180_000, ok: false, stages: [] }],
	};
	await draw(sandbox());
	await until(() => host.querySelector("#setting-sandbox-overview")!.textContent!.includes("$0.09\u2013$0.40"));
	const overview = host.querySelector("#setting-sandbox-overview")!.textContent!;
	expect(overview).toContain("Since 12 Dec");
	expect(overview).toContain("est. list price");
	expect(overview).toContain("Last start failed after 3m");
	expect(overview).toContain("Off");
	expect(host.querySelector("#setting-sandbox")!.textContent).not.toContain("Workspace carries over between providers");

	// Usage error renders cleanly.
	queryClient.clear();
	act(() => root.unmount());
	root = createRoot(host);
	usageAnswer = { error: "usage unavailable" };
	await draw(sandbox());
	await until(() => host.querySelector("#setting-sandbox-overview")!.textContent!.includes("usage unavailable"));
});

it("renders exactly one Wake machine button across Sandbox + Storage and shows wake errors in the overview", async () => {
	storageAnswer = {
		configured: true,
		keepsWorkspace: true,
		awake: false,
		restoring: false,
		restoreIncomplete: false,
		busy: false,
		lastSave: { savedAt: Date.UTC(2026, 11, 22, 10, 0), size: 412 * 1024 * 1024 },
		lastFailure: null,
		report: null,
		stale: true,
	};
	usageAnswer = {
		configured: true,
		month: "2026-12",
		timeZone: "UTC",
		since: Date.UTC(2026, 11, 1),
		partial: false,
		awake: false,
		awakeMs: 134 * 60_000,
		floorUsd: 0.09,
		atMostUsd: 0.4,
	};
	await draw(sandbox(), true);
	await until(() => button("Wake machine"));
	const wakeButtons = [...host.querySelectorAll("button")].filter((each) => each.textContent?.trim() === "Wake machine");
	expect(wakeButtons).toHaveLength(1);
	expect(host.querySelector("#setting-cloud-storage")!.textContent).toContain("The cloud machine is asleep. Wake it above");

	// Wake failure renders inside the overview card, not under Provider.
	wakeError = "container quota exceeded";
	act(() => wakeButtons[0]!.click());
	await act(async () => void (await confirmNow()));
	await until(() => host.querySelector("#sandbox-wake-error"));
	expect(host.querySelector("#setting-sandbox-overview #sandbox-wake-error")!.textContent).toBe("container quota exceeded");

	// Successful wake transitions to Running + Refresh.
	wakeError = undefined;
	act(() => button("Wake machine")!.click());
	await act(async () => void (await confirmNow()));
	await until(() => button("Refresh"));
	expect(host.querySelector("#setting-sandbox-overview")!.textContent).toContain("Running");
});

it("tries a failed build again with the key the server has", async () => {
	await draw(sandbox({ providers: [provider("cloudflare", "Cloudflare"), { ...ready, state: "failed", reason: "could not pull" }] }));
	expect(host.querySelector('[data-provider="fly"]')!.textContent).toContain("Image build failed: could not pull");
	expect(button("Use Fly.io")).toBeUndefined();
	await press("Try setting up Fly.io again");
	expect(calls.find((each) => each.path === "/sandbox/providers/fly" && each.method === "PUT")).toEqual({ path: "/sandbox/providers/fly", method: "PUT", body: { config: { app: "my-box" } } });
});

it("says an update failed while the last copy still serves, and tries again", async () => {
	await draw(sandbox({ chosen: "fly", providers: [provider("cloudflare", "Cloudflare"), { ...ready, update: { failed: "could not pull" } }] }));
	expect(host.querySelector('[data-provider="fly"]')!.textContent).toContain("Image update failed: could not pull. Still using the previous copy.");
	expect(host.querySelector('[data-provider="fly"]')!.textContent).toContain("In use");
	answer = sandbox({ chosen: "fly", providers: [provider("cloudflare", "Cloudflare"), { ...ready, update: {} }] });
	await press("Try updating Fly.io again");
	expect(calls.find((each) => each.path === "/sandbox/providers/fly" && each.method === "PUT")).toEqual({ path: "/sandbox/providers/fly", method: "PUT", body: { config: { app: "my-box" } } });
	await until(() => host.querySelector('[data-provider="fly"]')!.textContent!.includes("Updating machine image"));
	expect(button("Try updating Fly.io again")).toBeUndefined();
});

it("offers no setup card or form until the image is published, nor takes a key that can't be stored", async () => {
	await draw(sandbox({ hasImage: false }));
	expect(host.querySelector("form")).toBeNull();
	expect(button("Set up Fly.io")).toBeUndefined();
	expect(host.querySelector(".sandbox-publish-card")!.textContent).toContain("npm run image -- --public ghcr.io/OWNER/pi-term-runner");
	queryClient.clear();
	act(() => root.unmount());
	root = createRoot(host);
	await draw(sandbox({ canStoreKeys: false }));
	await press("Set up Fly.io");
	await until(() => host.querySelector<HTMLInputElement>('input[name="key"]'));
	expect(host.querySelector<HTMLInputElement>('input[name="key"]')!.disabled).toBe(true);
	expect(host.querySelector('[data-drawer-provider="fly"]')!.textContent).toContain("wrangler secret put CONNECTORS_KEY");
});

it("says when there is no cloud machine", async () => {
	await draw({ configured: false });
	expect(host.querySelector("#setting-sandbox")!.textContent).toContain("This deployment has no cloud machine.");
	expect(host.querySelector("#sandbox-list")).toBeNull();
});
