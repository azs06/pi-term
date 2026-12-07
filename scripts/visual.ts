/**
 * Rendered checks of the styleguide (styleguide/*.html, drawn by the app's own stylesheet), in headless Chromium.
 * The static checks (scripts/design-tokens.ts's contrast pairs, scripts/css-guard.ts) read the tokens and the CSS;
 * these read what reaches the screen, color-mix() tints and dimmed words included.
 *
 *   node scripts/visual.ts check                 axe-core's colour contrast in both themes, and touch targets at
 *                                                390px on a touch screen; fails on any finding EXCEPTIONS (visual-rules.ts) doesn't
 *                                                allow, on one worse than it allows, and on an exception gone stale
 *   node scripts/visual.ts shots <out> [root]    a screenshot of each page and each example, light and dark, at
 *                                                1280px and at 390px on touch; root is the checkout to draw
 *                                                (default: this one), so CI can draw a PR's base with the same script
 *   node scripts/visual.ts diff <a> <b> <out>    compares two shot folders pixel by pixel; writes each differing
 *                                                shot as a three-up (a, b, the difference in red) and summary.md;
 *                                                exits 3 if any differ (1 is a crash)
 *
 * Deterministic: the fonts are served from a local copy (downloaded once, then reused, so a PR and its base draw with
 * the same bytes), a page whose fonts don't load fails, and each example is drawn alone at the top of its page, named
 * by its data-sg-id. No baselines are stored: CI compares a PR against its base drawn on the same machine
 * (.github/workflows/visual.yml). Needs Chromium: `npx playwright install chromium`.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "playwright";
import { EXCEPTIONS, judge, pixelsDiffer, STATE_TOLERANCE, TOLERANCE, toleranceFor, type Finding } from "./visual-rules.ts";

export { EXCEPTIONS, judge, pixelsDiffer, TOLERANCE };

const SELF_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** The styleguide's pages: the ones drawn with the app's stylesheet (the specimen and mockup draw their own). */
export const PAGES = ["index", "foundations", "surfaces", "components", "patterns"];
const THEMES = ["light", "dark"] as const;
export const SIZES = { desk: { width: 1280, height: 900, touch: false }, phone: { width: 390, height: 844, touch: true } };
/** A finger's target (tokens.css --touch-target; WCAG 2.5.5's 44px). */
const TARGET = 44;
/** The fonts the pages draw with: a page fails if any isn't loaded. */
export const FACES = ['500 16px "Geist"', '400 16px "Martian Mono"'];
/** Where the fonts are kept between runs: the same bytes for a PR and its base. */
const FONT_CACHE = process.env.VISUAL_FONT_CACHE ?? join(tmpdir(), "pi-term-visual-fonts");

/** The fonts, from the local copy: fetched once from Google Fonts, then the same bytes every time. */
export async function withLocalFonts(page: Page): Promise<void> {
	mkdirSync(FONT_CACHE, { recursive: true });
	await page.route(/^https:\/\/fonts\.(?:googleapis|gstatic)\.com\//, async (route) => {
		const file = join(FONT_CACHE, createHash("sha256").update(route.request().url()).digest("hex"));
		if (!existsSync(file)) {
			const res = await route.fetch();
			if (!res.ok()) throw new Error(`${route.request().url()}: ${res.status()}`);
			writeFileSync(`${file}.type`, res.headers()["content-type"] ?? "application/octet-stream");
			writeFileSync(file, await res.body());
		}
		await route.fulfill({ body: readFileSync(file), contentType: readFileSync(`${file}.type`, "utf8"), headers: { "access-control-allow-origin": "*" } });
	});
}

export async function open(browser: Browser, root: string, page: string, theme: string, size: keyof typeof SIZES): Promise<Page> {
	const { width, height, touch } = SIZES[size];
	// A phone is a touch screen: Chromium matches (pointer: coarse) with touch and mobile on, so style.css's touch rules
	// apply, as on a phone; the guide's own switch (data-pointer) applies the tokens' touch values on top.
	const p = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, reducedMotion: "no-preference", hasTouch: touch, isMobile: touch });
	await withLocalFonts(p);
	// The guide's own switches (styleguide/theme.js reads them in <head>): the theme, and touch sizes.
	await p.addInitScript(([t, c]) => {
		localStorage.setItem("sg-theme", t!);
		localStorage.setItem("sg-touch", c!);
	}, [theme, touch ? "1" : "0"]);
	await p.goto(pathToFileURL(join(root, "styleguide", `${page}.html`)).href, { waitUntil: "load" });
	// A shot taken with a fallback font would differ from one taken with the font: wait for them, and fail without.
	const missing = await p.evaluate(async (faces) => {
		await document.fonts.ready;
		await Promise.all(faces.map((f) => document.fonts.load(f)));
		return faces.filter((f) => !document.fonts.check(f));
	}, FACES);
	if (missing.length) throw new Error(`${page}: fonts not loaded: ${missing.join(", ")}`);
	return p;
}

