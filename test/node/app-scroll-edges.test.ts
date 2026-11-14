import { expect, it } from "vitest";
import { cutShort } from "../../public/app/ui/common/scrollEdges.ts";

it("calls a box cut short only while it hides some of what is in it, whatever its scroll", () => {
	// An approval's email in a strip too short for it: Show all is offered.
	expect(cutShort({ scrollHeight: 640, clientHeight: 180 })).toBe(true);
	// All of it shows: no Show all.
	expect(cutShort({ scrollHeight: 180, clientHeight: 180 })).toBe(false);
	// A rounding pixel or two is not "more".
	expect(cutShort({ scrollHeight: 182, clientHeight: 180 })).toBe(false);
	expect(cutShort({ scrollHeight: 183, clientHeight: 180 })).toBe(true);
});
