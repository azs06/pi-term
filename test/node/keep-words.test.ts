import { expect, it } from "vitest";
import { wordRuns } from "../../public/app/ui/common/KeepWords.tsx";

it("keeps each hyphenated word whole and leaves the rest as it is, so a title wraps at spaces only", () => {
	expect(wordRuns("Call the ryokan about late check-in")).toEqual([
		{ text: "Call the ryokan about late ", keep: false },
		{ text: "check-in", keep: true },
	]);
	expect(wordRuns("“Call about late check-in” won't be sent (4:45 PM).")).toEqual([
		{ text: "“Call about late ", keep: false },
		{ text: "check-in”", keep: true },
		{ text: " won't be sent (4:45 PM).", keep: false },
	]);
	expect(wordRuns("a day-two-ish plan")).toEqual([
		{ text: "a ", keep: false },
		{ text: "day-two-ish", keep: true },
		{ text: " plan", keep: false },
	]);
	// No hyphen inside a word: one plain run; a dash between spaces is not a word's hyphen.
	expect(wordRuns("Book the ryokan - soon")).toEqual([{ text: "Book the ryokan - soon", keep: false }]);
	expect(wordRuns("")).toEqual([]);
});
