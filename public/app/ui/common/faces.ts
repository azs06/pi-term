/*
 * The faces an agent may wear instead of its letter tile (src/agents/agents.ts AGENT_FACES): twelve illustrated
 * characters, each expressing all five states in its own personality. Drawn on a 64×64 grid: a rounded dark tile, flat
 * vector shapes, ink features (#17181a), split into semantic SVG groups (f-top, f-body, f-brows, f-eyes, f-mouth,
 * f-fx) so CSS can animate individual features subtly with state while keeping the tile anchored and staying still
 * under prefers-reduced-motion.
 *
 * Kept as markup in the bundle rather than as files: no request per tile, nothing for the Content-Security-Policy or
 * the build to copy. Constant strings, never anything a user or agent wrote.
 */

import { STATE_WORDS } from "./dots.ts";

/** How a face looks with what its agent is doing (live.ts RUN_FACE). */
export type FaceExpression = "ready" | "working" | "turn" | "failed" | "asleep";
export const FACE_EXPRESSIONS: readonly FaceExpression[] = ["ready", "working", "turn", "failed", "asleep"];

/** Each expression in words, as the picker's preview says it: the state and what it means, word for word as Settings'
    legend of the status dot says them (dots.ts). */
export const EXPRESSION_WORDS: Record<FaceExpression, { state: string; means: string }> = {
	ready: { state: STATE_WORDS.ready.name, means: STATE_WORDS.ready.means },
	working: { state: STATE_WORDS.working.name, means: STATE_WORDS.working.means },
	turn: { state: STATE_WORDS.turn.name, means: STATE_WORDS.turn.means },
	failed: { state: STATE_WORDS.failed.name, means: STATE_WORDS.failed.means },
	asleep: { state: STATE_WORDS.paused.name, means: STATE_WORDS.paused.means },
};

type Parts = {
	readonly brows?: string;
	readonly eyes: string;
	readonly mouth: string;
	readonly fx?: string;
	readonly top?: string;
};

type Face = {
	readonly name: string;
	/** What it looks like, after its name in the picker's label ("Fox, teal with pointed ears"). */
	readonly looks: string;
	/** The dark rounded tile background colour. */
	readonly tile: string;
	/** The default top ornament (ears, antenna, cap, flame tip) under expressions that don't override it. */
	readonly top?: string;
	/** The anchored head/body layer, under every expression. */
	readonly body: string;
	readonly expressions: Record<FaceExpression, Parts>;
};

const INK = "#17181a";
const line = (d: string, width = 2.4, color = INK) => `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;
const dot = (cx: number, cy: number, r: number, fill = INK) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}"/>`;
const oval = (cx: number, cy: number, rx: number, ry: number, fill = INK) => `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${fill}"/>`;
/** An open glossy eye with a single crisp highlight (readable down to 22px). */
const eye = (cx: number, cy: number, rx: number, ry: number, hx = rx * 0.34, hy = -ry * 0.36) => oval(cx, cy, rx, ry) + dot(cx + hx, cy + hy, Math.max(1.2, rx * 0.37), "#fff");
/** Closed sleeping eyes: two arcs bowed down. */
const closed = (d: string, width = 2.5) => line(d, width);
/** Raised attentive brows (emitted in f-brows so eye blinks don't squash them). */
const raisedBrows = (lx: number, rx: number, y: number, span = 8.5, width = 2.2) => line(`M${lx - span / 2} ${y}q${span / 2} -3.4 ${span} 0M${rx - span / 2} ${y}q${span / 2} -3.4 ${span} 0`, width);
/** Worried inner-up brows for sympathetic/bashful expressions. */
const worriedBrows = (lx: number, rx: number, y: number, span = 7.5, width = 2.2) => line(`M${lx - span / 2} ${y + 1.8}Q${lx} ${y + 0.5} ${lx + span / 2} ${y - 1.6}M${rx + span / 2} ${y + 1.8}Q${rx} ${y + 0.5} ${rx - span / 2} ${y - 1.6}`, width);
/** One bold Z while asleep, well inside the 64×64 grid. */
const sleepZ = (x: number, y: number, color: string) => `<path class="f-z" d="M${x} ${y}h6.2l-6.2 7.2h6.2" fill="none" stroke="${color}" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>`;
/** A crisp four-point spark accent. */
const spark = (x: number, y: number, color: string, cls = "f-spark") => `<path class="${cls}" d="M${x} ${y - 4.2}l1.2 3 3 1.2-3 1.2-1.2 3-1.2-3-3-1.2 3-1.2z" fill="${color}"/>`;

