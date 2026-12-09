import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { AGENT_FACES as SERVER_FACES } from "../../src/agents/agents.ts";
// @ts-expect-error plain JS module shared with the browser
import { AGENT_COLOR_NAMES, AGENT_COLORS, AGENT_FACES, avatarText } from "../../public/app/state.js";
import { LEGEND, STATE_TONE, STATE_WORDS } from "../../public/app/ui/common/dots.ts";
import { EXPRESSION_WORDS, FACE_EXPRESSIONS, FACE_IDS, FACES, faceInner, faceLabel, faceOf, faceSvg } from "../../public/app/ui/common/faces.ts";

describe("agent faces", () => {
	it("draws every face the server keeps, in the picker's order, and the form offers the same", () => {
		expect(FACE_IDS).toEqual([...SERVER_FACES]);
		expect(AGENT_FACES).toEqual([...SERVER_FACES]);
	});

	it("draws each face in five expressions that differ, on one tile and body, with semantic animation layers inside its 64×64 grid", () => {
		for (const id of FACE_IDS) {
			const drawn = FACE_EXPRESSIONS.map((expression) => faceInner(id, expression));
			expect(new Set(drawn).size).toBe(5);
			for (const markup of drawn) {
				// Its own rounded dark tile first, the same in every expression.
				expect(markup.startsWith('<rect width="64" height="64" rx="15" fill="')).toBe(true);
				expect(markup.slice(0, 60)).toBe(drawn[0]!.slice(0, 60));
				// Five semantic SVG groups so CSS can animate features without moving the tile.
				for (const layer of ["f-top", "f-body", "f-eyes", "f-mouth", "f-fx"]) {
					expect(markup).toContain(`<g class="${layer}">`);
				}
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
		expect(EXPRESSION_WORDS.failed.state).toBe("Failed");
	});

	it("says each expression as Settings' legend of the status dot says that state, word for word", () => {
		for (const [expression, key] of [
			["ready", "ready"],
			["working", "working"],
			["turn", "turn"],
			["failed", "failed"],
			["asleep", "paused"],
		] as const) {
			expect(EXPRESSION_WORDS[expression]).toEqual({ state: STATE_WORDS[key].name, means: STATE_WORDS[key].means });
		}
		// Amber is only an agent waiting on you; ready has no dot.
		expect(STATE_WORDS.turn.means).toBe("An agent is waiting for your answer");
		expect(STATE_TONE.ready).toBeUndefined();
		expect(STATE_TONE.turn).toBe("turn");
		// One mark, one meaning: the pause bars are Paused (you or Main paused it); the half-filled ring is Stopped (over
		// today's limit, or a card its agent stopped waiting on), told apart by shape.
		expect(STATE_WORDS.paused).toEqual({ name: "Paused", means: "You or Main paused it" });
		expect(STATE_WORDS.stopped).toEqual({ name: "Stopped", means: "Over today's limit, or stopped waiting for you" });
		expect(LEGEND.map((key) => STATE_TONE[key])).toEqual(["turn", "working", "failed", "idle", "stopped", undefined]);
		expect(new Set(LEGEND.map((key) => STATE_TONE[key])).size).toBe(LEGEND.length);
	});

	it("wears a face only when it names one PiTerm draws, else the letter tile", () => {
		expect(faceOf({ face: "fox" })).toBe("fox");
		expect(faceOf({ face: "dragon" })).toBeUndefined();
		expect(faceOf({ face: "" })).toBeUndefined();
		expect(faceOf({ face: "toString" })).toBeUndefined();
		expect(faceOf({ face: 3 })).toBeUndefined();
		expect(faceOf({})).toBeUndefined();
		expect(faceOf(undefined)).toBeUndefined();
		// Without a face, the tile is the letter: the avatar chosen, else the name's first.
		expect(avatarText({ name: "scout" })).toBe("S");
		expect(avatarText({ name: "Scout", avatar: "🔭" })).toBe("🔭");
	});
});

describe("letter tiles", () => {
	/** A colour's hue in degrees and its chroma (0–1: how far from grey), from #rrggbb. */
	const hsl = (hex: string) => {
		const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255) as [number, number, number];
		const max = Math.max(r, g, b);
		const min = Math.min(r, g, b);
		const d = max - min;
		const l = (max + min) / 2;
		const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
		const h = d === 0 ? 0 : max === r ? (((g - b) / d) % 6) * 60 : max === g ? ((b - r) / d + 2) * 60 : ((r - g) / d + 4) * 60;
		return { h: (h + 360) % 360, s, chroma: d };
	};

	it("draws no tile green, red or amber, which say working, failed and your turn, and names each as it draws it", async () => {
		// The faces' palette is a tier-3 design token (tokens.css, from scripts/design-tokens.ts).
		const css = await readFile("public/app/tokens.css", "utf8");
		const tokens = [...css.matchAll(/--avatar-([a-z]+(?:-ink)?):\s*(#[0-9a-f]{6})/g)];
		// A tile and its letter's colour for each named colour.
		expect(tokens.map(([, name]) => name).sort()).toEqual(AGENT_COLORS.filter(Boolean).flatMap((color: string) => [color, `${color}-ink`]).sort());
		for (const [, name, hex] of tokens) {
			// A pale or dark tint (cream, a tile near black) reads as no hue at all.
			const { h, chroma } = hsl(hex!);
			if (chroma < 0.2) continue;
			const reserved = (h >= 85 && h <= 160) || h <= 15 || h >= 345 || (h >= 28 && h <= 55);
			expect(reserved, `--avatar-${name} ${hex} (hue ${Math.round(h)})`).toBe(false);
		}
		expect(Object.keys(AGENT_COLOR_NAMES)).toEqual(AGENT_COLORS);
		for (const name of Object.values(AGENT_COLOR_NAMES) as string[]) expect(name).not.toMatch(/green|red|orange|amber|yellow/i);
	});
});
