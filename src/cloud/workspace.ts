import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FileShares } from "../files/shares.ts";
import type { RemoteExecutionEnv } from "../runner/remote-env.ts";

/**
 * The cloud machine's workspace kept between starts (tracker rank 20): `~/cloud` (the agent's clones, the npm, Go, and
 * uv caches, tools it installed) is packed into one tarball in R2 when the machine stops for idleness, and unpacked
 * when it next starts, before any tool runs. Without it every start was empty, and each task cloned and installed
 * everything again. Notes are not in it: they sync through their own repo.
 */

const context = BACKGROUND_CONTEXT;

export const WORKSPACE_KEY = "workspace/cloud.tgz";
/** Larger workspaces are not kept (and the last saved one stays); the agent is told to tidy ~/cloud. */
export const MAX_WORKSPACE_BYTES = 3 * 1024 ** 3;
/** The tarball's name inside ~/cloud, where the agent's shell may write and the runner may read; left out of itself. */
const TARBALL = ".pi-term-workspace.tgz";
const SAVE_TIMEOUT_S = 8 * 60;
/**
 * Touched as each save starts and kept once it is stored: anything newer changed since. Saved and restored with
 * ~/cloud (tar keeps times), so a fresh start with nothing new has nothing to save.
 */
const MARKER = ".pi-term-saved";
const CHECK_TIMEOUT_S = 60;

/**
 * Between full saves, each tool call that changed files on the machine stores a delta: only the files changed since
 * the last delta (or full save), so a machine that dies mid-run loses only the call it was running. A start unpacks
 * the full copy, then the deltas in order; the next full save replaces them. Deleted files are not recorded, so one
 * deleted since the full save can come back after a crash, until the next full save.
 */
export const DELTA_PREFIX = "workspace/cloud-delta/";
/** A delta past this is not stored (a build's output, say); deltas pause until the next full save. */
export const MAX_DELTA_BYTES = 200 * 1024 ** 2;
const DELTA_MARKER = ".pi-term-delta";
const DELTA_TARBALL = ".pi-term-delta.tgz";
const DELTA_TIMEOUT_S = 3 * 60;
/** Where git repositories left in /tmp are copied before a save, keeping their path: /tmp/a/b → ~/cloud/tmp/a/b. */
export const KEPT_TMP = "cloud/tmp";
const KEEP_TIMEOUT_S = 3 * 60;
const RESTORE_TIMEOUT_S = 6 * 60;

export type WorkspaceMachine = Pick<RemoteExecutionEnv, "exec" | "fileInfo" | "uploadFile" | "absolutePath">;

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * The safety net for work the agent did in /tmp and did not copy under ~/cloud itself: each git repository there (up
 * to three folders deep) is copied to ~/cloud/tmp/<same path>, without node_modules, so the save keeps it. A failure
 * here never stops the save. Returns the repositories copied.
 */
export async function keepTmpRepositories(machine: Pick<RemoteExecutionEnv, "exec">, home: string): Promise<string[]> {
	const into = `${home}/${KEPT_TMP}`;
	let out = "";
	const script = [
		`find /tmp/ -mindepth 2 -maxdepth 4 -name .git -prune 2>/dev/null | while IFS= read -r git; do`,
		`repo="\${git%/.git}"; dest=${quote(into)}/"\${repo#/tmp/}";`,
		`mkdir -p "$dest" && tar -C "$repo" --exclude=node_modules -cf - . 2>/dev/null | tar -C "$dest" -xf - 2>/dev/null && printf '%s\n' "$repo";`,
		`done`,
	].join(" ");
	const result = await machine.exec(script, { timeout: KEEP_TIMEOUT_S, onOutput: (text) => (out += text) }, context).catch(() => undefined);
	if (!result?.ok) return [];
	return out.split("\n").filter((line) => line.startsWith("/tmp/"));
}

/**
 * Whether there is work to save: a file under ~/cloud newer than the last save (package caches, installed tools,
 * node_modules and pi-term's own files aside), or in a git repository in /tmp (which the save copies under ~/cloud).
 * Never saved, or the check fails: yes. Files only (a folder's time moves when anything inside is added), so a change
 * that only deletes waits for the next save.
 */
