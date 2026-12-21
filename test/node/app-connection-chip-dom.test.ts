// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { app, patch } from "../../public/app/store/app.ts";
import { ConnectionChip } from "../../public/app/ui/sidebar/Bar.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const initialSession = { ...app.getState().session };

beforeEach(() => {
	vi.useFakeTimers();
	app.setState({ session: { ...initialSession } });
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	app.setState({ session: { ...initialSession } });
	vi.useRealTimers();
});

it("shows spinner while connecting, turns into a green connected ring briefly, then hides", () => {
	act(() => root.render(createElement(ConnectionChip)));

	const chip = host.querySelector<HTMLElement>("#connection");
	const label = host.querySelector<HTMLElement>("#connection-label");
	expect(chip).not.toBeNull();
	expect(chip?.hidden).toBe(false);
	expect(chip?.getAttribute("role")).toBe("status");
	expect(chip?.dataset.state).toBe("connecting");
	expect(chip?.title).toBe("Connecting");
	expect(chip?.querySelector(".connection-ring")).not.toBeNull();
	expect(chip?.querySelector(".connection-ring-check")).not.toBeNull();
	expect(chip?.querySelector(".connection-unsent")).toBeNull();
	expect(label?.textContent).toBe("Connecting");

	act(() => patch("session", { unsent: 3 }));
	expect(chip?.dataset.state).toBe("connecting");
	expect(chip?.title).toBe("Connecting · 3 unsent");
	expect(label?.textContent).toBe("Connecting · 3 unsent");
	expect(chip?.querySelector(".connection-unsent")?.textContent).toBe("3");

	act(() => patch("session", { removed: true }));
	expect(chip?.dataset.state).toBe("removed");
	expect(chip?.title).toContain("Removed from your devices");
	expect(label?.textContent).toBe("Removed");
	expect(chip?.querySelector(".connection-unsent")).toBeNull();

	// Connecting succeeds: briefly enters "connected" (green check-in-ring), then disappears.
	act(() => patch("session", { connected: true, removed: false, unsent: 0 }));
	expect(chip?.hidden).toBe(false);
	expect(chip?.dataset.state).toBe("connected");
	expect(label?.textContent).toBe("Connected");

	act(() => {
		vi.advanceTimersByTime(1100);
	});
	expect(chip?.hidden).toBe(true);
	expect(chip?.dataset.state).toBeUndefined();
});

it("stays hidden on initial mount when already connected and cancels the connected hold if disconnected again", () => {
	app.setState({ session: { ...initialSession, connected: true } });
	act(() => root.render(createElement(ConnectionChip)));

	const chip = host.querySelector<HTMLElement>("#connection");
	expect(chip?.hidden).toBe(true);

	// Disconnect -> reconnect -> disconnect mid-hold: goes straight back to connecting and stays visible.
	act(() => patch("session", { connected: false }));
	expect(chip?.hidden).toBe(false);
	expect(chip?.dataset.state).toBe("connecting");

	act(() => patch("session", { connected: true }));
	expect(chip?.dataset.state).toBe("connected");

	act(() => {
		vi.advanceTimersByTime(500);
	});
	act(() => patch("session", { connected: false }));
	expect(chip?.hidden).toBe(false);
	expect(chip?.dataset.state).toBe("connecting");

	act(() => {
		vi.advanceTimersByTime(1100);
	});
	expect(chip?.hidden).toBe(false);
	expect(chip?.dataset.state).toBe("connecting");
});
