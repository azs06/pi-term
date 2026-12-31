import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type InstructionsFrame, type InstructionsSetFrame, INSTRUCTIONS_FILE, instructionsHash, MAX_INSTRUCTIONS_CHARS } from "../src/runner/protocol.ts";
import type { AccessControl } from "./access.ts";

/**
 * Keeps the user's standing instructions (INSTRUCTIONS_FILE in the notes folder) in step with the server's copy, which
 * is the one of record: reports the file on connect and when it changes, saying which version of the server's it was
 * last the same as, and writes the server's copy when it is sent, unless the file was edited since that version (then
 * the file stays, and the server is told of it). The agent can write the notes folder, and this reads with the
 * runner's rights, so the file must be a plain file the agent's own rules let it read: not a symlink or a hard link to
 * something it may not see.
 */
export class InstructionsWatch {
	readonly path: string;
	private readonly access: Pick<AccessControl, "check">;
	private readonly log: (message: string) => void;
	/** Where the version this machine last had is kept, across restarts; none: nothing is kept (a test). */
	private readonly basePath: string | undefined;
	private stamp: string | undefined;

	constructor(notesDir: string, access: Pick<AccessControl, "check">, log: (message: string) => void = () => {}, basePath?: string) {
		this.path = join(notesDir, INSTRUCTIONS_FILE);
		this.access = access;
		this.log = log;
		this.basePath = basePath;
	}

	/** The server's version this machine's file was last the same as ("": none yet). */
	private get base(): string {
		if (this.basePath === undefined) return this.held;
		try {
			return readFileSync(this.basePath, "utf8").trim();
		} catch {
			return "";
		}
	}
	private set base(hash: string) {
		this.held = hash;
		if (this.basePath === undefined) return;
		try {
			mkdirSync(dirname(this.basePath), { recursive: true });
			writeFileSync(this.basePath, `${hash}\n`, { mode: 0o600 });
		} catch (error) {
			this.log(`instructions: the version this machine has could not be noted (${String(error)})`);
		}
	}
	private held = "";

	/** Forget what was sent, so the next check sends again (a new connection). */
	reset(): void {
		this.stamp = undefined;
	}

	/** Send the file if it changed since the last check. A missing file is said to be missing: the server sends its copy. */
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
		if (stamp === "missing") return send({ type: "instructions", text: "", mtime: 0, base: this.base, missing: true });
		const read = readInstructions(this.path, this.access);
		if ("error" in read) return this.log(`instructions not sent: ${read.error}`);
		send({ type: "instructions", text: read.text, mtime: read.mtime, base: this.base, ...(read.cut && { cut: true }) });
	}

	/**
	 * The server's copy arrived. Written over a file that is missing, or still the version this machine last had; a file
	 * already the same only notes the version. A file edited since is left alone and reported, for the user to say
	 * which stands.
	 */
	apply(frame: InstructionsSetFrame, send: (frame: InstructionsFrame) => void): void {
		if (typeof frame.text !== "string" || typeof frame.hash !== "string") return;
		let missing = false;
		try {
			lstatSync(this.path);
		} catch {
			missing = true;
		}
		const read = missing ? undefined : readInstructions(this.path, this.access);
		if (read !== undefined && "error" in read) return this.log(`instructions not taken: ${read.error}`);
		const mine = read === undefined ? undefined : instructionsHash(read.text);
		if (mine === frame.hash) {
			this.base = frame.hash;
			return;
		}
		// Only its beginning was read: written over, the rest would be gone.
		if (read?.cut === true) return this.log(`instructions not taken: ${this.path} is longer than ${MAX_INSTRUCTIONS_CHARS} characters; shorten it and it syncs again`);
		if (mine !== undefined && mine !== this.base && !(read!.text.trim() === "" && this.base === "")) {
			this.log("instructions: the server's copy changed and so did this machine's file; the file is kept (pt rules push or pull settles it)");
			this.stamp = undefined;
			return this.check(send);
		}
		// A server with none sends nothing to write over a file that isn't there.
		if (missing && frame.text === "") {
			this.base = frame.hash;
			return;
		}
		const denied = this.access.check(this.path, "write");
		if (denied !== undefined) return this.log(`instructions not taken: ${denied}`);
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			// A name of its own, made anew ("wx"): a link the agent left at a name it could guess would be written through.
			const part = `${this.path}.${randomBytes(8).toString("hex")}.part`;
			writeFileSync(part, frame.text, { flag: "wx" });
			renameSync(part, this.path);
			this.base = frame.hash;
			// The file is the server's now: nothing to report of it.
			const stat = lstatSync(this.path);
			this.stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
		} catch (error) {
			this.log(`instructions not taken: ${String(error)}`);
		}
	}
}

/** The instructions file's text (cut at MAX_INSTRUCTIONS_CHARS) and modification time, or why it can't be used. */
export function readInstructions(path: string, access: Pick<AccessControl, "check">): { text: string; mtime: number; cut?: boolean } | { error: string } {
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
		return { text: cut ? `${text.slice(0, MAX_INSTRUCTIONS_CHARS)}\n[cut: the file is longer than ${MAX_INSTRUCTIONS_CHARS} characters]` : text, mtime: stat.mtimeMs, ...(cut && { cut }) };
	} finally {
		closeSync(fd);
	}
}
