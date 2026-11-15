import { expect, it } from "vitest";
import { cutShort, offerShowAll } from "../../public/app/ui/common/scrollEdges.ts";

it("calls a box cut short only while it hides some of what is in it, whatever its scroll", () => {
	// An approval's email in a strip too short for it: Show all is offered.
	expect(cutShort({ scrollHeight: 640, clientHeight: 180 })).toBe(true);
	// All of it shows: no Show all.
	expect(cutShort({ scrollHeight: 180, clientHeight: 180 })).toBe(false);
	// A rounding pixel or two is not "more".
	expect(cutShort({ scrollHeight: 182, clientHeight: 180 })).toBe(false);
	expect(cutShort({ scrollHeight: 183, clientHeight: 180 })).toBe(true);
});

it("offers an approval card's Show all only while something is really cut, and Show less once it is all shown", () => {
	const base = { toggleRoom: 36, cardOverflow: 0, shown: false, all: false };
	// A long email in a short strip: cut, so offered.
	expect(offerShowAll({ ...base, scrollHeight: 318, clientHeight: 62 })).toBe(true);
	// It all shows: nothing to offer.
	expect(offerShowAll({ ...base, scrollHeight: 219, clientHeight: 219 })).toBe(false);
	// Shown, the toggle's own row took 36px from the request; given back, all of it would fit: the toggle is withdrawn,
	// not left reporting a cut only it causes.
	expect(offerShowAll({ ...base, shown: true, scrollHeight: 230, clientHeight: 200 })).toBe(false);
	// Given back and still short: it stays.
	expect(offerShowAll({ ...base, shown: true, scrollHeight: 300, clientHeight: 200 })).toBe(true);
	// The card already scrolls past its foot (a keyboard up): the row given back would only shorten that scroll, the
	// request would not grow, so the toggle stays rather than flicker off and on.
	expect(offerShowAll({ ...base, shown: true, cardOverflow: 40, scrollHeight: 230, clientHeight: 200 })).toBe(true);
	expect(offerShowAll({ ...base, shown: true, cardOverflow: 10, scrollHeight: 225, clientHeight: 200 })).toBe(false);
	// Withdrawn only with no pixel to spare: a box 3px short once the row is given back keeps it, as offering it would
	// (cut by more than 2px), so the toggle never goes on and off in turn.
	expect(offerShowAll({ ...base, shown: true, cardOverflow: 4, scrollHeight: 80, clientHeight: 50, toggleRoom: 30 })).toBe(true);
	expect(offerShowAll({ ...base, scrollHeight: 80, clientHeight: 77 })).toBe(true);
	// Expanded: Show less, whatever the sizes.
	expect(offerShowAll({ ...base, all: true, scrollHeight: 318, clientHeight: 318 })).toBe(true);
});
