import { expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { parseMemoryView } from "../public/app/state.js";

it("reads the memory view's lines with the message range each covers", () => {
	const view = "0+8|talk: Set up pi-term on Cloudflare; picked DeepSeek for the cloud\n8+1|user: remind me to call the bank\nnot a line\n9+2|talk: Set the reminder for 17:00";
	expect(parseMemoryView(view)).toEqual([
		{ id: 0, n: 8, text: "talk: Set up pi-term on Cloudflare; picked DeepSeek for the cloud" },
		{ id: 8, n: 1, text: "user: remind me to call the bank" },
		{ id: 9, n: 2, text: "talk: Set the reminder for 17:00" },
	]);
	expect(parseMemoryView(undefined)).toEqual([]);
});
