// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TimeZoneAnswer } from "../../public/app/ui/settings/TimeZone.tsx";

// Settings → General → Time zone: the zone jobs, reminders and dates are in, for every device.

const { queryClient } = await import("../../public/app/store/queries.ts");
const { TimeZoneSection, zoneOptions } = await import("../../public/app/ui/settings/TimeZone.tsx");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
let calls: { path: string; method: string; body?: any }[];
let served: TimeZoneAnswer;
beforeEach(() => {
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
	calls = [];
	served = { timeZone: "Asia/Dhaka", inUse: "Asia/Dhaka", restarting: false };
	queryClient.clear();
	vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
		calls.push({ path, method: init.method ?? "GET", body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
		return new Response(JSON.stringify(served));
	});
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));
const render = async () => {
	act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(TimeZoneSection, { open: true }))));
	await settle();
};
const select = () => host.querySelector<HTMLSelectElement>("select#time-zone")!;

it("offers this device's zone first when it isn't the one set, and always lists the one set", () => {
	const known = ["Asia/Dhaka", "Europe/Paris", "Pacific/Auckland"];
	expect(zoneOptions("Asia/Dhaka", "Europe/Paris", known)).toEqual([
		{ value: "Europe/Paris", label: "Europe/Paris (this device)" },
		{ value: "Asia/Dhaka", label: "Asia/Dhaka" },
		{ value: "Pacific/Auckland", label: "Pacific/Auckland" },
		{ value: "UTC", label: "UTC" },
	]);
	// The same as the one set: nothing to offer, and it is listed once.
	expect(zoneOptions("Asia/Dhaka", "Asia/Dhaka", known).map((each) => each.value)).toEqual(["Asia/Dhaka", "Europe/Paris", "Pacific/Auckland", "UTC"]);
	// A name the browser doesn't list (an older one) is still there to show.
	expect(zoneOptions("Asia/Calcutta", undefined, known).map((each) => each.value)).toContain("Asia/Calcutta");
});

it("shows the zone set, and saves another picked from the list", async () => {
	await render();
	expect(calls).toEqual([{ path: "/time-zone", method: "GET", body: undefined }]);
	expect(select().value).toBe("Asia/Dhaka");
	expect(select().disabled).toBe(false);
	expect([...select().options].some((option) => option.value === "Europe/Paris")).toBe(true);

	served = { timeZone: "Europe/Paris", inUse: "Asia/Dhaka", restarting: false };
	await act(async () => {
		select().value = "Europe/Paris";
		select().dispatchEvent(new Event("change", { bubbles: true }));
	});
	await settle();
	expect(calls.at(-1)).toEqual({ path: "/time-zone", method: "PUT", body: { timeZone: "Europe/Paris" } });
	expect(select().value).toBe("Europe/Paris");
});

it("keeps the zone set when the server refuses one", async () => {
	await render();
	vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "That isn't a time zone." }), { status: 400 }));
	await act(async () => {
		select().value = "Europe/Paris";
		select().dispatchEvent(new Event("change", { bubbles: true }));
	});
	await settle();
	expect(select().value).toBe("Asia/Dhaka");
	expect(select().disabled).toBe(false);
});
