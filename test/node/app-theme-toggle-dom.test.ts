// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app, patch } from "../../public/app/store/app.ts";
import { Devices } from "../../public/app/ui/sidebar/Devices.tsx";
import { isThemeShortcut, ThemeToggle, themeShortcutLabel } from "../../public/app/ui/sidebar/ThemeToggle.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let systemDark = true;

function installMatchMedia(): void {
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		writable: true,
		value: (query: string) => ({
			get matches() {
				return query === "(prefers-color-scheme: dark)" ? systemDark : false;
			},
			media: query,
			onchange: null,
			addEventListener: () => {},
			removeEventListener: () => {},
			addListener: () => {},
			removeListener: () => {},
			dispatchEvent: () => false,
		}),
	});
}

function pressThemeShortcut(init: KeyboardEventInit = { metaKey: true, shiftKey: true }): KeyboardEvent {
	const event = new KeyboardEvent("keydown", { key: "L", bubbles: true, cancelable: true, ...init });
	window.dispatchEvent(event);
	return event;
}

describe("ThemeToggle shortcut and Devices Cloud pill", () => {
	beforeEach(() => {
		systemDark = true;
		installMatchMedia();
		patch("prefs", { theme: "system" });
		patch("session", { connected: true });
		patch("conv", { runners: [] });
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		host.remove();
		document.body.innerHTML = "";
		vi.restoreAllMocks();
	});

	it("formats platform shortcut labels and validates keydown events", () => {
		expect(themeShortcutLabel({ platform: "MacIntel", userAgent: "" })).toBe("⌘⇧L");
		expect(themeShortcutLabel({ platform: "Win32", userAgent: "" })).toBe("Ctrl+Shift+L");
		expect(themeShortcutLabel({ platform: "Linux x86_64", userAgent: "" })).toBe("Ctrl+Shift+L");

		const base = { key: "l", metaKey: false, ctrlKey: false, altKey: false, shiftKey: true, defaultPrevented: false, isComposing: false, repeat: false };
		expect(isThemeShortcut({ ...base, metaKey: true })).toBe(true);
		expect(isThemeShortcut({ ...base, ctrlKey: true, key: "L" })).toBe(true);
		expect(isThemeShortcut({ ...base, metaKey: true, shiftKey: false })).toBe(false);
		expect(isThemeShortcut({ ...base, metaKey: true, ctrlKey: true })).toBe(false);
		expect(isThemeShortcut({ ...base, metaKey: true, altKey: true })).toBe(false);
		expect(isThemeShortcut({ ...base, metaKey: true, repeat: true })).toBe(false);
		expect(isThemeShortcut({ ...base, metaKey: true, isComposing: true })).toBe(false);
		expect(isThemeShortcut({ ...base, metaKey: true, defaultPrevented: true })).toBe(false);
	});

	it("toggles dark and light mode via click and Cmd/Ctrl+Shift+L, and cleans up on unmount", () => {
		act(() => {
			root.render(createElement(ThemeToggle));
		});

		const button = host.querySelector<HTMLButtonElement>("#theme-toggle");
		expect(button).not.toBeNull();
		// System is dark, so button offers switching to light mode.
		expect(button!.getAttribute("data-tip")).toBe("Light mode");

		// Clicking toggles from effective dark ("system") to explicit "light".
		act(() => {
			button!.click();
		});
		expect(app.getState().prefs.theme).toBe("light");
		expect(button!.getAttribute("data-tip")).toBe("Dark mode");

		let event!: KeyboardEvent;
		act(() => {
			event = pressThemeShortcut({ metaKey: true, shiftKey: true });
		});
		expect(event.defaultPrevented).toBe(true);
		expect(app.getState().prefs.theme).toBe("dark");
		expect(button!.getAttribute("data-tip")).toBe("Light mode");

		act(() => {
			event = pressThemeShortcut({ ctrlKey: true, shiftKey: true });
		});
		expect(event.defaultPrevented).toBe(true);
		expect(app.getState().prefs.theme).toBe("light");

		act(() => {
			root.unmount();
		});
		const afterUnmount = pressThemeShortcut({ metaKey: true, shiftKey: true });
		expect(afterUnmount.defaultPrevented).toBe(false);
		expect(app.getState().prefs.theme).toBe("light");
	});

	it("renders the standalone standby cloud pill as Cloud without redundant 'only'", () => {
		act(() => {
			root.render(createElement(Devices));
		});
		const pill = host.querySelector<HTMLButtonElement>("#devices");
		expect(pill).not.toBeNull();
		expect(pill!.textContent).toBe("Cloud");
		expect(pill!.textContent).not.toContain("only");
		expect(pill!.getAttribute("data-tip")).toBe("Cloud");
		expect(pill!.getAttribute("data-tip-sub")).toBe("stopped");
	});

	it("renders multiple machines with a single status dot and a clear machines label", () => {
		patch("conv", {
			runners: [
				{ runnerId: "mac", hostname: "MacBook-Pro", online: true, models: [] },
				{ runnerId: "cloud", hostname: "cloud-1", online: true, models: [] },
			],
		});
		act(() => {
			root.render(createElement(Devices));
		});
		const pill = host.querySelector<HTMLButtonElement>("#devices");
		expect(pill!.querySelectorAll(".device-dot")).toHaveLength(1);
		expect(pill!.textContent).toBe("2 machines");

		act(() => {
			patch("conv", {
				runners: [
					{ runnerId: "mac", hostname: "MacBook-Pro", online: true, models: [] },
					{ runnerId: "cloud", hostname: "cloud-1", online: false, models: [] },
				],
			});
		});
		expect(pill!.querySelectorAll(".device-dot")).toHaveLength(1);
		expect(pill!.textContent).toBe("1/2 machines");
	});
});
