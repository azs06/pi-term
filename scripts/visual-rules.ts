/**
 * The rendered checks' rules (scripts/visual.ts), apart from the browser so a test can read them: what the checks
 * allow, how a finding meets its exception, and what the screenshot diff counts as a change.
 */

/**
 * The diff's tolerance, in levels per channel: Chromium's anti-aliasing at an edge varies by one level with where the
 * edge falls in a pixel. Adjacent scale steps differ by 4 levels or more (gray-l2 to gray-l3), so 2 still sees them.
 */
export const TOLERANCE = 2;
/**
 * A forced focus shot draws rounded focus outlines through an extra compositing pass, so outline edge pixels can land
 * more than TOLERANCE levels apart between two runs of one commit (typically 2 to 57 px, once measured at 114 px; the
 * smallest real focus change is a checkbox's lost focus ring at ~216 px). Comparing at TOLERANCE (2) keeps a 4-level
 * scale step visible while allowing up to 150 over-tolerance pixels on `--focus--` shots only (leaving margin both
 * above the 114 px flake and below the ~216 px checkbox ring). Rest shots compare strictly (0 px).
 */
export const FOCUS_JITTER_PX = 150;
/**
 * A forced hover or active shot can land a control's rounded edge a few pixels apart between two runs of one commit
 * (measured at 1 to 2 px, on the context meter's +, model pill and mic button); a real hover or active change (a fill,
 * a border colour) is hundreds of pixels.
 */
export const STATE_JITTER_PX = 10;
export const isFocusShot = (name: string) => /--focus--/.test(name);
const isStateShot = (name: string) => /--(hover|active)--/.test(name);
export const jitterAllowed = (name: string) => (isFocusShot(name) ? FOCUS_JITTER_PX : isStateShot(name) ? STATE_JITTER_PX : 0);
export const shotChanged = (name: string, diffPx: number, sized: boolean) => sized || diffPx > jitterAllowed(name);

/** Formats `summary.md` for `visual.ts diff`, listing every allowed state-shot jitter by name and pixel count. */
export function formatDiffSummary(
	total: number,
	changedLines: string[],
	withinJitter: number,
	allowed: { name: string; n: number }[],
): string {
	const stateJitter = allowed.reduce((sum, x) => sum + x.n, 0);
	const stateNote = stateJitter
		? `, plus ${stateJitter} px across ${allowed.length} state shot${allowed.length === 1 ? "" : "s"} within the flake allowance (focus ${FOCUS_JITTER_PX} px, hover and active ${STATE_JITTER_PX} px)`
		: "";
	const note = `${withinJitter} px differed by ${TOLERANCE} levels or less (edge anti-aliasing)${stateNote} and were not counted.`;
	const allowedSection = allowed.length
		? `\n\nAllowed state-shot jitter (focus within ${FOCUS_JITTER_PX} px, hover and active within ${STATE_JITTER_PX} px):\n${allowed.map((x) => `- ${x.name}: ${x.n} px`).join("\n")}`
		: "";
	return changedLines.length
		? `${changedLines.length} of ${total} shots differ (each file: before, after, the difference in red). ${note}\n\n${changedLines.join("\n")}${allowedSection}\n`
		: `All ${total} shots are the same. ${note}${allowedSection}\n`;
}

export type DomNode = { nodeId: number; children?: DomNode[] };

/**
 * Every ancestor nodeId of `nodeIds` up to `stopId` (inclusive), built from the tree CDP's `DOM.getDocument({ depth: -1 })`
 * returns (CDP's `DOM.describeNode` returns no `parentId`, so walking `children` is how ancestors are found). Excludes
 * `nodeIds` themselves so a nested control keeps its own state.
 */
export function ancestorIds(root: DomNode, nodeIds: number[], stopId?: number): number[] {
	const parent = new Map<number, number>();
	const stack: DomNode[] = [root];
	while (stack.length) {
		const node = stack.pop()!;
		for (const child of node.children ?? []) {
			parent.set(child.nodeId, node.nodeId);
			stack.push(child);
		}
	}
	const own = new Set(nodeIds);
	const ups = new Set<number>();
	for (const id of nodeIds) {
		let n = id;
		while (n !== stopId) {
			const p = parent.get(n);
			if (p === undefined) break;
			if (!own.has(p)) ups.add(p);
			n = p;
		}
	}
	return [...ups];
}

/** A finding: its key, the measured value (a ratio or px) and what it means in words. */
export type Finding = { key: string; value: number; what: string };

/**
 * What the checks allow, each with its reason and the worst value allowed (the smaller side of a target in px, or a
 * contrast ratio): a known debt PR 3 of the design system's plan pays (the list only shrinks), or something the rule
 * doesn't apply to. A finding worse than allowed fails, as does a key two nodes share. A target's key is
 * `page container > tag.classes "name"`; a contrast node's is `page theme tag.classes[role] "words"`.
 */
export type Allowed = Record<string, { worst: number; why: string }>;
export const EXCEPTIONS: { contrast: Allowed; targets: Allowed } = {
	contrast: {
		// The swatch of --color-text-faint draws the role in its own colour: decorative and disabled words, below 4.5:1
		// on purpose (docs/design-system.md §3.3).
		'foundations light span.sg-swatch[text-faint] "Aa"': { worst: 3.35, why: "the faint role's own swatch" },
		'foundations dark span.sg-swatch[text-faint] "Aa"': { worst: 4.05, why: "the faint role's own swatch" },
	},
	targets: {},
};

/**
 * Findings against what EXCEPTIONS allows: a finding with no exception fails, so does one worse than its exception
 * (lower ratio, smaller target) or a key two findings share, and so does an exception nothing matches (stale).
 */
export function judge(found: Finding[], allowed: Allowed): { fail: string[]; allowedCount: number } {
	const fail: string[] = [];
	const seen = new Map<string, number>();
	for (const f of found) seen.set(f.key, (seen.get(f.key) ?? 0) + 1);
	let allowedCount = 0;
	for (const f of found) {
		const a = allowed[f.key];
		if (!a) fail.push(`${f.key}: ${f.what}`);
		else if (f.value + 1e-9 < a.worst) fail.push(`${f.key}: ${f.what}, worse than the ${a.worst} its exception allows`);
		else if (seen.get(f.key)! > 1) fail.push(`${f.key}: ${seen.get(f.key)} nodes share this key: name them apart`);
		else allowedCount++;
	}
	for (const k of Object.keys(allowed)) if (!seen.has(k)) fail.push(`the exception "${k}" no longer applies: remove it from EXCEPTIONS`);
	return { fail: [...new Set(fail)], allowedCount };
}

/**
 * How two images' RGBA pixels differ: `n` pixels by more than `tolerance` levels in some channel (a change), `within`
 * by 1 to `tolerance` (anti-aliasing). Pure, so the browser runs it on the decoded images and a test runs it on arrays.
 */
export function pixelsDiffer(a: ArrayLike<number>, b: ArrayLike<number>, tolerance: number): { n: number; within: number; mask: Uint8Array } {
	const mask = new Uint8Array(a.length / 4);
	let n = 0;
	let within = 0;
	for (let i = 0; i < a.length; i += 4) {
		const d = Math.max(Math.abs(a[i]! - b[i]!), Math.abs(a[i + 1]! - b[i + 1]!), Math.abs(a[i + 2]! - b[i + 2]!), Math.abs(a[i + 3]! - b[i + 3]!));
		if (d > tolerance) {
			n++;
			mask[i / 4] = 1;
		} else if (d > 0) within++;
	}
	return { n, within, mask };
}
