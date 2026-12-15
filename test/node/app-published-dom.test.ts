// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qk, queryClient } from "../../public/app/store/queries.ts";
import { AUTO_HIDE_MS, type Published } from "../../public/app/ui/changes/published.ts";
import { PublishedList } from "../../public/app/ui/changes/PublishedChip.tsx";
import { confirming, confirmNow, dismissConfirm } from "../../public/app/ui/common/confirm.ts";
import { closeMenu, MenuHost, openMenu, pointRect } from "../../public/app/ui/common/Menu.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const CONV_ID = 42;
const NOW = Date.now();

function installPopoverPolyfill(popover: HTMLElement): void {
	let open = false;
	const origMatches = popover.matches.bind(popover);
	popover.matches = ((selector: string) => (selector === ":popover-open" ? open : origMatches(selector))) as typeof popover.matches;
	(popover as HTMLElement & { showPopover(): void }).showPopover = () => {
		open = true;
	};
	(popover as HTMLElement & { hidePopover(): void }).hidePopover = () => {
		if (!open) return;
		open = false;
		const event = new Event("toggle") as Event & { newState: string };
		event.newState = "closed";
		popover.dispatchEvent(event);
	};
}

function openPublished(data: Published, mode: "strip" | "all" = "strip", focus: "first" | "none" = "first"): void {
	queryClient.setQueryData(qk.published(CONV_ID), data);
	act(() => {
		openMenu(createElement(PublishedList, { conversationId: CONV_ID, mode }), pointRect(100, 400), { focus });
	});
}

function buttonByLabel(text: string): HTMLButtonElement | undefined {
	return [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => (button.getAttribute("aria-label") ?? button.textContent?.trim()) === text);
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

beforeEach(() => {
	queryClient.clear();
	dismissConfirm();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	act(() => {
		root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(MenuHost)));
	});
	const popover = host.querySelector<HTMLElement>(".message-menu");
	if (!popover) throw new Error("expected .message-menu");
	installPopoverPolyfill(popover);
});

afterEach(() => {
	vi.restoreAllMocks();
	act(() => {
		closeMenu();
		root.unmount();
	});
	host.remove();
});

