/**
 * The OptChat view (spec §5): a list of tree nodes ("parts") tiling messages [0, T), oldest first, kept under a byte
 * budget. Pure functions; storage and the compactor supply what is built and how big it is.
 *
 * Node (l, i) covers messages [i·2^l, (i+1)·2^l). Level 0 is one message; level l merges (l-1, 2i) and (l-1, 2i+1).
 */

export type Part = { readonly l: number; readonly i: number };

export const PLACEHOLDER = "(not summarized yet: zoom it)";
/** Between the start and the end of a long message that has no summary yet. */
export const CUT = "(cut: zoom it)";

export const span = (p: Part) => 2 ** p.l;
export const start = (p: Part) => p.i * span(p);
export const end = (p: Part) => start(p) + span(p);
export const key = (l: number, i: number) => `${l}:${i}`;

export type TreeReader = {
	text(l: number, i: number): string | undefined;
};

const encoder = new TextEncoder();
export const bytes = (text: string) => encoder.encode(text).byteLength;

function partBytes(part: Part, tree: TreeReader): number {
	return bytes(tree.text(part.l, part.i) ?? PLACEHOLDER);
}

/** `index` must be the next message. */
export function append(view: readonly Part[], index: number, tree: TreeReader, budget: number, floor = budget): Part[] {
	const last = view.at(-1);
	if (last !== undefined && end(last) !== index) throw new Error(`view ends at ${end(last)}, cannot append message ${index}`);
	if (last === undefined && index !== 0) throw new Error(`empty view cannot start at message ${index}`);
	return fit([...view, { l: 0, i: index }], index + 1, tree, budget, floor);
}

/**
 * Once over budget, merge the most due adjacent pair until at most `floor` (spec §5.2, folding in batches). A pair
 * qualifies when both are siblings at the same level and their parent is built. "Due" = age / weight, so detail fades
 * with age while each level keeps about as many lines. Parts never split: the view only appends at its end and
 * coarsens. Between folds it only grows at its end, so its lines up to the last fold stay byte-identical turn after
 * turn: a prefix the model provider can cache.
 */
export function fit(view: readonly Part[], total: number, tree: TreeReader, budget: number, floor = budget): Part[] {
	const parts = [...view];
	let size = parts.reduce((sum, part) => sum + partBytes(part, tree), 0);
	if (size <= budget) return parts;
	const target = Math.min(floor, budget);
	while (size > target) {
		let best = -1;
		let bestDue = -Infinity;
		for (let k = 0; k + 1 < parts.length; k++) {
			const a = parts[k];
			const b = parts[k + 1];
			if (a.l !== b.l || a.i % 2 !== 0 || b.i !== a.i + 1) continue;
			if (tree.text(a.l + 1, a.i / 2) === undefined) continue;
			const due = (total - start(a)) / 2 ** (a.l + 2);
			if (due > bestDue) {
				bestDue = due;
				best = k;
			}
		}
		if (best < 0) break; // wait for a parent to be built
		const a = parts[best];
		const parent = { l: a.l + 1, i: a.i / 2 };
		size += partBytes(parent, tree) - partBytes(a, tree) - partBytes(parts[best + 1], tree);
		parts.splice(best, 2, parent);
	}
	return parts;
}

/** The view folded from scratch over `total` messages (bootstrap and recovery; spec §5.2 "at load"). */
export function refold(total: number, tree: TreeReader, budget: number, floor = budget): Part[] {
	let view: Part[] = [];
	for (let index = 0; index < total; index++) view = append(view, index, tree, budget, floor);
	return view;
}

/**
 * The view as it covers only messages before `cut`: parts ending at or before it, with a part that straddles it opened
 * into children until the cut falls on a boundary. A run is shown the history before its own first message.
 */
export function viewBefore(view: readonly Part[], cut: number): Part[] {
	const out: Part[] = [];
	const visit = (part: Part) => {
		if (end(part) <= cut) out.push(part);
		else if (start(part) < cut && part.l > 0) {
			visit({ l: part.l - 1, i: part.i * 2 });
			visit({ l: part.l - 1, i: part.i * 2 + 1 });
		}
	};
	for (const part of view) visit(part);
	return out;
}

/**
 * The view with every unbuilt part above level 0 opened into its children, down to built nodes or single messages.
 * After a forget or correction drops summaries, a coarse part over them would hold back the compactor (rule 3 builds
 * nothing past the first unbuilt part, and that part waits for the leaves under it); split, the first unbuilt part is
 * the forgotten message itself. `fit` coarsens the view again as the summaries are rebuilt.
 */
export function splitUnbuilt(view: readonly Part[], tree: TreeReader): Part[] {
	const out: Part[] = [];
	const visit = (part: Part) => {
		if (part.l === 0 || tree.text(part.l, part.i) !== undefined) out.push(part);
		else {
			visit({ l: part.l - 1, i: part.i * 2 });
			visit({ l: part.l - 1, i: part.i * 2 + 1 });
		}
	};
	for (const part of view) visit(part);
	return out;
}

/** Start of the first unbuilt part, or `total` when every part is a summary (spec §4.1 `first`). */
export function firstUnbuilt(view: readonly Part[], total: number, tree: TreeReader): number {
	for (const part of view) if (tree.text(part.l, part.i) === undefined) return start(part);
	return total;
}

export function allBuilt(view: readonly Part[], tree: TreeReader): boolean {
	return view.every((part) => tree.text(part.l, part.i) !== undefined);
}

/** `id+n|text` for one part, newlines as spaces. */
export function renderLine(part: Part, tree: TreeReader): string {
	const text = (tree.text(part.l, part.i) ?? PLACEHOLDER).replace(/\s*\n\s*/g, " ");
	return `${start(part)}+${span(part)}|${text}`;
}

const chatBlock = (lines: string[]) => (lines.length === 0 ? "<chat>\n</chat>" : `<chat>\n${lines.join("\n")}\n</chat>`);

export function render(view: readonly Part[], tree: TreeReader): string {
	return chatBlock(view.map((part) => renderLine(part, tree)));
}

/**
 * `render`, cut in two after the parts that end by message `settled` (all summarized when the view last folded): that
 * first piece stays byte-identical until the next fold, so it gets a cache breakpoint of its own. The pieces join to
 * `render`'s text; with nothing settled there is one.
 */
export function renderSplit(view: readonly Part[], tree: TreeReader, settled: number): string[] {
	const cut = view.findIndex((part) => end(part) > settled);
	const head = cut < 0 ? view.length : cut;
	if (head === 0) return [render(view, tree)];
	const lines = view.map((part) => `${renderLine(part, tree)}\n`);
	return [`<chat>\n${lines.slice(0, head).join("")}`, `${lines.slice(head).join("")}</chat>`];
}

/**
 * Bare lines, no ids: the compactor's context must not show ids, or it copies them (spec §4.2). With `budget`, only the
 * newest lines that fit in that many bytes.
 */
export function renderBare(view: readonly Part[], tree: TreeReader, budget = Infinity): string {
	const lines = view.map((part) => (tree.text(part.l, part.i) ?? PLACEHOLDER).replace(/\s*\n\s*/g, " "));
	let first = lines.length;
	for (let size = 0; first > 0 && size + bytes(lines[first - 1]) + 1 <= budget; first--) size += bytes(lines[first - 1]) + 1;
	return chatBlock(lines.slice(first));
}
