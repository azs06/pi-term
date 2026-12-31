import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { INSTRUCTIONS_FILE, MAX_INSTRUCTIONS_CHARS, WORKSPACE_FOLDER } from "../src/runner/protocol.ts";

/** The standing instructions as the server has them (`GET /instructions`). */
export type InstructionsView = { readonly text: string; readonly by: string | null; readonly conflicts: readonly { readonly machine: string; readonly name: string; readonly text: string }[] };

/** This machine's file of them: in the workspace folder the runner syncs (PI_TERM_NOTES, else ~/workspace). */
export function instructionsPath(env: NodeJS.ProcessEnv, home = homedir()): string {
	const notes = env.PI_TERM_NOTES ?? `~/${WORKSPACE_FOLDER}`;
	return join(notes === "~" || notes.startsWith("~/") ? join(home, notes.slice(1)) : notes, INSTRUCTIONS_FILE);
}

/** The id this machine is paired under, if it says (runner.json in pt's state folder). */
export function pairedId(stateDir: string): string | undefined {
	try {
		const id = (JSON.parse(readFileSync(join(stateDir, "runner.json"), "utf8")) as { id?: unknown }).id;
		return typeof id === "string" ? id : undefined;
	} catch {
		return undefined;
	}
}

/** This machine's file, for `push`: it must be there and within the limit, or the server would hold part of it. */
export function fileToPush(path: string): string {
	if (!existsSync(path)) throw new Error(`${path} isn't there: nothing to push`);
	const text = readFileSync(path, "utf8");
	if (text.length > MAX_INSTRUCTIONS_CHARS) throw new Error(`${path} is ${text.length} characters; standing instructions can be ${MAX_INSTRUCTIONS_CHARS} at most`);
	return text;
}

/**
 * The server's copy over this machine's file, for `pull`. What the file held, if it differs, is kept beside it as
 * `USER (before pull).md`, so nothing is lost. Returns that copy's path, if one was made.
 */
export function pullInto(path: string, text: string): string | undefined {
	mkdirSync(dirname(path), { recursive: true });
	let kept: string | undefined;
	if (existsSync(path)) {
		const mine = readFileSync(path, "utf8");
		if (mine === text) return undefined;
		if (mine.trim() !== "") {
			// One of its own each time ("wx" makes it, or fails): an earlier pull's copy stays.
			for (let n = 1; ; n++) {
				kept = join(dirname(path), n === 1 ? "USER (before pull).md" : `USER (before pull ${n}).md`);
				try {
					writeFileSync(kept, mine, { flag: "wx" });
					break;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST" || n > 99) throw error;
				}
			}
		}
	}
	const part = `${path}.${randomBytes(8).toString("hex")}.part`;
	writeFileSync(part, text, { flag: "wx" });
	renameSync(part, path);
	return kept;
}
