/**
 * The computed styles of every element, before and after a CSS change: the proof a refactor that moves rules (folding
 * a selector's definitions, giving a component one home) changes nothing, stronger than screenshots. A screenshot
 * sees a page at rest; this reads every element's computed value of every property, its ::before and ::after, and each
 * control again while hovered, focused from the keyboard and pressed (Chromium's forced pseudo-states, on the control
 * and its ancestors, as a real pointer or focus sets them).
 *
 *   node scripts/visual-styles.ts guide <out> [root]     the styleguide's pages, light and dark, at 1280px and at 390px
 *                                                        on touch (the states at 1280px), drawn by root's stylesheet
 *   node scripts/visual-styles.ts routes <out> [root]    the running app's routes (scripts/visual-routes.ts: VISUAL_URL,
 *                                                        VISUAL_TOKEN, VISUAL_PROJECT), read from a still copy of each
 *                                                        page's DOM with root's stylesheet; the copies are written to
 *                                                        <out>/dom, and VISUAL_DOM=<that folder> reads the same copies
 *                                                        again, so a second run compares the same elements
 *   node scripts/visual-styles.ts diff <a> <b>           what differs: each property, how many elements, and where;
 *                                                        exits 3 if anything does
 *
 * Transitions are finished and loops stopped at their start before a read, so a value is never caught mid-way.
 * Custom properties aren't read (what they hold reaches the screen through the properties that read them), nor a
 * caret's colour; layout values are, so a box that grows or moves shows. An element in one run only is the pages'
 * data, said and not counted; a ::before or ::after in one run only is the stylesheet's, and counted. What it can't
 * see: a state the page doesn't reach (a dialog open, an approval waiting, a running job) unless the DOM has it, and
 * states at phone size (read at rest only). Local only, like the route shots.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { chromium, type Browser, type CDPSession, type Page } from "playwright";
import { FACES, open, PAGES, SIZES, withLocalFonts } from "./visual.ts";
import { bundledCss, openRoute, projectRoute, ROUTES } from "./visual-routes.ts";

const SELF_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
/** What a state is: the pseudo-classes forced on the control, and on each of its ancestors. */
const STATES: Record<string, { self: string[]; up: string[] }> = {
	hover: { self: ["hover"], up: ["hover"] },
	focus: { self: ["focus", "focus-visible"], up: ["focus-within"] },
	active: { self: ["active", "hover"], up: ["active", "hover"] },
};
/** The controls whose states are read: what a pointer or Tab reaches. */
const CONTROLS = 'a[href], button, input, select, textarea, summary, label, [role="button"], [role="tab"], [role="switch"], [role="option"], [role="menuitem"], [tabindex]:not([tabindex="-1"])';
/**
 * One snapshot: element key → its values, in PROPS order, joined; a pseudo-element is the key plus "::before". A
 * state's snapshot holds only what the state changes from rest: "i=value" pairs for the properties that moved.
 */
type Snapshot = Record<string, string>;

/** In the page: the properties read (every longhand Chromium computes, but those that follow the clock or a caret). */
function propsInPage(): string[] {
	const skip = /^(?:caret-color|-webkit-locale|animation-play-state|will-change|content-visibility|view-transition-.*)$/;
	// Custom properties are left out: what they hold reaches the screen through the properties that read them.
	return [...getComputedStyle(document.documentElement)].filter((p) => !p.startsWith("--") && !skip.test(p)).sort();
}

/** In the page: marks every element with its index (for the CDP node ids), and returns its stable key. */
function snapshotInPage([props, scope, control]: [string[], number | null, number?]): Snapshot {
	const out: Snapshot = {};
	const all = [...document.querySelectorAll("body *")] as Element[];
	const root = scope === null ? document.body : all[scope]!;
	const keyOf = (el: Element): string => {
		const parts: string[] = [];
		for (let e: Element | null = el; e && e !== document.body; e = e.parentElement) {
			if (e.id) {
				parts.unshift(`#${e.id}`);
				break;
			}
			const same = e.parentElement ? [...e.parentElement.children].filter((c) => c.tagName === e!.tagName) : [e];
			parts.unshift(`${e.tagName.toLowerCase()}${same.length > 1 ? `:${same.indexOf(e) + 1}` : ""}`);
		}
		return parts.join(">");
	};
	const read = (cs: CSSStyleDeclaration) => props.map((p) => cs.getPropertyValue(p).replace(/\s+/g, " ")).join("\u0001");
	if (control !== undefined) out["\u0000control"] = keyOf(all[control]!);
	for (const el of [root, ...root.querySelectorAll("*")]) {
		if (el === document.body && scope !== null) continue;
		const k = keyOf(el);
		out[k] = read(getComputedStyle(el));
		for (const pe of ["::before", "::after"]) {
			const cs = getComputedStyle(el, pe);
			if (cs.content !== "none" && cs.content !== "normal") out[`${k}${pe}`] = read(cs);
		}
	}
	return out;
}