/** A state as the pseudo-classes forced on a control and on its ancestors. */
const FORCED: Record<string, { self: string[]; up: string[] }> = {
	hover: { self: ["hover"], up: ["hover"] },
	focus: { self: ["focus", "focus-visible"], up: ["focus-within"] },
	active: { self: ["active", "hover"], up: ["active", "hover"] },
};
const CONTROLS = 'button, a[href], input, select, textarea, summary, [role="button"], [role="tab"], [role="switch"]';
/** A disabled control can be pointed at, but not focused or pressed. */
const ENABLED = ':not(:disabled, [aria-disabled="true"])';

/** Forces a state on every control inside `scope` (and their ancestors); returns what undoes it, or none if no control. */
async function force(p: Page, scope: string, { self, up }: { self: string[]; up: string[] }): Promise<(() => Promise<void>) | undefined> {
	const cdp = await p.context().newCDPSession(p);
	await cdp.send("DOM.enable");
	await cdp.send("CSS.enable");
	const { root } = await cdp.send("DOM.getDocument", { depth: -1 });
	const { nodeId: scopeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: scope });
	const selector = self.includes("hover") && !self.includes("active") ? CONTROLS : CONTROLS.split(", ").map((c) => `${c}${ENABLED}`).join(", ");
	const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: scopeId, selector });
	if (!nodeIds.length) {
		await cdp.detach();
		return undefined;
	}
	const ups = new Set<number>();
	for (const id of nodeIds) {
		let n = id;
		for (;;) {
			const { node } = await cdp.send("DOM.describeNode", { nodeId: n });
			if (node.parentId === undefined || n === scopeId) break;
			n = node.parentId;
			ups.add(n);
		}
	}
	for (const id of ups) if (!nodeIds.includes(id)) await cdp.send("CSS.forcePseudoState", { nodeId: id, forcedPseudoClasses: up });
	// A forced state starts its transitions on the next style pass: with them off, each control draws at its end value
	// at once, so two runs draw the same pixels.
	const still = await p.addStyleTag({ content: "*, *::before, *::after { transition: none !important; }" });
	for (const id of nodeIds) await cdp.send("CSS.forcePseudoState", { nodeId: id, forcedPseudoClasses: self });
	await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))));
	await p.evaluate(() => {
		for (const a of document.getAnimations()) {
			try {
				a.finish();
			} catch {
				a.pause();
				a.currentTime = 0;
			}
		}
	});
	return async () => {
		for (const id of [...ups, ...nodeIds]) await cdp.send("CSS.forcePseudoState", { nodeId: id, forcedPseudoClasses: [] }).catch(() => {});
		await still.evaluate((el) => (el as Element).remove());
		await cdp.detach();
	};
}

/**
 * The examples on a page, by their data-sg-id: each must have one, and no two the same. A guide from before the ids
 * (a PR's base, drawn for the comparison) has none: its examples go unshot, and its pages are still compared whole.
 */
async function examples(p: Page, page: string): Promise<string[]> {
	const ids = await p.$$eval(".sg-example", (els) => els.map((el) => el.getAttribute("data-sg-id") ?? ""));
	if (ids.length && ids.every((id) => !id)) return [];
	const bad = ids.filter((id, i) => !id || ids.indexOf(id) !== i);
	if (bad.length) throw new Error(`${page}: every .sg-example needs its own data-sg-id (missing or repeated: ${JSON.stringify(bad)})`);
	return ids;
}

