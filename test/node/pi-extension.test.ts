import { afterEach, expect, it, vi } from "vitest";
import piTerm, { lastMemoryLines, MISSING_URL } from "../../extensions/pi/pi-term.ts";

afterEach(() => {
	vi.unstubAllEnvs();
});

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

it("says PI_TERM_URL is missing, before any model call or editor, when it isn't set", async () => {
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	piTerm({ registerCommand: (name: string, command: never) => commands.set(name, command) } as never);
	const notes: [string, string][] = [];
	const touched: string[] = [];
	const ctx = {
		cwd: "/tmp",
		hasUI: true,
		model: {},
		ui: {
			notify: (text: string, level: string) => notes.push([text, level]),
			editor: () => void touched.push("editor"),
		},
		sessionManager: {
			getBranch: () => {
				touched.push("session");
				return [];
			},
		},
		modelRegistry: { complete: () => void touched.push("model") },
	};
	for (const value of ["", "   "]) {
		vi.stubEnv("PI_TERM_URL", value);
		for (const args of ["send hi", "note a thought", "handoff wrap up", "pull 5"]) {
			notes.length = 0;
			await commands.get("pt")!.handler(args, ctx);
			expect(notes, `${args} with PI_TERM_URL ${JSON.stringify(value)}`).toEqual([[`PiTerm: ${MISSING_URL}`, "error"]]);
		}
	}
	expect(touched).toEqual([]);
});
