import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { tapOpensCard } from "../../public/app/state.js";

// "Clicking on a thread card does not open it": a card in Main's chat for a coding session or an agent's report was
// opened only by the small "Open" / "Open chat" link in it, so a tap on the card itself did nothing.

const click = (over: object = {}) => ({ button: 0, defaultPrevented: false, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...over });

describe("a tap on a card that has an Open link", () => {
	it("opens it, wherever on the card the plain left click lands", () => {
		expect(tapOpensCard(click(), false, false)).toBe(true);
	});

	it("leaves a link or button on the card to its own click", () => {
		expect(tapOpensCard(click(), true, false)).toBe(false);
	});

	it("leaves a new tab or window to the browser, and other buttons than the left", () => {
		for (const over of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { button: 2 }]) expect(tapOpensCard(click(over), false, false)).toBe(false);
	});

	it("doesn't take the end of a selection of its words, nor a click something already took", () => {
		expect(tapOpensCard(click(), false, true)).toBe(false);
		expect(tapOpensCard(click({ defaultPrevented: true }), false, false)).toBe(false);
	});
});