export async function shots(out: string, root = SELF_ROOT): Promise<string[]> {
	mkdirSync(out, { recursive: true });
	const browser = await chromium.launch();
	const written: string[] = [];
	try {
		for (const page of PAGES) {
			if (!existsSync(join(root, "styleguide", `${page}.html`))) continue;
			for (const theme of THEMES)
				for (const size of Object.keys(SIZES) as (keyof typeof SIZES)[]) {
					const p = await open(browser, root, page, theme, size);
					const tag = `${theme}-${size}`;
					const opts = { animations: "disabled", caret: "hide", scale: "css" } as const;
					const save = (name: string, buf: Buffer) => {
						writeFileSync(join(out, `${name}--${tag}.png`), buf);
						written.push(`${name}--${tag}.png`);
					};
					save(page, await p.screenshot({ ...opts, fullPage: true }));
					// Each example alone at the top of the page, so an example added or grown above it doesn't move it
					// by a fraction of a pixel and change how its edges are drawn.
					await p.addStyleTag({ content: ".sg-solo-mode .sg-main > :not(.sg-solo-sec), .sg-solo-mode .sg-solo-sec > :not(.sg-solo) { display: none !important; }" });
					for (const id of await examples(p, page)) {
						await p.evaluate((sel: string) => {
							document.querySelectorAll(".sg-solo, .sg-solo-sec").forEach((el) => el.classList.remove("sg-solo", "sg-solo-sec"));
							const el = document.querySelector(sel)!;
							el.classList.add("sg-solo");
							let sec: Element | null = el;
							while (sec && sec.parentElement && !sec.parentElement.classList.contains("sg-main")) sec = sec.parentElement;
							sec?.classList.add("sg-solo-sec");
							document.documentElement.classList.add("sg-solo-mode");
							window.scrollTo(0, 0);
						}, `.sg-example[data-sg-id="${id}"]`);
						save(`${page}-${id}`, await p.locator(`.sg-example[data-sg-id="${id}"]`).screenshot(opts));
						// The components' states, drawn: every control in the example hovered, then focused from the
						// keyboard, then pressed (forced, on the control and its ancestors, as a pointer or Tab sets them).
						if (page === "components" && size === "desk")
							for (const [state, forced] of Object.entries(FORCED)) {
								const undo = await force(p, `.sg-example[data-sg-id="${id}"] .sg-stage`, forced);
								if (undo) save(`${page}-${id}--${state}`, await p.locator(`.sg-example[data-sg-id="${id}"]`).screenshot(opts));
								await undo?.();
							}
					}
					await p.close();
				}
		}
	} finally {
		await browser.close();
	}
	return written;
}

/**
 * axe-core's colour contrast (WCAG 2 AA), in both themes at 1280px: its violations, and its "incomplete" nodes that
 * carry a computed ratio (axe holds back a verdict on one-character text, a count or a line number, though it measures
 * it). The rest of "incomplete" (text over a pseudo-element, a disabled control: axe's rule exempts inactive
 * controls) is counted as not judged. And touch targets at 390px on a touch screen.
 */
