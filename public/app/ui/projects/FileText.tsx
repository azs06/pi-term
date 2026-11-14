/*
 * A text file, read: Markdown drawn as the chat draws a reply (lib/markdown.ts: marked, then the sanitizer), CSV and TSV
 * as a table, anything else as written. Markdown and tables have a Source view too, the file as written. The viewer
 * (Viewer.tsx) and Files (FilesPanel.tsx) both show files this way.
 */
import { useMemo, useState } from "react";
import { delimiterFor, numericColumns, parseCsv } from "../../lib/csv.ts";
import { markdown } from "../../lib/markdown.ts";
import { textMode } from "./viewing.ts";

/** The rows a table shows, past its header: enough to read, few enough to draw at once. */
export const TABLE_ROWS = 500;

export function FileText({ name, text }: { name: string; text: string }) {
	const mode = textMode(name);
	const [source, setSource] = useState(false);
	if (mode === "text") return <pre className="file-source">{text}</pre>;
	const rendered = mode === "markdown" ? "Rendered" : "Table";
	return (
		<div className="file-read" data-mode={source ? "source" : mode}>
			<div className="file-read-bar">
				<div className="segmented" role="group" aria-label={`Show ${name} as`}>
					<button type="button" aria-pressed={!source} onClick={() => setSource(false)}>
						{rendered}
					</button>
					<button type="button" aria-pressed={source} onClick={() => setSource(true)}>
						Source
					</button>
				</div>
			</div>
			{source ? <pre className="file-source">{text}</pre> : mode === "markdown" ? <div className="body file-doc" dangerouslySetInnerHTML={{ __html: markdown(text) }}></div> : <CsvTable name={name} text={text} />}
		</div>
	);
}

/** A CSV or TSV file as a table: its first row the header, the first TABLE_ROWS rows after it, in a box that scrolls both ways. */
function CsvTable({ name, text }: { name: string; text: string }) {
	const { rows, cut } = useMemo(() => parseCsv(text, { delimiter: delimiterFor(name), limit: TABLE_ROWS + 1 }), [name, text]);
	const [head = [], ...body] = rows;
	const columns = Math.max(head.length, ...body.map((row) => row.length));
	const figures = useMemo(() => numericColumns(rows.slice(1)), [rows]);
	if (!rows.length) return <p className="file-note">This file is empty.</p>;
	const cells = (row: string[]) => Array.from({ length: columns }, (_, i) => row[i] ?? "");
	return (
		<>
			<p className="file-note">{cut ? `Showing the first ${TABLE_ROWS} rows.` : `${body.length} ${body.length === 1 ? "row" : "rows"} · ${columns} ${columns === 1 ? "column" : "columns"}`}</p>
			{/* Focusable, so the keyboard can scroll it sideways. */}
			<div className="file-table" role="region" aria-label={`${name}, as a table`} tabIndex={0}>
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
		</>
	);
}
