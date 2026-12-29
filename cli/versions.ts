/**
 * The versions of pt in ~/.local/share/pi-term, for `pt update` (cli/update.ts):
 *
 *   versions/<version>   one pt; `<version>.2` is a second one of that version, beside one that was changed
 *   current              a symlink to the one in use, switched by one rename
 *   versions.json        which was in use before which, for `pt update --rollback`
 *   .staging.<pid>       what that process is putting in place
 *
 * and ~/.config/pi-term/update.lock, held while one is put in place.
 * scripts/install.sh keeps to the same (its PLACE).
 */
import { spawnSync } from "node:child_process";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { writePrivate } from "../runner/pair.ts";
import { DATA, type Release } from "./service.ts";

const LOCK_MS = 3_000;
/** In the state folder, as that is what no command may read (runner/access.ts): one that reads the file could hold the lock. */
const LOCK = ".config/pi-term/update.lock";

/**
 * Holds the lock until this process ends, however it does: SQLite locks the file with the kernel's own locks, which
 * Node offers nowhere else. The database stays empty.
 */
export function lock(home: string): void {
	try {
		mkdirSync(dirname(join(home, LOCK)), { recursive: true, mode: 0o700 });
		held = new DatabaseSync(join(home, LOCK), { timeout: LOCK_MS });
		held.exec("BEGIN EXCLUSIVE");
	} catch (error) {
		held = undefined;
		if ((error as { errcode?: number }).errcode === 5) throw new Error("another pt update, or the install script, is running", { cause: error });
		throw new Error(`could not lock ${join(home, LOCK)}: ${(error as Error).message}`, { cause: error });
	}
}
/** One that is not referred to any more is closed. */
let held: DatabaseSync | undefined;
export const unlock = () => (held?.close(), (held = undefined));

/** By the name of its folder. */
type History = {
	/** What was in use when each was first switched to. */
	readonly before: Readonly<Record<string, string>>;
	/** A switch whose runner has not been seen up: one that was killed, or is going on. `back`: a rollback. */
	readonly trying?: { readonly to: string; readonly from: string; readonly back: boolean };
	/** The versions that `pt update --rollback` left, and that are not in use again. */
	readonly rolledBack: readonly string[];
};

const historyFile = (home: string) => join(home, DATA, "versions.json");

export function readHistory(home: string): History {
	try {
		const { before, trying, rolledBack } = JSON.parse(readFileSync(historyFile(home), "utf8")) as Record<string, unknown>;
		const { to, from, back } = (trying ?? {}) as Record<string, unknown>;
		return {
			before: Object.fromEntries(Object.entries(before ?? {}).filter(([, folder]) => typeof folder === "string")),
			...(typeof to === "string" && typeof from === "string" && { trying: { to, from, back: back === true } }),
			rolledBack: Array.isArray(rolledBack) ? rolledBack.filter((version) => typeof version === "string") : [],
		};
	} catch {
		return { before: {}, rolledBack: [] };
	}
}

export function writeHistory(home: string, change: Partial<History>): void {
	writePrivate(historyFile(home), `${JSON.stringify({ ...readHistory(home), ...change }, null, "\t")}\n`);
}

/** The release in the folder `name`, if a whole one is there. */
export function releaseIn(home: string, name: string | undefined): Release | undefined {
	if (name === undefined || basename(name) !== name || name.startsWith(".")) return undefined;
	try {
		const root = join(realpathSync(home), DATA, "versions", name);
		const { version } = JSON.parse(readFileSync(join(root, "release.json"), "utf8")) as { version?: unknown };
		return typeof version === "string" && lstatSync(root).isDirectory() && lstatSync(join(root, "pt")).isFile() ? { root, version } : undefined;
	} catch {
		return undefined;
	}
}

/** The one `--rollback` goes to. */
export const versionBefore = (home: string, current: Release) => releaseIn(home, readHistory(home).before[basename(current.root)]);