export async function check(root = SELF_ROOT): Promise<{ contrast: Finding[]; targets: Finding[]; unjudged: number }> {
	const axe = readFileSync(join(SELF_ROOT, "node_modules/axe-core/axe.min.js"), "utf8");
	const browser = await chromium.launch();
	const contrast: Finding[] = [];
	const targets: Finding[] = [];
	let unjudged = 0;
	try {
		for (const page of PAGES) {
			for (const theme of THEMES) {
				const p = await open(browser, root, page, theme, "desk");
				// Contrast is read at rest: an entrance (a toast fading in) is finished first, a loop stopped at its start.
				await p.evaluate(() => {
					for (const a of document.getAnimations()) {
						try {
							a.finish();
						} catch {
							a.pause();
							a.currentTime = 0;
						}
					}
				});
				await p.addScriptTag({ content: axe });
				const result = await p.evaluate(async () => {
					// A node's key names what it is, not where it is: its tag, classes, role in the guide, and words.
					const name = (sel: string) => {
						const el = document.querySelector(sel);
						if (!el) return sel;
						const cls = typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\s+/).join(".") : "";
						const role = el.getAttribute("data-sg-role");
						return `${el.tagName.toLowerCase()}${cls}${role ? `[${role}]` : ""} "${(el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 24)}"`;
					};
					type Node = { target: string[]; any: { data?: { contrastRatio?: number; expectedContrastRatio?: string; fgColor?: string; bgColor?: string } }[] };
					// @ts-expect-error axe is the injected script's global
					const r = await window.axe.run(document.querySelector(".sg-main") ?? document, { runOnly: ["color-contrast"], resultTypes: ["violations", "incomplete"] });
					const nodes = (list: { nodes: Node[] }[]) => list.flatMap((v) => v.nodes);
					const found = [...nodes(r.violations), ...nodes(r.incomplete).filter((n) => {
						const d = n.any[0]?.data;
						return d?.contrastRatio && d.expectedContrastRatio && d.contrastRatio < parseFloat(d.expectedContrastRatio);
					})];
					const unjudged = nodes(r.incomplete).filter((n) => !n.any[0]?.data?.contrastRatio).length;
					return { unjudged, found: found.map((n) => ({ key: name(n.target.join(" ")), data: n.any[0]?.data })) };
				});
				unjudged += result.unjudged;
				for (const r of result.found)
					contrast.push({ key: `${page} ${theme} ${r.key}`, value: r.data?.contrastRatio ?? 0, what: `${r.data?.contrastRatio}:1 < ${r.data?.expectedContrastRatio} (${r.data?.fgColor} on ${r.data?.bgColor})` });
				await p.close();
			}
			const p = await open(browser, root, page, "light", "phone");
			const small = await p.evaluate((min) => {
				const out: { key: string; w: number; h: number }[] = [];
				const sel = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="option"], [role="menuitem"], [tabindex]:not([tabindex="-1"])';
				const tagOf = (el: Element) => `${el.tagName.toLowerCase()}${typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\s+/).join(".") : ""}`;
				for (const el of document.querySelectorAll<HTMLElement>(`.sg-stage :is(${sel})`)) {
					const r = el.getBoundingClientRect();
					const cs = getComputedStyle(el);
					if (r.width === 0 || r.height === 0 || cs.visibility === "hidden") continue;
					// A link in a run of text sizes to the text (the inline exception of WCAG 2.5.5 and 2.5.8).
					if (el.tagName === "A" && cs.display === "inline") continue;
					// A disabled control takes no tap, so it is no target (a reply's task-list box is always one).
					if ((el as HTMLInputElement).disabled) continue;
					// A checkbox or radio is hit through its label: measure the label, and name the control by it.
					let box = r;
					const label = (el as HTMLInputElement).labels?.[0];
					if (label && /^(?:checkbox|radio)$/.test((el as HTMLInputElement).type)) box = label.getBoundingClientRect();
					if (Math.min(box.width, box.height) + 0.5 < min) {
						const words = el.getAttribute("aria-label") ?? ((el.textContent ?? "").trim() || label?.textContent || "");
						// The nearest ancestor with a class says where it sits, so two buttons alike in two places differ.
						let host = el.parentElement;
						while (host && !(typeof host.className === "string" && host.className.trim())) host = host.parentElement;
						out.push({ key: `${host ? tagOf(host) : "body"} > ${tagOf(el)} "${words.replace(/\s+/g, " ").trim().slice(0, 24)}"`, w: Math.round(box.width), h: Math.round(box.height) });
					}
				}
				return out;
			}, TARGET);
			for (const s of small) targets.push({ key: `${page} ${s.key}`, value: Math.min(s.w, s.h), what: `${s.w}×${s.h} < ${TARGET}px` });
			await p.close();
		}
	} finally {
		await browser.close();
	}
	return { contrast, targets, unjudged };
}