describe("PublishedList compact rows", () => {
	it("renders a single compact row and drills into a vertical action menu on More", () => {
		openPublished({
			items: [{ kind: "app", name: "jobber-data", version: 12, url: "https://apps.example/jobber-data/", publicUrl: null, updatedAt: NOW, publishedAt: NOW }],
		});

		const row = host.querySelector(".published-artifact")!;
		expect(document.activeElement).toBe(buttonByLabel("Open jobber-data"));
		expect(row.textContent).toBe("jobber-data");
		expect(row.querySelector('[aria-label="Private"]')).not.toBeNull();
		expect(buttonByLabel("Open jobber-data")?.getAttribute("title")).toBeNull();
		expect(row.querySelectorAll("button svg")).toHaveLength(2);
		expect(buttonByLabel("Open jobber-data")).toBeDefined();
		expect(host.querySelectorAll(".published-all-foot")).toHaveLength(1);
		expect(host.querySelector(".published-drill-list")).toBeNull();

		const more = host.querySelector<HTMLButtonElement>(".published-more")!;
		act(() => {
			more.click();
		});

		expect(host.querySelector(".published-drill-head .published-name")?.textContent).toBe("jobber-data");
		expect(document.activeElement).toBe(buttonByLabel("Back"));
		const detail = host.querySelector<HTMLElement>(".published-drill-list");
		expect(detail?.querySelectorAll("button")).toHaveLength(3);
		const pubBtn = buttonByLabel("Public link")!;
		expect(pubBtn.getAttribute("role")).toBe("menuitemcheckbox");
		expect(pubBtn.getAttribute("aria-checked")).toBe("false");
		expect(buttonByLabel("Hide from chat")).toBeDefined();
		const delBtn = buttonByLabel("Delete…")!;
		expect(delBtn.classList.contains("danger")).toBe(false);
		expect(delBtn.classList.contains("published-delete")).toBe(true);

		// Back returns to the list and restores focus to More.
		act(() => {
			buttonByLabel("Back")!.click();
		});
		expect(host.querySelector(".published-artifact")).not.toBeNull();
		expect(document.activeElement).toBe(host.querySelector(".published-more"));
	});

	it("stays busy until refetch completes, preserves focus across visibility toggle, and tracks concurrent toggles independently", async () => {
		const shareA = deferred<Response>();
		const shareB = deferred<Response>();
		const refetch1 = deferred<Response>();
		let aPublic = false;
		let bPublic = false;
		let shareACalls = 0;

		vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/apps/alpha/public") && init?.method === "POST") {
				shareACalls++;
				return shareA.promise;
			}
			if (url.includes("/apps/beta/public") && init?.method === "POST") return shareB.promise;
			if (url.includes(`/published?conversation=${CONV_ID}`)) {
				return refetch1.promise.then(
					() =>
						new Response(
							JSON.stringify({
								items: [
									{ kind: "app", name: "alpha", version: 2, url: "https://apps.example/alpha/", publicUrl: aPublic ? "https://apps.example/p/alpha/" : null, updatedAt: NOW, publishedAt: NOW },
									{ kind: "app", name: "beta", version: 1, url: "https://apps.example/beta/", publicUrl: bPublic ? "https://apps.example/p/beta/" : null, updatedAt: NOW, publishedAt: NOW },
								],
							}),
							{ status: 200, headers: { "content-type": "application/json" } },
						),
				);
			}
			return Promise.resolve(new Response("{}", { status: 200 }));
		});

		openPublished({
			items: [
				{ kind: "app", name: "alpha", version: 2, url: "https://apps.example/alpha/", publicUrl: null, updatedAt: NOW, publishedAt: NOW },
				{ kind: "app", name: "beta", version: 1, url: "https://apps.example/beta/", publicUrl: null, updatedAt: NOW, publishedAt: NOW },
			],
		});

		const moreButtons = host.querySelectorAll<HTMLButtonElement>(".published-more");
		act(() => {
			moreButtons[0]!.click();
		});
		const toggleA = buttonByLabel("Public link")!;
		act(() => {
			toggleA.focus();
			toggleA.click();
		});

		// Busy while POST is in flight; focus remains on the button and duplicate clicks are ignored.
		expect(toggleA.getAttribute("aria-busy")).toBe("true");
		expect(toggleA.getAttribute("aria-disabled")).toBe("true");
		expect(document.activeElement).toBe(toggleA);

		act(() => {
			toggleA.click();
		});
		expect(shareACalls).toBe(1);

		// POST resolves, but the published query refetch is still pending: stay busy until state updates.
		aPublic = true;
		await act(async () => {
			shareA.resolve(new Response("{}", { status: 200 }));
			await Promise.resolve();
		});
		expect(toggleA.getAttribute("aria-busy")).toBe("true");
		expect(toggleA.getAttribute("aria-checked")).toBe("false");

		// Navigate back and open beta's detail menu while alpha is still awaiting refetch.
		act(() => {
			buttonByLabel("Back")!.click();
		});
		act(() => {
			host.querySelectorAll<HTMLButtonElement>(".published-more")[1]!.click();
		});
		const toggleB = buttonByLabel("Public link")!;
		expect(toggleB.getAttribute("aria-checked")).toBe("false");
		act(() => {
			toggleB.click();
		});
		expect(toggleB.getAttribute("aria-busy")).toBe("true");

		// Refetch finishes: alpha flips to checked while beta stays busy.
		await act(async () => {
			refetch1.resolve(new Response("{}", { status: 200 }));
			await new Promise((r) => setTimeout(r, 10));
		});
		expect(buttonByLabel("Public link")?.getAttribute("aria-busy")).toBe("true");
		act(() => {
			buttonByLabel("Back")!.click();
		});
		act(() => {
			host.querySelectorAll<HTMLButtonElement>(".published-more")[0]!.click();
		});
		expect(buttonByLabel("Public link")?.getAttribute("aria-busy")).toBeNull();
		expect(buttonByLabel("Public link")?.getAttribute("aria-checked")).toBe("true");

		// Finish beta cleanly.
		bPublic = true;
		await act(async () => {
			shareB.resolve(new Response("{}", { status: 200 }));
			await new Promise((r) => setTimeout(r, 10));
		});
	});

	it("preserves keyboard focus across Hide, Bring back, 2-to-1 collapse, and external removal", async () => {
		let serverData: Published = {
			items: [{ kind: "app", name: "jobber-data", version: 12, url: "https://apps.example/jobber-data/", publicUrl: null, updatedAt: NOW, publishedAt: NOW }],
		};
		vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.endsWith("/published") && init?.method === "PATCH") {
				const body = JSON.parse(String(init.body)) as { key: string; dismissed: boolean };
				serverData = {
					...serverData,
					items: serverData.items.map((it) => {
						const k = it.kind === "file" ? it.id : it.name;
						if (k !== body.key) return it;
						const { dismissedAt: _, ...rest } = it;
						return (body.dismissed ? { ...rest, dismissedAt: NOW } : rest) as typeof it;
					}),
				};
				return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
			}
			if (url.includes(`/published?conversation=${CONV_ID}`)) {
				return Promise.resolve(new Response(JSON.stringify(serverData), { status: 200, headers: { "content-type": "application/json" } }));
			}
			return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
		});

		// mode="all": Hide from chat swaps to Bring back, Bring back swaps back — focus stays inside the detail menu.
		openPublished(serverData, "all");
		act(() => {
			host.querySelector<HTMLButtonElement>(".published-more")!.click();
		});
		const hideBtn = buttonByLabel("Hide from chat")!;
		await act(async () => {
			hideBtn.focus();
			hideBtn.click();
			await new Promise((r) => setTimeout(r, 10));
		});
		expect(document.activeElement).toBe(buttonByLabel("Bring back"));
		act(() => {
			buttonByLabel("Back")!.click();
		});
		expect(host.querySelector('[aria-label="Hidden from chat"]')).not.toBeNull();

		act(() => {
			host.querySelector<HTMLButtonElement>(".published-more")!.click();
		});
		const bringBackBtn = buttonByLabel("Bring back")!;
		await act(async () => {
			bringBackBtn.click();
			await new Promise((r) => setTimeout(r, 10));
		});
		expect(document.activeElement).toBe(buttonByLabel("Hide from chat"));

		// mode="strip": hiding one of two items returns to the list and focuses Open on the remaining item.
		serverData = {
			items: [
				{ kind: "app", name: "first", version: 1, url: "https://apps.example/first/", publicUrl: null, updatedAt: NOW, publishedAt: NOW },
				{ kind: "app", name: "second", version: 1, url: "https://apps.example/second/", publicUrl: null, updatedAt: NOW, publishedAt: NOW },
			],
		};
		openPublished(serverData, "strip");
		act(() => {
			host.querySelectorAll<HTMLButtonElement>(".published-more")[0]!.click();
		});
		await act(async () => {
			const h = buttonByLabel("Hide from chat")!;
			h.focus();
			h.click();
			await new Promise((r) => setTimeout(r, 10));
		});
		expect(host.querySelector(".published-artifact .published-name")?.textContent).toBe("second");
		expect(document.activeElement).toBe(buttonByLabel("Open second"));

		// External removal while expanded item has focus: focus stays inside the menu (never body).
		act(() => {
			host.querySelector<HTMLButtonElement>(".published-more")!.click();
		});
		act(() => {
			buttonByLabel("Delete…")!.focus();
		});
		await act(async () => {
			queryClient.setQueryData<Published>(qk.published(CONV_ID), { items: [] });
			await new Promise((r) => setTimeout(r, 10));
		});
		expect(document.activeElement).toBe(buttonByLabel("All artifacts"));
	});

	it("shows behind-version explanation and opens the public URL for public apps", () => {
		const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
		const item = {
			kind: "app" as const,
			name: "jobber-data",
			version: 12,
			url: "https://apps.example/jobber-data/",
			publicUrl: "https://apps.example/p/jobber-data/",
			publicVersion: 3,
			updatedAt: NOW,
			publishedAt: NOW,
		};

		// Multi-item list
		openPublished({
			items: [
				item,
				{ kind: "file", id: "f1", name: "notes.txt", url: "https://files.example/f1", publicUrl: null, contentType: "text/plain", size: 10, updatedAt: NOW, publishedAt: NOW },
			],
		});
		const rowMain = host.querySelector<HTMLButtonElement>('[data-row-key="app:jobber-data"]')!;
		expect(rowMain.getAttribute("title")).toContain("shows v3");
		expect(rowMain.getAttribute("aria-label")).toContain("v3");
		expect(host.querySelectorAll(".published-all-foot")).toHaveLength(1);
		expect(host.querySelectorAll(".published-artifact")).toHaveLength(2);
		expect(host.querySelector<HTMLButtonElement>('[aria-label="Copy public link to jobber-data"]')).not.toBeNull();

		act(() => {
			rowMain.click();
		});
		expect(openSpy).toHaveBeenCalledWith("https://apps.example/p/jobber-data/", "_blank", "noopener,noreferrer");

		// Single artifact row
		openPublished({ items: [item] });
		expect(host.querySelector('[aria-label="Public"]')).not.toBeNull();
		expect(host.querySelector('[aria-label="Public"]')?.getAttribute("title")).toContain("shows v3");
	});

	it("handles old items in mode='all', ready/failed/pending previews, Delete confirm, and horizontal arrows", async () => {
		const oldTime = NOW - AUTO_HIDE_MS - 60_000;
		openPublished(
			{
				items: [{ kind: "app", name: "legacy", version: 1, url: "https://apps.example/legacy/", publicUrl: null, updatedAt: oldTime, publishedAt: oldTime }],
			},
			"all",
		);
		// Horizontal arrow navigation in list row
		const openBtn = buttonByLabel("Open legacy")!;
		const copyBtn = buttonByLabel("Copy link to legacy")!;
		act(() => {
			openBtn.focus();
			openBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
		});
		expect(document.activeElement).toBe(copyBtn);

		// Drill into detail menu for Delete
		act(() => {
			host.querySelector<HTMLButtonElement>(".published-more")!.click();
		});
		expect(buttonByLabel("Hide from chat")).toBeUndefined();
		expect(buttonByLabel("Bring back")).toBeUndefined();
		expect(buttonByLabel("Delete…")).toBeDefined();

		// Delete opens confirmation dialog, reports failure cleanly, and sends DELETE on confirm.
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(new Response("boom", { status: 500 }))
			.mockResolvedValueOnce(new Response(null, { status: 204 }));
		act(() => {
			buttonByLabel("Delete…")!.click();
		});
		expect(confirming.getState().ask?.title).toBe("Delete legacy?");
		await act(async () => {
			expect(await confirmNow()).toBe(false);
		});
		expect(confirming.getState().failed).toContain("500");
		await act(async () => {
			expect(await confirmNow()).toBe(true);
		});
		expect(fetchSpy).toHaveBeenCalledWith("/apps/legacy", expect.objectContaining({ method: "DELETE" }));

		// Ready and failed previews
		openPublished({
			items: [],
			preview: { url: "https://ok.pages.dev", name: "Workers Builds: site", state: "ready", buildUrl: "https://dash.cloudflare.com/b" },
		});
		expect(host.querySelector(".published-dot-public")).not.toBeNull();
		expect(buttonByLabel("Open build for site")).toBeDefined();

		openPublished({
			items: [],
			preview: { url: "https://fail.pages.dev", name: "Workers Builds: site", state: "failed" },
		});
		expect(host.querySelector(".published-dot-failed")).not.toBeNull();
		expect(buttonByLabel("Open build for site")).toBeUndefined();

		openPublished({ items: [], pending: true });
		expect(host.querySelector(".published-dot-building")).not.toBeNull();
		expect(buttonByLabel("All artifacts")).toBeDefined();
	});

	it("does not steal focus from an outside composer when the published query updates", async () => {
		const composer = document.createElement("textarea");
		document.body.append(composer);
		try {
			openPublished({
				preview: { url: "https://pr-42.pages.dev", name: "Workers Builds: site", state: "building", buildUrl: "https://dash.cloudflare.com/b" },
				items: [{ kind: "app", name: "jobber-data", version: 12, url: "https://apps.example/jobber-data/", publicUrl: null, updatedAt: NOW, publishedAt: NOW }],
			});

			// Open preview detail menu to verify item-specific Open build aria-label, then go back.
			act(() => {
				host.querySelector<HTMLButtonElement>('[data-more-key="preview"]')!.click();
			});
			expect(host.querySelector<HTMLButtonElement>('[aria-label="Open build for site"]')).not.toBeNull();
			act(() => {
				buttonByLabel("Back")!.click();
			});

			// User focuses inside the menu, then moves focus out to the composer textarea.
			const rowBtn = host.querySelector<HTMLButtonElement>('[data-row-key="preview"]')!;
			act(() => {
				rowBtn.focus();
				composer.focus();
			});
			expect(document.activeElement).toBe(composer);

			// Background poll updates the preview from building to ready: focus must remain in the composer.
			await act(async () => {
				queryClient.setQueryData<Published>(qk.published(CONV_ID), {
					preview: { url: "https://pr-42.pages.dev", name: "Workers Builds: site", state: "ready", buildUrl: "https://dash.cloudflare.com/b" },
					items: [{ kind: "app", name: "jobber-data", version: 12, url: "https://apps.example/jobber-data/", publicUrl: null, updatedAt: NOW, publishedAt: NOW }],
				});
				await new Promise((r) => setTimeout(r, 10));
			});
			expect(document.activeElement).toBe(composer);
		} finally {
			composer.remove();
		}
	});

	it("only sets a full-name tooltip when an artifact name is truncated", () => {
		const scrollWidthSpy = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get");
		const clientWidthSpy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get");
		scrollWidthSpy.mockImplementation(function (this: HTMLElement) {
			return this.dataset.fullName === "very-long-truncated-name" ? 260 : 80;
		});
		clientWidthSpy.mockReturnValue(120);

		openPublished({
			items: [
				{ kind: "app", name: "jobber-data", version: 1, url: "https://apps.example/jobber-data/", publicUrl: null, updatedAt: NOW, publishedAt: NOW },
				{ kind: "app", name: "very-long-truncated-name", version: 1, url: "https://apps.example/long/", publicUrl: null, updatedAt: NOW, publishedAt: NOW },
			],
		});

		const buttons = [...host.querySelectorAll<HTMLElement>(".published-artifact-main")];
		expect(buttons[0]?.getAttribute("title")).toBeNull();
		expect(buttons[1]?.getAttribute("title")).toBe("very-long-truncated-name");
	});
});
