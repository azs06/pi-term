/*
 * Text that wraps at spaces only: a word with a hyphen in it ("check-in", "day-two") is kept whole, so a title never
 * breaks as "check-" over "in". Browsers break after a hyphen whatever `hyphens` says, so each such word is set in a
 * box of its own (style.css .keep-word), which still wraps inside itself if it is wider than the line.
 */
import { Fragment } from "react";
import { wordRuns } from "./wordRuns.ts";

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
