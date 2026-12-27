import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FileShares } from "../files/shares.ts";
import type { RemoteExecutionEnv } from "../runner/remote-env.ts";

/**
 * The cloud machine's workspace kept between starts (tracker rank 20): `~/cloud` (the agent's clones, the npm, Go, and
 * uv caches, tools it installed) is packed into one tarball in R2 when the machine stops for idleness, and unpacked
 * when it next starts, before any tool runs. Without it every start was empty, and each task cloned and installed
 * everything again. Notes are not in it: they sync through their own repo (except what a stop could not push, which
 * the machine copies into ~/cloud/recovered-notes/<time>/ just before this save: runner/notes.ts `keep`). Neither are
 * folder projects (~/cloud/projects): their master copy is in R2 (src/projects/), and each is put back file by file
 * when it is used.
 *
 * Git repositories in /tmp are kept too, in a mirror inside ~/cloud (`MIRROR`) that only these saves write, and are
 * put back in /tmp at the next start: the agent's commands still find them where they were, and nothing is ever copied
 * over a folder the agent works in.
 *
 * Between full saves, each tool call that changed files stores a delta: the files changed since the last delta (or full
 * save), and a list of the files deleted since. A start unpacks the full copy, then the deltas in order, so a machine
 * that dies mid-run loses only the call it was running; the next full save replaces them.
 */

const context = BACKGROUND_CONTEXT;

export const WORKSPACE_KEY = "workspace/cloud.tgz";
/** Larger workspaces are not kept (and the last saved one stays); the agent is told to free space with cloud_machine clean. */
export const MAX_WORKSPACE_BYTES = 3 * 1024 ** 3;
export const DELTA_PREFIX = "workspace/cloud-delta/";
/** A delta past this is not stored (a build's output, say); deltas pause until the next full save. */
export const MAX_DELTA_BYTES = 200 * 1024 ** 2;
/** Where /tmp's git repositories are kept inside ~/cloud, by path: /tmp/a/b → ~/cloud/.tmp-repos/a/b. */
export const MIRROR = ".tmp-repos";
/** Folder projects' copies on the machine (~/cloud/projects/<slug>): their master copy is kept in R2 (src/projects/), so they are not stored twice. */
export const PROJECTS_FOLDER = "projects";

/** The one-time tokens the machine fetches a saved copy or delta with (src/agent-do.ts `workspaceUrl`), in DO KV. */
export const WORKSPACE_TOKEN_PREFIX = "workspace-token:";

/**
 * Tokens never fetched (a restore that gave up, a machine gone meanwhile) are let go once expired, from the AgentDO's
 * daily upkeep; how many went. One from before deltas is a bare expiry, refused anyway: it goes too.
 */
export function sweepWorkspaceTokens(kv: Pick<SyncKvStorage, "list" | "delete">, now: number): number {
	let swept = 0;
	for (const [key, grant] of kv.list<{ expires: number } | number>({ prefix: WORKSPACE_TOKEN_PREFIX })) {
		if ((typeof grant === "object" && grant !== null ? grant.expires : typeof grant === "number" ? grant : 0) >= now) continue;
		kv.delete(key);
		swept++;
	}
	return swept;
}

/** pi-term's own files in ~/cloud all start so; none is ever part of what is compared or stored as work. */
const TARBALL = ".pi-term-workspace.tgz";
const DELTA_TARBALL = ".pi-term-delta.tgz";
/** Touched as a full save starts, kept once it is stored: anything newer changed since. Saved and restored with ~/cloud. */
const MARKER = ".pi-term-saved";
/** The same for the last delta (or restore); never stored. */
const DELTA_MARKER = ".pi-term-delta";
/** The files there were at the last save, delta or restore (sorted), so a delete is a change too; never stored. */
const INVENTORY = ".pi-term-inventory";
/** Where a finished session's checkout is moved before it is deleted (storage.ts), so one cut off half way is never taken for a checkout; never stored. */
export const REMOVING = ".pi-term-removing";
/** On a disk about to be snapshotted (snapshot.ts): which snapshot it is. Never stored: a machine restored from here didn't start from one. */
export const SNAPSHOT_MARK = ".pi-term-snapshot";
/** Inside a delta: the files deleted since the one before. */
const DELETED = ".pi-term-deleted";

