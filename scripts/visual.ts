/**
 * Rendered checks of the styleguide (styleguide/*.html, drawn by the app's own stylesheet), in headless Chromium.
 * The static checks (scripts/design-tokens.ts's contrast pairs, scripts/css-guard.ts) read the tokens and the CSS;
 * these read what reaches the screen, color-mix() tints and dimmed words included.
 *
 *   node scripts/visual.ts check                 axe-core's colour contrast in both themes, and touch targets at
 *                                                390px with touch sizes; fails on any not in EXCEPTIONS
 *   node scripts/visual.ts shots <out> [root]    a screenshot of each page and each example, light and dark, at
 *                                                1280px and at 390px with touch sizes; root is the checkout to draw
 *                                                (default: this one), so CI can draw a PR's base with the same script
 *   node scripts/visual.ts diff <a> <b> <out>    compares two shot folders pixel by pixel; writes each differing
 *                                                shot as a three-up (a, b, the difference in red) and summary.md;
 *                                                fails if any differ
 *
 * No baselines are stored: CI compares a PR against its base, drawn on the same machine, so font rendering never
 * differs between the two (.github/workflows/visual.yml). Needs Chromium: `npx playwright install chromium`.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "playwright";

const SELF_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** The styleguide's pages: the ones drawn with the app's stylesheet (the specimen and mockup draw their own). */
export const PAGES = ["index", "foundations", "surfaces", "components", "patterns"];
const THEMES = ["light", "dark"] as const;
const SIZES = { desk: { width: 1280, height: 900, touch: false }, phone: { width: 390, height: 844, touch: true } };
/** A finger's target (tokens.css --touch-target). */
const TARGET = 44;

/**
 * What the checks allow, each with its reason: a known debt PR 3 of the design system's plan pays (the list only
 * shrinks), or something the rule doesn't apply to. A key is `page selector` for a target, `page selector` for a
 * contrast node.
 */
export const EXCEPTIONS: { contrast: Record<string, string>; targets: Record<string, string> } = {
	contrast: {
		// The swatch of --color-text-faint draws the role in its own colour: decorative and disabled words, below 4.5:1
		// on purpose (docs/design-system.md §3.3).
		'foundations span.sg-swatch[text-faint] "Aa"': "the faint role's own swatch",
	},
	targets: {
		// Under 44px on a touch screen today; PR 3 (controls on --control-h-* and --touch-target) raises each.
		'components button.icon-button "More"': "40px icon button",
		'components button "All"': "a one-word segment, 40px wide",
		'components button.menu-row "Rename"': "40px menu row",
		'components button.menu-row "Pin"': "40px menu row",
		'components button.menu-row.danger "Delete"': "40px menu row",
		'components button.toast-action "Bring back"': "32px toast answer",
		'components button.primary "Approve"': "36px approval answer",
		'components button.ghost.approval-deny "Deny"': "36px approval answer",
	},
};

async function open(browser: Browser, root: string, page: string, theme: string, size: keyof typeof SIZES): Promise<Page> {
	const { width, height, touch } = SIZES[size];
	// A phone is a touch screen: Chromium matches (pointer: coarse) with touch and mobile on, so style.css's touch rules
	// apply, as on a phone; the guide's own switch (data-pointer) applies the tokens' touch values on top.
	const p = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, reducedMotion: "no-preference", hasTouch: touch, isMobile: touch });
	// The guide's own switches (styleguide/theme.js reads them in <head>): the theme, and touch sizes.
	await p.addInitScript(([t, c]) => {
		localStorage.setItem("sg-theme", t!);
		localStorage.setItem("sg-touch", c!);
	}, [theme, touch ? "1" : "0"]);
	await p.goto(pathToFileURL(join(root, "styleguide", `${page}.html`)).href, { waitUntil: "load" });
	// The fonts come from Google Fonts: a shot taken before they load would differ from one taken after.
	await p.evaluate(async () => {
		await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 5000))]);
	});
	return p;
}

