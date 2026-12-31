/** Whether a backup (src/backup/export.ts) is whole, told from its last line. */

/**
 * What a backup's last line says, read from its bytes: its counts, or why it isn't whole. For the app and tests; `pt`
 * has its own (cli/backup.ts), on Node's streams. Nothing of the Worker's is used here: the web app imports this file.
 */
export async function backupEnd(bytes: ReadableStream<Uint8Array>): Promise<{ readonly end: true; readonly tables: number; readonly rows: number; readonly keys: number; readonly files: number; readonly skipped: number }> {
	const decoder = new TextDecoder();
	let tail = "";
	for await (const chunk of bytes.pipeThrough(new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>) as unknown as AsyncIterable<Uint8Array>) {
		tail += decoder.decode(chunk, { stream: true });
		// Only the last line matters, and a line may be long: keep what follows the last full line but one.
		const cut = tail.lastIndexOf("\n", tail.length - 2);
		if (cut >= 0) tail = tail.slice(cut + 1);
	}
	return lastLine(tail);
}

/** The meaning of a backup's last line of text. */
export function lastLine(text: string): { readonly end: true; readonly tables: number; readonly rows: number; readonly keys: number; readonly files: number; readonly skipped: number } {
	let last: { end?: boolean; error?: string } | undefined;
	try {
		last = JSON.parse(text.trim()) as typeof last;
	} catch {
		last = undefined;
	}
	if (last?.end === true) return last as ReturnType<typeof lastLine>;
	throw new Error(typeof last?.error === "string" ? `The backup failed part way: ${last.error}` : "The backup was cut short.");
}