const SAVE_TIMEOUT_S = 8 * 60;
const DELTA_TIMEOUT_S = 3 * 60;
const CHECK_TIMEOUT_S = 60;
const RESTORE_TIMEOUT_S = 6 * 60;

export type WorkspaceMachine = Pick<RemoteExecutionEnv, "exec" | "fileInfo" | "uploadFile" | "absolutePath">;

export const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export type CloudDisk = { readonly totalBytes: number; readonly usedBytes: number; readonly freeBytes: number };

/** A shell command printing the disk `folder` (shell words) is on, as `diskOf` reads it. */
export const diskLine = (folder: string) => `df -Pk ${folder} 2>/dev/null | awk 'NR==2 {printf "PI_DISK\\t%s\\t%s\\t%s\\n", $2+0, $3+0, $4+0}'`;

/** The disk as `diskLine` printed it in `output`, once its whole line is there; undefined when it couldn't be read. */
export function diskOf(output: string): CloudDisk | undefined {
	const found = /^PI_DISK\t(\d+)\t(\d+)\t(\d+)\r?\n/m.exec(output);
	return found === null ? undefined : { totalBytes: Number(found[1]) * 1024, usedBytes: Number(found[2]) * 1024, freeBytes: Number(found[3]) * 1024 };
}

/** Run from home: what counts as work under ~/cloud (caches, installed tools, node_modules, the mirror and pi-term's files aside). */
const CLOUD_FILES = `find cloud -mindepth 1 \\( -path cloud/.cache -o -path cloud/.go -o -path cloud/.local -o -path cloud/${MIRROR} -o -path cloud/${PROJECTS_FOLDER} -o -name node_modules -o -name '.pi-term-*' \\) -prune -o ! -type d`;
/** Run from /: each git repository in /tmp (up to three folders deep), one per line, as tmp/<path>. */
const TMP_REPOS = `(cd / && find tmp/ -mindepth 2 -maxdepth 4 -name .git -prune 2>/dev/null | sed 's,/\\.git$,,')`;
/**
 * Shell functions every script here starts with (from home). `files [find args]`: the work's files as stored, sorted,
 * /tmp's under cloud/${MIRROR}/; with `-newer <file>`, only those changed since.
 */
const PRELUDE = [
	`tmp_files() { ${TMP_REPOS} | while IFS= read -r repo; do (cd / && find "$repo" -name node_modules -prune -o ! -type d "$@" -print 2>/dev/null); done; };`,
	`files() { { ${CLOUD_FILES} "$@" -print 2>/dev/null; tmp_files "$@" | sed 's,^tmp/,cloud/${MIRROR}/,'; } | LC_ALL=C sort; };`,
].join(" ");

/**
 * Whether there is work to save: a file newer than the last full save, or a file added or deleted since the last save
 * or restore (the inventory). Never saved, or the check fails: yes.
 */
export async function workspaceChanged(machine: Pick<RemoteExecutionEnv, "exec">, home: string, onDisk?: (disk: CloudDisk) => void): Promise<boolean> {
	const script = [
		`cd ${quote(home)} || exit 2; ${PRELUDE}`,
		`${diskLine("cloud")};`,
		`[ -e cloud/${MARKER} ] && [ -e cloud/${INVENTORY} ] || { echo never; exit 0; };`,
		`[ -n "$(files -newer "$PWD/cloud/${MARKER}" | head -1)" ] && { echo newer; exit 0; };`,
		`files | cmp -s - cloud/${INVENTORY} || echo listed`,
	].join(" ");
	let out = "";
	const result = await machine.exec(script, { timeout: CHECK_TIMEOUT_S, onOutput: (text) => (out += text) }, context).catch(() => undefined);
	const disk = diskOf(out);
	if (disk !== undefined) onDisk?.(disk);
	return !result?.ok || result.value.exitCode !== 0 || out.replace(/^PI_DISK\t.*$/m, "").trim() !== "";
}

