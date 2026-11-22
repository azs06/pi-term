/*
 * A text file, read: Markdown drawn as the chat draws a reply (lib/markdown.ts: marked, then the sanitizer), CSV and TSV
 * as a table, code/plain text with Shiki syntax highlighting and line numbers (falling back to a single <pre> above
 * CODE_TABLE_LINE_LIMIT so huge newline-heavy files stay fast). Markdown and tables have a Source view too.
 * Both Viewer.tsx and FilesPanel.tsx show files this way.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { highlightable, type Run, toRuns } from "../../lib/code-blocks.ts";
import { delimiterFor, numericColumns, parseCsv, type Table } from "../../lib/csv.ts";
import { markdown } from "../../lib/markdown.ts";
import { useScrollEdges } from "../common/scrollEdges.ts";
import { enhanceCodeBlocks } from "../transcript/codeBlocks.ts";
import { codeLanguage } from "./files.ts";
import { textMode } from "./viewing.ts";

/** The rows a table shows, past its header: enough to read, few enough to draw at once. */
export const TABLE_ROWS = 500;

/**
 * Maximum lines drawn as a line-numbered table; longer files render in a single <pre> so 512 KB newline-heavy files
 * never create tens of thousands of DOM rows.
 */
export const CODE_TABLE_LINE_LIMIT = 2000;

type Highlighter = typeof import("../transcript/highlight.ts");
let highlighterPromise: Promise<Highlighter> | undefined;

export function FileText({
	name,
	text,
	source: controlledSource,
	onSourceChange,
	hideBar = false,
	wrap = true,
}: {
	name: string;
	text: string;
	/** Optional controlled Source toggle (used by FilesPanel's unified file header). */
	source?: boolean;
	onSourceChange?: (source: boolean) => void;
	/** Hide the internal Markdown/Table bar when the parent header already renders the toggle. */
	hideBar?: boolean;
	/** Wrap long lines in code/source views (defaults to true so Viewer keeps wrapping on phones). */
	wrap?: boolean;
}) {
	const mode = textMode(name);
	const [localSource, setLocalSource] = useState(false);
	const source = controlledSource ?? localSource;
	const setSource = onSourceChange ?? setLocalSource;
	const table = useMemo(() => (mode === "table" ? parseCsv(text, { delimiter: delimiterFor(name), limit: TABLE_ROWS + 1 }) : undefined), [mode, name, text]);
	if (mode === "text") return <CodeView name={name} text={text} wrap={wrap} />;
	return (
		// data-file stays what the file is (a table's measure holds while its Source shows); data-mode is what shows.
		<div className="file-read" data-file={mode} data-mode={source ? "source" : mode}>
			{!hideBar && (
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
			)}
			{source ? <CodeView name={name} text={text} wrap={wrap} /> : table ? <CsvTable name={name} table={table} /> : <RenderedMarkdown text={text} />}
		</div>
	);
}

/** A table's line over it: how big it is, or that it is cut. */
export function tableLine({ rows, cut }: Table): string {
	if (cut) return `Showing the first ${TABLE_ROWS} rows`;
	const body = Math.max(0, rows.length - 1);
	const columns = Math.max(0, ...rows.map((row) => row.length));
	return `${body} ${body === 1 ? "row" : "rows"} · ${columns} ${columns === 1 ? "column" : "columns"}`;
}

/** Summary string for a CSV/TSV file, used by FilesPanel's unified header. */
export function csvSummary(name: string, text: string): string {
	return tableLine(parseCsv(text, { delimiter: delimiterFor(name), limit: TABLE_ROWS + 1 }));
}

/**
 * Code and plain text with line numbers and lazy Shiki syntax highlighting (reusing PiTerm's --code-token-* palette).
 * Falls back to a single <pre> above CODE_TABLE_LINE_LIMIT lines so large files stay responsive.
 */
function CodeView({ name, text, wrap }: { name: string; text: string; wrap: boolean }) {
	const info = codeLanguage(name);
	const lang = info?.lang ?? "";
	const trimmed = useMemo(() => (text.endsWith("\n") ? text.slice(0, -1) : text), [text]);
	const rawLines = useMemo(() => (text.length === 0 ? [] : trimmed.split("\n")), [text.length, trimmed]);
	const tooManyLines = rawLines.length > CODE_TABLE_LINE_LIMIT;
	const [runs, setRuns] = useState<Run[][] | undefined>(undefined);

	useEffect(() => {
		setRuns(undefined);
		if (tooManyLines || !lang || lang === "text" || lang === "csv" || lang === "tsv" || !highlightable(lang, trimmed)) return;
		let cancelled = false;
		const load = (highlighterPromise ??= import("../transcript/highlight.ts"));
		void load
			.then((mod) => mod.tokenize(trimmed, lang))
			.then((tokens) => {
				if (!cancelled) setRuns(toRuns(tokens));
			})
			.catch(() => {
				// Unknown Shiki grammar or offline chunk: fall back silently to plain lines.
			});
		return () => {
			cancelled = true;
		};
	}, [lang, trimmed, tooManyLines]);

	if (rawLines.length === 0) return <p className="file-note files-empty-text">This file is empty.</p>;
	if (tooManyLines) {
		return <pre className={wrap ? "file-source is-wrap" : "file-source"}>{text}</pre>;
	}

	return (
		<div className="file-code-wrap">
			<table className={wrap ? "file-code-table is-wrap" : "file-code-table"}>
				<tbody>
					{rawLines.map((line, i) => {
						const lineRuns = runs?.[i];
						return (
							<tr key={i}>
								<td className="file-code-ln" aria-hidden="true">
									{i + 1}
								</td>
								<td className="file-code-cell">
									{lineRuns
										? lineRuns.map(([part, kind], j) =>
												kind ? (
													<span key={j} className={`tok-${kind}`}>
														{part}
													</span>
												) : (
													part
												),
											)
										: line || " "}
								</td>
							</tr>
						);
					})}
				</tbody>
			</table>
		</div>
	);
}

/**
 * Markdown, drawn. A picture that won't load (a relative path, a link gone stale) becomes a quiet line with its alt text
 * instead of the browser's broken-image mark: made with DOM calls, its words as text.
 */
export function RenderedMarkdown({ text, className = "body file-doc" }: { text: string; className?: string }) {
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
	return <div ref={box} className={className} dangerouslySetInnerHTML={{ __html: html }}></div>;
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
