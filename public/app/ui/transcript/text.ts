/* What the transcript's rows and the approval cards share: canonical icon paths and a folded card's first line. */
import { plainFirstLine } from "../../lib/plain.ts";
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

/**
 * The first line of some text, without Markdown's marks, for a folded card: parsed (lib/plain.ts), so a link shows its
 * words, a list or a heading its text, and `snake_case` keeps its underscore.
 */
export function peek(text: string): string {
	return plainFirstLine(text);
}

/** An error at most this long, on one line, is shown whole: folding it would hide no more than its own head. */
export const ERROR_WHOLE_MAX = 90;
/** A head longer than this says too much for the one line it stands on. */
const ERROR_HEAD_MAX = 60;

/**
 * A failed reply's error, for its row (Rows.tsx ErrorRow): the clause it starts with, for the one line its fold shows
 * ("Provider is not configured", of "Provider is not configured: deepseek (also tried: …)"), with the whole of it
 * inside. None when it is short enough to show whole, or has no head of a fitting length to stand for it: the row then
 * shows it all, under its label.
 */
export function errorHead(text: string): string | undefined {
	const whole = text.trim();
	if (whole.length <= ERROR_WHOLE_MAX && !whole.includes("\n")) return undefined;
	const head = (whole.split(/:\s|\s\(|\n|\.\s/)[0] ?? "").trim().replace(/[.:;,]+$/, "");
	if (head.length < 4 || head.length > ERROR_HEAD_MAX || head === whole) return undefined;
	// Data, not words (a JSON body's `{"error"`): nothing a head could say.
	if (/^[[{"'<]/.test(head)) return undefined;
	return head;
}