/**
 * Bring the mirror up to date with /tmp: each repository copied afresh (without node_modules, so a deleted file goes
 * too), swapped in only once the copy is whole; one whose /tmp folder is gone (the agent removed it: a start puts every
 * one back) leaves the mirror. Returns the repositories kept.
 */
async function mirrorTmp(machine: Pick<RemoteExecutionEnv, "exec">, home: string): Promise<string[]> {
	const mirror = `cloud/${MIRROR}`;
	const script = [
		`cd ${quote(home)} || exit 2;`,
		`${TMP_REPOS} | while IFS= read -r repo; do rel="\${repo#tmp/}"; dest=${mirror}/"$rel";`,
		`rm -rf "$dest.new" && mkdir -p "$dest.new" && tar -C "/$repo" --exclude=node_modules -cf - . 2>/dev/null | tar -C "$dest.new" -xf - 2>/dev/null`,
		`&& rm -rf "$dest.old" && { [ ! -e "$dest" ] || mv "$dest" "$dest.old"; } && mv "$dest.new" "$dest" && rm -rf "$dest.old" && printf '/tmp/%s\\n' "$rel"; done;`,
		`[ -d ${mirror} ] && find ${mirror} -mindepth 2 -maxdepth 4 -name .git -prune 2>/dev/null | sed 's,/\\.git$,,' | while IFS= read -r kept; do`,
		`[ -d "/tmp/\${kept#${mirror}/}" ] || rm -rf "$kept"; done; true`,
	].join(" ");
	let out = "";
	const result = await machine.exec(script, { timeout: SAVE_TIMEOUT_S, onOutput: (text) => (out += text) }, context).catch(() => undefined);
	if (!result?.ok) return [];
	return out.split("\n").filter((line) => line.startsWith("/tmp/"));
}

function uploaderOf(machine: WorkspaceMachine) {
	return {
		absolutePath: machine.absolutePath.bind(machine),
		fileInfo: machine.fileInfo.bind(machine),
		uploadFile: async (path: string, url: string, partSize: number, ctx: typeof context) => ({ runnerId: "cloud", result: await machine.uploadFile(path, url, partSize, ctx) }),
	};
}

/** Format tar's failure output with its real exit code, free disk space (if reported), and stderr tail. */
export function formatTarFailure(exitCode: number, output: string): string {
	let freeBytes: number | undefined;
	const lines: string[] = [];
	for (const raw of output.split(/\r?\n/)) {
		const match = /^__PI_TAR_FREE__=(\d+)$/.exec(raw.trim());
		if (match) {
			freeBytes = Number(match[1]) * 1024;
			continue;
		}
		const trimmed = raw.trim();
		if (trimmed && !trimmed.startsWith("PI_DISK\t")) lines.push(trimmed);
	}
	const freeText =
		freeBytes === undefined
			? ""
			: ` (${freeBytes < 1024 ** 3 ? `${Math.round(freeBytes / 1024 ** 2)} MB` : `${(freeBytes / 1024 ** 3).toFixed(1)} GB`} free on disk)`;
	const tail = lines.slice(-3).join(" | ").replace(/\s+/g, " ").trim().slice(0, 220);
	return `tar exited with ${exitCode}${freeText}${tail ? `: ${tail}` : ""}`;
}

