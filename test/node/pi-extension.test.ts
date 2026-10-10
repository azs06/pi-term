import { expect, it } from "vitest";
import piTerm, { lastMemoryLines } from "../../extensions/pi/pi-term.ts";

it("takes the last memory lines, skipping anything that isn't one", () => {
	const view = "header text\n0+8|talk: set up\n8+1|user: hi\n\n9+2|talk: done";
	expect(lastMemoryLines(view, 2)).toEqual(["8+1|user: hi", "9+2|talk: done"]);
	expect(lastMemoryLines("", 5)).toEqual([]);
});

it("registers /pt and explains its usage", async () => {
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	piTerm({ registerCommand: (name: string, command: never) => commands.set(name, command) } as never);
	const notes: [string, string][] = [];
	await commands.get("pt")!.handler("", { ui: { notify: (text: string, level: string) => notes.push([text, level]) } });
	expect(notes).toEqual([["Usage: /pt send <message> | /pt note <text> | /pt handoff [goal] | /pt pull [n]", "error"]]);
});