const alive = (pid: string) => {
	try {
		return /^\d+$/.test(pid) && process.kill(Number(pid), 0);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

/** A new folder for what is put in place; those of killed runs go. */
export function makeStage(home: string): string {
	const data = join(home, DATA);
	const stage = join(data, `.staging.${process.pid}`);
	for (const name of readdirSync(data)) {
		const [, pid] = /^\.staging\.(.+)$/.exec(name) ?? [];
		if (pid !== undefined && (Number(pid) === process.pid || !alive(pid))) rmSync(join(data, name), { recursive: true, force: true });
	}
	mkdirSync(stage, { mode: 0o755 });
	return stage;
}

/**
 * The program and the arguments of every process of this user's: a pt runs `<its folder>/node/bin/node`. Undefined when
 * they can't be listed.
 */
function processes(): readonly string[] | undefined {
	if (process.platform === "linux") {
		// Not ps, which a small Linux lacks.
		try {
			return readdirSync("/proc")
				.filter((name) => /^\d+$/.test(name))
				.flatMap((pid) => [() => readlinkSync(`/proc/${pid}/exe`), () => readFileSync(`/proc/${pid}/cmdline`, "utf8")])
				.map((read) => {
					try {
						return read();
					} catch {
						// It ended, is the kernel's or another user's.
						return "";
					}
				});
		} catch {
			return undefined;
		}
	}
	// Apart: ps cuts off a column that isn't the last. In the C locale it writes an é in a path as something else.
	const lists = ["comm=", "args="].map((what) => spawnSync("/bin/ps", ["-axww", "-o", what], { encoding: "utf8", env: { LC_ALL: "en_US.UTF-8" }, maxBuffer: 64 * 1024 ** 2 }));
	return lists.every(({ status }) => status === 0) ? lists.flatMap(({ stdout }) => stdout.split("\n")) : undefined;
}

/** Deletes the versions of `names` that no process runs from: its sandbox names that folder, and it loads parts of itself late. */
function remove(home: string, stage: string, names: readonly string[]): void {
	if (names.length === 0) return;
	const running = processes();
	for (const name of names) {
		const folder = join(realpathSync(home), DATA, "versions", name);
		if (running === undefined || running.some((each) => each.includes(`${folder}/`))) continue;
		// Whole or not at all, as a rollback may look for it.
		renameSync(folder, join(stage, `old-${name}`));
		rmSync(join(stage, `old-${name}`), { recursive: true, force: true });
	}
}

const kept = (home: string, current: Release) => [basename(current.root), readHistory(home).before[basename(current.root)]];

/** Keeps the version in use and the one before it, and those a process still runs from. */
export function prune(home: string, stage: string, current: Release): void {
	const versions = join(home, DATA, "versions");
	remove(home, stage, readdirSync(versions).filter((name) => !kept(home, current).includes(name)));
}

/** Has the disk hold what is in the folder, so that after a power cut `current` leads to nothing half written. */
function settle(folder: string): void {
	for (const entry of readdirSync(folder, { withFileTypes: true })) {
		const path = join(folder, entry.name);
		if (entry.isDirectory()) settle(path);
		else if (entry.isFile()) flush(path);
	}
	flush(folder);
}
function flush(path: string): void {
	const file = openSync(path, "r");
	try {
		fsyncSync(file);
	} finally {
		closeSync(file);
	}
}

/** Moves the checked pt at `staged` in among the versions, not yet in use. */
export function addVersion(home: string, stage: string, staged: string, version: string, current: Release): Release {
	const versions = join(home, DATA, "versions");
	settle(staged);
	for (let count = 1; ; count++) {
		const name = count === 1 ? version : `${version}.${count}`;
		// One that an update or a rollback left. It may have been changed since.
		if (lstatSync(join(versions, name), { throwIfNoEntry: false }) !== undefined && !kept(home, current).includes(name)) remove(home, stage, [name]);
		try {
			renameSync(staged, join(versions, name));
		} catch (error) {
			if (["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
			throw error;
		}
		flush(versions);
		return releaseIn(home, name)!;
	}
}

/** Two switches of `current`, there and back. Both links are made now: back must also work on a disk that is full by then. */
export function prepareSwitch(home: string, stage: string, from: Release, to: Release): { readonly there: () => void; readonly back: () => void } {
	const [there, back] = [to, from].map(({ root }, at) => {
		const link = join(stage, `current-${at}`);
		// One run may switch twice.
		rmSync(link, { force: true });
		symlinkSync(`versions/${basename(root)}`, link);
		return () => {
			renameSync(link, join(home, DATA, "current"));
			flush(join(home, DATA));
		};
	});
	return { there, back };
}
