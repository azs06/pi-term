// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Tooltip } from "../../public/app/ui/common/Tooltip.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let button: HTMLButtonElement;
const show = vi.fn();
const hide = vi.fn();

beforeEach(() => {
	vi.useFakeTimers();
	Object.assign(HTMLElement.prototype, { showPopover: show, hidePopover: hide });
	const mount = document.createElement("div");
	button = document.createElement("button");
	button.title = "Copy file";
	button.setAttribute("aria-describedby", "file-name");
	vi.spyOn(button, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
	document.body.append(mount, button);
	root = createRoot(mount);
	act(() => root.render(createElement(Tooltip)));
});

afterEach(() => {
	act(() => root.unmount());
	document.body.replaceChildren();
	Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
	Reflect.deleteProperty(HTMLElement.prototype, "hidePopover");
	vi.restoreAllMocks();
	vi.clearAllMocks();
	vi.useRealTimers();
});

it("describes a hovered control, then restores its title and existing description on Escape", () => {
	button.dispatchEvent(new PointerEvent("pointerover", { pointerType: "mouse" }));
	expect(button.title).toBe("");
	vi.advanceTimersByTime(350);
	expect(show).toHaveBeenCalledOnce();
	expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Copy file");
	expect(button.getAttribute("aria-describedby")).toBe("file-name app-tooltip");
	document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
	expect(hide).toHaveBeenCalledOnce();
	expect(button.title).toBe("Copy file");
	expect(button.getAttribute("aria-describedby")).toBe("file-name");
});

it("skips touch and cancels a pending hover without overwriting a changed title", () => {
	button.dispatchEvent(new PointerEvent("pointerover", { pointerType: "touch" }));
	vi.advanceTimersByTime(400);
	expect(button.title).toBe("Copy file");
	button.dispatchEvent(new PointerEvent("pointerover", { pointerType: "mouse" }));
	button.title = "Copied";
	button.dispatchEvent(new PointerEvent("pointerout", { pointerType: "mouse" }));
	vi.advanceTimersByTime(400);
	expect(show).not.toHaveBeenCalled();
	expect(button.title).toBe("Copied");
});

it("defers keyboard hints and suppresses focus restored during Escape dismissal", () => {
	// jsdom has no keyboard modality. Only the focused button gets :focus-visible.
	const matches = button.matches.bind(button);
	vi.spyOn(button, "matches").mockImplementation((selector) => selector === ":focus-visible" || matches(selector));
	document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
	button.focus();
	document.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape" }));
	vi.runOnlyPendingTimers();
	expect(show).not.toHaveBeenCalled();
	button.blur();
	button.focus();
	expect(show).not.toHaveBeenCalled();
	vi.runOnlyPendingTimers();
	expect(show).toHaveBeenCalledOnce();
});
