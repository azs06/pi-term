// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { askToConfirm, confirming, confirmNow, dismissConfirm, useDiscardFile } from "../../public/app/ui/common/confirm.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Editor({ file, dirty, leave }: { file: string; dirty: boolean; leave: () => void }) {
	const discard = useDiscardFile(file);
	return createElement("button", { onClick: () => discard(file, dirty, leave) }, "Close");
}

const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	dismissConfirm();
});

it("leaves clean files immediately and only discards a dirty editor after an explicit choice", async () => {
	const leave = vi.fn();
	const close = (dirty: boolean) => {
		act(() => root.render(createElement(Editor, { file: "notes.md", dirty, leave })));
		host.querySelector("button")!.click();
	};
	close(false);
	expect(leave).toHaveBeenCalledTimes(1);
	close(true);
	expect(confirming.getState().ask?.body).toContain("notes.md");
	dismissConfirm();
	expect(leave).toHaveBeenCalledTimes(1);
	close(true);
	await confirmNow();
	expect(leave).toHaveBeenCalledTimes(2);
});

it("cancels a stale discard without dismissing a different prompt", async () => {
	const leave = vi.fn();
	const show = (file: string) => act(() => root.render(createElement(Editor, { file, dirty: true, leave })));
	show("first");
	host.querySelector("button")!.click();
	show("second");
	expect(await confirmNow()).toBe(false);
	expect(leave).not.toHaveBeenCalled();
	host.querySelector("button")!.click();
	const other = vi.fn();
	askToConfirm({ title: "Another choice", action: "Continue", body: "", run: other });
	show("third");
	await confirmNow();
	expect(other).toHaveBeenCalledOnce();
	expect(leave).not.toHaveBeenCalled();
});