/** Finishes every transition and finite animation, and stops each loop at its start, so a read sees where it rests. */
async function settle(p: Page) {
	await p.evaluate(async () => {
		await new Promise((r) => requestAnimationFrame(() => r(null)));
		for (const a of document.getAnimations()) {
			try {
				a.finish();
			} catch {
				a.pause();
				a.currentTime = 0;
			}
		}
	});
}

/** The page at rest, then each control in each state: the control's own corner of the page (its row, its card). */
async function capture(p: Page, withStates: boolean): Promise<Record<string, Snapshot>> {
	await settle(p);
	const props = await p.evaluate(propsInPage);
	const out: Record<string, Snapshot> = { rest: await p.evaluate(snapshotInPage, [props, null] as [string[], null]), props: Object.fromEntries(props.map((p, i) => [String(i), p])) };
	if (!withStates) return out;
	const cdp: CDPSession = await p.context().newCDPSession(p);
	await cdp.send("DOM.enable");
	await cdp.send("CSS.enable");
	const { root } = await cdp.send("DOM.getDocument", { depth: -1 });
	const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: "body *" });
	// Each control, and the ancestors a real pointer or focus would set too; the corner read is the nearest ancestor
	// holding at most 150 elements (a row, a card), so a hover that restyles a sibling (.row:hover .icon) shows.
	const plan = await p.evaluate((sel) => {
		const all = [...document.querySelectorAll("body *")];
		const index = new Map(all.map((el, i) => [el, i]));
		return all
			.map((el, i) => ({ el, i }))
			.filter(({ el }) => {
				if (!el.matches(sel)) return false;
				const r = el.getBoundingClientRect();
				return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
			})
			.map(({ el, i }) => {
				const up: number[] = [];
				for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) up.push(index.get(a)!);
				let corner = el;
				while (corner.parentElement && corner.parentElement !== document.body && corner.parentElement.querySelectorAll("*").length <= 150) corner = corner.parentElement;
				return { i, up, corner: index.get(corner)! };
			});
	}, CONTROLS);
	for (const [state, { self, up }] of Object.entries(STATES)) {
		const snap: Snapshot = {};
		for (const c of plan) {
			const force = (i: number, classes: string[]) => cdp.send("CSS.forcePseudoState", { nodeId: nodeIds[i]!, forcedPseudoClasses: classes });
			await force(c.i, self);
			for (const a of c.up) await force(a, up);
			await settle(p);
			const read = await p.evaluate(snapshotInPage, [props, c.corner, c.i] as [string[], number, number]);
			// A control is named by its place in the page, as every element is. Only what the state changed from rest
			// is kept: it is what the state draws, and it keeps a run's files small.
			const name = read["\u0000control"]!;
			delete read["\u0000control"];
			for (const [k, v] of Object.entries(read)) {
				// An element that came after the page was read at rest (the data still arriving) has nothing to compare;
				// a ::before or ::after the state draws (none at rest) is compared whole.
				if (out.rest![k] === undefined && !/::(?:before|after)$/.test(k)) continue;
				const was = out.rest![k]?.split("\u0001") ?? [];
				const now = v.split("\u0001");
				const moved = now.flatMap((x, i) => (was[i] === x ? [] : [`${i}=${x}`]));
				if (moved.length) snap[`${name} ⟩ ${k}`] = moved.join("\u0001");
			}
			await force(c.i, []);
			for (const a of c.up) await force(a, []);
		}
		out[state] = snap;
	}
	await cdp.detach();
	return out;
}

function save(out: string, name: string, data: Record<string, Snapshot>) {
	writeFileSync(join(out, `${name}.json.gz`), gzipSync(JSON.stringify(data)));
}

