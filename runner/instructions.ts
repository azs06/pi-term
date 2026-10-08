import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { type InstructionsFrame, INSTRUCTIONS_FILE, MAX_INSTRUCTIONS_CHARS } from "../src/runner/protocol.ts";
import type { AccessControl } from "./access.ts";

/**
 * Reports the user's standing instructions (INSTRUCTIONS_FILE in the notes folder) to the agent: on connect and when
 * the file changes. The agent can write the notes folder, and this reads with the runner's rights, so the file must be a
 * plain file the agent's own rules let it read: not a symlink or a hard link to something it may not see.
 */
export class InstructionsWatch {
	readonly path: string;
	private readonly access: Pick<AccessControl, "check">;
	private readonly log: (message: string) => void;
	private stamp: string | undefined;

	constructor(notesDir: string, access: Pick<AccessControl, "check">, log: (message: string) => void = () => {}) {
		this.path = join(notesDir, INSTRUCTIONS_FILE);
		this.access = access;
		this.log = log;
	}

	/** Forget what was sent, so the next check sends again (a new connection). */
	reset(): void {
		this.stamp = undefined;
	}

	/** Send the file if it changed since the last check. A missing file sends nothing: the agent keeps what it has. */
	check(send: (frame: InstructionsFrame) => void): void {
		let stamp: string;
		try {
			const stat = lstatSync(this.path);
			stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
		} catch {
			stamp = "missing";
		}
		if (stamp === this.stamp) return;
		this.stamp = stamp;
		if (stamp === "missing") return;
		const read = readInstructions(this.path, this.access);
		if ("error" in read) return this.log(`instructions not sent: ${read.error}`);
		send({ type: "instructions", ...read });
	}
}

/** The instructions file's text (cut at MAX_INSTRUCTIONS_CHARS) and modification time, or why it can't be used. */
export function readInstructions(path: string, access: Pick<AccessControl, "check">): { text: string; mtime: number } | { error: string } {
	const denied = access.check(path, "read");
	if (denied !== undefined) return { error: denied };
	let fd: number;
	try {
		// O_NOFOLLOW: a symlink planted at the path is refused, not followed to a file the agent may not read.
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (error) {
		return { error: `${path} could not be opened (${(error as NodeJS.ErrnoException).code ?? String(error)})` };
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) return { error: `${path} is not a plain file` };
		if (stat.nlink > 1) return { error: `${path} has other hard links; it must be a file of its own` };
		// Characters are at most 4 bytes; read no more than that bound.
		const buffer = Buffer.alloc(Math.min(stat.size, MAX_INSTRUCTIONS_CHARS * 4));
		const length = buffer.length === 0 ? 0 : readSync(fd, buffer, 0, buffer.length, 0);
		const text = buffer.subarray(0, length).toString("utf8");
		const cut = text.length > MAX_INSTRUCTIONS_CHARS || stat.size > buffer.length;
		return { text: cut ? `${text.slice(0, MAX_INSTRUCTIONS_CHARS)}\n[cut: the file is longer than ${MAX_INSTRUCTIONS_CHARS} characters]` : text, mtime: stat.mtimeMs };
	} finally {
		closeSync(fd);
	}
}