/** Pack ~/cloud (with the mirror of /tmp's repositories) and store it; a failure leaves the last saved copy in place. */
export async function saveWorkspace(machine: WorkspaceMachine, shares: Pick<FileShares, "store">, home: string, onDisk?: (disk: CloudDisk) => void): Promise<{ saved: boolean; size?: number; error?: string; kept?: string[] }> {
	const kept = await mirrorTmp(machine, home);
	const tarball = `${home}/cloud/${TARBALL}`;
	let tarOut = "";
	let seen = false;
	const packed = await machine.exec(
		[
			`cd ${quote(home)} || exit 2; ${PRELUDE}`,
			`rm -f cloud/${TARBALL}; ${diskLine("cloud")};`,
			`rm -f cloud/${TARBALL} && touch cloud/${MARKER}.new && files > cloud/${INVENTORY}.new &&`,
			// Anchored: only ~/cloud/projects, not a clone's own cloud/projects folder (the inventory's `-path` is whole-path too).
			`tar --exclude=cloud/${TARBALL} --anchored --exclude=cloud/${PROJECTS_FOLDER} --exclude='cloud/${REMOVING}.*' --exclude=cloud/${SNAPSHOT_MARK} --no-anchored --exclude=cloud/${MARKER}.new --exclude='cloud/${DELTA_MARKER}*' --exclude='cloud/${INVENTORY}*' -czf cloud/${TARBALL} cloud;`,
			// Exit 1 is a file that changed while being read (the tarball itself grows in ~/cloud): the archive is whole.
			`rc=$?; if [ "$rc" -le 1 ]; then exit 0; fi;`,
			`free_kib="$(df -Pk cloud 2>/dev/null | awk 'NR==2 {print $4+0}')"; rm -f cloud/${TARBALL}; printf '\\n__PI_TAR_FREE__=%s\\n' "$free_kib"; exit "$rc"`,
		].join(" "),
		{
			timeout: SAVE_TIMEOUT_S,
			onOutput: (text) => {
				tarOut += text;
				// Printed first, so read before a long tar's words push it out.
				const disk = seen ? undefined : diskOf(tarOut);
				if (disk !== undefined) {
					seen = true;
					onDisk?.(disk);
				}
				if (tarOut.length > 8192) tarOut = tarOut.slice(-8192);
			},
		},
		context,
	);
	if (!packed.ok) return { saved: false, error: packed.error.message };
	if (packed.value.exitCode !== 0) return { saved: false, error: formatTarFailure(packed.value.exitCode, tarOut) };
	try {
		const info = await machine.fileInfo(tarball, context);
		if (!info.ok) return { saved: false, error: info.error.message };
		if (info.value.size > MAX_WORKSPACE_BYTES) {
			return { saved: false, error: `~/cloud is ${Math.round(info.value.size / 1024 ** 2)} MB, over the ${MAX_WORKSPACE_BYTES / 1024 ** 3} GB kept (free space with cloud_machine action "clean" or Settings → Sandbox → Storage)` };
		}
		const size = await shares.store(uploaderOf(machine), tarball, info.value.size, WORKSPACE_KEY, context);
		// Stored: changes from here on are the next save's (the marker's time is when this one started packing), and the
		// next delta starts from this save.
		await machine
			.exec(`cd ${quote(home)} && mv -f cloud/${MARKER}.new cloud/${MARKER} && mv -f cloud/${INVENTORY}.new cloud/${INVENTORY} && rm -f cloud/${DELTA_MARKER}`, { timeout: 30 }, context)
			.catch(() => undefined);
		return { saved: true, size, ...(kept.length > 0 ? { kept } : {}) };
	} catch (error) {
		return { saved: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		await machine.exec(`rm -f ${quote(tarball)}`, { timeout: 30 }, context).catch(() => undefined);
	}
}

/**
 * Store what changed since the last delta (or full save, or restore) under `key`: the files changed (/tmp's
 * repositories as their mirror paths) and the list of files deleted since.
 */
export async function saveDelta(
	machine: WorkspaceMachine,
	shares: Pick<FileShares, "store">,
	home: string,
	key: string,
): Promise<{ saved: boolean; unchanged?: boolean; tooBig?: boolean; size?: number; error?: string }> {
	const cloud = `${home}/cloud`;
	const tarball = `${cloud}/${DELTA_TARBALL}`;
	const list = (name: string) => `cloud/${DELTA_MARKER}-${name}`;
	let out = "";
	const script = [
		`cd ${quote(home)} || exit 2; ${PRELUDE}`,
		// Since the last delta, else the last full save, else everything.
		`ref="$PWD/cloud/${DELTA_MARKER}"; [ -e "$ref" ] || ref="$PWD/cloud/${MARKER}"; if [ -e "$ref" ]; then set -- -newer "$ref"; else set --; fi;`,
		`touch cloud/${DELTA_MARKER}.new && files > cloud/${INVENTORY}.new || exit 2;`,
		`${CLOUD_FILES} "$@" -print0 > ${list("cloud")} 2>/dev/null;`,
		`tmp_files "$@" | tr '\\n' '\\0' > ${list("tmp")};`,
		// A delete is a change: what was there at the last save and is not now.
		`if [ -e cloud/${INVENTORY} ]; then LC_ALL=C comm -23 cloud/${INVENTORY} cloud/${INVENTORY}.new > cloud/${DELETED}; else : > cloud/${DELETED}; fi;`,
		`if [ ! -s ${list("cloud")} ] && [ ! -s ${list("tmp")} ] && [ ! -s cloud/${DELETED} ]; then rm -f ${list("cloud")} ${list("tmp")} cloud/${DELETED} cloud/${INVENTORY}.new; echo unchanged; exit 0; fi;`,
		`printf 'cloud/${DELETED}\\0' >> ${list("cloud")};`,
		// Exit 1 is a file that changed or went while being read: what was read is still worth keeping.
		`tar -czf cloud/${DELTA_TARBALL} --null --ignore-failed-read -C ${quote(home)} -T ${list("cloud")} -C / --transform 's,^tmp/,cloud/${MIRROR}/,' -T ${list("tmp")} 2>/dev/null; [ $? -le 1 ] || exit 2;`,
		`rm -f ${list("cloud")} ${list("tmp")} cloud/${DELETED}; echo packed`,
	].join(" ");
	const packed = await machine.exec(script, { timeout: DELTA_TIMEOUT_S, onOutput: (text) => (out += text) }, context);
	if (!packed.ok) return { saved: false, error: packed.error.message };
	if (packed.value.exitCode !== 0) return { saved: false, error: `packing a delta exited with ${packed.value.exitCode}` };
	if (out.includes("unchanged")) return { saved: false, unchanged: true };
	try {
		const info = await machine.fileInfo(tarball, context);
		if (!info.ok) return { saved: false, error: info.error.message };
		if (info.value.size > MAX_DELTA_BYTES) return { saved: false, tooBig: true, error: `a delta of ${Math.round(info.value.size / 1024 ** 2)} MB is over the ${MAX_DELTA_BYTES / 1024 ** 2} MB kept` };
		const size = await shares.store(uploaderOf(machine), tarball, info.value.size, key, context);
		await machine.exec(`cd ${quote(home)} && mv -f cloud/${DELTA_MARKER}.new cloud/${DELTA_MARKER} && mv -f cloud/${INVENTORY}.new cloud/${INVENTORY}`, { timeout: 30 }, context);
		return { saved: true, size };
	} catch (error) {
		return { saved: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		await machine.exec(`rm -f ${quote(tarball)}`, { timeout: 30 }, context).catch(() => undefined);
	}
}

/** Said first by each restore script: the machine may hold a call back (its sync of ~/workspace goes first), and `begun` hears when it stopped. */
const BEGUN = "echo begun;";

/** Unpack the saved copy into ~/cloud, fetched by the machine from a one-time URL. */
export async function restoreWorkspace(machine: Pick<RemoteExecutionEnv, "exec">, home: string, url: string, begun?: () => void): Promise<{ restored: boolean; error?: string }> {
	// Into ~/cloud, without its own entry: the folder is root's (the agent only writes inside it), so tar can't set its times.
	const into = `${home}/cloud`;
	const result = await machine.exec(`${BEGUN} set -o pipefail 2>/dev/null; curl -fsS ${quote(url)} | tar -xzf - -C ${quote(into)} --strip-components=1`, { timeout: RESTORE_TIMEOUT_S, onOutput: () => begun?.() }, context);
	if (!result.ok) return { restored: false, error: result.error.message };
	return result.value.exitCode === 0 ? { restored: true } : { restored: false, error: `restore exited with ${result.value.exitCode}` };
}

/** Unpack one delta over ~/cloud (its paths start with cloud/), then remove the files it lists as deleted. */
export async function restoreDelta(machine: Pick<RemoteExecutionEnv, "exec">, home: string, url: string, begun?: () => void): Promise<{ restored: boolean; error?: string }> {
	const script = [
		`${BEGUN} set -o pipefail 2>/dev/null; cd ${quote(home)} || exit 2;`,
		`curl -fsS ${quote(url)} | tar -xzf - -C ${quote(home)} || exit 3;`,
		// Only paths under cloud/ with no `..` in them, as saveDelta wrote them.
		`if [ -f cloud/${DELETED} ]; then while IFS= read -r gone; do case "$gone" in *..*) ;; cloud/?*) rm -f -- "$gone" ;; esac; done < cloud/${DELETED}; rm -f cloud/${DELETED}; fi;`,
		// A coding session's checkout deleted whole leaves its empty folders (and packages, which no delta lists): with a
		// .git and nothing in it, it would be taken for a broken clone rather than cloned again.
		`for d in cloud/sessions/*/*/*; do [ ! -L "$d" ] && [ ! -L "$d/.git" ] && [ -d "$d/.git" ] && [ ! -e "$d/.git/HEAD" ] || continue;`,
		`[ -n "$(find "$d" -name node_modules -prune -o ! -type d -print 2>/dev/null | head -1)" ] || rm -rf -- "$d" 2>/dev/null || { chmod -R u+w -- "$d"; rm -rf -- "$d"; } 2>/dev/null; done; true`,
	].join(" ");
	const result = await machine.exec(script, { timeout: RESTORE_TIMEOUT_S, onOutput: () => begun?.() }, context);
	if (!result.ok) return { restored: false, error: result.error.message };
	return result.value.exitCode === 0 ? { restored: true } : { restored: false, error: `restoring a delta exited with ${result.value.exitCode}` };
}

/** Unpack a delta that could not be restored in place into `folder` (under ~/cloud), for the agent to look through. */
export async function recoverDelta(machine: Pick<RemoteExecutionEnv, "exec">, home: string, url: string, folder: string): Promise<{ restored: boolean; error?: string }> {
	const into = `${home}/cloud/${folder}`;
	const result = await machine.exec(`set -o pipefail 2>/dev/null; mkdir -p ${quote(into)} && curl -fsS ${quote(url)} | tar -xzf - -C ${quote(into)}`, { timeout: RESTORE_TIMEOUT_S }, context);
	if (!result.ok) return { restored: false, error: result.error.message };
	return result.value.exitCode === 0 ? { restored: true } : { restored: false, error: `recovering a delta exited with ${result.value.exitCode}` };
}

/**
 * After a restore: put the mirrored repositories back in /tmp where they were (one already there is left alone), and
 * record what is there now, so the next delta holds only later changes. Returns the repositories put back.
 */
export async function settleRestore(machine: Pick<RemoteExecutionEnv, "exec">, home: string, begun?: () => void): Promise<string[]> {
	const mirror = `cloud/${MIRROR}`;
	const script = [
		`${BEGUN} cd ${quote(home)} || exit 2; ${PRELUDE}`,
		`[ -d ${mirror} ] && find ${mirror} -mindepth 2 -maxdepth 4 -name .git -prune 2>/dev/null | sed 's,/\\.git$,,' | while IFS= read -r kept; do`,
		`dest="/tmp/\${kept#${mirror}/}"; [ -e "$dest" ] && continue;`,
		`mkdir -p "$dest" && tar -C "$kept" -cf - . | tar -C "$dest" -xf - && printf '%s\\n' "$dest"; done;`,
		`files > cloud/${INVENTORY}; touch cloud/${DELTA_MARKER}`,
	].join(" ");
	let out = "";
	const onOutput = (text: string) => {
		begun?.();
		out += text;
	};
	const result = await machine.exec(script, { timeout: RESTORE_TIMEOUT_S, onOutput }, context).catch(() => undefined);
	if (!result?.ok) return [];
	return out.split("\n").filter((line) => line.startsWith("/tmp/"));
}
