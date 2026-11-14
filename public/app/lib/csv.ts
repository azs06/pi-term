/*
 * CSV and TSV, read for showing as a table (the file viewer, a CSV artifact's preview). RFC 4180's quoting: a field in
 * double quotes may hold the delimiter, line breaks and "" for a quote. Lenient where a file isn't: rows may differ in
 * length, a quote left open runs to the end, a stray quote inside an unquoted field is kept as written, and blank lines
 * are skipped. No DOM, so the node tests load it.
 */

export type Table = {
	/** The rows read, the header first, at most `limit` of them. */
	rows: string[][];
	/** Whether rows past `limit` were left unread. */
	cut: boolean;
};

/** The delimiter a file's name implies: a tab for .tsv and .tab, else a comma. */
export function delimiterFor(name: string): "," | "\t" {
	return /\.(tsv|tab)$/i.test(name) ? "\t" : ",";
}

/** Whether `text` has anything but line breaks from `from` on. */
function moreAfter(text: string, from: number): boolean {
	for (let i = from; i < text.length; i++) if (text[i] !== "\n" && text[i] !== "\r") return true;
	return false;
}

/** `text` as rows of fields; at `limit` rows it stops reading and says whether there were more. */
export function parseCsv(text: string, { delimiter = ",", limit = Number.POSITIVE_INFINITY }: { delimiter?: string; limit?: number } = {}): Table {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	/** Inside a quoted field; `wasQuoted`: the field had quotes (so an empty line with "" is a row, not a blank line). */
	let quoted = false;
	let wasQuoted = false;
	let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
	const endRow = () => {
		if (row.length > 0 || field !== "" || wasQuoted) {
			row.push(field);
			rows.push(row);
		}
		row = [];
		field = "";
		wasQuoted = false;
	};
	while (i < text.length) {
		const c = text[i]!;
		if (quoted) {
			if (c === '"' && text[i + 1] === '"') {
				field += '"';
				i += 2;
			} else {
				if (c === '"') quoted = false;
				else field += c;
				i++;
			}
			continue;
		}
		if (c === '"' && field === "") {
			quoted = true;
			wasQuoted = true;
			i++;
		} else if (c === delimiter) {
			row.push(field);
			field = "";
			wasQuoted = false;
			i++;
		} else if (c === "\n" || c === "\r") {
			endRow();
			i += c === "\r" && text[i + 1] === "\n" ? 2 : 1;
			if (rows.length >= limit) return { rows, cut: moreAfter(text, i) };
		} else {
			field += c;
			i++;
		}
	}
	endRow();
	return { rows: rows.slice(0, limit), cut: rows.length > limit };
}

const NUMBER = /^[-+]?[$€£¥]?\s?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?\s?%?$/;

/** Which columns hold numbers only (amounts, counts, percentages; blanks allowed), to set flush right like figures. */
export function numericColumns(rows: string[][]): boolean[] {
	const columns = Math.max(0, ...rows.map((row) => row.length));
	return Array.from({ length: columns }, (_, i) => {
		const cells = rows.map((row) => (row[i] ?? "").trim()).filter(Boolean);
		return cells.length > 0 && cells.every((cell) => NUMBER.test(cell));
	});
}
