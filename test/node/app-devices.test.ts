// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliLogin, Device } from "../../public/app/ui/settings/types.ts";

// This browser's device id is read once, as the app loads (store/device.ts).
localStorage.setItem("pi-term-device", "laptop-0001");
const { app } = await import("../../public/app/store/app.ts");
const { queryClient } = await import("../../public/app/store/queries.ts");
const { ConfirmDialog } = await import("../../public/app/ui/common/ConfirmDialog.tsx");
const { DevicesSection, lastSeen } = await import("../../public/app/ui/settings/Devices.tsx");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const now = Date.UTC(2026, 10, 20, 12, 0);
const laptop: Device = { id: "laptop-0001", kind: "web", name: null, autoLabel: "Mac · Chrome", lastSeenAt: now, viewing: true, online: true, alerts: true };
const phone: Device = { id: "phone-0001", kind: "pwa", name: null, autoLabel: "iPhone · Safari", lastSeenAt: now - 3 * 3_600_000, viewing: false, online: false, alerts: true };
const term: Device = { id: "pt-host-01", kind: "pt", name: "Studio", autoLabel: "pt on studio", lastSeenAt: now - 30_000, viewing: false, online: true, alerts: false };

describe("a device's row", () => {
	it("says whether it is in use, open, or when it was last seen", () => {
		expect(lastSeen(laptop, now)).toBe("Active now");
		expect(lastSeen(term, now)).toBe("Open");
		expect(lastSeen({ ...phone, lastSeenAt: now - 20_000 }, now)).toBe("Seen just now");
		expect(lastSeen(phone, now)).toBe("Seen 3h ago");
	});
});

let host: HTMLDivElement;
let root: Root;

beforeAll(() => {
	// jsdom has no modal dialogs: showModal and close as a browser's, with its close event.
	Object.assign(HTMLDialogElement.prototype, {
		showModal(this: HTMLDialogElement) {
			this.setAttribute("open", "");
		},
		close(this: HTMLDialogElement) {
			if (!this.hasAttribute("open")) return;
			this.removeAttribute("open");
			this.dispatchEvent(new Event("close"));
		},
	});
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const signedIn: CliLogin = { tokenId: "0123456789abcdef", label: "studio", deviceId: "pt-host-01", host: "studio", os: "darwin", createdAt: now, lastUsedAt: now - 2 * 3_600_000, expiresAt: now + 1, online: false };
const waiting = { code: "ABCD-2345", host: "studio", os: "darwin", address: "198.51.100.9", country: "NL", createdAt: now, expiresAt: now + 600_000, approved: false, you: { address: "203.0.113.7", country: "DE" } };

/** Past the frame that moves focus. */
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

function server(devices: Device[] | "fail", logins: CliLogin[] = []) {
	const asked: { method: string; url: string; body?: unknown }[] = [];
	const fetch = vi.fn(async (url: string, init?: RequestInit) => {
		const method = init?.method ?? "GET";
		if (method === "GET" && url === "/devices") return devices === "fail" ? json({ error: "down" }, 500) : json({ devices });
		if (method === "GET" && url === "/cli-logins") return json({ logins });
		asked.push({ method, url, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
		if (url === "/cli-logins/check") return json(waiting);
		if (url.startsWith("/cli-logins/") && method === "POST") return url.endsWith("approve") ? json({ approved: true, label: "studio" }) : json({ refused: true });
		if (method === "DELETE") return json({ deleted: true });
		if (method === "PATCH") return json({ id: "phone-0001", name: "My phone" });
		return json({ sent: 1, dropped: 0, failed: 0 });
	});
	vi.stubGlobal("fetch", fetch);
	return { fetch, asked, listed: () => fetch.mock.calls.filter(([url, init]) => url === "/devices" && (init?.method ?? "GET") === "GET").length };
}

const flush = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

function type(field: HTMLInputElement, value: string) {
	// React tracks the value it last set; the native setter and an input event are what a person's typing does.
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
	field.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now });
	queryClient.clear();
	app.setState((s) => ({ ui: { ...s.ui, tab: "settings", toast: undefined } }));
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function render() {
	act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Fragment, null, createElement(DevicesSection, { open: true }), createElement(ConfirmDialog)))));
	await flush();
	await flush();
}

const rows = () => [...host.querySelectorAll<HTMLButtonElement>(".device-row")];
const sheet = () => host.querySelector<HTMLDialogElement>("#device-sheet")!;
const shown = (id: string) => !host.querySelector<HTMLElement>(id)!.closest("[hidden]");

