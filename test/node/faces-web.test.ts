import { describe, expect, it } from "vitest";
import { AGENT_FACES as SERVER_FACES } from "../../src/agents/agents.ts";
// @ts-expect-error plain JS module shared with the browser
import { AGENT_FACES } from "../../public/app/state.js";
import { EXPRESSION_WORDS, FACE_EXPRESSIONS, FACE_IDS, FACES, faceInner, faceLabel, faceOf, faceSvg } from "../../public/app/ui/common/faces.ts";

describe("agent faces", () => {
	it("draws every face the server keeps, in the picker's order, and the form offers the same", () => {
		expect(FACE_IDS).toEqual([...SERVER_FACES]);
		expect(AGENT_FACES).toEqual([...SERVER_FACES]);
	});

	it("draws each face in four expressions that differ, on one tile and body, with nothing outside its 64×64 grid", () => {
		for (const id of FACE_IDS) {
			const drawn = FACE_EXPRESSIONS.map((expression) => faceInner(id, expression));
			expect(new Set(drawn).size).toBe(4);
			for (const markup of drawn) {
				// Its own rounded dark tile first, the same in every expression.
				expect(markup.startsWith('<rect width="64" height="64" rx="15" fill="')).toBe(true);
				expect(markup.slice(0, 60)).toBe(drawn[0]!.slice(0, 60));
				// Plain shapes only: no script, no link out, no id to clash with another tile on the page.
				expect(markup).not.toMatch(/<script|href|\bid=|on[a-z]+=|url\(/i);
			}
			expect(faceSvg(id, "ready")).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 64 64">.*<\/svg>$/);
		}
	});

	it("names each face and what it looks like, for the picker's buttons", () => {
		expect(faceLabel("fox")).toBe("Fox, teal with pointed ears");
		for (const id of FACE_IDS) expect(FACES[id].name.length).toBeGreaterThan(0);
		expect(EXPRESSION_WORDS.turn.state).toBe("Your turn");
	});

	it("wears a face only when it names one PiTerm draws, else the letter tile", () => {
		expect(faceOf({ face: "fox" })).toBe("fox");
		expect(faceOf({ face: "dragon" })).toBeUndefined();
		expect(faceOf({ face: "" })).toBeUndefined();
		expect(faceOf({ face: "toString" })).toBeUndefined();
		expect(faceOf({ face: 3 })).toBeUndefined();
		expect(faceOf({})).toBeUndefined();
		expect(faceOf(undefined)).toBeUndefined();
	});
});