export async function workspaceChanged(machine: Pick<RemoteExecutionEnv, "exec">, home: string): Promise<boolean> {
	const cloud = `${home}/cloud`;
	const marker = `${cloud}/${MARKER}`;
	const skip = (root: string) => `\\( -path ${quote(`${root}/.cache`)} -o -path ${quote(`${root}/.go`)} -o -path ${quote(`${root}/.local`)} -o -name node_modules -o -name '.pi-term-*' \\) -prune`;
	const script = [
		`[ -e ${quote(marker)} ] || { echo never; exit 0; };`,
		`{ find ${quote(cloud)} -mindepth 1 ${skip(cloud)} -o ! -type d -newer ${quote(marker)} -print 2>/dev/null;`,
		`find /tmp/ -mindepth 2 -maxdepth 4 -name .git -prune 2>/dev/null | while IFS= read -r git; do find "\${git%/.git}" -name node_modules -prune -o ! -type d -newer ${quote(marker)} -print 2>/dev/null; done; } | head -1`,
	].join(" ");
	let out = "";
	const result = await machine.exec(script, { timeout: CHECK_TIMEOUT_S, onOutput: (text) => (out += text) }, context).catch(() => undefined);
	return !result?.ok || result.value.exitCode !== 0 || out.trim() !== "";
}

