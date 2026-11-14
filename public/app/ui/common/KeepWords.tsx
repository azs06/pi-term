/*
 * Text that wraps at spaces only: a word with a hyphen in it ("check-in", "day-two") is kept whole, so a title never
 * breaks as "check-" over "in". Browsers break after a hyphen whatever `hyphens` says, so each such word is set in a
 * box of its own (style.css .keep-word), which still wraps inside itself if it is wider than the line.
 */
import { Fragment } from "react";

/** The text in runs: plain stretches, and the words with a hyphen inside them (`keep`), in order. */
export function wordRuns(text: string): { text: string; keep: boolean }[] {
	const runs: { text: string; keep: boolean }[] = [];
	let at = 0;
	for (const match of text.matchAll(/[^\s-]+(?:-[^\s-]+)+/g)) {
		if (match.index > at) runs.push({ text: text.slice(at, match.index), keep: false });
		runs.push({ text: match[0], keep: true });
		at = match.index + match[0].length;
	}
	if (at < text.length) runs.push({ text: text.slice(at), keep: false });
	return runs;
}

export function KeepWords({ text }: { text: string }) {
	return (
		<>
			{wordRuns(text).map((run, i) =>
				run.keep ? (
					<span key={i} className="keep-word">
						{run.text}
					</span>
				) : (
					<Fragment key={i}>{run.text}</Fragment>
				),
			)}
		</>
	);
}
