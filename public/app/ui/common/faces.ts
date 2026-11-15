/*
 * The faces an agent may wear instead of its letter tile (src/agents/agents.ts AGENT_FACES): eight illustrated
 * characters, each in four expressions. Drawn on a 64×64 grid: a rounded dark tile, one flat body colour, ink features
 * (#17181a). Between expressions only the eyes, brows and mouth change (and a z while asleep; the Fox's ears droop and
 * Bolt's antenna light goes out): the body is drawn once per face.
 *
 * Kept as markup in the bundle rather than as files: no request per tile, nothing for the Content-Security-Policy or
 * the build to copy. Constant strings, never anything a user or agent wrote. Faces never move.
 */

import { STATE_WORDS } from "./dots.ts";

/** How a face looks with what its agent is doing (live.ts RUN_FACE). */
export type FaceExpression = "ready" | "working" | "turn" | "asleep";
export const FACE_EXPRESSIONS: readonly FaceExpression[] = ["ready", "working", "turn", "asleep"];

/** Each expression in words, as the picker's preview says it: the state and what it means, word for word as Settings'
    legend of the status dot says them (dots.ts). */
export const EXPRESSION_WORDS: Record<FaceExpression, { state: string; means: string }> = {
	ready: { state: STATE_WORDS.ready.name, means: STATE_WORDS.ready.means },
	working: { state: STATE_WORDS.working.name, means: STATE_WORDS.working.means },
	turn: { state: STATE_WORDS.turn.name, means: STATE_WORDS.turn.means },
	asleep: { state: STATE_WORDS.paused.name, means: STATE_WORDS.paused.means },
};

type Face = {
	readonly name: string;
	/** What it looks like, after its name in the picker's label ("Fox, teal with pointed ears"). */
	readonly looks: string;
	/** The tile and body, under every expression. */
	readonly body: string;
	/** Where an expression needs more than its features changed (the Fox's drooped ears, Bolt's light out). */
	readonly bodyAsleep?: string;
	readonly features: Record<FaceExpression, string>;
};

const INK = "#17181a";
/** The z while asleep, at its top right, in the face's lightest colour. */
const z = (x: number, y: number, color: string) => `<path d="M${x} ${y}h5l-5 6h5" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`;
/** Closed eyes: two arcs bowed down, as f2-asleep draws them. */
const closed = (d: string, width = 2.4) => `<path d="${d}" fill="none" stroke="${INK}" stroke-width="${width}" stroke-linecap="round"/>`;
const line = (d: string, width = 2.4) => `<path d="${d}" fill="none" stroke="${INK}" stroke-width="${width}" stroke-linecap="round"/>`;
const dot = (cx: number, cy: number, r: number, fill = INK) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}"/>`;
const oval = (cx: number, cy: number, rx: number, ry: number, fill = INK) => `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${fill}"/>`;

