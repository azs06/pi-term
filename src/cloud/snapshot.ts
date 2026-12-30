import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { RemoteExecutionEnv } from "../runner/remote-env.ts";
import { quote, SNAPSHOT_MARK as MARK } from "./workspace.ts";

/**
 * The cloud machine's whole disk kept as a Cloudflare Container snapshot (public beta since 2026-09-30:
 * https://developers.cloudflare.com/containers/guides/snapshots/), beside the tarball of ~/cloud in R2 (workspace.ts).
 * A snapshot needs no room on the disk it saves, and a start from it has ~/cloud there already, packages and all.
 *
 * It never replaces the tarball: a snapshot works only with the base image it was made from (runner-only releases
 * fetch their runner bundle at startup and keep the snapshot; base-image OS/entrypoint changes make a new one), expires
 * 30 days after its last use, and is Cloudflare's own container only. Whenever it can't be used, a start restores the
 * tarball and the deltas as before.
 *
 * Only ~/cloud is taken from it (FRESH_ENTRYPOINT): /tmp, /var/tmp, the notes clone and the runner's own files start afresh, as
 * they do on a machine started from the image.
 */

const context = BACKGROUND_CONTEXT;

export type CloudSnapshot = {
	readonly id: string;
	readonly size: number;
	/** The image it was made from: the only one it starts with. */
	readonly image: string;
	/** Written to the disk just before it was taken (MARK): a machine that has it started from this snapshot. */
	readonly nonce: string;
	readonly at: number;
	/** When it was taken or last started from: it expires 30 days later. */
	readonly usedAt: number;
	readonly diskMb: number;
	readonly usedBytes?: number;
	/** The deltas in R2 when it was taken: what they hold is in it. */
	readonly deltas: readonly string[];
	/** ~/cloud was saved in R2 too when it was taken; if not, no delta made on top of it would fit what R2 has. */
	readonly complete: boolean;
	/** The credential stamp of a start asked to use it, until that start has: one that never did isn't tried again. */
	readonly tried?: number;
};

/** Cloudflare keeps one 30 days from its last use; a day of margin. */
const KEPT_MS = 29 * 24 * 60 * 60_000;
/** The disk's use may differ by this much with nothing worth a new snapshot (logs, caches). */
const SAME_DISK_BYTES = 50 * 1024 ** 2;

/**
 * Whether the next start, with a disk of `diskMb`, can use it: nothing was saved since, and it still exists. One with
 * work R2 lacks (not `complete`) can't once a delta was stored after it: a machine that started from R2 instead made
 * that delta, on files without this work, so it doesn't fit here.
 */
export function usable(snapshot: CloudSnapshot | undefined, now: { readonly at: number; readonly savedAt?: number; readonly diskMb: number; readonly deltas: readonly string[] }): snapshot is CloudSnapshot {
	return snapshot !== undefined && (snapshot.complete || now.deltas.every((key) => snapshot.deltas.includes(key))) && snapshot.tried === undefined && (now.savedAt ?? 0) <= snapshot.at && now.at - snapshot.usedAt < KEPT_MS && now.diskMb >= snapshot.diskMb;
}

/** Whether a disk whose files haven't changed is still as the snapshot has it (packages installed don't count as changes). */
export function sameDisk(snapshot: CloudSnapshot, usedBytes: number | undefined): boolean {
	return snapshot.usedBytes !== undefined && usedBytes !== undefined && Math.abs(usedBytes - snapshot.usedBytes) < SAME_DISK_BYTES;
}

/**
 * How a machine starts from a snapshot: all but ~/cloud is put away first, then the image's own entrypoint runs. $HOME
 * is the machine's home (the Box sets it).
 */
export const FRESH_ENTRYPOINT = [
	"/bin/sh",
	"-c",
	`: "\${HOME:?}"; rm -rf -- "$HOME/workspace" /var/lib/pi-term /var/lib/pi-term-runner /var/lib/pi-term-runner.tmp; find /tmp /var/tmp -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +; exec /usr/local/bin/pi-term-entrypoint`,
];

type Shell = Pick<RemoteExecutionEnv, "exec">;

/** Mark the disk just before its snapshot is taken; whether it is. The mark may stay: the next one replaces it, and only a machine asked to start from a snapshot is looked at for it. */
export async function markDisk(machine: Shell, home: string, nonce: string): Promise<boolean> {
	const result = await machine.exec(`printf '%s' ${quote(nonce)} > ${quote(`${home}/cloud/${MARK}`)} && sync`, { timeout: 10 }, context).catch(() => undefined);
	return result?.ok === true && result.value.exitCode === 0;
}

/** The mark on the machine's disk, "" with none. Throws when it can't be asked: restoring over a disk that has files would mix the two. */
export async function readMark(machine: Shell, home: string): Promise<string> {
	let out = "";
	const result = await machine.exec(`[ ! -f ${quote(`${home}/cloud/${MARK}`)} ] || cat ${quote(`${home}/cloud/${MARK}`)}`, { timeout: 30, onOutput: (text) => (out += text) }, context);
	if (!result.ok) throw new Error(result.error.message);
	if (result.value.exitCode !== 0) throw new Error(`reading the disk's mark exited with ${result.value.exitCode}`);
	return out.trim();
}