export async function guide(out: string, root = SELF_ROOT): Promise<string[]> {
	mkdirSync(out, { recursive: true });
	const browser: Browser = await chromium.launch();
	const written: string[] = [];
	try {
		for (const page of PAGES)
			for (const theme of ["light", "dark"])
				for (const size of Object.keys(SIZES) as (keyof typeof SIZES)[]) {
					const p = await open(browser, root, page, theme, size);
					save(out, `${page}--${theme}-${size}`, await capture(p, size === "desk"));
					written.push(`${page}--${theme}-${size}`);
					await p.close();
				}
	} finally {
		await browser.close();
	}
	return written;
}

export async function routes(out: string, root = SELF_ROOT): Promise<string[]> {
	mkdirSync(join(out, "dom"), { recursive: true });
	const url = process.env.VISUAL_URL ?? "http://localhost:8787";
	const token = process.env.VISUAL_TOKEN ?? "dev";
	const domDir = process.env.VISUAL_DOM;
	const css = await bundledCss(root);
	const project = domDir ? undefined : await projectRoute(url, token);
	const names = domDir
		? readdirSync(domDir).filter((f) => f.endsWith(".html")).map((f) => f.replace(/\.html$/, ""))
		: Object.keys(project ? { ...ROUTES, project } : ROUTES).flatMap((n) => ["light", "dark"].flatMap((t) => ["desk", "phone"].map((s) => `${n}--${t}-${s}`)));
	const hashes: Record<string, string> = project ? { ...ROUTES, project } : ROUTES;
	const browser = await chromium.launch();
	const written: string[] = [];
	try {
		for (const key of names) {
			const [, name, theme, size] = /^(.+)--(light|dark)-(desk|phone)$/.exec(key)! as unknown as [string, string, string, "desk" | "phone"];
			// A live page keeps changing (a chat's rows, a machine's state): its DOM is read once, then each stylesheet is
			// read against that still copy, its scripts gone.
			let html: string;
			if (domDir) html = readFileSync(join(domDir, `${key}.html`), "utf8");
			else {
				const live = await openRoute(browser, { url, token, css, name, hash: hashes[name]!, theme, size, reducedMotion: "no-preference" });
				html = await live.evaluate(() => {
					// What React sets as properties, written back as attributes so the copy keeps it: a ticked box, a
					// field's value, a picked option.
					for (const el of document.querySelectorAll("input")) {
						if (el.checked) el.setAttribute("checked", "");
						else el.removeAttribute("checked");
						if (el.type !== "checkbox" && el.type !== "radio" && el.value) el.setAttribute("value", el.value);
					}
					for (const el of document.querySelectorAll("textarea")) el.textContent = el.value;
					for (const el of document.querySelectorAll("option")) el.toggleAttribute("selected", el.selected);
					for (const el of document.querySelectorAll("script, link[rel='modulepreload']")) el.remove();
					for (const el of document.querySelectorAll("link[rel='stylesheet']")) if (/\/app\/style/.test(el.getAttribute("href") ?? "")) el.setAttribute("data-visual-style", "");
					return `<!doctype html>${document.documentElement.outerHTML}`;
				});
				await live.close();
			}
			writeFileSync(join(out, "dom", `${key}.html`), html);
			const { width, height, touch } = SIZES[size];
			const p = await browser.newPage({ viewport: { width, height: size === "desk" ? 800 : height }, deviceScaleFactor: 1, hasTouch: touch, isMobile: touch, reducedMotion: "no-preference" });
			await withLocalFonts(p);
			const page = html.replace(/<link[^>]*data-visual-style[^>]*>/, () => `<style>${css}</style>`);
			if (page === html) throw new Error(`${key}: no app stylesheet in the page to swap (its URL no longer matches?)`);
			await p.route(`${url}/__visual-styles`, (r) => r.fulfill({ body: page, contentType: "text/html" }));
			await p.goto(`${url}/__visual-styles`, { waitUntil: "load" });
			const missing = await p.evaluate(async (faces) => {
				await document.fonts.ready;
				await Promise.all(faces.map((f) => document.fonts.load(f)));
				return faces.filter((f) => !document.fonts.check(f));
			}, FACES);
			if (missing.length) throw new Error(`${key}: fonts not loaded: ${missing.join(", ")}`);
			save(out, key, await capture(p, size === "desk"));
			written.push(key);
			await p.close();
		}
	} finally {
		await browser.close();
	}
	return written;
}

