// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";

// This browser's device id is read once, as the app loads (store/device.ts).
localStorage.setItem("pi-term-device", "laptop-0001");
const { app, newDraft, patch } = await import("../../public/app/store/app.ts");
const { resetBridge } = await import("../../public/app/store/conversation.ts");
const { draftFrame, installDrafts, resetDrafts } = await import("../../public/app/store/drafts.ts");
const { composerInput } = await import("../../public/app/lib/focus.ts");
const { DraftOffer } = await import("../../public/app/ui/composer/Composer.tsx");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// What tells the user's typing (the composer's changes) from a draft put there.
installDrafts();

let host: HTMLDivElement;
let root: Root;
let input: HTMLTextAreaElement;

beforeEach(() => {
	resetBridge({ schedule: () => {} });
	resetDrafts();
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	// The user typing in the composer: its input focused, a word just typed.
	input = document.createElement("textarea");
	document.body.appendChild(input);
	composerInput.current = input;
	patch("composer", { draft: { ...newDraft(), text: "mine" }, offer: undefined });
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	input.remove();
});

/** A newer draft from the phone while the user types here. */
function offered() {
	input.focus();
	act(() => patch("composer", { draft: { ...app.getState().composer.draft, text: "mine, typed" } }));
	act(() => draftFrame({ type: "draft", conversationId: 1, at: 5, draft: { text: "from the phone\nsecond line", device: "phone-0001", from: "iPhone · Safari" } }));
}

it("shows nothing until another device's draft is offered, then names it and starts its words", () => {
	act(() => root.render(createElement(DraftOffer)));
	expect(host.querySelector(".draft-offer")).toBeNull();
	offered();
	expect(host.querySelector(".draft-offer-label")?.textContent).toBe("Newer draft from iPhone · Safari");
	expect(host.querySelector(".draft-offer-preview")?.textContent).toBe("from the phone second line");
	expect(app.getState().composer.draft.text).toBe("mine, typed");
});

it("puts the offered draft in place of what is typed when tapped, and keeps what is typed on ×", () => {
	act(() => root.render(createElement(DraftOffer)));
	offered();
	act(() => host.querySelector<HTMLButtonElement>(".draft-offer-take")!.click());
	expect(app.getState().composer.draft.text).toBe("from the phone\nsecond line");
	expect(host.querySelector(".draft-offer")).toBeNull();

	patch("composer", { draft: { ...newDraft(), text: "mine" } });
	act(() => patch("composer", { draft: { ...app.getState().composer.draft, text: "mine, again" } }));
	act(() => draftFrame({ type: "draft", conversationId: 1, at: 6, draft: { text: "phone, again", device: "phone-0001", from: "iPhone · Safari" } }));
	const dismiss = host.querySelector<HTMLButtonElement>(".draft-offer-dismiss")!;
	expect(dismiss.getAttribute("aria-label")).toBe("Keep what is typed");
	act(() => dismiss.click());
	expect(app.getState().composer.draft.text).toBe("mine, again");
	expect(host.querySelector(".draft-offer")).toBeNull();
});
