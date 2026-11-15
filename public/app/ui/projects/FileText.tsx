/*
 * A text file, read: Markdown drawn as the chat draws a reply (lib/markdown.ts: marked, then the sanitizer), CSV and TSV
 * as a table, anything else as written. Markdown and tables have a Source view too, the file as written. The viewer
 * (Viewer.tsx) and Files (FilesPanel.tsx) both show files this way.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { delimiterFor, numericColumns, parseCsv, type Table } from "../../lib/csv.ts";
import { markdown } from "../../lib/markdown.ts";
import { enhanceCodeBlocks } from "../transcript/codeBlocks.ts";
import { useScrollEdges } from "../common/scrollEdges.ts";
import { textMode } from "./viewing.ts";

/** The rows a table shows, past its header: enough to read, few enough to draw at once. */
export const TABLE_ROWS = 500;

export function FileText({ name, text }: { name: string; text: string }) {
	const mode = textMode(name);
	const [source, setSource] = useState(false);
	const table = useMemo(() => (mode === "table" ? parseCsv(text, { delimiter: delimiterFor(name), limit: TABLE_ROWS + 1 }) : undefined), [mode, name, text]);
	if (mode === "text") return <pre className="file-source">{text}</pre>;
	return (
		// data-file stays what the file is (a table's measure holds while its Source shows); data-mode is what shows.
		<div className="file-read" data-file={mode} data-mode={source ? "source" : mode}>
			<div className="file-read-bar">
				<p className="file-note">{table ? tableLine(table) : "Markdown"}</p>
				<div className="segmented" role="group" aria-label={`Show ${name} as`}>
					<button type="button" aria-pressed={!source} onClick={() => setSource(false)}>
						{mode === "markdown" ? "Rendered" : "Table"}
					</button>
					<button type="button" aria-pressed={source} onClick={() => setSource(true)}>
						Source
					</button>
				</div>
			</div>
			{source ? <pre className="file-source">{text}</pre> : table ? <CsvTable name={name} table={table} /> : <Rendered text={text} />}
		</div>
	);
}

/** A table's line over it: how big it is, or that it is cut. */
function tableLine({ rows, cut }: Table): string {
	if (cut) return `Showing the first ${TABLE_ROWS} rows`;
	const body = Math.max(0, rows.length - 1);
	const columns = Math.max(0, ...rows.map((row) => row.length));
	return `${body} ${body === 1 ? "row" : "rows"} · ${columns} ${columns === 1 ? "column" : "columns"}`;
}

/**
 * Markdown, drawn. A picture that won't load (a relative path, a link gone stale) becomes a quiet line with its alt text
 * instead of the browser's broken-image mark: made with DOM calls, its words as text.
 */
function Rendered({ text }: { text: string }) {
	const box = useRef<HTMLDivElement>(null);
	const html = markdown(text);
	useEffect(() => {
		const el = box.current;
		if (!el) return;
		const missing = (img: HTMLImageElement) => {
			const note = document.createElement("span");
			note.className = "file-image-missing";
			note.textContent = img.alt.trim() ? `Image: ${img.alt.trim()}` : "Image not found";
			img.replaceWith(note);
		};
		const failed = (event: Event) => {
			if (event.target instanceof HTMLImageElement) missing(event.target);
		};
		// Error events don't bubble: caught on the way down. Ones that failed before this ran are found by their size.
		el.addEventListener("error", failed, true);
		// Code blocks as a reply's: the language and Copy over each, the box scrolling sideways with its edge faded.
		enhanceCodeBlocks(el);
		for (const img of el.querySelectorAll("img")) if (img.complete && img.naturalWidth === 0) missing(img);
		return () => el.removeEventListener("error", failed, true);
	}, [html]);
	return <div ref={box} className="body file-doc" dangerouslySetInnerHTML={{ __html: html }}></div>;
}

/** A CSV or TSV file as a table: its first row the header, the first TABLE_ROWS rows after it, in a box that scrolls both ways. */
function CsvTable({ name, table }: { name: string; table: Table }) {
	const { rows } = table;
	const [head = [], ...body] = rows;
	const columns = Math.max(0, ...rows.map((row) => row.length));
	const figures = useMemo(() => numericColumns(rows.slice(1)), [rows]);
	// Wider than the page, it scrolls sideways in its box, and the edge with more beyond it fades (style.css).
	const box = useRef<HTMLDivElement>(null);
	useScrollEdges(box, rows.length > 0);
	if (!rows.length) return <p className="file-note">This file is empty.</p>;
	const cells = (row: string[]) => Array.from({ length: columns }, (_, i) => row[i] ?? "");
	return (
		// Focusable, so the keyboard can scroll it sideways.
		<div ref={box} className="file-table" role="region" aria-label={`${name}, as a table`} tabIndex={0}>
			<table>
				<thead>
					<tr>
						{cells(head).map((cell, i) => (
							<th key={i} scope="col" className={figures[i] ? "num" : undefined}>
								{cell}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{body.map((row, r) => (
						<tr key={r}>
							{cells(row).map((cell, i) => (
								<td key={i} className={figures[i] ? "num" : cell.length > 32 || cell.includes("\n") ? "wrap" : undefined}>
									{cell}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}
