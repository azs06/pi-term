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

