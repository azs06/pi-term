/*
 * What a tool call printed, under its opened row. pi-term's own notes on the result (a harness block, written for the
 * model) read as notes with a quiet level label instead of tags; the tool's own text stays as it printed it. Every word
 * is kept, and "Show raw" swaps in the result exactly as the model got it. A failed call's line already says why in
 * plain words (live.ts failureReason), so opened it shows only what the tool itself printed: pi-term's notes, written
 * to the model, wait behind Show raw (live.ts shownParts).
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { outputParts, shownParts } from "./live.ts";

const LEVELS = { error: "Error", warn: "Warning", info: "Info" } as const;

export function ToolOutput({ output, status, failed = false }: { output: string; status: string | undefined; failed?: boolean }) {
	const parts = outputParts(output);
	const [raw, setRaw] = useState(false);
	// A long output scrolls in its box and fades at the cut while there is more below it.
	const pre = useRef<HTMLPreElement>(null);
	const [more, setMore] = useState(false);
	const measure = () => {
		const el = pre.current;
		if (el) setMore(el.scrollHeight - el.scrollTop - el.clientHeight > 2);
	};
	useLayoutEffect(measure, [output, status, raw]);
	// Folded, the box has no size: measured again when its row opens.
	useEffect(() => {
		const row = pre.current?.closest("details");
		row?.addEventListener("toggle", measure);
		return () => row?.removeEventListener("toggle", measure);
	}, []);
	const shown = parts !== undefined && !raw ? shownParts(parts, failed) : undefined;
	// A call still starting or running with nothing printed yet shows no box: the state on its line says it's working.
	// Nor does a failed one whose output is all notes: its line said why.
	const hidden = (!output && status !== "done") || shown?.length === 0;
	return (
		<>
			<pre className={shown ? "tool-output tool-notes" : "tool-output"} hidden={hidden} ref={pre} onScroll={measure} data-more={more ? "true" : undefined}>
				{shown
					? shown.map((part, i) =>
							part.kind === "note" ? (
								<span key={i} className="tool-note" data-level={part.level}>
									<span className="tool-level">{LEVELS[part.level]}</span>
									{part.text}
								</span>
							) : (
								<span key={i} className="tool-text">
									{part.text}
								</span>
							),
						)
					: output || "(no output)"}
			</pre>
			{parts !== undefined && (
				<button type="button" className="text-button tool-raw" aria-pressed={raw} onClick={() => setRaw(!raw)}>
					{failed ? (raw ? "Hide raw" : "Show raw") : raw ? "Show as notes" : "Show raw"}
				</button>
			)}
		</>
	);
}
