/*
 * What a tool call printed, under its opened row. pi-term's own notes on the result (a harness block, written for the
 * model) read as notes with a quiet level label instead of tags; the tool's own text stays as it printed it. Every word
 * is kept, and "Show raw" swaps in the result exactly as the model got it.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { outputParts } from "./live.ts";

const LEVELS = { error: "Error", warn: "Warning", info: "Info" } as const;

export function ToolOutput({ output, status }: { output: string; status: string | undefined }) {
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
	const notes = parts !== undefined && !raw;
	return (
		<>
			{/* A call still starting or running with nothing printed yet shows no box: the state on its line says it's working. */}
			<pre className={notes ? "tool-output tool-notes" : "tool-output"} hidden={!output && status !== "done"} ref={pre} onScroll={measure} data-more={more ? "true" : undefined}>
				{notes
					? parts.map((part, i) =>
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
					{raw ? "Show as notes" : "Show raw"}
				</button>
			)}
		</>
	);
}