/** The examples on a page, named by the heading over them (a section's h2, and its h3 if one comes first). */
async function examples(p: Page): Promise<{ name: string; index: number }[]> {
	return p.$$eval(".sg-example", (els) =>
		els.map((el, index) => {
			const section = el.closest("section");
			const h2 = section?.querySelector("h2")?.textContent ?? "example";
			let h3 = "";
			for (const h of section?.querySelectorAll("h3") ?? []) if (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) h3 = h.textContent ?? "";
			const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
			return { name: [slug(h2), slug(h3)].filter(Boolean).join("--"), index };
		}),
	);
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
					const shoot = async (name: string, el?: string, index = 0) => {
						const file = `${name}--${tag}.png`;
						const opts = { animations: "disabled", caret: "hide", scale: "css" } as const;
						const buf = el ? await p.locator(el).nth(index).screenshot(opts) : await p.screenshot({ ...opts, fullPage: true });
						writeFileSync(join(out, file), buf);
						written.push(file);
					};
					await shoot(page);
					// Each example alone at the top of the page, so an example added or grown above it doesn't move it
					// by a fraction of a pixel and change how its edges are drawn.
					await p.addStyleTag({ content: ".sg-solo-mode .sg-main > :not(.sg-solo-sec), .sg-solo-mode .sg-solo-sec > :not(.sg-solo) { display: none !important; }" });
					const seen = new Map<string, number>();
					for (const ex of await examples(p)) {
						const n = (seen.get(ex.name) ?? 0) + 1;
						seen.set(ex.name, n);
						await p.evaluate((i) => {
							document.querySelectorAll(".sg-solo, .sg-solo-sec").forEach((el) => el.classList.remove("sg-solo", "sg-solo-sec"));
							const el = document.querySelectorAll(".sg-example")[i]!;
							el.classList.add("sg-solo");
							let sec: Element | null = el;
							while (sec && sec.parentElement && !sec.parentElement.classList.contains("sg-main")) sec = sec.parentElement;
							sec?.classList.add("sg-solo-sec");
							document.documentElement.classList.add("sg-solo-mode");
							window.scrollTo(0, 0);
						}, ex.index);
						await shoot(`${page}-${ex.name}-${n}`, ".sg-example.sg-solo");
					}
					await p.close();
				}
		}
	} finally {
		await browser.close();
	}
	return written;
}

type Finding = { page: string; theme: string; key: string; what: string };

/** axe-core's colour contrast (WCAG 2 AA), in both themes at 1280px; and touch targets at 390px with touch sizes. */
export async function check(root = SELF_ROOT): Promise<{ contrast: Finding[]; targets: Finding[] }> {
	const axe = readFileSync(join(root, "node_modules/axe-core/axe.min.js"), "utf8");
	const browser = await chromium.launch();
	const contrast: Finding[] = [];
	const targets: Finding[] = [];
	try {
		for (const page of PAGES) {
			for (const theme of THEMES) {
				const p = await open(browser, root, page, theme, "desk");
				await p.addScriptTag({ content: axe });
				const result = await p.evaluate(async () => {
					// @ts-expect-error axe is the injected script's global
					const r = await window.axe.run(document.querySelector(".sg-main") ?? document, { runOnly: ["color-contrast"], resultTypes: ["violations"] });
					// A node's key names what it is, not where it is: its tag, classes, role in the guide, and words.
					const name = (sel: string) => {
						const el = document.querySelector(sel);
						if (!el) return sel;
						const cls = typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\s+/).join(".") : "";
						const role = el.getAttribute("data-sg-role");
						return `${el.tagName.toLowerCase()}${cls}${role ? `[${role}]` : ""} "${(el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 24)}"`;
					};
					return r.violations.flatMap((v: { nodes: { target: string[]; any: { data?: { contrastRatio?: number; expectedContrastRatio?: string; fgColor?: string; bgColor?: string } }[] }[] }) =>
						v.nodes.map((n) => ({ key: name(n.target.join(" ")), data: n.any[0]?.data })),
					);
				});
				for (const r of result)
					contrast.push({ page, theme, key: `${page} ${r.key}`, what: `${r.data?.contrastRatio}:1 < ${r.data?.expectedContrastRatio} (${r.data?.fgColor} on ${r.data?.bgColor})` });
				await p.close();
			}
			const p = await open(browser, root, page, "light", "phone");
			const small = await p.evaluate((min) => {
				const out: { key: string; w: number; h: number }[] = [];
				const sel = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="tab"], [role="switch"], [role="option"], [role="menuitem"]';
				for (const el of document.querySelectorAll<HTMLElement>(`.sg-stage :is(${sel})`)) {
					const r = el.getBoundingClientRect();
					const cs = getComputedStyle(el);
					if (r.width === 0 || r.height === 0 || cs.visibility === "hidden") continue;
					// A link in a run of text sizes to the text (WCAG 2.5.8's inline exception).
					if (el.tagName === "A" && cs.display === "inline") continue;
					// A checkbox or radio is hit through its label: measure the label.
					let box = r;
					const label = (el as HTMLInputElement).labels?.[0];
					if (label && /^(?:checkbox|radio)$/.test((el as HTMLInputElement).type)) box = label.getBoundingClientRect();
					if (Math.min(box.width, box.height) + 0.5 < min) {
						const cls = el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).join(".") : "";
						const name = el.getAttribute("aria-label") ?? (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 24);
						out.push({ key: `${el.tagName.toLowerCase()}${cls} "${name}"`, w: Math.round(box.width), h: Math.round(box.height) });
					}
				}
				return out;
			}, TARGET);
			for (const s of small) targets.push({ page, theme: "light", key: `${page} ${s.key}`, what: `${s.w}×${s.h} < ${TARGET}px` });
			await p.close();
		}
	} finally {
		await browser.close();
	}
	return { contrast, targets };
}