/** Pack ~/cloud and store it; a failure leaves the last saved copy in place. */
export async function saveWorkspace(machine: WorkspaceMachine, shares: Pick<FileShares, "store">, home: string): Promise<{ saved: boolean; size?: number; error?: string; kept?: string[] }> {
	const kept = await keepTmpRepositories(machine, home);
	const tarball = `${home}/cloud/${TARBALL}`;
	const packed = await machine.exec(
		`cd ${quote(home)} && rm -f ${quote(tarball)} && touch ${quote(`cloud/${MARKER}.new`)} && tar --exclude=${quote(`cloud/${TARBALL}`)} --exclude=${quote(`cloud/${MARKER}.new`)} --exclude=${quote(`cloud/${DELTA_MARKER}*`)} -czf ${quote(tarball)} cloud`,
		{ timeout: SAVE_TIMEOUT_S },
		context,
	);
	if (!packed.ok) return { saved: false, error: packed.error.message };
	if (packed.value.exitCode !== 0) return { saved: false, error: `tar exited with ${packed.value.exitCode}` };
	try {
		const info = await machine.fileInfo(tarball, context);
		if (!info.ok) return { saved: false, error: info.error.message };
		if (info.value.size > MAX_WORKSPACE_BYTES) return { saved: false, error: `~/cloud is ${Math.round(info.value.size / 1024 ** 2)} MB, over the ${MAX_WORKSPACE_BYTES / 1024 ** 3} GB kept` };
		const uploader = {
			absolutePath: machine.absolutePath.bind(machine),
			fileInfo: machine.fileInfo.bind(machine),
			uploadFile: async (path: string, url: string, partSize: number, ctx: typeof context) => ({ runnerId: "cloud", result: await machine.uploadFile(path, url, partSize, ctx) }),
		};
		const size = await shares.store(uploader, tarball, info.value.size, WORKSPACE_KEY, context);
		// Stored: changes from here on are the next save's (the marker's time is when this one started packing), and the
		// next delta starts from this save.
		await machine.exec(`mv -f ${quote(`${home}/cloud/${MARKER}.new`)} ${quote(`${home}/cloud/${MARKER}`)} && rm -f ${quote(`${home}/cloud/${DELTA_MARKER}`)}`, { timeout: 30 }, context).catch(() => undefined);
		return { saved: true, size, ...(kept.length > 0 ? { kept } : {}) };
	} catch (error) {
		return { saved: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		await machine.exec(`rm -f ${quote(tarball)}`, { timeout: 30 }, context).catch(() => undefined);
	}
}

/**
 * Store what changed since the last delta (or full save) under `key`: files under ~/cloud (caches, tools and
 * node_modules aside) and in git repositories in /tmp (stored as ~/cloud/tmp/<path>, where the full save keeps them).
 */
export async function saveDelta(
	machine: WorkspaceMachine,
	shares: Pick<FileShares, "store">,
	home: string,
	key: string,
): Promise<{ saved: boolean; unchanged?: boolean; tooBig?: boolean; size?: number; error?: string }> {
	const cloud = `${home}/cloud`;
	const tarball = `${cloud}/${DELTA_TARBALL}`;
	const inCloud = `${cloud}/${DELTA_MARKER}-cloud`;
	const inTmp = `${cloud}/${DELTA_MARKER}-tmp`;
	const skip = `\\( -path cloud/.cache -o -path cloud/.go -o -path cloud/.local -o -name node_modules -o -name '.pi-term-*' \\) -prune`;
	let out = "";
	const script = [
		`cd ${quote(home)} || exit 2;`,
		// Since the last delta, else the last full save, else everything.
		`ref="$PWD/cloud/${DELTA_MARKER}"; [ -e "$ref" ] || ref="$PWD/cloud/${MARKER}"; if [ -e "$ref" ]; then set -- -newer "$ref"; else set --; fi;`,
		`touch ${quote(`cloud/${DELTA_MARKER}.new`)} || exit 2;`,
		`find cloud -mindepth 1 ${skip} -o ! -type d "$@" -print0 > ${quote(inCloud)} 2>/dev/null;`,
		`(cd / && find tmp/ -mindepth 2 -maxdepth 4 -name .git -prune 2>/dev/null | while IFS= read -r git; do find "\${git%/.git}" -name node_modules -prune -o ! -type d "$@" -print0 2>/dev/null; done) > ${quote(inTmp)};`,
		`if [ ! -s ${quote(inCloud)} ] && [ ! -s ${quote(inTmp)} ]; then rm -f ${quote(inCloud)} ${quote(inTmp)}; echo unchanged; exit 0; fi;`,
		// Exit 1 is a file that changed or went while being read: what was read is still worth keeping.
		`tar -czf ${quote(tarball)} --null --ignore-failed-read -C ${quote(home)} -T ${quote(inCloud)} -C / --transform 's,^tmp/,cloud/tmp/,' -T ${quote(inTmp)} 2>/dev/null; [ $? -le 1 ] || exit 2;`,
		`rm -f ${quote(inCloud)} ${quote(inTmp)}; echo packed`,
	].join(" ");
	const packed = await machine.exec(script, { timeout: DELTA_TIMEOUT_S, onOutput: (text) => (out += text) }, context);
	if (!packed.ok) return { saved: false, error: packed.error.message };
	if (packed.value.exitCode !== 0) return { saved: false, error: `packing a delta exited with ${packed.value.exitCode}` };
	if (out.includes("unchanged")) return { saved: false, unchanged: true };
	try {
		const info = await machine.fileInfo(tarball, context);
		if (!info.ok) return { saved: false, error: info.error.message };
		if (info.value.size > MAX_DELTA_BYTES) return { saved: false, tooBig: true, error: `a delta of ${Math.round(info.value.size / 1024 ** 2)} MB is over the ${MAX_DELTA_BYTES / 1024 ** 2} MB kept` };
		const uploader = {
			absolutePath: machine.absolutePath.bind(machine),
			fileInfo: machine.fileInfo.bind(machine),
			uploadFile: async (path: string, url: string, partSize: number, ctx: typeof context) => ({ runnerId: "cloud", result: await machine.uploadFile(path, url, partSize, ctx) }),
		};
		const size = await shares.store(uploader, tarball, info.value.size, key, context);
		await machine.exec(`mv -f ${quote(`${cloud}/${DELTA_MARKER}.new`)} ${quote(`${cloud}/${DELTA_MARKER}`)}`, { timeout: 30 }, context);
		return { saved: true, size };
	} catch (error) {
		return { saved: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		await machine.exec(`rm -f ${quote(tarball)}`, { timeout: 30 }, context).catch(() => undefined);
	}
}

/** Unpack one delta over ~/cloud (its paths start with cloud/), fetched from a one-time URL. */
export async function restoreDelta(machine: Pick<RemoteExecutionEnv, "exec">, home: string, url: string): Promise<{ restored: boolean; error?: string }> {
	const result = await machine.exec(`set -o pipefail 2>/dev/null; curl -fsS ${quote(url)} | tar -xzf - -C ${quote(home)}`, { timeout: RESTORE_TIMEOUT_S }, context);
	if (!result.ok) return { restored: false, error: result.error.message };
	return result.value.exitCode === 0 ? { restored: true } : { restored: false, error: `restoring a delta exited with ${result.value.exitCode}` };
}

/** After the deltas are unpacked: they are stored already, so the next delta starts from here. */
export async function markDeltasRestored(machine: Pick<RemoteExecutionEnv, "exec">, home: string): Promise<void> {
	await machine.exec(`touch ${quote(`${home}/cloud/${DELTA_MARKER}`)}`, { timeout: 30 }, context).catch(() => undefined);
}

/** Unpack the saved copy into ~/cloud, fetched by the machine from a one-time URL. */
export async function restoreWorkspace(machine: Pick<RemoteExecutionEnv, "exec">, home: string, url: string): Promise<{ restored: boolean; error?: string }> {
	// Into ~/cloud, without its own entry: the folder is root's (the agent only writes inside it), so tar can't set its times.
	const into = `${home}/cloud`;
	const result = await machine.exec(`set -o pipefail 2>/dev/null; curl -fsS ${quote(url)} | tar -xzf - -C ${quote(into)} --strip-components=1`, { timeout: RESTORE_TIMEOUT_S }, context);
	if (!result.ok) return { restored: false, error: result.error.message };
	return result.value.exitCode === 0 ? { restored: true } : { restored: false, error: `restore exited with ${result.value.exitCode}` };
}