/** What differs between two runs: by property, with how many elements and the first few, per page and state. */
export function diff(a: string, b: string): { lines: string[]; count: number; dom: number } {
	const names = [...new Set([...readdirSync(a), ...readdirSync(b)])].filter((n) => n.endsWith(".json.gz")).sort();
	const lines: string[] = [];
	let count = 0;
	let dom = 0;
	for (const name of names) {
		let da: Record<string, Snapshot>;
		let db: Record<string, Snapshot>;
		try {
			da = JSON.parse(gunzipSync(readFileSync(join(a, name))).toString());
			db = JSON.parse(gunzipSync(readFileSync(join(b, name))).toString());
		} catch {
			lines.push(`${name}: in one run only`);
			count++;
			continue;
		}
		const props = Object.values(da.props ?? db.props ?? {});
		const propsB = Object.values(db.props ?? da.props ?? {});
		if (props.join() !== propsB.join()) throw new Error(`${name}: the two runs read different properties (another Chromium?)`);
		for (const state of [...new Set([...Object.keys(da), ...Object.keys(db)])].filter((s) => s !== "props")) {
			da[state] ??= {};
			const sa = da[state]!;
			const sb = db[state] ?? {};
			const byProp = new Map<string, string[]>();
			for (const k of new Set([...Object.keys(sa), ...Object.keys(sb)])) {
				if (sa[k] === sb[k]) continue;
				// A state that changes nothing on one side and something on the other: compare against "nothing".
				if (state !== "rest" && (sa[k] === undefined || sb[k] === undefined)) {
					sa[k] ??= "";
					sb[k] ??= "";
				}
				// A ::before or ::after in one run only: the stylesheet gave or took its content. Counted.
				if ((sa[k] === undefined || sb[k] === undefined) && /::(?:before|after)$/.test(k)) {
					const what = sa[k] === undefined ? "(::before or ::after added)" : "(::before or ::after removed)";
					byProp.set(what, [...(byProp.get(what) ?? []), k]);
					continue;
				}
				// An element in one run only: the page's data moved (a chat row arrived), not the stylesheet. Said, not
				// counted; its siblings after it are then compared by their new places.
				if (sa[k] === undefined || sb[k] === undefined) {
					dom++;
					continue;
				}
				// Rest holds every value in order; a state holds "i=value" pairs for what it changed.
				const parse = (s: string) => (s === "" ? [] : state === "rest" ? s.split("\u0001").map((v, i) => [String(i), v] as const) : s.split("\u0001").map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)] as const));
				const ma = new Map(parse(sa[k]!));
				const mb = new Map(parse(sb[k]!));
				for (const i of new Set([...ma.keys(), ...mb.keys()])) {
					const [va, vb] = [ma.get(i) ?? "(rest)", mb.get(i) ?? "(rest)"];
					if (va !== vb) byProp.set(props[Number(i)]!, [...(byProp.get(props[Number(i)]!) ?? []), `${k}: ${va} → ${vb}`]);
				}
			}
			for (const [prop, where] of byProp) {
				count += where.length;
				lines.push(`${name.replace(".json.gz", "")} ${state} ${prop}: ${where.length} (${where.slice(0, 3).join(" | ")})`);
			}
		}
	}
	return { lines, count, dom };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [cmd, ...args] = process.argv.slice(2);
	if (cmd === "guide" || cmd === "routes") {
		const done = await (cmd === "guide" ? guide : routes)(resolve(args[0] ?? `/tmp/visual/styles-${cmd}`), args[1] ? resolve(args[1]) : SELF_ROOT);
		console.log(`${done.length} pages read`);
	} else if (cmd === "diff") {
		const { lines, count, dom } = diff(resolve(args[0]!), resolve(args[1]!));
		for (const l of lines) console.log(l);
		if (dom) console.log(`${dom} elements are in one run only (the pages' data differs between the runs; not counted)`);
		console.log(count ? `${count} computed values differ` : "no computed value differs");
		process.exit(count ? 3 : 0);
	} else {
		console.error("usage: node scripts/visual-styles.ts guide|routes <out> [root] | diff <a> <b>");
		process.exit(1);
	}
}
