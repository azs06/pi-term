// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pastedFiles, usePasteFiles } from "../../public/app/lib/paste.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const picture = (name = "image.png") => new File(["x"], name, { type: "image/png" });
// jsdom has no DataTransfer: only what a paste is read by.
const clipboard = (files: File[], text = "") => ({ files, getData: (type: string) => (type === "text/plain" ? text : "") }) as unknown as DataTransfer;

let root: Root;
const take = vi.fn<(files: File[]) => void>();

function Box({ hidden }: { hidden: boolean }) {
	const ref = useRef<HTMLTextAreaElement>(null);
	usePasteFiles(ref, take);
	return createElement("form", { hidden }, createElement("textarea", { ref }));
}

const render = (hidden = false) => act(() => root.render(createElement(Box, { hidden })));

function paste(target: Element, data: DataTransfer): Event {
	const event = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), { clipboardData: data });
	target.dispatchEvent(event);
	return event;
}

beforeEach(() => {
	root = createRoot(document.body.appendChild(document.createElement("div")));
	render();
});

afterEach(() => {
	act(() => root.unmount());
	document.body.replaceChildren();
	take.mockReset();
});

it("attaches a pasted screenshot, numbering the name every browser gives it", () => {
	const box = document.querySelector("textarea")!;
	expect(paste(box, clipboard([picture()])).defaultPrevented).toBe(true);
	paste(box, clipboard([picture()]));
	const names = take.mock.calls.map(([files]) => files[0]!.name);
	expect(names[0]).toMatch(/^pasted-image-\d+\.png$/);
	expect(names[1]).not.toBe(names[0]);
	expect(take.mock.calls[0]![0][0]!.type).toBe("image/png");
});

it("leaves a paste of words alone, even with a picture of them beside", () => {
	const box = document.querySelector("textarea")!;
	expect(paste(box, clipboard([], "hello")).defaultPrevented).toBe(false);
	expect(paste(box, clipboard([picture()], "a\tb\n1\t2")).defaultPrevented).toBe(false);
	expect(take).not.toHaveBeenCalled();
});

it("takes a copied file or picture that brings its name or its address", () => {
	expect(pastedFiles(clipboard([picture("a.png"), picture("b.png")], "a.png\rb.png"))).toHaveLength(2);
	expect(pastedFiles(clipboard([picture("cat.png")], "https://example.com/cat.png"))).toHaveLength(1);
});

it("takes a paste with nothing focused while the box is shown, not one into another field or over a dialog", () => {
	paste(document.body, clipboard([picture()]));
	expect(take).toHaveBeenCalledTimes(1);
	const other = document.body.appendChild(document.createElement("input"));
	paste(other, clipboard([picture()]));
	const dialog = document.body.appendChild(document.createElement("dialog"));
	dialog.setAttribute("open", "");
	paste(document.body, clipboard([picture()]));
	dialog.remove();
	render(true);
	paste(document.body, clipboard([picture()]));
	expect(take).toHaveBeenCalledTimes(1);
});