export const FACES = {
	pip: {
		name: "Pip",
		looks: "a round blue one with an antenna",
		tile: "#232a4d",
		top: `<path d="M32 18V9" stroke="#9db4ff" stroke-width="3" stroke-linecap="round"/><circle class="f-light" cx="32" cy="8" r="4.1" fill="#dfe7ff"/>`,
		body: `<rect x="11" y="16" width="42" height="38" rx="18" fill="#9db4ff"/><circle cx="17.5" cy="41.5" r="3.4" fill="#ff9ec7" opacity=".72"/><circle cx="46.5" cy="41.5" r="3.4" fill="#ff9ec7" opacity=".72"/>`,
		expressions: {
			// Earnest, puppy-like antenna buddy.
			ready: {
				eyes: eye(24, 33.5, 4.2, 5.2) + eye(40, 33.5, 4.2, 5.2),
				mouth: line("M26.5 42.5q5.5 5 11 0", 2.5),
			},
			// Broadcasting radio waves while humming cheerfully.
			working: {
				eyes: eye(25.8, 32, 4, 4.8) + eye(41.8, 32, 4, 4.8),
				mouth: oval(33.2, 43.2, 2.5, 2.2),
				fx: `<path class="f-dot-1" d="M23.5 5.5a5.5 5.5 0 0 0 0 6.5M40.5 5.5a5.5 5.5 0 0 1 0 6.5" fill="none" stroke="#dfe7ff" stroke-width="2" stroke-linecap="round"/><path class="f-dot-2" d="M19 3.5a9 9 0 0 0 0 10.5M45 3.5a9 9 0 0 1 0 10.5" fill="none" stroke="#dfe7ff" stroke-width="1.8" stroke-linecap="round" opacity=".75"/>`,
			},
			// Beaming antenna halo & excited open smile.
			turn: {
				top: `<circle class="f-light" cx="32" cy="7.5" r="7" fill="#dfe7ff" opacity=".28"/><path d="M32 19V8" stroke="#9db4ff" stroke-width="3" stroke-linecap="round"/><circle class="f-light" cx="32" cy="7.5" r="4.3" fill="#fff"/>`,
				brows: raisedBrows(24, 40, 24),
				eyes: eye(24, 32.5, 4.7, 5.8) + eye(40, 32.5, 4.7, 5.8),
				mouth: `<path d="M26 41.2q6 8 12 0z" fill="${INK}"/><path d="M29 44.4q3 2.2 6 0" fill="none" stroke="#ff9ec7" stroke-width="2" stroke-linecap="round"/>`,
				fx: spark(50.5, 11.5, "#dfe7ff"),
			},
			// Wilted bent antenna & apologetic lopsided o_O eyes.
			failed: {
				top: `<path d="M32 18q-3-5.5-7.5-7.5" fill="none" stroke="#9db4ff" stroke-width="3" stroke-linecap="round"/><circle cx="23.5" cy="10.2" r="4" fill="#b7c6f5"/>`,
				brows: worriedBrows(24, 40, 26.8),
				eyes: eye(23.2, 35, 4.2, 4.8) + eye(40.2, 35.6, 3.3, 3.8),
				mouth: line("M27.5 45.2q4.5-2.6 9 .4", 2.3),
			},
			asleep: {
				top: `<path d="M32 18q2.5-5 6.5-7.5" fill="none" stroke="#9db4ff" stroke-width="3" stroke-linecap="round"/><circle cx="39" cy="10" r="3.9" fill="#6372a6"/>`,
				eyes: closed("M19.5 34.5q4.5 4.2 9 0M35.5 34.5q4.5 4.2 9 0"),
				mouth: oval(32, 43.8, 2.2, 2.6),
				fx: sleepZ(47, 9, "#dfe7ff"),
			},
		},
	},
	fox: {
		name: "Fox",
		looks: "teal with pointed ears",
		tile: "#123a36",
		top: `<path d="M12 26 16 6 30 19zM52 26 48 6 34 19z" fill="#6fd6c4"/><path d="M17 20 18.5 11 25 18zM47 20 45.5 11 39 18z" fill="#2f8f80"/>`,
		body: `<ellipse cx="32" cy="37.5" rx="21" ry="17.5" fill="#6fd6c4"/><path d="M32 55c-9 0-15-4-17-9 5 3 11 4 17 4s12-1 17-4c-2 5-8 9-17 9z" fill="#eafaf6"/><ellipse cx="32" cy="42.2" rx="2.5" ry="1.8" fill="${INK}"/>`,
		expressions: {
			// Clever sly fox with a :3 grin.
			ready: {
				eyes: dot(23, 34, 6, "#fff") + dot(41, 34, 6, "#fff") + dot(23, 34, 3.4) + dot(41, 34, 3.4) + dot(24.3, 32.6, 1.3, "#fff") + dot(42.3, 32.6, 1.3, "#fff"),
				mouth: line("M27.4 45.6q2.3 2.8 4.6 0q2.3 2.8 4.6 0", 2),
			},
			// Playful fox concentration: one ear cocked, sly sideways glance, cheeky tongue-tip!
			working: {
				top: `<path d="M12 26 16 6 30 19zM52 26 51 9 34 19z" fill="#6fd6c4"/><path d="M17 20 18.5 11 25 18zM48 21 47.5 13 39 18.5z" fill="#2f8f80"/>`,
				eyes: dot(23, 34, 6, "#fff") + dot(41, 34, 6, "#fff") + dot(25.4, 34.8, 3.4) + dot(43.4, 34.8, 3.4) + dot(26.5, 33.6, 1.2, "#fff") + dot(44.5, 33.6, 1.2, "#fff"),
				mouth: line("M27.2 46q4.8 2 9.6 0", 2) + `<path d="M33 46.8c1.1 4.2 4.6 3.8 4.8-.2z" fill="#ff9ec7" stroke="${INK}" stroke-width="1.4" stroke-linejoin="round"/>`,
				fx: `<circle class="f-dot-1" cx="51" cy="12" r="2" fill="#eafaf6"/><circle class="f-dot-2" cx="55.5" cy="8.5" r="2.8" fill="#eafaf6"/>`,
			},
			// Perked tall ears, bright eager eyes, happy panting fox grin!
			turn: {
				top: `<path d="M12 28 15 4 30 21zM52 28 49 4 34 21z" fill="#6fd6c4"/><path d="M16.5 21 18 9.5 25 19zM47.5 21 46 9.5 39 19z" fill="#2f8f80"/>`,
				brows: raisedBrows(23, 41, 24.4, 8.6),
				eyes: dot(23, 33.6, 6.6, "#fff") + dot(41, 33.6, 6.6, "#fff") + dot(23, 33.2, 4.1) + dot(41, 33.2, 4.1) + dot(24.5, 31.6, 1.5, "#fff") + dot(42.5, 31.6, 1.5, "#fff"),
				mouth: `<path d="M27.2 45.2q4.8 6.4 9.6 0z" fill="${INK}"/><path d="M29.6 47.8q2.4 2 4.8 0" fill="none" stroke="#ff9ec7" stroke-width="1.9" stroke-linecap="round"/>`,
				fx: spark(53.5, 11, "#eafaf6"),
			},
			// Sheepish "caught in the act" fox: ears drooped, guilty side-glance, crooked "welp" mouth.
			failed: {
				top: `<path d="M12 28 10 12 29 20zM52 28 54 12 35 20z" fill="#6fd6c4"/><path d="M16 23 15 16 24 20zM48 23 49 16 40 20z" fill="#2f8f80"/>`,
				brows: worriedBrows(23, 41, 25.6, 8),
				eyes: dot(23, 34.4, 5.8, "#fff") + dot(41, 34.4, 5.8, "#fff") + dot(20.6, 35.6, 3.2) + dot(38.6, 35.6, 3.2) + dot(21.6, 34.4, 1.1, "#fff") + dot(39.6, 34.4, 1.1, "#fff"),
				mouth: line("M27.5 47.6q4.5-2.6 9 .2", 2.1),
			},
			asleep: {
				top: `<path d="M12 28 11 11 29 20zM52 28 53 11 35 20z" fill="#6fd6c4"/><path d="M16 22 15.5 15 24 19.5zM48 22 48.5 15 40 19.5z" fill="#2f8f80"/>`,
				eyes: closed("M18 35.2q5 4 10 0M36 35.2q5 4 10 0"),
				mouth: line("M29.5 46.2q2.5 1.8 5 0", 1.9),
				fx: sleepZ(49, 10, "#eafaf6"),
			},
		},
	},
	bolt: {
		name: "Bolt",
		looks: "a lilac robot with a visor",
		tile: "#2c2147",
		top: `<path d="M32 18v-7" stroke="#c9a7ff" stroke-width="3" stroke-linecap="round"/><rect class="f-light" x="27" y="6" width="10" height="6" rx="3" fill="#f0e6ff"/>`,
		body: `<rect x="5" y="29" width="7" height="12" rx="3" fill="#9a78d6"/><rect x="52" y="29" width="7" height="12" rx="3" fill="#9a78d6"/><rect x="10" y="16" width="44" height="38" rx="10" fill="#c9a7ff"/><rect x="15" y="22.5" width="34" height="16" rx="8" fill="${INK}"/>`,
		expressions: {
			// Friendly cyan LED eyes + segmented speaker grin.
			ready: {
				eyes: line("M20.5 31.8q3.5-4.4 7 0M36.5 31.8q3.5-4.4 7 0", 2.8, "#bff3ff"),
				mouth: `<rect x="24" y="43.5" width="16" height="4.8" rx="2.4" fill="${INK}"/><path d="M29.5 43.5v4.8M34.5 43.5v4.8" stroke="#c9a7ff" stroke-width="1.5"/>`,
			},
			// Pure robot computing: three pulsing cyan LED loader dots right across the visor!
			working: {
				eyes: `<circle class="f-dot-1" cx="23" cy="30.5" r="3" fill="#bff3ff"/><circle class="f-dot-2" cx="32" cy="30.5" r="3" fill="#bff3ff"/><circle class="f-dot-3" cx="41" cy="30.5" r="3" fill="#bff3ff"/>`,
				mouth: `<rect x="26" y="44.2" width="12" height="3" rx="1.5" fill="${INK}"/>`,
			},
			// Alert beacon: big glowing round LED eyes, bright antenna halo, open speaker!
			turn: {
				top: `<rect class="f-light" x="23" y="4" width="18" height="10" rx="5" fill="#f0e6ff" opacity=".3"/><path d="M32 19v-8" stroke="#c9a7ff" stroke-width="3" stroke-linecap="round"/><rect class="f-light" x="27" y="6" width="10" height="6" rx="3" fill="#fff"/>`,
				eyes: dot(24, 30.5, 4.2, "#bff3ff") + dot(40, 30.5, 4.2, "#bff3ff") + dot(25.3, 29, 1.5, "#fff") + dot(41.3, 29, 1.5, "#fff"),
				mouth: `<path d="M26 43h12a6 6 0 0 1-12 0z" fill="${INK}"/>`,
				fx: spark(50.5, 10, "#f0e6ff"),
			},
			// Cute robot glitch: one little × LED + one round LED (× •), coral indicator light, static wave mouth.
			failed: {
				top: `<path d="M32 18v-7" stroke="#c9a7ff" stroke-width="3" stroke-linecap="round"/><rect x="27" y="6" width="10" height="6" rx="3" fill="#ff8f9c"/>`,
				eyes: line("M21 27.6l5.8 5.8M26.8 27.6l-5.8 5.8", 2.5, "#ff9eb0") + dot(40, 30.5, 3, "#bff3ff"),
				mouth: line("M25 46q2.3-2.4 4.6 0t4.7 0 4.7 0", 2.3),
			},
			// Standby mode: dim visor dashes + powered-down antenna.
			asleep: {
				top: `<path d="M32 18v-7" stroke="#c9a7ff" stroke-width="3" stroke-linecap="round"/><rect x="27" y="6" width="10" height="6" rx="3" fill="#6f5e96"/>`,
				eyes: line("M20.5 31h7M36.5 31h7", 2.5, "#8da2cc"),
				mouth: `<rect x="27" y="44.2" width="10" height="2.8" rx="1.4" fill="${INK}"/>`,
				fx: sleepZ(47, 7, "#f0e6ff"),
			},
		},
	},
	puff: {
		name: "Puff",
		looks: "a pink cloud",
		tile: "#4a2036",
		body: `<g fill="#ff9ec7"><circle cx="21" cy="28" r="12"/><circle cx="40" cy="25" r="14"/><circle cx="16" cy="40" r="10"/><circle cx="48" cy="39" r="11"/><circle cx="32" cy="41" r="15"/></g><circle cx="17" cy="42.5" r="3.6" fill="#ff5f9e" opacity=".62"/><circle cx="47" cy="42.5" r="3.6" fill="#ff5f9e" opacity=".62"/>`,
		expressions: {
			// Signature blissful smiling cloud!
			ready: {
				eyes: line("M19.5 34.5q4-5.2 8 0M36.5 34.5q4-5.2 8 0", 2.6),
				mouth: line("M27 42.2q5 5.2 10 0", 2.5),
			},
			// Daydreaming cloud: eyes gazing up toward two fluffy rising mini-cloud puffs!
			working: {
				eyes: eye(25.5, 33, 3.6, 4.3) + eye(41.5, 33, 3.6, 4.3),
				mouth: line("M28 43.2q2-1.6 4 0t4 0", 2.3),
				fx: `<circle class="f-dot-1" cx="49" cy="13" r="2.6" fill="#ffd6e8"/><circle class="f-dot-2" cx="54.5" cy="9" r="3.8" fill="#ffd6e8"/>`,
			},
			// Sunny wide-eyed cloud: eyes pop wide open with bright excitement!
			turn: {
				brows: raisedBrows(24, 40, 25, 8),
				eyes: eye(24, 33.4, 4.4, 5.2) + eye(40, 33.4, 4.4, 5.2),
				mouth: `<path d="M27 41.8q5 7.2 10 0z" fill="${INK}"/><path d="M29.6 44.6q2.4 2 4.8 0" fill="none" stroke="#ff5f9e" stroke-width="1.8" stroke-linecap="round"/>`,
				fx: spark(52.5, 10.5, "#ffd6e8"),
			},
			// Little raincloud: soft puppy eyes + two pastel sky-blue raindrops under the cloud!
			failed: {
				brows: worriedBrows(24, 40, 27.4, 7.2),
				eyes: eye(23.5, 35.4, 3.6, 4.2) + eye(40.5, 35.4, 3.6, 4.2),
				mouth: line("M27.5 45.2q4.5-2.8 9 0", 2.3),
				fx: `<path d="M18 51c1.6 2.5 2.4 3.8 2.4 5a2.4 2.4 0 1 1-4.8 0c0-1.2.8-2.5 2.4-5zM47 51c1.6 2.5 2.4 3.8 2.4 5a2.4 2.4 0 1 1-4.8 0c0-1.2.8-2.5 2.4-5z" fill="#9cdbff"/>`,
			},
			asleep: {
				eyes: closed("M19.5 34.5q4.2 4.2 8.4 0M36.1 34.5q4.2 4.2 8.4 0", 2.6),
				mouth: oval(32, 43.6, 2.1, 2.5),
				fx: sleepZ(49, 7, "#ffd6e8"),
			},
		},
	},
	drip: {
		name: "Drip",
		looks: "a winking blue drop",
		tile: "#14334a",
		// Top overlaps deep into the body (to y=27) so turn's upward perk never opens a seam.
		top: `<path d="M32 7c5 6 10 12 14 20H18c4-8 9-14 14-20z" fill="#7cc8ff"/><path d="M22.5 26c1.8-3.6 3.8-6.6 6.5-10.2" fill="none" stroke="#d9f0ff" stroke-width="2.6" stroke-linecap="round"/>`,
		body: `<path d="M20 22h24c4.4 6 7 11 7 16a19 19 0 0 1-38 0c0-5 2.6-10 7-16z" fill="#7cc8ff"/>`,
		expressions: {
			// Signature breezy winking drop!
			ready: {
				eyes: eye(24.5, 37.8, 3.9, 4.9) + line("M36 38.4q3.6-4.4 7.2 0", 2.7),
				mouth: line("M26.5 46.2q5.5 5 11 0", 2.5),
			},
			// Cheeky splash-focus: both eyes open glancing down-right + playful tongue-out grin + tiny splash drop!
			working: {
				eyes: eye(26, 37.6, 3.7, 4.5) + eye(41, 37.6, 3.7, 4.5),
				mouth: line("M27 46.6q5 2 10 0", 2.3) + `<path d="M33.2 47.4c1.1 4 4.5 3.6 4.7-.2z" fill="#ff9ec7" stroke="${INK}" stroke-width="1.4" stroke-linejoin="round"/>`,
				fx: `<path class="f-dot-1" d="M49 12c1.5 2.2 2.2 3.3 2.2 4.3a2.2 2.2 0 1 1-4.4 0c0-1 .7-2.1 2.2-4.3z" fill="#d9f0ff"/><circle class="f-dot-2" cx="54" cy="9.5" r="1.7" fill="#d9f0ff"/>`,
			},
			// Perky splash: both eyes big & glossy, eager open mouth + splash glints!
			turn: {
				brows: raisedBrows(24.5, 39.5, 29.2, 8),
				eyes: eye(24.5, 36.8, 4.4, 5.4) + eye(39.5, 36.8, 4.4, 5.4),
				mouth: `<path d="M27 45.6q5 6.8 10 0z" fill="${INK}"/>`,
				fx: spark(49.5, 13, "#d9f0ff"),
			},
			// Puddled oops: worried wobbly eyes + watery ripple frown + tiny puddle arc!
			failed: {
				brows: worriedBrows(24.5, 39.5, 31.6, 7.2),
				eyes: eye(23.6, 39, 3.7, 4.3) + eye(38.6, 39, 3.7, 4.3),
				mouth: line("M26.5 48.2q2.8-2.4 5.5 0t5.5 0", 2.3),
				fx: line("M17 59.5q15 2.5 30 0", 2, "#7cc8ff"),
			},
			asleep: {
				eyes: closed("M20.5 38.2q4 3.8 8 0M35.5 38.2q4 3.8 8 0", 2.6),
				mouth: line("M29.5 46.8q2.5 1.8 5 0", 2.3),
				fx: sleepZ(47, 10, "#d9f0ff"),
			},
		},
	},
	boo: {
		name: "Boo",
		looks: "a cream ghost",
		tile: "#3a3526",
		body: `<path d="M13 55V30a19 19 0 0 1 38 0v25l-6.3-6.2L38.3 55 32 48.8 25.7 55l-6.4-6.2z" fill="#efe6cc"/><circle cx="18.5" cy="37.5" r="3.1" fill="#e8a8a0" opacity=".75"/><circle cx="45.5" cy="37.5" r="3.1" fill="#e8a8a0" opacity=".75"/>`,
		expressions: {
			// Playful mischievous ghost smile.
			ready: {
				eyes: eye(25, 30.2, 4, 5.2) + eye(39, 30.2, 4, 5.2),
				mouth: line("M27 39.5q5 4.8 10 0", 2.4),
			},
			// Scheming spooky-thinker: side-peeking eyes, squiggly ghost smirk, floating spirit wisps!
			working: {
				eyes: eye(27, 29.8, 3.8, 4.8) + eye(41, 29.8, 3.8, 4.8),
				mouth: line("M26.5 40.5q2.7 2.8 5.5 0q2.8 2.8 5.5 0", 2.2),
				fx: `<circle class="f-dot-1" cx="49" cy="14" r="2.2" fill="#fff7e0"/><circle class="f-dot-2" cx="53.5" cy="9.5" r="3.1" fill="#fff7e0"/>`,
			},
			// Classic "BOO!" eager surprise: huge eyes + signature round O mouth!
			turn: {
				brows: raisedBrows(25, 39, 20.8, 8),
				eyes: eye(25, 29.2, 4.5, 5.8) + eye(39, 29.2, 4.5, 5.8),
				mouth: oval(32, 41.2, 3.8, 4.6),
				fx: spark(51.5, 11, "#fff7e0"),
			},
			// Comical spooked ghost: big hollow wide O_O eyes + shaky spooky mouth!
			failed: {
				eyes: `<circle cx="25" cy="30.5" r="4.8" fill="#fff" stroke="${INK}" stroke-width="2.2"/><circle cx="39" cy="30.5" r="4.8" fill="#fff" stroke="${INK}" stroke-width="2.2"/>` + dot(25, 30.8, 1.7) + dot(39, 30.8, 1.7),
				mouth: line("M25 42.5q2.3-2.6 4.6 0t4.7 0 4.7 0", 2.3),
			},
			asleep: {
				eyes: closed("M21 30.6q4 3.8 8 0M35 30.6q4 3.8 8 0"),
				mouth: oval(32, 40.5, 2.2, 2.6),
				fx: sleepZ(47.5, 8.5, "#fff7e0"),
			},
		},
	},
	moggy: {
		name: "Moggy",
		looks: "a slate-blue cat",
		tile: "#1e2738",
		top: `<path d="M11 30 13 8 29 20zM53 30 51 8 35 20z" fill="#8fa3c7"/><path d="M15.5 22 16.5 14 23 19zM48.5 22 47.5 14 41 19z" fill="#ffb3cf"/>`,
		body: `<ellipse cx="32" cy="38.5" rx="23" ry="16.8" fill="#8fa3c7"/><path d="M5 41l9 .8M59 41l-9 .8" stroke="#dfe6f3" stroke-width="1.9" stroke-linecap="round"/><path d="M29.6 41.8h4.8L32 44.5z" fill="#ffb3cf"/>`,
		expressions: {
			// Cool golden slit-pupil cat with smug :3 smile.
			ready: {
				eyes: oval(23, 35, 4.6, 5.4, "#f4f7c9") + oval(41, 35, 4.6, 5.4, "#f4f7c9") + oval(23, 35, 1.9, 4.3) + oval(41, 35, 1.9, 4.3) + dot(24, 33.4, 1.1, "#fff") + dot(42, 33.4, 1.1, "#fff"),
				mouth: line("M32 44.5q-3 3.6-6.2 1.2M32 44.5q3 3.6 6.2 1.2", 2),
			},
			// Watching-a-laser-dot cat: bright curious golden eyes locked sideways on a tiny glowing speck!
			working: {
				eyes: oval(23, 35, 4.7, 5.4, "#f4f7c9") + oval(41, 35, 4.7, 5.4, "#f4f7c9") + oval(25.2, 33.5, 2.3, 3.8) + oval(43.2, 33.5, 2.3, 3.8) + dot(26, 32.2, 1.1, "#fff") + dot(44, 32.2, 1.1, "#fff"),
				mouth: line("M32 44.5q-2.6 2.8-5.2 .8M32 44.5q2.6 2.8 5.2 .8", 1.9),
				fx: `<circle class="f-dot-1" cx="54" cy="11.5" r="2.7" fill="#f4f7c9"/>`,
			},
			// Puss-in-Boots dilated big eyes + high perked ears + eager meow!
			turn: {
				top: `<path d="M11 32 12 5.5 29 22zM53 32 52 5.5 35 22z" fill="#8fa3c7"/><path d="M15 23 15.5 11.5 23 20zM49 23 48.5 11.5 41 20z" fill="#ffb3cf"/>`,
				eyes: oval(23, 34.4, 5.4, 6.1, "#f4f7c9") + oval(41, 34.4, 5.4, 6.1, "#f4f7c9") + dot(23, 34.2, 3.9) + dot(41, 34.2, 3.9) + dot(24.5, 32.4, 1.6, "#fff") + dot(42.5, 32.4, 1.6, "#fff"),
				mouth: `<path d="M28 45.6q4 5.8 8 0z" fill="${INK}"/>`,
				fx: spark(53.5, 10.5, "#dfe6f3"),
			},
			// Classic "I meant to do that" embarrassed cat: drooped ears, one squint-eye + one wide eye, flat cat mouth.
			failed: {
				top: `<path d="M11 31 9.5 13 29 21zM53 31 54.5 13 35 21z" fill="#8fa3c7"/><path d="M15 24 14 16.5 23 20zM49 24 50 16.5 41 20z" fill="#ffb3cf"/>`,
				eyes: line("M18.5 35.5q4.5-2.6 9 .6", 2.5) + oval(41, 35.2, 4.6, 5.2, "#f4f7c9") + dot(39.8, 36.2, 2.7) + dot(40.7, 35.2, 1, "#fff"),
				mouth: line("M27.5 48q4.5-2.2 9 0", 2.1),
			},
			// Purring asleep cat!
			asleep: {
				top: `<path d="M11 31 9.5 13 29 21zM53 31 54.5 13 35 21z" fill="#8fa3c7"/><path d="M15 24 14 16.5 23 20zM49 24 50 16.5 41 20z" fill="#ffb3cf"/>`,
				eyes: closed("M18.5 35.6q4.5 4 9 0M36.5 35.6q4.5 4 9 0"),
				mouth: line("M32 44.5q-2.8 3-5.5 1M32 44.5q2.8 3 5.5 1", 1.9),
				fx: sleepZ(49, 10, "#dfe6f3"),
			},
		},
	},
	prof: {
		name: "Prof",
		looks: "lavender with round glasses",
		tile: "#2a2944",
		top: `<path d="M24 18q2-11 9-10-3 3-1 8 5-8 10-4-5 1-6 7z" fill="#8d89d1"/>`,
		body: `<rect x="11" y="15" width="42" height="40" rx="20" fill="#b8b5e6"/><circle cx="23.5" cy="33.5" r="7.5" fill="#fff" stroke="${INK}" stroke-width="2.4"/><circle cx="40.5" cy="33.5" r="7.5" fill="#fff" stroke="${INK}" stroke-width="2.4"/><path d="M31 33.5h2M16 32.5l-4-2M48 32.5l4-2" stroke="${INK}" stroke-width="2.4" stroke-linecap="round"/>`,
		expressions: {
			// Kind knowing scholar.
			ready: {
				eyes: dot(23.8, 33.6, 3.1) + dot(40.8, 33.6, 3.1) + dot(24.9, 32.4, 1.1, "#fff") + dot(41.9, 32.4, 1.1, "#fff"),
				mouth: line("M26.8 46q5.2 4.2 10.4 0", 2.4),
			},
			// Deep in the books: reading down-right through gleaming lenses + scholarly hmm!
			working: {
				eyes: dot(25.6, 35.4, 2.9) + dot(42.6, 35.4, 2.9) + line("M19 30.2l3.8-2.6M36 30.2l3.8-2.6", 2, "#b5c7ff"),
				mouth: line("M28 46.6q4 1.6 8-.8", 2.3),
				fx: `<circle class="f-dot-1" cx="49" cy="12" r="2" fill="#e4e2ff"/><circle class="f-dot-2" cx="53.5" cy="8.5" r="2.9" fill="#e4e2ff"/>`,
			},
			// "Aha!" peering eagerly over spectacles with raised brows + lightbulb-style glint!
			turn: {
				brows: raisedBrows(23.5, 40.5, 21.8, 9.5),
				eyes: dot(23.5, 31.2, 3.5) + dot(40.5, 31.2, 3.5) + dot(24.7, 29.8, 1.3, "#fff") + dot(41.7, 29.8, 1.3, "#fff"),
				mouth: `<path d="M27.5 45.6q4.5 5.8 9 0z" fill="${INK}"/>`,
				fx: spark(51.5, 10, "#fff0a8"),
			},
			// Classic dizzy cartoon professor: concentric swirl-rings inside the glasses + crooked frown!
			failed: {
				eyes: `<circle cx="23.5" cy="33.5" r="4.3" fill="none" stroke="${INK}" stroke-width="1.9"/><circle cx="23.5" cy="33.5" r="1.5" fill="${INK}"/><circle cx="40.5" cy="33.5" r="4.3" fill="none" stroke="${INK}" stroke-width="1.9"/><circle cx="40.5" cy="33.5" r="1.5" fill="${INK}"/>`,
				mouth: line("M27 48q2.5-2.4 5 0t5 0", 2.3),
			},
			asleep: {
				eyes: closed("M19.5 34q4 3.4 8 0M36.5 34q4 3.4 8 0", 2.3),
				mouth: line("M29.5 46.5q2.5 1.8 5 0", 2.2),
				fx: sleepZ(47.5, 8, "#e4e2ff"),
			},
		},
	},
	ember: {
		name: "Ember",
		looks: "a tangerine flame",
		tile: "#421c10",
		// Flame crowns overlap deep into the rounded oval body (to y=32) so turn's perk never opens a seam or flat shoulders.
		top: `<path d="M33 6c-2 6 3 9 6 14 2-3 5-5 7-5 0 5-1 8 2.5 15.5H15.5c1.5-5 3.5-8.5 3-12 3 1 5 3 6.5 6 1-7 4-13.5 8-18.5z" fill="#ff873d"/>`,
		body: `<ellipse cx="32" cy="38.5" rx="19.5" ry="18.5" fill="#ff873d"/><path d="M32 24c6 6 12 11 12 18a12 12 0 0 1-24 0c0-7 6-12 12-18z" fill="#ffe299" opacity=".62"/><circle cx="18.5" cy="43.5" r="3" fill="#ff542e" opacity=".48"/><circle cx="45.5" cy="43.5" r="3" fill="#ff542e" opacity=".48"/>`,
		expressions: {
			// Warm spirited campfire flame.
			ready: {
				eyes: eye(24, 38, 3.9, 4.7) + eye(40, 38, 3.9, 4.7),
				mouth: line("M26.8 46.2q5.2 4.6 10.4 0", 2.4),
			},
			// Stoked & crackling: tall lively flame + rising golden sparks + upbeat grin!
			working: {
				top: `<path d="M33 4.5c-2 6.5 3 9.5 6 15 2-3.5 5-5.5 7.5-5.5 0 5-1 8.5 2 16.5H15.5c1.5-5 3.5-9 3-12.5 3 1 5 3.5 6.5 6.5 1-7.5 4.5-15 8-20z" fill="#ff873d"/>`,
				eyes: eye(25.6, 37, 3.8, 4.5) + eye(41.6, 37, 3.8, 4.5),
				mouth: line("M27.5 46.6q4.5 2.8 9-.6", 2.4),
				fx: `<circle class="f-dot-1" cx="48.5" cy="14" r="2.1" fill="#ffe299"/><circle class="f-dot-2" cx="53" cy="9" r="2.8" fill="#ffe299"/><circle class="f-dot-3" cx="15" cy="11" r="1.9" fill="#ffe299"/>`,
			},
			// Blazing bright & eager!
			turn: {
				top: `<path d="M33 4.5c-2 6.5 3 9.5 6 15 2-3.5 5-5.5 7.5-5.5 0 5-1 8.5 2 16.5H15.5c1.5-5 3.5-9 3-12.5 3 1 5 3.5 6.5 6.5 1-7.5 4.5-15 8-20z" fill="#ff873d"/>`,
				brows: raisedBrows(24, 40, 29, 8),
				eyes: eye(24, 37.2, 4.5, 5.3) + eye(40, 37.2, 4.5, 5.3),
				mouth: `<path d="M27 45.4q5 6.8 10 0z" fill="${INK}"/><path d="M29.6 48q2.4 1.8 4.8 0" fill="none" stroke="#ff5e3a" stroke-width="1.8" stroke-linecap="round"/>`,
				fx: spark(51.5, 10.5, "#ffe299"),
			},
			// Fizzled out with two soft gray smoke puffs drifting off a smooth low flame!
			failed: {
				top: `<path d="M32 14.5c6 5 12 9.5 15.5 16H16.5c3.5-6.5 9.5-11 15.5-16z" fill="#ff873d"/>`,
				brows: worriedBrows(24, 40, 31.4, 7.6),
				eyes: eye(24, 38.6, 3.6, 4.2, 1.2, -1.6) + eye(40, 38.6, 3.6, 4.2, 1.2, -1.6),
				mouth: line("M27.5 48q4.5-2.6 9 0", 2.3),
				fx: `<circle cx="35.5" cy="11" r="3" fill="#cfc1b6" opacity=".82"/><circle cx="41.5" cy="7.5" r="2.2" fill="#cfc1b6" opacity=".62"/>`,
			},
			asleep: {
				top: `<path d="M32 15.5c6 4.5 11.5 9 15 15H17c3.5-6 9-10.5 15-15z" fill="#ff873d"/>`,
				eyes: closed("M19.8 39q4.2 3.8 8.4 0M35.8 39q4.2 3.8 8.4 0"),
				mouth: line("M29.5 47q2.5 1.8 5 0", 2.2),
				fx: sleepZ(47.5, 9, "#ffe299"),
			},
		},
	},
	kero: {
		name: "Kero",
		looks: "a lime-green frog",
		tile: "#173317",
		body: `<circle cx="20.5" cy="23.5" r="10.5" fill="#a8e05f"/><circle cx="43.5" cy="23.5" r="10.5" fill="#a8e05f"/><ellipse cx="32" cy="40.5" rx="23" ry="15.2" fill="#a8e05f"/><ellipse cx="32" cy="48.5" rx="14" ry="6.8" fill="#ddf7b8" opacity=".78"/><circle cx="15.5" cy="42" r="3.4" fill="#ff9eb5" opacity=".72"/><circle cx="48.5" cy="42" r="3.4" fill="#ff9eb5" opacity=".72"/>`,
		expressions: {
			// Classic big-grin chill frog.
			ready: {
				eyes: dot(20.5, 23.5, 6.2, "#fff") + dot(43.5, 23.5, 6.2, "#fff") + dot(20.5, 23.5, 3.6) + dot(43.5, 23.5, 3.6) + dot(21.8, 22.1, 1.3, "#fff") + dot(44.8, 22.1, 1.3, "#fff"),
				mouth: line("M22 41.8q10 6.8 20 0", 2.6),
			},
			// Tracking a tiny glowing firefly dot! Eyes aimed right up at the firefly + cute pursed frog o!
			working: {
				eyes: dot(20.5, 23.5, 6.2, "#fff") + dot(43.5, 23.5, 6.2, "#fff") + dot(23, 21.8, 3.4) + dot(46, 21.8, 3.4) + dot(24.1, 20.6, 1.2, "#fff") + dot(47.1, 20.6, 1.2, "#fff"),
				mouth: oval(32, 43, 3.2, 2.5),
				fx: `<circle class="f-dot-1" cx="54" cy="10.5" r="2.8" fill="#fff29c"/><circle class="f-dot-2" cx="49" cy="14" r="1.4" fill="#ddf7b8"/>`,
			},
			// Big joyful RIBBIT!
			turn: {
				eyes: dot(20.5, 23, 6.9, "#fff") + dot(43.5, 23, 6.9, "#fff") + dot(20.5, 22.6, 4.4) + dot(43.5, 22.6, 4.4) + dot(22.1, 20.9, 1.6, "#fff") + dot(45.1, 20.9, 1.6, "#fff"),
				mouth: `<path d="M23 41q9 9.2 18 0z" fill="${INK}"/><path d="M27.5 45.2q4.5 2.6 9 0" fill="none" stroke="#ff9eb5" stroke-width="2.1" stroke-linecap="round"/>`,
				fx: spark(53.5, 9.5, "#ddf7b8"),
			},
			// Comically goofy deflated frog: slightly wall-eyed/uneven pupils + big rubbery squiggle frown!
			failed: {
				eyes: dot(20.5, 23.5, 6.1, "#fff") + dot(43.5, 23.5, 6.1, "#fff") + dot(18.5, 25, 3.2) + dot(45.5, 25, 3.2) + dot(19.5, 23.9, 1.1, "#fff") + dot(46.5, 23.9, 1.1, "#fff"),
				mouth: line("M22.5 45.5q4.8-3.4 9.5 0t9.5 0", 2.5),
			},
			asleep: {
				eyes: closed("M15.8 24q4.7 4 9.4 0M38.8 24q4.7 4 9.4 0"),
				mouth: line("M27.5 43.2q4.5 2.2 9 0", 2.3),
				fx: sleepZ(49, 7, "#ddf7b8"),
			},
		},
	},
	cub: {
		name: "Cub",
		looks: "a caramel bear",
		tile: "#382312",
		top: `<circle cx="15" cy="18" r="9" fill="#d69358"/><circle cx="49" cy="18" r="9" fill="#d69358"/><circle cx="15" cy="18" r="4.6" fill="#945b2b"/><circle cx="49" cy="18" r="4.6" fill="#945b2b"/>`,
		body: `<ellipse cx="32" cy="36.5" rx="22" ry="19.5" fill="#d69358"/><ellipse cx="32" cy="43.5" rx="10.8" ry="8.2" fill="#fbf0dc"/><ellipse cx="32" cy="40.5" rx="3.3" ry="2.3" fill="${INK}"/><circle cx="16.5" cy="40" r="3" fill="#e07a5f" opacity=".42"/><circle cx="47.5" cy="40" r="3" fill="#e07a5f" opacity=".42"/>`,
		expressions: {
			// Wholesome cozy caramel bear.
			ready: {
				eyes: eye(22.5, 33, 3.8, 4.6) + eye(41.5, 33, 3.8, 4.6),
				mouth: line("M27.8 45.2q4.2 3.8 8.4 0", 2.3),
			},
			// Tinkering bear: clearly glancing up-right in thought with tiny tongue-tip & clear corner dots off the ear!
			working: {
				eyes: eye(25, 31.6, 3.7, 4.4) + eye(44, 31.6, 3.7, 4.4),
				mouth: line("M28 45.6q4 1.6 8 0", 2.2) + `<path d="M33.2 46.2c.9 3.4 3.8 3.2 4-.2z" fill="#ff9ec7" stroke="${INK}" stroke-width="1.3" stroke-linejoin="round"/>`,
				fx: `<circle class="f-dot-1" cx="55.5" cy="8.2" r="1.9" fill="#fbf0dc"/><circle class="f-dot-2" cx="59" cy="4.8" r="2.3" fill="#fbf0dc"/>`,
			},
			// Eager puppy-bear with perked round ears!
			turn: {
				top: `<circle cx="15" cy="16.2" r="9" fill="#d69358"/><circle cx="49" cy="16.2" r="9" fill="#d69358"/><circle cx="15" cy="16.2" r="4.6" fill="#945b2b"/><circle cx="49" cy="16.2" r="4.6" fill="#945b2b"/>`,
				brows: raisedBrows(22.5, 41.5, 24.4, 8),
				eyes: eye(22.5, 32.4, 4.3, 5.2) + eye(41.5, 32.4, 4.3, 5.2),
				mouth: `<path d="M27.5 44.6q4.5 5.8 9 0z" fill="${INK}"/>`,
				fx: spark(53.5, 9.5, "#fbf0dc"),
			},
			// Bashful "aw shucks" bear: drooped ears, rosy cheeks, sweet tilted brows!
			failed: {
				top: `<circle cx="14.2" cy="20" r="8.8" fill="#d69358"/><circle cx="49.8" cy="20" r="8.8" fill="#d69358"/><circle cx="14.2" cy="20" r="4.4" fill="#945b2b"/><circle cx="49.8" cy="20" r="4.4" fill="#945b2b"/>`,
				brows: worriedBrows(22.5, 41.5, 26.8, 7.6),
				eyes: eye(21.4, 34.4, 3.5, 4.1, 1.1, -1.2) + eye(40.4, 34.4, 3.5, 4.1, 1.1, -1.2),
				mouth: line("M27.8 47.4q4.2-2.6 8.4 0", 2.2),
			},
			// Hibernating bear!
			asleep: {
				top: `<circle cx="14.5" cy="19.5" r="8.8" fill="#d69358"/><circle cx="49.5" cy="19.5" r="8.8" fill="#d69358"/><circle cx="14.5" cy="19.5" r="4.4" fill="#945b2b"/><circle cx="49.5" cy="19.5" r="4.4" fill="#945b2b"/>`,
				eyes: closed("M18.2 33.8q4.3 3.8 8.6 0M37.2 33.8q4.3 3.8 8.6 0"),
				mouth: oval(32, 46, 2.1, 2.3),
				fx: sleepZ(49, 7, "#fbf0dc"),
			},
		},
	},
	shroom: {
		name: "Shroom",
		looks: "a berry-capped toadstool",
		tile: "#3a1929",
		top: `<path d="M8 29C8 14 19 7 32 7s24 7 24 22c-8 2.2-16 3-24 3s-16-.8-24-3z" fill="#d95b8c"/><circle cx="20" cy="19" r="4.3" fill="#fff0e6"/><circle cx="35" cy="13.5" r="3.4" fill="#fff0e6"/><circle cx="46" cy="21" r="3.8" fill="#fff0e6"/>`,
		body: `<rect x="13" y="25" width="38" height="31" rx="14" fill="#f5ead4"/><circle cx="18.5" cy="46.5" r="2.9" fill="#f09cb8" opacity=".72"/><circle cx="45.5" cy="46.5" r="2.9" fill="#f09cb8" opacity=".72"/>`,
		expressions: {
			// Sweet forest toadstool peeking from beneath its spotted cap.
			ready: {
				eyes: eye(24.5, 41, 3.8, 4.6) + eye(39.5, 41, 3.8, 4.6),
				mouth: line("M27.5 48.5q4.5 4 9 0", 2.4),
			},
			// Spore-magic pondering: glowing spore motes drifting beside/under the cap (never mistakable for cap spots).
			working: {
				eyes: eye(26.2, 40.4, 3.6, 4.4) + eye(41.2, 40.4, 3.6, 4.4),
				mouth: line("M28.5 49q3.5 1.8 7-.6", 2.2),
				fx: `<circle class="f-dot-1" cx="10" cy="36.5" r="2.1" fill="#fff0e6"/><circle class="f-dot-2" cx="54" cy="35.5" r="2.4" fill="#fff0e6"/><circle class="f-dot-3" cx="52" cy="43.5" r="1.7" fill="#fff0e6"/>`,
			},
			// Cap pops up excitedly revealing wide bright eyes & open smile!
			turn: {
				top: `<path d="M8 25.5C8 11 19 4.5 32 4.5s24 6.5 24 21c-8 2.2-16 3-24 3s-16-.8-24-3z" fill="#d95b8c"/><circle cx="20" cy="16" r="4.3" fill="#fff0e6"/><circle cx="35" cy="10.5" r="3.4" fill="#fff0e6"/><circle cx="46" cy="18" r="3.8" fill="#fff0e6"/>`,
				brows: raisedBrows(24.5, 39.5, 33, 7.6),
				eyes: eye(24.5, 40.2, 4.3, 5.1) + eye(39.5, 40.2, 4.3, 5.1),
				mouth: `<path d="M27.5 47.8q4.5 6 9 0z" fill="${INK}"/>`,
				fx: spark(53, 9.5, "#fff0e6"),
			},
			// Hides shyly deep under its cap! Cap pulled down low over peeking eyes!
			failed: {
				top: `<path d="M7.5 36.5C7.5 21 18.5 14 32 14s24.5 7 24.5 22.5c-8 2.2-16 3-24.5 3s-16.5-.8-24.5-3z" fill="#d95b8c"/><circle cx="20" cy="26.5" r="4.3" fill="#fff0e6"/><circle cx="35" cy="21" r="3.4" fill="#fff0e6"/><circle cx="46" cy="28.5" r="3.8" fill="#fff0e6"/>`,
				eyes: eye(24.5, 43.5, 3.6, 4.1) + eye(39.5, 43.5, 3.6, 4.1),
				mouth: line("M28 50.8q4-2.2 8 0", 2.2),
			},
			// Cap tucked cozy over peacefully closed eyes!
			asleep: {
				top: `<path d="M8 32.5C8 17.5 19 10.5 32 10.5s24 7 24 22c-8 2.2-16 3-24 3s-16-.8-24-3z" fill="#d95b8c"/><circle cx="20" cy="22.5" r="4.3" fill="#fff0e6"/><circle cx="35" cy="17" r="3.4" fill="#fff0e6"/><circle cx="46" cy="24.5" r="3.8" fill="#fff0e6"/>`,
				eyes: closed("M20.5 43.2q4 3.4 8 0M35.5 43.2q4 3.4 8 0"),
				mouth: line("M29.5 49.8q2.5 1.6 5 0", 2.2),
				fx: sleepZ(49, 8.5, "#fff0e6"),
			},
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
	const parts = face.expressions[expression];
	const top = parts.top ?? face.top ?? "";
	const brows = parts.brows ?? "";
	const fx = parts.fx ?? "";
	// Shroom's cap sits in front of the stem; every other character's top (ears, antenna, hair, flame tip) sits behind the body.
	const head =
		id === "shroom"
			? `<g class="f-body">${face.body}</g><g class="f-top">${top}</g>`
			: `<g class="f-top">${top}</g><g class="f-body">${face.body}</g>`;
	const browLayer = brows ? `<g class="f-brows">${brows}</g>` : "";
	return `<rect width="64" height="64" rx="15" fill="${face.tile}"/>${head}${browLayer}<g class="f-eyes">${parts.eyes}</g><g class="f-mouth">${parts.mouth}</g><g class="f-fx">${fx}</g>`;
}

/** A face as a whole SVG file (the contact sheet, tests). */
export function faceSvg(id: FaceId, expression: FaceExpression): string {
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${faceInner(id, expression)}</svg>`;
}

/** The picker's label for a face: its name and what it looks like. */
export function faceLabel(id: FaceId): string {
	return `${FACES[id].name}, ${FACES[id].looks}`;
}
