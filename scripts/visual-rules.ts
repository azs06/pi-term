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
 * A forced state's shot (a hover, a focus, a press) draws its rounded rings and shadows through one more compositing
 * pass, so a few edge pixels can land more than TOLERANCE levels apart between two runs of one commit (measured 2 to
 * 57 px; the smallest real change in a state shot is ~730 px). Comparing at TOLERANCE (2) keeps a 4-level scale step
 * visible while ignoring up to this many over-tolerance pixels on a state shot.
 */
export const STATE_JITTER_PX = 100;
export const isStateShot = (name: string) => /--(?:hover|focus|active)--/.test(name);
/** Whether a shot counts as changed given its over-tolerance pixel count and whether its dimensions changed. */
export const shotChanged = (name: string, diffPx: number, sized: boolean) => sized || diffPx > (isStateShot(name) ? STATE_JITTER_PX : 0);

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