/** Pixel-compares two shot folders in Chromium's canvas (no image library): same name, same size, same pixels. */
export async function diff(a: string, b: string, out: string): Promise<string[]> {
	mkdirSync(out, { recursive: true });
	const names = [...new Set([...readdirSync(a), ...readdirSync(b)])].filter((n) => n.endsWith(".png")).sort();
	const browser = await chromium.launch();
	const changed: string[] = [];
	const lines: string[] = [];
	let jitter = 0;
	try {
		const p = await browser.newPage();
		await p.addInitScript(`globalThis.pixelsDiffer = ${pixelsDiffer.toString()};`);
		await p.goto("about:blank");
		for (const name of names) {
			const inA = existsSync(join(a, name));
			const inB = existsSync(join(b, name));
			if (!inA || !inB) {
				changed.push(name);
				lines.push(`- ${name}: ${inA ? "gone" : "new"}`);
				writeFileSync(join(out, name), readFileSync(join(inB ? b : a, name)));
				continue;
			}
			const ra = readFileSync(join(a, name));
			const rb = readFileSync(join(b, name));
			if (ra.equals(rb)) continue;
			const res = await p.evaluate(
				async ([da, db, tol]) => {
					const load = (src: string) => new Promise<HTMLImageElement>((ok, fail) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => fail(new Error("not a PNG")); i.src = src; });
					const [ia, ib] = await Promise.all([load(da as string), load(db as string)]);
					const w = Math.max(ia.width, ib.width);
					const h = Math.max(ia.height, ib.height);
					const px = (img: HTMLImageElement) => {
						const c = new OffscreenCanvas(w, h);
						const x = c.getContext("2d")!;
						x.drawImage(img, 0, 0);
						return x.getImageData(0, 0, w, h).data;
					};
					const [pa, pb] = [px(ia), px(ib)];
					// @ts-expect-error pixelsDiffer is the init script's global, this file's function
					const { n, within, mask } = (globalThis.pixelsDiffer as typeof pixelsDiffer)(pa, pb, tol as number);
					const out = document.createElement("canvas");
					out.width = w * 3;
					out.height = h;
					const o = out.getContext("2d")!;
					o.drawImage(ia, 0, 0);
					o.drawImage(ib, w, 0);
					const d = o.createImageData(w, h);
					for (let i = 0; i < pb.length; i += 4) {
						const hit = mask[i / 4] === 1;
						d.data[i] = hit ? 230 : pb[i]! * 0.25 + 191;
						d.data[i + 1] = hit ? 30 : pb[i + 1]! * 0.25 + 191;
						d.data[i + 2] = hit ? 30 : pb[i + 2]! * 0.25 + 191;
						d.data[i + 3] = 255;
					}
					o.putImageData(d, w * 2, 0);
					return { n, within, sized: ia.width !== ib.width || ia.height !== ib.height, png: out.toDataURL("image/png") };
				},
				[`data:image/png;base64,${ra.toString("base64")}`, `data:image/png;base64,${rb.toString("base64")}`, toleranceFor(name)] as const,
			);
			jitter += res.within;
			if (res.n === 0 && !res.sized) continue;
			changed.push(name);
			lines.push(`- ${name}: ${res.n} px differ${res.sized ? " (size changed)" : ""}`);
			writeFileSync(join(out, name), Buffer.from(res.png.split(",")[1]!, "base64"));
		}
	} finally {
		await browser.close();
	}
	const note = `${jitter} px differed by ${TOLERANCE} levels or less (${STATE_TOLERANCE} in a state's shot; edge anti-aliasing) and were not counted.`;
	writeFileSync(
		join(out, "summary.md"),
		changed.length ? `${changed.length} of ${names.length} shots differ (each file: before, after, the difference in red). ${note}\n\n${lines.join("\n")}\n` : `All ${names.length} shots are the same. ${note}\n`,
	);
	return changed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [cmd, ...args] = process.argv.slice(2);
	if (cmd === "check") {
		const { contrast, targets, unjudged } = await check();
		let bad = 0;
		for (const [kind, found] of [["contrast", contrast], ["targets", targets]] as const) {
			const { fail, allowedCount } = judge(found, EXCEPTIONS[kind]);
			for (const f of fail) console.error(`${kind}: ${f}`);
			console.log(`${kind}: ${found.length} found, ${allowedCount} allowed, ${fail.length} failing`);
			bad += fail.length;
		}
		console.log(`contrast: ${unjudged} nodes axe gave no verdict on (disabled controls, text over a pseudo-element)`);
		process.exit(bad ? 1 : 0);
	} else if (cmd === "shots") {
		const files = await shots(resolve(args[0] ?? "/tmp/visual/shots"), args[1] ? resolve(args[1]) : SELF_ROOT);
		console.log(`${files.length} shots`);
	} else if (cmd === "diff") {
		const changed = await diff(resolve(args[0]!), resolve(args[1]!), resolve(args[2] ?? "/tmp/visual/diff"));
		console.log(changed.length ? `${changed.length} shots differ` : "no shot differs");
		process.exit(changed.length ? 3 : 0);
	} else {
		console.error("usage: node scripts/visual.ts check | shots <out> [root] | diff <a> <b> <out>");
		process.exit(2);
	}
}