describe("Settings → Devices", () => {
	it("lists the devices newest first: each one's name, this device, in use or last seen, and alerts", async () => {
		server([laptop, term, phone]);
		await render();
		expect(rows().map((row) => [row.querySelector(".device-name")!.textContent, row.querySelector("small")!.textContent, row.dataset.viewing])).toEqual([
			["Mac · Chrome", "This device · Active now · Alerts on", "true"],
			["Studio", "Open", "false"],
			["iPhone · Safari", "Seen 3h ago · Alerts on", "false"],
		]);
		expect(sheet().open).toBe(false);
	});

	it("says so when there are none, or when they couldn't be loaded", async () => {
		server([]);
		await render();
		expect(host.querySelector("#devices-list")!.hasAttribute("hidden")).toBe(true);
		expect(host.textContent).toContain("No devices yet.");
		act(() => root.unmount());
		root = createRoot(host);
		queryClient.clear();
		server("fail");
		await render();
		expect(host.textContent).toContain("Couldn't load your devices.");
	});

	it("opens a device's sheet; this device can't be removed, and a device without alerts can't be sent a test", async () => {
		server([laptop, term, phone]);
		await render();
		act(() => rows()[0]!.click());
		expect(sheet().open).toBe(true);
		expect(host.querySelector("#device-sheet-title")!.textContent).toBe("Mac · Chrome");
		expect(host.querySelector("#device-sheet-about")!.textContent).toBe("This device · Active now");
		expect(host.querySelector("#device-remove")).toBeNull();
		expect(host.querySelector<HTMLButtonElement>("#device-test")!.disabled).toBe(false);
		act(() => host.querySelector<HTMLButtonElement>("#device-sheet-close")!.click());
		expect(sheet().open).toBe(false);

		act(() => rows()[1]!.click());
		expect(host.querySelector("#device-sheet-about")!.textContent).toBe("pt in a terminal · pt on studio · Open");
		expect(host.querySelector<HTMLButtonElement>("#device-test")!.disabled).toBe(true);
		expect(host.querySelector("#device-test small")!.textContent).toBe("Alerts are off on this device");
		expect(host.querySelector("#device-remove")).not.toBeNull();
	});

	it("renames a device, and lists them again", async () => {
		const { asked, listed } = server([laptop, term, phone]);
		await render();
		act(() => rows()[2]!.click());
		act(() => host.querySelector<HTMLButtonElement>("#device-rename")!.click());
		expect(shown("#device-rename-form")).toBe(true);
		expect(shown("#device-sheet-actions")).toBe(false);
		expect(host.querySelector("#device-sheet-title")!.textContent).toBe("Rename");
		const field = host.querySelector<HTMLInputElement>("#device-rename-form input")!;
		expect(field.placeholder).toBe("iPhone · Safari");
		expect(document.activeElement).toBe(field);
		act(() => host.querySelector<HTMLButtonElement>("#device-sheet-back")!.click());
		expect(shown("#device-sheet-actions")).toBe(true);
		act(() => host.querySelector<HTMLButtonElement>("#device-rename")!.click());
		act(() => type(field, "  My phone "));
		const before = listed();
		await act(async () => host.querySelector<HTMLFormElement>("#device-rename-form")!.requestSubmit());
		await flush();
		expect(asked).toEqual([{ method: "PATCH", url: "/devices/phone-0001", body: { name: "My phone" } }]);
		expect(sheet().open).toBe(false);
		expect(listed()).toBe(before + 1);
	});

	it("sends one device a test notification", async () => {
		const { asked } = server([laptop, term, phone]);
		await render();
		act(() => rows()[2]!.click());
		await act(async () => host.querySelector<HTMLButtonElement>("#device-test")!.click());
		await flush();
		expect(asked).toEqual([{ method: "POST", url: "/push/test?device=phone-0001" }]);
		expect(app.getState().ui.toast).toMatchObject({ level: "info", text: "Test notification sent to iPhone · Safari." });
	});

	it("asks before removing a device, then removes it and lists them again", async () => {
		const { asked, listed } = server([laptop, term, phone]);
		await render();
		act(() => rows()[1]!.click());
		act(() => host.querySelector<HTMLButtonElement>("#device-remove")!.click());
		const confirm = host.querySelector<HTMLDialogElement>("#confirm")!;
		expect(confirm.open).toBe(true);
		expect(confirm.querySelector("#confirm-title")!.textContent).toBe("Remove Studio?");
		expect(confirm.querySelector("#confirm-text")!.textContent).toContain("its open pages disconnect");
		expect(confirm.querySelector("#confirm-text")!.textContent).toContain("Any CLI login there is revoked too.");
		expect(asked).toEqual([]);
		const before = listed();
		await act(async () => confirm.querySelector<HTMLButtonElement>(".danger-button")!.click());
		await flush();
		expect(asked).toEqual([{ method: "DELETE", url: "/devices/pt-host-01" }]);
		expect(confirm.open).toBe(false);
		expect(sheet().open).toBe(false);
		expect(app.getState().ui.toast).toMatchObject({ text: "Studio removed." });
		expect(listed()).toBe(before + 1);
	});

	it("lists the CLI logins with their last use, and revokes one after asking", async () => {
		const { asked } = server([laptop], [signedIn]);
		await render();
		const row = host.querySelector<HTMLElement>("[data-login]")!;
		expect(row.querySelector("small")!.textContent).toBe("CLI login · macOS · Used 2h ago");
		act(() => row.querySelector("button")!.click());
		expect(asked).toEqual([]);
		await act(async () => host.querySelector<HTMLButtonElement>("#confirm .danger-button")!.click());
		await flush();
		expect(asked).toEqual([{ method: "DELETE", url: "/cli-logins/0123456789abcdef", body: {} }]);
	});

	it.each([
		["approve", "button[type=submit]"],
		["refuse", "button.danger"],
	])("shows what a code asks for and from where, and sends the user's answer: %s", async (action, button) => {
		const { asked } = server([laptop]);
		await render();
		act(() => host.querySelector<HTMLButtonElement>("#cli-login-add")!.click());
		const form = host.querySelector<HTMLFormElement>("#cli-login-code")!;
		act(() => form.requestSubmit());
		expect(form.querySelector(".connector-error")!.textContent).toContain("eight letters and digits");
		act(() => type(form.querySelector("input")!, "abcd 2345"));
		await act(async () => form.requestSubmit());
		await flush();
		const review = host.querySelector<HTMLFormElement>("#cli-login-review")!;
		expect([...review.querySelectorAll("dd")].map((dd) => dd.textContent)).toEqual(["ABCD-2345", "studio · macOS", "Asked just now from 198.51.100.9 (NL)You are at 203.0.113.7 (DE)"]);
		expect(review.querySelector(".pair-warning")!.textContent).toContain("chat and approve requests");
		expect(review.querySelector(".pair-warning")!.textContent).toContain("Only approve a code your own terminal is showing");
		expect(asked.map((a) => a.url)).toEqual(["/cli-logins/check"]);
		// Focus goes to the review, named and described by what asks and the warning, not past them; Back, to the code.
		await frame();
		expect(document.activeElement).toBe(review);
		expect(["aria-labelledby", "aria-describedby"].flatMap((name) => review.getAttribute(name)!.split(" ")).map((id) => host.querySelector(`#${id}`)?.textContent)).toEqual(["Approve this login?", expect.stringContaining("studio · macOS"), expect.stringContaining("chat and approve requests")]);
		await act(async () => review.querySelector<HTMLButtonElement>(button)!.click());
		await flush();
		expect(asked.at(-1)).toEqual({ method: "POST", url: `/cli-logins/${action}`, body: { code: "ABCD-2345" } });
		expect(host.querySelector<HTMLDialogElement>("#cli-login")!.open).toBe(false);
	});

	it("puts focus back in the code field on Back", async () => {
		server([laptop]);
		await render();
		act(() => host.querySelector<HTMLButtonElement>("#cli-login-add")!.click());
		const form = host.querySelector<HTMLFormElement>("#cli-login-code")!;
		act(() => type(form.querySelector("input")!, "abcd 2345"));
		await act(async () => form.requestSubmit());
		await flush();
		act(() => host.querySelector<HTMLButtonElement>("#cli-login-back")!.click());
		await frame();
		expect(document.activeElement).toBe(form.querySelector("input"));
	});

	it("closes the sheet when Settings goes", async () => {
		server([laptop, term, phone]);
		await render();
		act(() => rows()[2]!.click());
		expect(sheet().open).toBe(true);
		act(() => app.setState((s) => ({ ui: { ...s.ui, tab: "agent" } })));
		expect(sheet().open).toBe(false);
	});
});

