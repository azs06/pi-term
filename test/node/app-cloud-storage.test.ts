// @vitest-environment jsdom
/** Settings → Sandbox → Storage (public/app/ui/settings/CloudStorage.tsx): asleep, awake, clean, failed save, busy, restore-incomplete. */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../public/app/store/app.ts";
import { queryClient } from "../../public/app/store/queries.ts";
import { confirming, confirmNow } from "../../public/app/ui/common/confirm.ts";
import { alertDue } from "../../public/app/store/cloudAlert.ts";
import { MemoryAlertBanner } from "../../public/app/ui/machines/MemoryAlertBanner.tsx";
import { CloudAlertBanner } from "../../public/app/ui/machines/CloudAlertBanner.tsx";
import { CloudStorageSection, formatStorageBytes } from "../../public/app/ui/settings/CloudStorage.tsx";
import type { CloudCleanAnswer, CloudStorageAnswer, CloudStorageReport } from "../../public/app/ui/settings/types.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const REPORT: CloudStorageReport = {
	measuredAt: Date.UTC(2026, 11, 27, 12, 0),
	disk: { totalBytes: 8 * GIB, usedBytes: Math.round(6.4 * GIB), freeBytes: Math.round(1.6 * GIB) },
	cloudBytes: Math.round(6.4 * GIB),
	nodeModulesBytes: Math.round(4.4 * GIB),
	nodeModulesCount: 5,
	skippedTrackedNodeModules: 1,
	skippedNoPackageJson: 2,
	cachesBytes: 700 * MIB,
	caches: { npmBytes: 600 * MIB, uvBytes: 50 * MIB, goBytes: 50 * MIB },
	sessions: [
		{ name: "azs06/pi-term/main-1", bytes: Math.round(3.2 * GIB), nodeModulesBytes: Math.round(2.4 * GIB) },
		{ name: "azs06/other/fix-2", bytes: 900 * MIB, nodeModulesBytes: 700 * MIB },
	],
};

const AFTER_REPORT: CloudStorageReport = {
	...REPORT,
	disk: { totalBytes: 8 * GIB, usedBytes: Math.round(1.3 * GIB), freeBytes: Math.round(6.7 * GIB) },
	cloudBytes: Math.round(1.3 * GIB),
	nodeModulesBytes: 0,
	nodeModulesCount: 0,
	cachesBytes: 0,
	caches: { npmBytes: 0, uvBytes: 0, goBytes: 0 },
	sessions: [
		{ name: "azs06/pi-term/main-1", bytes: 800 * MIB, nodeModulesBytes: 0 },
		{ name: "azs06/other/fix-2", bytes: 200 * MIB, nodeModulesBytes: 0 },
	],
};

type Storage = Extract<CloudStorageAnswer, { configured: true }>;

const storage = (more: Partial<Storage> = {}): Storage => ({
	configured: true,
	keepsWorkspace: true,
	awake: true,
	restoring: false,
	restoreIncomplete: false,
	busy: false,
	lastSave: { savedAt: Date.UTC(2026, 11, 22, 10, 0), size: Math.round(2.7 * GIB) },
	lastFailure: null,
	report: REPORT,
	stale: false,
	...more,
});

let host: HTMLDivElement;
let root: Root;
let bodies: (string | undefined)[];
let calls: { path: string; method: string }[];
let storageAnswer: CloudStorageAnswer;
let wakeAnswer: CloudStorageAnswer;
let cleanAnswer: CloudCleanAnswer;
let cleanError: string | undefined;

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
async function until(shown: () => unknown) {
	for (let i = 0; i < 200 && !shown(); i++) await act(async () => await new Promise((resolve) => setTimeout(resolve, 5)));
	expect(shown()).toBeTruthy();
}
const button = (name: string) => [...host.querySelectorAll("button")].find((each) => each.textContent?.trim() === name);

async function draw(first: CloudStorageAnswer) {
	storageAnswer = first;
	act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(CloudStorageSection, { open: true }))));
	await until(() => host.querySelector("#setting-cloud-storage") || (first.configured === false && calls.length > 0));
}

