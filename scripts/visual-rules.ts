/**
 * The rendered checks' rules (scripts/visual.ts), apart from the browser so a test can read them: what the checks
 * allow, how a finding meets its exception, and what the screenshot diff counts as a change.
 */

/**
 * The diff's tolerance, in levels per channel: Chromium's anti-aliasing at an edge varies by one level with where the
 * edge falls in a pixel. Adjacent scale steps differ by 4 levels or more (gray-l2 to gray-l3), so 2 still sees them.
 */
export const TOLERANCE = 2;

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
		// Dimmed by opacity, under 4.5:1 today; PR 3 moves dimmed words onto the muted and faint roles.
		...Object.fromEntries(
			["1", "2", "3"].flatMap((n) => [
				[`components light td.file-code-ln "${n}"`, { worst: 2.36, why: "line numbers at opacity 0.55" }],
				[`components dark td.file-code-ln "${n}"`, { worst: 3.12, why: "line numbers at opacity 0.55" }],
			]),
		),
		'components light span.memory-pill-count "5"': { worst: 3.71, why: "a pill's count at opacity 0.78" },
	},
	targets: {
		// Under 44px on a touch screen today; PR 3 (controls on --control-h-* and --touch-target) raises each.
		'components div.page-view > button.icon-button "More"': { worst: 40, why: "40px icon button" },
		'components div.page-view.settings > input "Main writes a short brie"': { worst: 22, why: "a checkbox's label, one line tall" },
		'components div.page-view.settings > input "Every day"': { worst: 22, why: "a radio's label, one line tall" },
		'components div.page-view.settings > input "Weekdays"': { worst: 22, why: "a radio's label, one line tall" },
		'components div.segmented.memory-view-tabs > button "All"': { worst: 40, why: "a one-word segment, 40px wide" },
		'components div.message-menu.surface-raised > button.menu-row "Rename"': { worst: 40, why: "40px menu row" },
		'components div.message-menu.surface-raised > button.menu-row "Pin"': { worst: 40, why: "40px menu row" },
		'components div.message-menu.surface-raised > button.menu-row.danger "Delete"': { worst: 40, why: "40px menu row" },
		'components div.toast.surface-raised.has-action > button.toast-action "Bring back"': { worst: 32, why: "32px toast answer" },
		'components div.approval-actions > button.primary "Approve"': { worst: 36, why: "36px approval answer" },
		'components div.approval-actions > button.ghost.approval-deny "Deny"': { worst: 36, why: "36px approval answer" },
	},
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