export const FACES = {
	pip: {
		name: "Pip",
		looks: "a round blue one with an antenna",
		body: `<rect width="64" height="64" rx="15" fill="#232a4d"/><path d="M32 17V9" stroke="#9db4ff" stroke-width="3" stroke-linecap="round"/><circle cx="32" cy="8" r="4" fill="#dfe7ff"/><rect x="11" y="16" width="42" height="38" rx="18" fill="#9db4ff"/><circle cx="17.5" cy="41" r="3.2" fill="#ff9ec7" opacity=".7"/><circle cx="46.5" cy="41" r="3.2" fill="#ff9ec7" opacity=".7"/>`,
		features: {
			ready: `<ellipse cx="24" cy="33" rx="4.2" ry="5.4" fill="#17181a"/><ellipse cx="40" cy="33" rx="4.2" ry="5.4" fill="#17181a"/><circle cx="25.6" cy="30.8" r="1.6" fill="#fff"/><circle cx="41.6" cy="30.8" r="1.6" fill="#fff"/><path d="M27 42q5 5 10 0" fill="none" stroke="#17181a" stroke-width="2.4" stroke-linecap="round"/>`,
			working: oval(25.6, 34.6, 4.2, 5.4) + oval(41.6, 34.6, 4.2, 5.4) + dot(27.2, 32.4, 1.6, "#fff") + dot(43.2, 32.4, 1.6, "#fff") + line("M29.5 44h5"),
			turn: oval(24, 31.4, 4.6, 5.9) + oval(40, 31.4, 4.6, 5.9) + dot(25.4, 28.6, 1.7, "#fff") + dot(41.4, 28.6, 1.7, "#fff") + oval(32, 43.6, 2.2, 2.6),
			asleep: closed("M20 34q4 3.6 8 0M36 34q4 3.6 8 0") + line("M30 43.5q2 1.6 4 0") + z(46, 9, "#dfe7ff"),
		},
	},
	fox: {
		name: "Fox",
		looks: "teal with pointed ears",
		body: `<rect width="64" height="64" rx="15" fill="#123a36"/><path d="M12 26 16 6 30 19zM52 26 48 6 34 19z" fill="#6fd6c4"/><path d="M17 20 18.500 11 25 18zM47 20 45.500 11 39 18z" fill="#2f8f80"/><ellipse cx="32" cy="37" rx="21" ry="18" fill="#6fd6c4"/><path d="M32 55c-9 0-15-4-17-9 5 3 11 4 17 4s12-1 17-4c-2 5-8 9-17 9z" fill="#eafaf6"/>`,
		bodyAsleep: `<rect width="64" height="64" rx="15" fill="#123a36"/><path d="M12 28 13 10 29 20zM52 28 51 10 35 20z" fill="#6fd6c4"/><path d="M16.500 22 17 14.500 24 19zM47.500 22 47 14.500 40 19z" fill="#2f8f80"/><ellipse cx="32" cy="38" rx="21" ry="17.500" fill="#6fd6c4"/><path d="M32 55c-9 0-15-4-17-9 5 3 11 4 17 4s12-1 17-4c-2 5-8 9-17 9z" fill="#eafaf6"/>`,
		features: {
			ready: `<circle cx="23" cy="34" r="6" fill="#fff"/><circle cx="41" cy="34" r="6" fill="#fff"/><circle cx="23" cy="34" r="3.2" fill="#17181a"/><circle cx="41" cy="34" r="3.2" fill="#17181a"/><circle cx="24.200" cy="32.800" r="1.100" fill="#fff"/><circle cx="42.200" cy="32.800" r="1.100" fill="#fff"/><ellipse cx="32" cy="42" rx="2.4" ry="1.800" fill="#17181a"/><path d="M32 44v2.500" stroke="#17181a" stroke-width="1.800" stroke-linecap="round"/>`,
			working: `<circle cx="23" cy="34" r="6" fill="#fff"/><circle cx="41" cy="34" r="6" fill="#fff"/><circle cx="25.600" cy="35" r="3.2" fill="#17181a"/><circle cx="43.600" cy="35" r="3.2" fill="#17181a"/><circle cx="26.800" cy="33.800" r="1.100" fill="#fff"/><circle cx="44.800" cy="33.800" r="1.100" fill="#fff"/><ellipse cx="32" cy="42" rx="2.4" ry="1.800" fill="#17181a"/><path d="M30 46.500h4" stroke="#17181a" stroke-width="1.800" stroke-linecap="round"/>`,
			turn: `<circle cx="23" cy="34" r="6.500" fill="#fff"/><circle cx="41" cy="34" r="6.500" fill="#fff"/><circle cx="23" cy="31.400" r="3.2" fill="#17181a"/><circle cx="41" cy="31.400" r="3.2" fill="#17181a"/><circle cx="24.200" cy="30.200" r="1.100" fill="#fff"/><circle cx="42.200" cy="30.200" r="1.100" fill="#fff"/><ellipse cx="32" cy="42" rx="2.4" ry="1.800" fill="#17181a"/><ellipse cx="32" cy="46.500" rx="2" ry="2.200" fill="#17181a"/>`,
			asleep: `<path d="M18 35q5 4 10 0M36 35q5 4 10 0" fill="none" stroke="#17181a" stroke-width="2.4" stroke-linecap="round"/><ellipse cx="32" cy="42" rx="2.4" ry="1.800" fill="#17181a"/><path d="M48 12h5l-5 6h5" fill="none" stroke="#eafaf6" stroke-width="1.800" stroke-linecap="round" stroke-linejoin="round"/>`,
		},
	},
	bolt: {
		name: "Bolt",
		looks: "a lilac robot with a visor",
		body: `<rect width="64" height="64" rx="15" fill="#2c2147"/><path d="M32 16v-5" stroke="#c9a7ff" stroke-width="3" stroke-linecap="round"/><rect x="27" y="6" width="10" height="6" rx="3" fill="#f0e6ff"/><rect x="5" y="29" width="7" height="12" rx="3" fill="#9a78d6"/><rect x="52" y="29" width="7" height="12" rx="3" fill="#9a78d6"/><rect x="10" y="16" width="44" height="38" rx="10" fill="#c9a7ff"/><rect x="15" y="23" width="34" height="15" rx="7.500" fill="#17181a"/>`,
		bodyAsleep: `<rect width="64" height="64" rx="15" fill="#2c2147"/><path d="M32 16v-5" stroke="#c9a7ff" stroke-width="3" stroke-linecap="round"/><rect x="27" y="6" width="10" height="6" rx="3" fill="#7d6aa3"/><rect x="5" y="29" width="7" height="12" rx="3" fill="#9a78d6"/><rect x="52" y="29" width="7" height="12" rx="3" fill="#9a78d6"/><rect x="10" y="16" width="44" height="38" rx="10" fill="#c9a7ff"/><rect x="15" y="23" width="34" height="15" rx="7.500" fill="#17181a"/>`,
		features: {
			ready: `<circle cx="24" cy="30.500" r="3" fill="#bff3ff"/><circle cx="40" cy="30.500" r="3" fill="#bff3ff"/><rect x="24" y="43" width="16" height="5" rx="2.500" fill="#17181a"/><path d="M29.500 43v5M34.500 43v5" stroke="#c9a7ff" stroke-width="1.400"/>`,
			working: dot(26.5, 32.5, 3, "#bff3ff") + dot(42.5, 32.5, 3, "#bff3ff") + `<rect x="26" y="44.500" width="12" height="2.600" rx="1.300" fill="#17181a"/>`,
			turn: dot(24, 29, 3.6, "#bff3ff") + dot(40, 29, 3.6, "#bff3ff") + `<rect x="28" y="42" width="8" height="7" rx="3.500" fill="#17181a"/>`,
			asleep: `<path d="M21 31h6M37 31h6" stroke="#bff3ff" stroke-width="2.200" stroke-linecap="round"/><rect x="27" y="44" width="10" height="3" rx="1.500" fill="#17181a"/>` + z(46, 5, "#f0e6ff"),
		},
	},
	puff: {
		name: "Puff",
		looks: "a pink cloud",
		body: `<rect width="64" height="64" rx="15" fill="#4a2036"/><g fill="#ff9ec7"><circle cx="21" cy="28" r="12"/><circle cx="40" cy="25" r="14"/><circle cx="16" cy="40" r="10"/><circle cx="48" cy="39" r="11"/><circle cx="32" cy="41" r="15"/></g><circle cx="17" cy="42" r="3.400" fill="#ff5f9e" opacity=".6"/><circle cx="47" cy="42" r="3.400" fill="#ff5f9e" opacity=".6"/>`,
		features: {
			// Its eyes smile shut at you; open, they look down at its work or up for you; shut the other way, it sleeps.
			ready: `<path d="M20 35q3.500-5 7 0M37 35q3.500-5 7 0" fill="none" stroke="#17181a" stroke-width="2.600" stroke-linecap="round"/><path d="M28 42q4 5 8 0z" fill="#17181a" stroke="#17181a" stroke-width="1.600" stroke-linejoin="round"/>`,
			working: oval(25, 35.4, 2.8, 3.4) + oval(42, 35.4, 2.8, 3.4) + dot(26, 34.2, 1, "#fff") + dot(43, 34.2, 1, "#fff") + line("M30 43.5h4", 2.6),
			turn: oval(23.5, 31.6, 3.2, 4) + oval(40.5, 31.6, 3.2, 4) + dot(24.6, 30, 1.2, "#fff") + dot(41.6, 30, 1.2, "#fff") + oval(32, 43.4, 2.2, 2.6),
			asleep: closed("M20 33.5q3.500 4 7 0M37 33.5q3.500 4 7 0", 2.6) + line("M30 43q2 1.600 4 0", 2.4) + z(50, 4, "#ffd6e8"),
		},
	},
	drip: {
		name: "Drip",
		looks: "a winking blue drop",
		body: `<rect width="64" height="64" rx="15" fill="#14334a"/><path d="M32 7C44 21 51 30 51 38a19 19 0 0 1-38 0C13 30 20 21 32 7z" fill="#7cc8ff"/><path d="M22 27c2-4 4-7 7-11" fill="none" stroke="#d9f0ff" stroke-width="2.600" stroke-linecap="round"/>`,
		features: {
			// It winks at you; both eyes open at its work and for you, both shut asleep.
			ready: `<ellipse cx="24.500" cy="38" rx="3.800" ry="4.800" fill="#17181a"/><circle cx="25.900" cy="36" r="1.400" fill="#fff"/><path d="M36 38.500q3.500-4 7 0" fill="none" stroke="#17181a" stroke-width="2.600" stroke-linecap="round"/><path d="M27 46q5 5 10 0" fill="none" stroke="#17181a" stroke-width="2.400" stroke-linecap="round"/>`,
			working: oval(26, 39.6, 3.6, 4.6) + oval(41, 39.6, 3.6, 4.6) + dot(27.3, 37.7, 1.3, "#fff") + dot(42.3, 37.7, 1.3, "#fff") + line("M29.5 47.5h5"),
			turn: oval(24.5, 36.4, 4, 5.1) + oval(39.5, 36.4, 4, 5.1) + dot(25.9, 34, 1.5, "#fff") + dot(40.9, 34, 1.5, "#fff") + oval(32, 47, 2.2, 2.6),
			asleep: closed("M21 38q3.500 3.600 7 0M36 38q3.500 3.600 7 0", 2.6) + line("M30 46.5q2 1.600 4 0") + z(46, 9, "#d9f0ff"),
		},
	},
	boo: {
		name: "Boo",
		looks: "a cream ghost",
		body: `<rect width="64" height="64" rx="15" fill="#3a3526"/><path d="M13 55V30a19 19 0 0 1 38 0v25l-6.300-5.500L38.300 55 32 49.500 25.700 55l-6.400-5.500z" fill="#efe6cc"/><circle cx="19" cy="38" r="2.800" fill="#e8a8a0" opacity=".7"/><circle cx="45" cy="38" r="2.800" fill="#e8a8a0" opacity=".7"/>`,
		features: {
			ready: `<ellipse cx="25" cy="30" rx="3.800" ry="5.400" fill="#17181a"/><ellipse cx="39" cy="30" rx="3.800" ry="5.400" fill="#17181a"/><circle cx="26.300" cy="27.800" r="1.400" fill="#fff"/><circle cx="40.300" cy="27.800" r="1.400" fill="#fff"/><ellipse cx="32" cy="41" rx="3.400" ry="2.600" fill="#17181a"/>`,
			working: oval(26.6, 31.6, 3.8, 5.4) + oval(40.6, 31.6, 3.8, 5.4) + dot(27.9, 29.4, 1.4, "#fff") + dot(41.9, 29.4, 1.4, "#fff") + line("M29.5 42h5"),
			// Its mouth is round already: for you its brows go up with its eyes, and the mouth opens wider.
			turn: line("M21.5 20q3.500-2.400 7 0M35.5 20q3.500-2.400 7 0", 2) + oval(25, 28.4, 4.2, 5.8) + oval(39, 28.4, 4.2, 5.8) + dot(26.4, 25.8, 1.5, "#fff") + dot(40.4, 25.8, 1.5, "#fff") + oval(32, 41.6, 3, 3.8),
			asleep: closed("M21 30q4 3.600 8 0M35 30q4 3.600 8 0") + line("M30 41.5q2 1.600 4 0") + z(46, 7, "#efe6cc"),
		},
	},
	moggy: {
		name: "Moggy",
		looks: "a slate-blue cat",
		body: `<rect width="64" height="64" rx="15" fill="#1e2738"/><path d="M11 30 13 8 29 20zM53 30 51 8 35 20z" fill="#8fa3c7"/><path d="M15.500 22 16.500 14 23 19zM48.500 22 47.500 14 41 19z" fill="#ffb3cf"/><ellipse cx="32" cy="38" rx="22" ry="17" fill="#8fa3c7"/><path d="M6 39l9 1M7 45l8-2M58 39l-9 1M57 45l-8-2" stroke="#dfe6f3" stroke-width="1.400" stroke-linecap="round"/>`,
		features: {
			ready: `<ellipse cx="23" cy="35" rx="4" ry="5" fill="#f4f7c9"/><ellipse cx="41" cy="35" rx="4" ry="5" fill="#f4f7c9"/><ellipse cx="23" cy="35" rx="1.500" ry="4.200" fill="#17181a"/><ellipse cx="41" cy="35" rx="1.500" ry="4.200" fill="#17181a"/><path d="M30 41.500h4L32 44z" fill="#ffb3cf"/><path d="M32 44q-3 4-6 1.500M32 44q3 4 6 1.500" fill="none" stroke="#17181a" stroke-width="1.800" stroke-linecap="round"/>`,
			working: oval(23, 35, 4, 5, "#f4f7c9") + oval(41, 35, 4, 5, "#f4f7c9") + oval(24.6, 36, 1.5, 3.6) + oval(42.6, 36, 1.5, 3.6) + `<path d="M30 41.500h4L32 44z" fill="#ffb3cf"/>` + line("M29 46h6", 1.8),
			// Wide awake for you: round pupils, the mouth open under the nose.
			turn: oval(23, 34, 4.6, 5.6, "#f4f7c9") + oval(41, 34, 4.6, 5.6, "#f4f7c9") + oval(23, 32.6, 2.6, 3.4) + oval(41, 32.6, 2.6, 3.4) + dot(24, 31.4, 1, "#fff") + dot(42, 31.4, 1, "#fff") + `<path d="M30 41.500h4L32 44z" fill="#ffb3cf"/>` + oval(32, 47, 1.9, 2.2),
			asleep: closed("M19 35q4 3.600 8 0M37 35q4 3.600 8 0") + `<path d="M30 41.500h4L32 44z" fill="#ffb3cf"/><path d="M32 44q-3 4-6 1.500M32 44q3 4 6 1.500" fill="none" stroke="#17181a" stroke-width="1.800" stroke-linecap="round"/>` + z(53.5, 12, "#dfe6f3"),
		},
	},
	prof: {
		name: "Prof",
		looks: "lavender with round glasses",
		body: `<rect width="64" height="64" rx="15" fill="#2a2944"/><path d="M24 17q2-10 9-9-3 3-1 8 5-8 10-4-5 1-6 6z" fill="#8d89d1"/><rect x="11" y="15" width="42" height="40" rx="20" fill="#b8b5e6"/><circle cx="23.500" cy="33" r="7.500" fill="#fff" stroke="#17181a" stroke-width="2.400"/><circle cx="40.500" cy="33" r="7.500" fill="#fff" stroke="#17181a" stroke-width="2.400"/><path d="M31 33h2M16 32l-4-2M48 32l4-2" stroke="#17181a" stroke-width="2.400" stroke-linecap="round"/>`,
		features: {
			ready: `<circle cx="24.500" cy="33.500" r="2.600" fill="#17181a"/><circle cx="41.500" cy="33.500" r="2.600" fill="#17181a"/><path d="M27.500 46q4.500 3.500 9 0" fill="none" stroke="#17181a" stroke-width="2.400" stroke-linecap="round"/>`,
			working: dot(26.2, 35.4, 2.6) + dot(43.2, 35.4, 2.6) + line("M29.5 47h5"),
			turn: dot(23.5, 30.6, 2.9) + dot(40.5, 30.6, 2.9) + dot(24.4, 29.6, 0.9, "#fff") + dot(41.4, 29.6, 0.9, "#fff") + oval(32, 46.6, 2.2, 2.6),
			asleep: closed("M20 33q3.500 3.200 7 0M37 33q3.500 3.200 7 0", 2.2) + line("M30 46.5q2 1.600 4 0") + z(46, 6, "#e4e2ff"),
		},
	},
} satisfies Record<string, Face>;

export type FaceId = keyof typeof FACES;
/** In the picker's order. */
export const FACE_IDS = Object.keys(FACES) as FaceId[];

/** The face a tile wears, if it names one PiTerm draws; none means the letter tile. */
export function faceOf(tile: { face?: unknown } | undefined): FaceId | undefined {
	const face = tile?.face;
	return typeof face === "string" && Object.hasOwn(FACES, face) ? (face as FaceId) : undefined;
}

/** A face in an expression: what goes inside its `<svg viewBox="0 0 64 64">`. */
export function faceInner(id: FaceId, expression: FaceExpression): string {
	const face: Face = FACES[id];
	return (expression === "asleep" && face.bodyAsleep ? face.bodyAsleep : face.body) + face.features[expression];
}

/** A face as a whole SVG file (the contact sheet, tests). */
export function faceSvg(id: FaceId, expression: FaceExpression): string {
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${faceInner(id, expression)}</svg>`;
}

/** The picker's label for a face: its name and what it looks like. */
export function faceLabel(id: FaceId): string {
	return `${FACES[id].name}, ${FACES[id].looks}`;
}
