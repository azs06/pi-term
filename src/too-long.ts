/**
 * What a tool answers when text the model wrote is over its limit; undefined when it fits. The model can't count
 * characters exactly, so it is told how long the text is, how much to cut, and what stands meanwhile (`kept`).
 *
 * A tool that answers with this leaves `maxLength` out of its schema: that check runs before the tool, and refuses with
 * "expected at most N characters" and the whole text again, which doesn't say how far over it was.
 */
export function tooLong(what: string, text: string, max: number, kept: string): string | undefined {
	if (text.length <= max) return undefined;
	const n = (count: number) => count.toLocaleString("en-US");
	const over = text.length - max;
	return `${what} can be at most ${n(max)} characters; this is ${n(text.length)}. ${kept} Cut at least ${n(over)} character${over === 1 ? "" : "s"} (more, to be safe) and send the whole text again.`;
}
