/* What the transcript's rows and the approval cards share: icon paths and a folded card's first line. */

export const SMILE_PLUS = "M16.9 9.3A7 7 0 1 1 10.7 3M7.5 8.3h.01M11.5 8.3h.01M7 11.8c1.6 1.7 4 1.7 5.6 0M16 1.8v4.4M13.8 4h4.4";
export const COPY = "M7.5 7.5h8.5v8.5H7.5zM4 12.5V4h8.5";
export const CHECK = "M4.5 10.5l3.5 3.5 7.5-8";
/** A pencil: Edit. */
export const EDIT = "M4 16h3l8.5-8.5-3-3L4 13zM11 6l3 3";
/** A folded card's chevron (ask cards, an approval's Details). */
export const CHEVRON_RIGHT = "M8 4l6 6-6 6";
export const DETAILS = "M7.5 5l5 5-5 5";
export const CHEVRON_DOWN = "M5.5 8l4.5 4.5L14.5 8";
/** Two still bars: a run paused on the owner (an approval card's top line). Ink, never the live green. */
export const PAUSE = "M7.5 5.5v9M12.5 5.5v9";
/** The cloud machine (the sidebar's Devices row draws the same cloud). */
export const CLOUD = "M6 15.5a3.5 3.5 0 0 1-.4-7A4.5 4.5 0 0 1 14.3 7.5 3.5 3.5 0 0 1 14 15.5Z";
export const CROSS = "M5.5 5.5l9 9M14.5 5.5l-9 9";

/** The first line of some text, without Markdown's marks, for a folded card. */
export function peek(text: string): string {
	const line = text.split("\n").find((l) => l.trim()) ?? "";
	return line
		.replace(/^\s*(#+|>|[-*+]|\d+\.)\s+/, "")
		.replace(/[*_`]+/g, "")
		.trim();
}
