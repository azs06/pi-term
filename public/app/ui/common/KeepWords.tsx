/*
 * Browsers break after a hyphen whatever `hyphens` says, so each hyphenated word is set in a box of its own
 * (style.css .keep-word) to wrap at spaces only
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