describe("this device's alerts", () => {
	it("tell the agent again on each start, with this device's id, so a push can skip it while it is in use", async () => {
		const posted: { url: string; body: unknown }[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				posted.push({ url, body: JSON.parse(String(init?.body)) });
				return json({ devices: 1 });
			}),
		);
		const subscription = { endpoint: "https://push.example/laptop", toJSON: () => ({ endpoint: "https://push.example/laptop", keys: { p256dh: "k", auth: "a" } }) };
		const registration = { pushManager: { getSubscription: async () => subscription } };
		vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh)", serviceWorker: { register: async () => registration } });
		vi.stubGlobal("PushManager", class {});
		vi.stubGlobal("Notification", { permission: "granted" });
		// Read as the module loads: whether this browser can push.
		vi.resetModules();
		const { setupPush } = await import("../../public/app/ui/pages/boot.ts");
		await setupPush();
		await flush();
		expect(posted).toEqual([{ url: "/push/subscribe", body: { subscription: subscription.toJSON(), label: "Mac", deviceId: "laptop-0001", renew: true } }]);
	});

	it("drop this browser's subscription when the agent says the device was removed in Settings", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => json({ devices: 0, removed: true })));
		let dropped = 0;
		const subscription = { endpoint: "https://push.example/laptop", toJSON: () => ({ endpoint: "https://push.example/laptop" }), unsubscribe: async () => (dropped++, true) };
		const registration = { pushManager: { getSubscription: async () => subscription } };
		vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh)", serviceWorker: { register: async () => registration } });
		vi.stubGlobal("PushManager", class {});
		vi.stubGlobal("Notification", { permission: "granted" });
		vi.resetModules();
		const { setupPush, alerts } = await import("../../public/app/ui/pages/boot.ts");
		await setupPush();
		await flush();
		expect(dropped).toBe(1);
		expect(alerts.getState().on).toBe(false);
	});
});
