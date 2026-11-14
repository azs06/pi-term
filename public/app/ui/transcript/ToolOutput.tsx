/*
 * What a tool call printed, under its opened row. pi-term's own notes on the result (a harness block, written for the
 * model) read as notes with a quiet level label instead of tags; the tool's own text stays as it printed it. Every word
 * is kept. A failed call's line already says why in plain words (live.ts failureReason), so opened it shows only what
 * the tool itself printed; pi-term's notes, written to the model, wait behind Show notes, and come as the same labelled
 * notes, never the tags (live.ts shownParts, notesToggle).
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { notesToggle, outputParts, shownParts } from "./live.ts";

const LEVELS = { error: "Error", warn: "Warning", info: "Info" } as const;

export function ToolOutput({ output, status, failed = false }: { output: string; status: string | undefined; failed?: boolean }) {
	const parts = outputParts(output);
	const [notes, setNotes] = useState(false);
	// A long output scrolls in its box and fades at the cut while there is more below it.
	const pre = useRef<HTMLPreElement>(null);
	const [more, setMore] = useState(false);
	const measure = () => {
		const el = pre.current;
		if (el) setMore(el.scrollHeight - el.scrollTop - el.clientHeight > 2);
	};
	useLayoutEffect(measure, [output, status, notes]);
	// Folded, the box has no size: measured again when its row opens.
	useEffect(() => {
		const row = pre.current?.closest("details");
		row?.addEventListener("toggle", measure);
		return () => row?.removeEventListener("toggle", measure);
	}, []);
	const shown = parts !== undefined ? shownParts(parts, failed, notes) : undefined;
	const toggle = notesToggle(parts, failed, notes);
	// A call still starting or running with nothing printed yet shows no box: the state on its line says it's working.
	// Nor does a failed one whose output is all notes, until they are asked for: its line said why.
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
			{toggle && (
				<button type="button" className="text-button tool-raw" aria-pressed={notes} onClick={() => setNotes(!notes)}>
					{toggle}
				</button>
			)}
		</>
	);
}
