import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type InstructionsFrame, MAX_INSTRUCTIONS_CHARS } from "../src/runner/protocol.ts";
import { AccessControl } from "./access.ts";
import { InstructionsWatch, readInstructions } from "./instructions.ts";

let dir: string;
let notes: string;
let access: AccessControl;
let file: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-term-instructions-"));
	notes = join(dir, "notes");
	mkdirSync(join(notes, "pi-term"), { recursive: true });
	writeFileSync(join(dir, "secret.txt"), "the user's secret");
	writeFileSync(join(dir, "access.jsonc"), JSON.stringify({ folders: [{ path: notes, access: "read-write" }] }));
	access = new AccessControl(join(dir, "access.jsonc"), join(dir, "state"));
	file = join(notes, "pi-term", "USER.md");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("reads the file and its modification time", () => {
	writeFileSync(file, "- Reply briefly.\n");
	utimesSync(file, 1_700_000_000, 1_700_000_000);
	expect(readInstructions(file, access)).toEqual({ text: "- Reply briefly.\n", mtime: 1_700_000_000_000 });
});

it("refuses a symlink or a hard link to a file the agent may not read", () => {
	symlinkSync(join(dir, "secret.txt"), file);
	expect(readInstructions(file, access)).toHaveProperty("error");
	rmSync(file);
	linkSync(join(dir, "secret.txt"), file);
	const read = readInstructions(file, access);
	expect(read).toHaveProperty("error");
	expect(JSON.stringify(read)).not.toContain("secret");
});

it("cuts a long file and says so", () => {
	writeFileSync(file, "x".repeat(MAX_INSTRUCTIONS_CHARS + 50));
	const read = readInstructions(file, access) as { text: string };
	expect(read.text.startsWith("x".repeat(MAX_INSTRUCTIONS_CHARS))).toBe(true);
	expect(read.text).toContain("[cut:");
});

it("sends on change only, and again after a reconnect", () => {
	const sent: InstructionsFrame[] = [];
	const watch = new InstructionsWatch(notes, access);
	watch.check((frame) => sent.push(frame));
	// Missing: said once, so the server can send its copy.
	watch.check((frame) => sent.push(frame));
	expect(sent).toMatchObject([{ text: "", missing: true }]);
	sent.length = 0;
	writeFileSync(file, "one");
	watch.check((frame) => sent.push(frame));
	watch.check((frame) => sent.push(frame));
	expect(sent.map((frame) => frame.text)).toEqual(["one"]);
	writeFileSync(file, "two, longer");
	watch.check((frame) => sent.push(frame));
	watch.reset();
	watch.check((frame) => sent.push(frame));
	expect(sent.map((frame) => frame.text)).toEqual(["one", "two, longer", "two, longer"]);
});
