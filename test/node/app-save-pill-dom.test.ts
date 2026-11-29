// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SavePill } from "../../public/app/ui/common/SavePill.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function pressSave(init: KeyboardEventInit = { metaKey: true }): KeyboardEvent {
	const event = new KeyboardEvent("keydown", { key: "s", bubbles: true, cancelable: true, ...init });
	window.dispatchEvent(event);
	return event;
}

describe("SavePill keyboard shortcut in the DOM", () => {
	beforeEach(() => {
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

	it("submits the visible dirty form once on Cmd/Ctrl+S, suppresses while busy, and cleans up on unmount", () => {
		const onSubmit = vi.fn((event: Event) => event.preventDefault());
		act(() => {
			root.render(
				createElement(
					"form",
					{ id: "agent-form", onSubmit: (event) => onSubmit(event.nativeEvent) },
					createElement(SavePill, { words: "Unsaved: brief", onDiscard: () => {}, form: "agent-form" }),
				),
			);
		});

		const first = pressSave({ metaKey: true });
		expect(first.defaultPrevented).toBe(true);
		expect(onSubmit).toHaveBeenCalledTimes(1);

		// Busy suppresses duplicate submission while still preventing the browser Save Page dialog.
		act(() => {
			root.render(
				createElement(
					"form",
					{ id: "agent-form", onSubmit: (event) => onSubmit(event.nativeEvent) },
					createElement(SavePill, { words: "Unsaved: brief", busy: true, onDiscard: () => {}, form: "agent-form" }),
				),
			);
		});
		const whileBusy = pressSave({ ctrlKey: true });
		expect(whileBusy.defaultPrevented).toBe(true);
		expect(onSubmit).toHaveBeenCalledTimes(1);

		// Unmount removes the window listener completely.
		act(() => {
			root.unmount();
		});
		const afterUnmount = pressSave({ metaKey: true });
		expect(afterUnmount.defaultPrevented).toBe(false);
		expect(onSubmit).toHaveBeenCalledTimes(1);
	});

	it("does not intercept shortcuts under [hidden], [inert], or an open dialog", () => {
		const onSave = vi.fn();
		act(() => {
			root.render(
				createElement(
					"section",
					{ hidden: true },
					createElement(SavePill, { words: "Unsaved: brief", onDiscard: () => {}, onSave }),
				),
			);
		});
		expect(pressSave().defaultPrevented).toBe(false);
		expect(onSave).not.toHaveBeenCalled();

		act(() => {
			root.render(
				createElement(
					"section",
					{ inert: true } as Record<string, unknown>,
					createElement(SavePill, { words: "Unsaved: brief", onDiscard: () => {}, onSave }),
				),
			);
		});
		expect(pressSave().defaultPrevented).toBe(false);
		expect(onSave).not.toHaveBeenCalled();

		const dialog = document.createElement("dialog");
		dialog.setAttribute("open", "");
		document.body.appendChild(dialog);
		act(() => {
			root.render(createElement(SavePill, { words: "Unsaved: brief", onDiscard: () => {}, onSave }));
		});
		expect(pressSave().defaultPrevented).toBe(false);
		expect(onSave).not.toHaveBeenCalled();

		// Once the dialog closes, the callback-only SavePill handles Cmd+S.
		dialog.remove();
		const active = pressSave({ metaKey: true });
		expect(active.defaultPrevented).toBe(true);
		expect(onSave).toHaveBeenCalledTimes(1);
	});
});
