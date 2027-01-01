// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TimeZoneAnswer } from "../../public/app/ui/settings/TimeZone.tsx";

// Settings → General → Time zone: the zone jobs, reminders and dates are in, for every device.

const { qk, queryClient } = await import("../../public/app/store/queries.ts");
const { TimeZoneSection, zoneOptions, zonePoll } = await import("../../public/app/ui/settings/TimeZone.tsx");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
let calls: { path: string; method: string; body?: any }[];
let served: TimeZoneAnswer;
beforeEach(() => {
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
	calls = [];
	served = { timeZone: "Asia/Dhaka", inUse: "Asia/Dhaka", pending: false };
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
	// Another name of the one set isn't another zone: not offered, and listed once, as it is set.
	const same = (zone: string) => (zone === "Asia/Kolkata" ? "Asia/Calcutta" : zone);
	expect(zoneOptions("Asia/Calcutta", "Asia/Kolkata", ["Asia/Kolkata", "Europe/Paris"], same).map((each) => each.label)).toEqual(["Asia/Calcutta", "Europe/Paris", "UTC"]);
	expect(zoneOptions("Asia/Calcutta", "Asia/Kolkata", ["Asia/Calcutta", "Europe/Paris"]).map((each) => each.label)).toEqual(["Asia/Calcutta", "Europe/Paris", "UTC"]);
	// A name the browser doesn't list (an older one) is still there to show.
	expect(zoneOptions("Asia/Calcutta", undefined, known).map((each) => each.value)).toContain("Asia/Calcutta");
});

it("shows the zone set, and saves another picked from the list", async () => {
	await render();
	expect(calls).toEqual([{ path: "/time-zone", method: "GET", body: undefined }]);
	expect(select().value).toBe("Asia/Dhaka");
	expect(select().disabled).toBe(false);
	expect([...select().options].some((option) => option.value === "Europe/Paris")).toBe(true);

	served = { timeZone: "Europe/Paris", inUse: "Asia/Dhaka", pending: false };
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

it("says a change waits for the current work, keeps asking, and reads what shows times again once the agent has started over it", async () => {
	zonePoll.ms = 30;
	queryClient.setQueryData(qk.advisorModel, { stale: true });
	served = { timeZone: "Europe/Paris", inUse: "Asia/Dhaka", pending: true };
	await render();
	expect(host.querySelector('[role="status"]')?.textContent).toBe("Applies when the current work ends.");
	expect(select().value).toBe("Europe/Paris");
	const asked = calls.length;
	await act(async () => void (await new Promise((done) => setTimeout(done, 100))));
	expect(calls.length).toBeGreaterThan(asked);
	expect(queryClient.getQueryState(qk.advisorModel)?.isInvalidated).toBe(false);
	// The agent started again: the note goes, the asking stops, and the other pages' answers are read again.
	served = { timeZone: "Europe/Paris", inUse: "Europe/Paris", pending: false };
	await act(async () => void (await new Promise((done) => setTimeout(done, 100))));
	expect(host.querySelector('[role="status"]')).toBeNull();
	expect(queryClient.getQueryState(qk.advisorModel)?.isInvalidated).toBe(true);
	const after = calls.length;
	await act(async () => void (await new Promise((done) => setTimeout(done, 100))));
	expect(calls.length).toBe(after);
	zonePoll.ms = 3_000;
});
