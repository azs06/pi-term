/*
 * A patch drawn into an element: each file's diff by @pierre/diffs (highlighted by Shiki), loaded on first use; the
 * patch as colored text when the renderer doesn't load or can't read it. For the diff page and the Changes panel.
 */
import type { FileDiff } from "@pierre/diffs";

type Diffs = typeof import("@pierre/diffs");
/** Loaded on first use (a chunk of its own in the build): most visits never open a diff. */
let diffLib: Promise<Diffs> | undefined;
/** The diff view's colors, type and corners, inside its shadow root; the page's variables reach in. */
const DIFF_CSS = `:host { --diffs-dark-bg: var(--color-bg); --diffs-light-bg: var(--color-bg); --diffs-font-family: var(--font-mono); --diffs-font-size: var(--font-size-12); }
[data-separator-content], [data-diff-span] { border-radius: var(--radius-md); }`;

/** A line under a diff, or in its place. */
export const diffNote = (text: string) => Object.assign(document.createElement("p"), { className: "diff-note", textContent: text });

/**
 * Draw `patch` into `el`, replacing what is there, two columns of code when `split`; what it returns takes the
 * renderer's diffs down again (call it before the next patch, or when `el` goes). `stale`: whether what asked has gone
 * since (another file, closed), checked once the renderer is in: then `el` is left as it is.
 */
export async function drawPatch(el: HTMLElement, patch: string, split: boolean, stale: () => boolean = () => false): Promise<() => void> {
	try {
		const { FileDiff, parsePatchFiles } = await (diffLib ??= import("@pierre/diffs"));
		if (stale()) return () => {};
		const files = parsePatchFiles(patch).flatMap((parsed) => parsed.files);
		if (files.length) {
			el.replaceChildren();
			// The page's theme, which Settings may set apart from the system's.
			const themeType = (document.documentElement.dataset.theme ?? "system") as "light" | "dark" | "system";
			const diffs: FileDiff[] = files.map((fileDiff) => {
				const diff = new FileDiff({ theme: { dark: "pierre-dark", light: "pierre-light" }, themeType, diffStyle: split ? "split" : "unified", overflow: "wrap", disableFileHeader: true, unsafeCSS: DIFF_CSS });
				diff.render({ fileDiff, containerWrapper: el });
				return diff;
			});
			return () => {
				for (const diff of diffs) diff.cleanUp();
			};
		}
	} catch (error) {
		console.warn("diff view:", error);
	}
	if (stale()) return () => {};
	// The renderer didn't load, or couldn't read the patch (a cut one can end mid-hunk): the patch as text, colored.
	const pre = document.createElement("pre");
	pre.className = "diff-text";
	pre.append(
		...patch.split("\n").map((line) => {
			const kind = /^(\+\+\+|---|diff |index )/.test(line) ? "meta" : line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
			return Object.assign(document.createElement("span"), { className: `diff-${kind}`, textContent: `${line}\n` });
		}),
	);
	el.replaceChildren(pre);
	return () => {};
}
