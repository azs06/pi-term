/* Where a line may wrap in text that keeps its hyphenated words whole (KeepWords.tsx). */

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