beforeEach(() => {
	calls = [];
	bodies = [];
	cleanError = undefined;
	wakeAnswer = storage({ awake: true, stale: false });
	cleanAnswer = {
		storage: storage({ report: AFTER_REPORT, lastSave: { savedAt: Date.UTC(2026, 11, 27, 13, 0), size: 600 * MIB }, lastFailure: null }),
		cleaned: { freedBytes: Math.round(5.1 * GIB), removedNodeModules: 5, skippedTrackedNodeModules: 1, clearedCaches: ["npm", "uv", "go"], saved: true, saveSize: 600 * MIB },
	};
	queryClient.clear();
	app.setState((s) => ({ ui: { ...s.ui, toast: undefined }, session: { ...s.session, connected: true } }));
	vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
	vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
		const method = init.method ?? "GET";
		calls.push({ path, method });
		bodies.push(init.body as string | undefined);
		if (path === "/sandbox/storage/wake" && method === "POST") {
			return new Response(JSON.stringify(wakeAnswer), { status: 200, headers: { "content-type": "application/json" } });
		}
		if (path === "/sandbox/storage/clean" && method === "POST") {
			if (cleanError) return new Response(JSON.stringify({ error: cleanError }), { status: 409, headers: { "content-type": "application/json" } });
			return new Response(JSON.stringify(cleanAnswer), { status: 200, headers: { "content-type": "application/json" } });
		}
		return new Response(JSON.stringify(storageAnswer), { status: 200, headers: { "content-type": "application/json" } });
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

describe("Settings → Sandbox → Storage", () => {
	it("formats byte sizes cleanly", () => {
		expect(formatStorageBytes(0)).toBe("0 B");
		expect(formatStorageBytes(512 * 1024)).toBe("512 KB");
		expect(formatStorageBytes(700 * MIB)).toBe("700 MB");
		expect(formatStorageBytes(Math.round(2.7 * GIB))).toBe("2.7 GB");
	});

	it("hides when there is no cloud machine", async () => {
		await draw({ configured: false });
		await settle();
		expect(host.querySelector("#setting-cloud-storage")).toBeNull();
	});

	it("when asleep, shows last save, last failure, last known breakdown, and an info notice without a duplicate wake button", async () => {
		await draw(
			storage({
				awake: false,
				stale: true,
				lastFailure: { at: Date.UTC(2026, 11, 27, 11, 0), error: "tar exited with 2 (0 MB free on disk): No space left on device" },
			}),
		);
		// Only GET /sandbox/storage ran — never wakes on its own.
		expect(calls).toEqual([{ path: "/sandbox/storage", method: "GET" }]);
		const text = host.textContent!;
		expect(text).toContain("Saved copy: 2.7 GB packed");
		expect(text).toContain("No space left on device");
		expect(text).toContain("Figures from");
		expect(text).toContain("The cloud machine is asleep. Wake it above to refresh live figures or clean up disk space.");
		expect(text).toContain("4.4 GB");
		expect(button("Free up space")).toBeUndefined();
		expect(button("Wake machine")).toBeUndefined();
	});

	it("when awake, shows breakdown and confirms what goes and what stays before freeing space", async () => {
		await draw(storage());
		const text = host.textContent!;
		expect(text).toContain("6.4 GB of 8.0 GB used · 1.6 GB free");
		expect(text).toContain("5 folders · 1 git-tracked kept · 2 without package.json kept");
		expect(text).toContain("azs06/pi-term/main-1");

		act(() => button("Free up space")!.click());
		const ask = confirming.getState().ask!;
		expect(ask.title).toBe("Free up space on the cloud machine?");
		expect(ask.body).toContain("installed packages");
		expect(ask.body).toContain("download caches");
		expect(ask.body).toContain("without a package.json");
		expect(ask.body).toContain("Reinstall packages");

		await act(async () => void (await confirmNow()));
		expect(calls.at(-1)).toEqual({ path: "/sandbox/storage/clean", method: "POST" });
		await until(() => host.textContent!.includes("600 MB packed"));
		expect(app.getState().ui.toast?.text).toContain("Freed 5.1 GB");
	});

	it("says which sessions are finished, and why one's folder stays", async () => {
		await draw(storage({ idleSessions: ["azs06/pi-term/main-1"], finishedSessions: [{ name: "azs06/pi-term/main-1" }] }));
		expect(host.textContent).toContain("azs06/pi-term/main-1 · finished");
		expect(host.textContent).not.toContain("main-1 · idle");
		act(() => root.unmount());
		root = createRoot(host);
		await draw(storage({ finishedSessions: [{ name: "azs06/pi-term/main-1", kept: "commits" }] }));
		await until(() => host.textContent!.includes("azs06/pi-term/main-1 · finished, kept: unpushed commits"));
	});

	it("offers to clean idle sessions only when some have packages, and asks for just those", async () => {
		await draw(storage());
		expect(button("Clean idle sessions")).toBeUndefined();
		queryClient.clear();
		act(() => root.unmount());
		root = createRoot(host);
		await draw(storage({ idleSessions: ["azs06/pi-term/main-1"] }));
		expect(host.textContent).toContain("azs06/pi-term/main-1 · idle");
		act(() => button("Clean idle sessions")!.click());
		const ask = confirming.getState().ask!;
		expect(ask.title).toBe("Clean up 1 idle coding session?");
		expect(ask.body).toContain("two weeks");
		await act(async () => void (await confirmNow()));
		expect(calls.at(-1)).toMatchObject({ path: "/sandbox/storage/clean", method: "POST" });
		expect(JSON.parse(bodies.at(-1)!)).toEqual({ scope: "idle" });
	});

	it("says which account memory was refused by and what it uses, or that it is paused, until it is over or put off", () => {
		const show = (ui: object) => act(() => app.setState((s) => ({ ui: { ...s.ui, ...ui } })));
		const banner = () => host.querySelector<HTMLElement>("#memory-alert")!;
		show({ memoryAlert: undefined, memoryAlertLater: undefined });
		act(() => root.render(createElement(MemoryAlertBanner)));
		expect(banner().hidden).toBe(true);
		show({ memoryAlert: { provider: "deepseek", reason: "credit", using: "mistral" } });
		expect(banner().textContent).toBe("DeepSeek is out of credit. Memory uses Mistral for now.");
		act(() => banner().querySelector<HTMLButtonElement>(".cloud-alert-later")!.click());
		expect(banner().hidden).toBe(true);
		show({ memoryAlert: { provider: "deepseek", reason: "credit" } });
		expect(banner().textContent).toBe("DeepSeek is out of credit. Memory is paused.");
		show({ memoryAlert: undefined });
		expect(banner().hidden).toBe(true);
	});

	it("keeps the warning until it is over, or for a day after Not now, by kind", async () => {
		const show = (ui: object) => act(() => app.setState((s) => ({ ui: { ...s.ui, ...ui } })));
		const banner = () => host.querySelector<HTMLElement>("#cloud-alert")!;
		show({ tab: "agent", cloudAlert: undefined, cloudAlertLater: undefined });
		act(() => root.render(createElement(CloudAlertBanner)));
		expect(banner().hidden).toBe(true);
		show({ cloudAlert: { kind: "save-failed", at: 1, lastSavedAt: Date.UTC(2026, 11, 22, 12) } });
		expect(banner().hidden).toBe(false);
		expect(banner().textContent).toContain("couldn't be saved. Last saved 22 Dec.");
		show({ tab: "settings" });
		expect(banner().hidden).toBe(true);
		show({ tab: "agent" });
		act(() => banner().querySelector<HTMLButtonElement>(".cloud-alert-later")!.click());
		expect(banner().hidden).toBe(true);
		show({ cloudAlert: { kind: "disk-low", at: 2, usedBytes: 9, totalBytes: 10 } });
		expect(banner().textContent).toContain("90% full");
		// Putting this one off as well doesn't bring the first back.
		act(() => banner().querySelector<HTMLButtonElement>(".cloud-alert-later")!.click());
		expect(banner().hidden).toBe(true);
		show({ cloudAlert: { kind: "save-failed", at: 3 } });
		expect(banner().hidden).toBe(true);
		show({ cloudAlert: undefined });
		expect(banner().hidden).toBe(true);

		const alert = { kind: "save-failed", at: 1 } as const;
		expect(alertDue(alert, { "save-failed": 100 }, 99)).toBe(false);
		expect(alertDue(alert, { "save-failed": 100 }, 100)).toBe(true);
	});

	it("reports save failure clearly instead of saying clean succeeded", async () => {
		cleanAnswer = {
			storage: storage({
				report: AFTER_REPORT,
				lastFailure: { at: Date.UTC(2026, 11, 27, 13, 0), error: "tar exited with 2 (0 MB free on disk): No space left on device" },
			}),
			cleaned: {
				freedBytes: 500 * MIB,
				removedNodeModules: 2,
				skippedTrackedNodeModules: 0,
				clearedCaches: ["npm"],
				saved: false,
				saveError: "tar exited with 2 (0 MB free on disk): No space left on device",
			},
		};
		await draw(storage());
		act(() => button("Free up space")!.click());
		await act(async () => void (await confirmNow()));
		await until(() => host.querySelector('[role="alert"]'));
		expect(host.querySelector('[role="alert"]')!.textContent).toContain("saving ~/cloud failed");
		expect(host.querySelector('[role="alert"]')!.textContent).toContain("No space left on device");
		expect(app.getState().ui.toast).toBeUndefined();
	});

	it("disables Free up space when busy or when restore was incomplete", async () => {
		await draw(storage({ busy: true }));
		expect(button("Free up space")!.disabled).toBe(true);
		expect(host.textContent).toContain("Another chat or coding session is using the cloud machine");

		queryClient.clear();
		act(() => root.unmount());
		root = createRoot(host);
		await draw(storage({ restoreIncomplete: true }));
		expect(button("Free up space")!.disabled).toBe(true);
		expect(host.textContent).toContain("cleaning and saving are paused");
	});
});
