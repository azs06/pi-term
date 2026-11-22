/* What the transcript's rows and the approval cards share: canonical icon paths and a folded card's first line. */
export {
	CHECK_ICON as CHECK,
	CHEVRON_DOWN_ICON as CHEVRON_DOWN,
	CHEVRON_RIGHT_ICON as CHEVRON_RIGHT,
	CHEVRON_RIGHT_ICON as DETAILS,
	CLOSE_ICON as CROSS,
	CLOUD_ICON as CLOUD,
	COPY_ICON as COPY,
	PENCIL_ICON as EDIT,
	SMILE_PLUS_ICON as SMILE_PLUS,
} from "../common/icons.ts";

/** The first line of some text, without Markdown's marks, for a folded card. */
export function peek(text: string): string {
	const line = text.split("\n").find((l) => l.trim()) ?? "";
	return line
		.replace(/^\s*(#+|>|[-*+]|\d+\.)\s+/, "")
		.replace(/[*_`]+/g, "")
		.trim();
}
