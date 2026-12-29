/** What pt downloads after it is installed: the screenshot browser (cli/browser.ts) and the Linux sandbox's tools (cli/sandbox-tools.ts). */
import { createHash } from "node:crypto";
import { chmodSync, closeSync, createReadStream, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { reasonOf, RUNNER_TOKEN, writePrivate } from "../runner/pair.ts";
import { RUNNER_SOCK } from "../runner/status.ts";
import { DATA, dataProblem, type Host } from "./service.ts";

/** Nothing arriving for this long: the network is gone. How long a whole download takes is up to the network. */
const STALLED_MS = 60_000;

/** `from`, an address or an absolute path, as the new file `to`, if it is the pinned one; else no file, and it throws. `size`: what it has, where that is known. */
export async function download({ signal }: Pick<Host, "signal">, from: string, to: string, sha256: string, size?: number): Promise<void> {
	const stalled = new AbortController();
	const timer = setTimeout(() => stalled.abort(new Error("nothing came for a minute")), STALLED_MS);
	const hash = createHash("sha256");
	let bytes = 0;
	const file = openSync(to, "wx", 0o600);
	try {
		for await (const chunk of await open(from, AbortSignal.any([stalled.signal, ...(signal ? [signal] : [])]))) {
			timer.refresh();
			bytes += chunk.length;
			if (size !== undefined && bytes > size) throw new Error(`it is larger than the ${size} bytes expected`);
			hash.update(chunk);
			writeFileSync(file, chunk);
		}
		if (size !== undefined && bytes !== size) throw new Error(`it has ${bytes} bytes, expected ${size}`);
		const actual = hash.digest("hex");
		if (actual !== sha256) throw new Error(`it is not the pinned file: sha256 ${actual}, expected ${sha256}`);
	} catch (error) {
		rmSync(to, { force: true });
		throw signal?.aborted ? new Error("interrupted") : new Error(`could not download ${from} (${reasonOf(error)})`, { cause: error });
	} finally {
		clearTimeout(timer);
		closeSync(file);
	}
}

/** What is at `from`, which has at most `most` bytes. */
export async function fetchSmall({ signal }: Pick<Host, "signal">, from: string, most = 65_536): Promise<Buffer> {
	const chunks: Uint8Array[] = [];
	try {
		for await (const chunk of await open(from, AbortSignal.any([AbortSignal.timeout(STALLED_MS / 2), ...(signal ? [signal] : [])]))) {
			chunks.push(chunk);
			if (chunks.reduce((sum, { length }) => sum + length, 0) > most) throw new Error("too long");
		}
		return Buffer.concat(chunks);
	} catch (error) {
		throw signal?.aborted ? new Error("interrupted") : new Error(`could not read ${from} (${reasonOf(error)})`, { cause: error });
	}
}

async function open(from: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
	if (from.startsWith("/") || from.startsWith("file:")) return createReadStream(from.startsWith("/") ? from : fileURLToPath(from));
	const response = await fetch(from, { signal });
	if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`);
	return response.body;
}

/**
 * The folder `name` in pt's data folder, with a new one inside it for `use` to download into, which is gone afterwards.
 * Every folder is made 755 whatever the umask, as the runner takes no program from under one that others could write
 * (runner/sandbox-tools.ts), and none is reached through a symlink.
 */
export async function staging<T>(home: string, name: string, use: (stage: string, root: string) => Promise<T>): Promise<T> {
	const problem = dataProblem(home, join(DATA, name));
	if (problem !== undefined) throw new Error(problem);
	let root = realpathSync(home);
	for (const part of [...DATA.split("/"), name]) {
		root = join(root, part);
		if (lstatSync(root, { throwIfNoEntry: false }) !== undefined) continue;
		mkdirSync(root);
		chmodSync(root, 0o755);
	}
	// What a killed run left.
	for (const old of readdirSync(root).filter((each) => each.startsWith(".staging."))) rmSync(join(root, old), { recursive: true, force: true });
	const stage = mkdtempSync(join(root, ".staging."));
	try {
		return await use(stage, root);
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

/** Touched as the browser or the sandbox's tools change. */
const CHANGED = "tools-changed";
export const noteChange = (stateDir: string) => writePrivate(join(stateDir, CHANGED), "");

/** Whether the runner that is up started before they, or its credential, last changed, so that it must start again. It makes its socket as it starts. */
export function runnerIsOlder(stateDir: string): boolean {
	const since = (file: string) => statSync(join(stateDir, file), { throwIfNoEntry: false })?.mtimeMs;
	const started = since(RUNNER_SOCK);
	return started !== undefined && [CHANGED, RUNNER_TOKEN].some((file) => (since(file) ?? 0) >= started);
}

/** Deletes the folder `name` of pt's data folder. A symlink in its place goes itself, never what it leads to. False: none was there. */
export function removeDownloads(home: string, name: string): boolean {
	const problem = dataProblem(home);
	if (problem !== undefined) throw new Error(problem);
	const folder = join(home, DATA, name);
	if (lstatSync(folder, { throwIfNoEntry: false }) === undefined) return false;
	rmSync(folder, { recursive: true, force: true });
	return true;
}