/** Pixel-compares two shot folders in Chromium's canvas (no image library): same name, same size, same pixels. */
export async function diff(a: string, b: string, out: string): Promise<string[]> {
	mkdirSync(out, { recursive: true });
	const names = [...new Set([...readdirSync(a), ...readdirSync(b)])].filter((n) => n.endsWith(".png")).sort();
	const browser = await chromium.launch();
	const changed: string[] = [];
	const lines: string[] = [];
	try {
		const p = await browser.newPage();
		for (const name of names) {
			const inA = existsSync(join(a, name));
			const inB = existsSync(join(b, name));
			if (!inA || !inB) {
				changed.push(name);
				lines.push(`- ${name}: ${inA ? "gone" : "new"}`);
				if (inB) writeFileSync(join(out, name), readFileSync(join(b, name)));
				continue;
			}
			const ra = readFileSync(join(a, name));
			const rb = readFileSync(join(b, name));
			if (ra.equals(rb)) continue;
			const res = await p.evaluate(
				async ([da, db]) => {
					const load = (src: string) => new Promise<HTMLImageElement>((ok) => { const i = new Image(); i.onload = () => ok(i); i.src = src; });
					const [ia, ib] = await Promise.all([load(da!), load(db!)]);
					const w = Math.max(ia.width, ib.width);
					const h = Math.max(ia.height, ib.height);
					const px = (img: HTMLImageElement) => {
						const c = new OffscreenCanvas(w, h);
						const x = c.getContext("2d")!;
						x.drawImage(img, 0, 0);
						return x.getImageData(0, 0, w, h).data;
					};
					const [pa, pb] = [px(ia), px(ib)];
					const out = document.createElement("canvas");
					out.width = w * 3;
					out.height = h;
					const o = out.getContext("2d")!;
					o.drawImage(ia, 0, 0);
					o.drawImage(ib, w, 0);
					const d = o.createImageData(w, h);
					let n = 0;
					for (let i = 0; i < pa.length; i += 4) {
						// A channel off by a few levels is anti-aliasing at an edge (it varies with where the edge falls
						// within a pixel), not a change anyone sees.
						const same = Math.abs(pa[i]! - pb[i]!) <= 8 && Math.abs(pa[i + 1]! - pb[i + 1]!) <= 8 && Math.abs(pa[i + 2]! - pb[i + 2]!) <= 8 && Math.abs(pa[i + 3]! - pb[i + 3]!) <= 8;
						if (!same) n++;
						d.data[i] = same ? pb[i]! * 0.25 + 191 : 230;
						d.data[i + 1] = same ? pb[i + 1]! * 0.25 + 191 : 30;
						d.data[i + 2] = same ? pb[i + 2]! * 0.25 + 191 : 30;
						d.data[i + 3] = 255;
					}
					o.putImageData(d, w * 2, 0);
					return { n, sized: ia.width !== ib.width || ia.height !== ib.height, png: out.toDataURL("image/png") };
				},
				[`data:image/png;base64,${ra.toString("base64")}`, `data:image/png;base64,${rb.toString("base64")}`],
			);
			if (res.n === 0 && !res.sized) continue;
			changed.push(name);
			lines.push(`- ${name}: ${res.n} px differ${res.sized ? " (size changed)" : ""}`);
			writeFileSync(join(out, name), Buffer.from(res.png.split(",")[1]!, "base64"));
		}
	} finally {
		await browser.close();
	}
	writeFileSync(join(out, "summary.md"), changed.length ? `${changed.length} of ${names.length} shots differ (each file: before, after, the difference in red)\n\n${lines.join("\n")}\n` : `All ${names.length} shots are identical.\n`);
	return changed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [cmd, ...args] = process.argv.slice(2);
	if (cmd === "check") {
		const { contrast, targets } = await check();
		const report = (kind: "contrast" | "targets", found: Finding[]) => {
			const allowed = EXCEPTIONS[kind];
			const fail = found.filter((f) => !(f.key in allowed));
			const stale = Object.keys(allowed).filter((k) => !found.some((f) => f.key === k));
			for (const f of fail) console.error(`${kind}: ${f.key} [${f.theme}] ${f.what}`);
			for (const k of stale) console.error(`${kind}: the exception "${k}" no longer applies: remove it from EXCEPTIONS`);
			console.log(`${kind}: ${found.length} found, ${found.length - fail.length} allowed, ${fail.length} failing, ${stale.length} stale exceptions`);
			return fail.length + stale.length;
		};
		const bad = report("contrast", contrast) + report("targets", targets);
		process.exit(bad ? 1 : 0);
	} else if (cmd === "shots") {
		const files = await shots(resolve(args[0] ?? "/tmp/visual/shots"), args[1] ? resolve(args[1]) : SELF_ROOT);
		console.log(`${files.length} shots`);
	} else if (cmd === "diff") {
		const changed = await diff(resolve(args[0]!), resolve(args[1]!), resolve(args[2] ?? "/tmp/visual/diff"));
		console.log(changed.length ? `${changed.length} shots differ` : "no shot differs");
		process.exit(changed.length ? 1 : 0);
	} else {
		console.error("usage: node scripts/visual.ts check | shots <out> [root] | diff <a> <b> <out>");
		process.exit(2);
	}
}
