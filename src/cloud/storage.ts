import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { RemoteExecutionEnv } from "../runner/remote-env.ts";
import { type CloudDisk, diskLine, diskOf, MIRROR, PROJECTS_FOLDER, quote, REMOVING } from "./workspace.ts";

/**
 * Measure and clean re-downloadable space on the cloud machine (`~/cloud`).
 *
 * Shared by Settings → Sandbox → Storage and the agent's `cloud_machine` tool (`storage` and `clean`).
 * Clean only ever removes fixed, re-downloadable targets:
 *   - untracked `node_modules` directories that have a `package.json` beside them, under `~/cloud/sessions`
 *     and clones inside `~/cloud`
 *   - npm (`~/cloud/.cache/npm`), uv (`~/cloud/.cache/uv`), and Go (`~/cloud/.go/pkg/mod/cache`,
 *     `~/cloud/.cache/go-build`) download/build caches
 * With `sessions` (idle coding sessions' checkouts, chosen by the caller from what was measured), only the
 * `node_modules` inside those folders go, and the download caches stay.
 * `removeCheckouts` is the one thing that removes whole checkouts: those of finished coding sessions, chosen by the
 * caller from their records, and only where git says nothing in them would be lost.
 * The rest never accepts a path from the caller, never follows symlinks out of `~/cloud`, fails closed if git cannot
 * inspect a repository, keeps git-tracked `node_modules` and `node_modules` without a sibling `package.json`,
 * and clean never touches session folders, source files, `.git`, `.tmp-repos`, `projects`, `recovered-notes`,
 * `recovered`, or `.local` / `~/.local`.
 */

const context = BACKGROUND_CONTEXT;

const MEASURE_TIMEOUT_S = 120;
const CLEAN_TIMEOUT_S = 180;
const REMOVE_TIMEOUT_S = 90;

export type CloudStorageMachine = Pick<RemoteExecutionEnv, "exec">;

/** A coding session not used for this long is idle: its packages can go without slowing down work under way. */
export const IDLE_SESSION_MS = 14 * 24 * 60 * 60_000;

/** The disk is nearly full from here, whatever the next save needs. */
const DISK_NEARLY_FULL = 0.8;
/** A save packs ~/cloud onto the same disk before it is uploaded: about the last copy's size, and some growth. */
const SAVE_ROOM = 1.2;

/** What the app warns of (the `cloud_alert` frame): the last save failed, or the next one may not fit. */
export type CloudAlert =
	| { readonly kind: "save-failed"; readonly at: number; readonly lastSavedAt?: number }
	| { readonly kind: "disk-low"; readonly at: number; readonly usedBytes: number; readonly totalBytes: number };

/** A failed save comes first: what it left out is already at risk. `saves` is false where ~/cloud isn't kept. */
export function cloudAlert(known: {
	readonly saves: boolean;
	readonly saved?: { readonly savedAt: number; readonly size?: number };
	readonly failed?: { readonly at: number };
	readonly disk?: CloudDisk & { readonly at: number };
}): CloudAlert | undefined {
	const { saves, saved, failed, disk } = known;
	if (saves && failed !== undefined && failed.at > (saved?.savedAt ?? 0)) {
		return { kind: "save-failed", at: failed.at, ...(saved !== undefined && { lastSavedAt: saved.savedAt }) };
	}
	if (disk === undefined || disk.totalBytes <= 0) return undefined;
	const noRoom = saves && saved?.size !== undefined && disk.freeBytes < saved.size * SAVE_ROOM;
	if (!noRoom && disk.usedBytes < disk.totalBytes * DISK_NEARLY_FULL) return undefined;
	return { kind: "disk-low", at: disk.at, usedBytes: disk.usedBytes, totalBytes: disk.totalBytes };
}

export type CloudCacheKind = "npm" | "uv" | "go";

export type CloudSessionUsage = {
	/** Relative path under ~/cloud/sessions (e.g. "owner/repo/branch-12"). */
	readonly name: string;
	readonly bytes: number;
	readonly nodeModulesBytes: number;
};

export type CloudStorageReport = {
	readonly measuredAt: number;
	readonly disk: CloudDisk;
	readonly cloudBytes: number;
	readonly nodeModulesBytes: number;
	readonly nodeModulesCount: number;
	readonly skippedTrackedNodeModules: number;
	readonly skippedNoPackageJson: number;
	readonly cachesBytes: number;
	readonly caches: {
		readonly npmBytes: number;
		readonly uvBytes: number;
		readonly goBytes: number;
	};
	/** Coding sessions under ~/cloud/sessions, sorted largest first. */
	readonly sessions: readonly CloudSessionUsage[];
};

export type CloudCleanOutcome = {
	readonly ok: boolean;
	readonly busy?: boolean;
	readonly error?: string;
	readonly before?: CloudStorageReport;
	readonly after?: CloudStorageReport;
	readonly freedBytes?: number;
	readonly removedNodeModules?: number;
	readonly skippedTrackedNodeModules?: number;
	readonly skippedNoPackageJson?: number;
	readonly clearedCaches?: readonly CloudCacheKind[];
};

/**
 * Pure POSIX `/bin/sh` helpers shared by measure and clean scripts.
 * `home` is the only parameter (the runner's configured home); targets are fixed inside `$HOME/cloud`.
 */
function commonPrelude(home: string): string {
	return [
		`home_dir=${quote(home)}`,
		`cloud_real="$(cd -P -- "$home_dir/cloud" 2>/dev/null && pwd -P)" || exit 2`,
		`cd "$cloud_real" || exit 2`,
		`safe_rel_dir() {`,
		`  rel="$1"; cur="$cloud_real"; oldifs="$IFS"; IFS='/'`,
		// No globbing: a folder named "*" is only itself.
		`  set -f; for seg in $rel; do set +f`,
		`    [ -n "$seg" ] || continue`,
		`    case "$seg" in .|..) IFS="$oldifs"; return 1 ;; esac`,
		`    cur="$cur/$seg"`,
		`    [ ! -L "$cur" ] && [ -d "$cur" ] || { IFS="$oldifs"; return 1; }`,
		`  done`,
		`  set +f; IFS="$oldifs"`,
		`  resolved="$(cd -P -- "$cur" 2>/dev/null && pwd -P)" || return 1`,
		`  case "$resolved" in "$cloud_real"/*) return 0 ;; *) return 1 ;; esac`,
		`}`,
		`safe_found_dir() {`,
		`  d="$1"`,
		`  [ ! -L "$d" ] && [ -d "$d" ] || return 1`,
		`  resolved="$(cd -P -- "$d" 2>/dev/null && pwd -P)" || return 1`,
		`  case "$resolved" in "$cloud_real"/*) return 0 ;; *) return 1 ;; esac`,
		`}`,
		`dir_kib() { du -skP -- "$1" 2>/dev/null | awk 'NR==1 {print $1+0}'; }`,
	].join("\n");
}

/**
 * Shared POSIX `/bin/sh` classifier for candidate `node_modules` directories, used by both measure and clean so
 * reported figures always match what clean actually removes.
 *
 * Expects `$cloud_real` in scope. Prints:
 *   - `no_pkg`  when the parent directory has no sibling `package.json` (not re-downloadable via `npm ci`)
 *   - `tracked` when any repository around it, up to `$cloud_real`, has tracked files
 *               under `node_modules`, or `git ls-files` fails in it (fail closed on corrupt/unreadable repos)
 *   - `ok`      when safe to remove
 */
const NM_CLASSIFY_SH = [
	// Every repository around it is asked, not only the nearest: an outer one may track what an inner one doesn't know.
	`tracked_around() {`,
	`  cur="$(cd -P -- "$1" 2>/dev/null && pwd -P)" || return 0`,
	`  nm="$cur/node_modules"`,
	`  while :; do`,
	`    if [ -e "$cur/.git" ]; then`,
	// The ceiling keeps git from answering for an outer repository when this one is corrupt.
	`      tracked="$(GIT_CEILING_DIRECTORIES="$(dirname -- "$cur")" git -C "$cur" ls-files -- ":(literal)$nm" 2>/dev/null)" || return 0`,
	`      [ -z "$tracked" ] || return 0`,
	`    fi`,
	`    [ "$cur" = "$cloud_real" ] && return 1`,
	`    next="$(dirname -- "$cur")"`,
	`    case "$next" in "$cloud_real"|"$cloud_real"/*) cur="$next" ;; *) return 1 ;; esac`,
	`  done`,
	`}`,
	`classify_nm() {`,
	// $(…) drops a trailing newline, so another folder would be looked at than the one removed.
	`  case "$1" in *'\n'*) printf 'tracked\\n'; return 0 ;; esac`,
	`  parent="$(dirname -- "$1")"`,
	`  [ -f "$parent/package.json" ] || { printf 'no_pkg\\n'; return 0; }`,
	`  if tracked_around "$parent"; then printf 'tracked\\n'; return 0; fi`,
	`  printf 'ok\\n'`,
	`}`,
].join("\n");

/**
 * Prune expression for `find .` inside `$cloud_real`:
 * Never descend into caches, Go workspace, `.local`, `.tmp-repos`, `projects`, `recovered-notes`, `recovered`,
 * a top-level `./node_modules`, `.git`, or pi-term metadata files.
 */
const FIND_PRUNE = `\\( -path './.cache' -o -path './.go' -o -path './.local' -o -path './${MIRROR}' -o -path './${PROJECTS_FOLDER}' -o -path './recovered-notes' -o -path './recovered' -o -path './node_modules' -o -name '.git' -o -name '.pi-term-*' \\) -prune`;

/** Build the POSIX `/bin/sh` script that measures disk, ~/cloud, node_modules, caches, and sessions. */
export function buildMeasureScript(home: string): string {
	const checkNm = [
		`cloud_real="$1"; shift`,
		NM_CLASSIFY_SH,
		`for d in "$@"; do`,
		`  [ ! -L "$d" ] && [ -d "$d" ] || continue`,
		`  resolved="$(cd -P -- "$d" 2>/dev/null && pwd -P)" || continue`,
		`  case "$resolved" in "$cloud_real"/*) ;; *) continue ;; esac`,
		`  verdict="$(classify_nm "$d")"`,
		`  if [ "$verdict" = "tracked" ]; then`,
		`    printf 'PI_NM_SKIP\\n'`,
		`    continue`,
		`  fi`,
		`  if [ "$verdict" = "no_pkg" ]; then`,
		`    printf 'PI_NM_NOPKG\\n'`,
		`    continue`,
		`  fi`,
		`  [ "$verdict" = "ok" ] || continue`,
		`  kib="$(du -skP -- "$d" 2>/dev/null | awk 'NR==1 {print $1+0}')"`,
		`  printf 'PI_NM\\t%s\\t%s\\n' "\${kib:-0}" "$d"`,
		`done`,
	].join("\n");

	const emitSession = [
		`emit_session() {`,
		`  sdir="$1"`,
		`  safe_found_dir "$sdir" || return 0`,
		`  total_kib="$(dir_kib "$sdir")"`,
		`  s_out="$(find "$sdir" \\( -name '.git' -o -name '.pi-term-*' \\) -prune -o -type d -name node_modules -prune -exec sh -c ${quote(checkNm)} _ "$cloud_real" {} +)" || return $?`,
		`  nm_kib="$(printf '%s\\n' "$s_out" | awk -F'\\t' '$1=="PI_NM" {s+=$2} END {print s+0}')"`,
		`  rel="\${sdir#./sessions/}"`,
		`  printf 'PI_SESSION\\t%s\\t%s\\t%s\\n' "\${total_kib:-0}" "\${nm_kib:-0}" "$rel"`,
		`}`,
	].join("\n");

	return [
		commonPrelude(home),
		diskLine('"$cloud_real"'),
		`cloud_kib="$(dir_kib "$cloud_real")"`,
		`printf 'PI_CLOUD\\t%s\\n' "\${cloud_kib:-0}"`,
		`npm_kib=0; safe_rel_dir ".cache/npm" && npm_kib="$(dir_kib "$cloud_real/.cache/npm")"`,
		`uv_kib=0; safe_rel_dir ".cache/uv" && uv_kib="$(dir_kib "$cloud_real/.cache/uv")"`,
		`go_mod_kib=0; safe_rel_dir ".go/pkg/mod/cache" && go_mod_kib="$(dir_kib "$cloud_real/.go/pkg/mod/cache")"`,
		`go_build_kib=0; safe_rel_dir ".cache/go-build" && go_build_kib="$(dir_kib "$cloud_real/.cache/go-build")"`,
		`printf 'PI_CACHE\\tnpm\\t%s\\n' "\${npm_kib:-0}"`,
		`printf 'PI_CACHE\\tuv\\t%s\\n' "\${uv_kib:-0}"`,
		`printf 'PI_CACHE\\tgo\\t%s\\n' "$(( \${go_mod_kib:-0} + \${go_build_kib:-0} ))"`,
		`find . ${FIND_PRUNE} -o -type d -name node_modules -prune -exec sh -c ${quote(checkNm)} _ "$cloud_real" {} + || exit $?`,
		emitSession,
		`if safe_rel_dir "sessions"; then`,
		`  for d1 in ./sessions/* ./sessions/.[!.]* ./sessions/..?*; do`,
		`    [ -e "$d1" ] && [ ! -L "$d1" ] && [ -d "$d1" ] || continue`,
		`    if [ -e "$d1/.git" ]; then emit_session "$d1" || exit $?; continue; fi`,
		`    has2=0`,
		`    for d2 in "$d1"/* "$d1"/.[!.]* "$d1"/..?*; do`,
		`      [ -e "$d2" ] && [ ! -L "$d2" ] && [ -d "$d2" ] || continue`,
		`      case "$(basename -- "$d2")" in node_modules) continue ;; esac`,
		`      has2=1`,
		`      if [ -e "$d2/.git" ]; then emit_session "$d2" || exit $?; continue; fi`,
		`      has3=0`,
		`      for d3 in "$d2"/* "$d2"/.[!.]* "$d2"/..?*; do`,
		`        [ -e "$d3" ] && [ ! -L "$d3" ] && [ -d "$d3" ] || continue`,
		`        case "$(basename -- "$d3")" in node_modules) continue ;; esac`,
		`        has3=1`,
		`        emit_session "$d3" || exit $?`,
		`      done`,
		`      if [ "$has3" -eq 0 ]; then emit_session "$d2" || exit $?; fi`,
		`    done`,
		`    if [ "$has2" -eq 0 ]; then emit_session "$d1" || exit $?; fi`,
		`  done`,
		`fi`,
	].join("\n");
}

/**
 * Build the POSIX `/bin/sh` script that checks for active ~/cloud background processes (Linux `/proc`) and deletes only
 * fixed re-downloadable targets. `sessions` (folders under ~/cloud/sessions) limits it to those checkouts' node_modules.
 */
export function buildCleanScript(home: string, sessions?: readonly string[]): string {
	const cleanCaches = [
		`clean_cache() {`,
		`  kind="$1"; rel="$2"`,
		`  safe_rel_dir "$rel" || return 0`,
		`  target="$cloud_real/$rel"`,
		`  if ! rm -rf -- "$target" 2>/dev/null; then`,
		`    chmod -R u+w -- "$target" 2>/dev/null || true`,
		`    rm -rf -- "$target" 2>/dev/null || return 0`,
		`  fi`,
		`  printf 'PI_CLEAN_CACHE\\t%s\\n' "$kind"`,
		`}`,
		`clean_cache npm ".cache/npm"`,
		`clean_cache uv ".cache/uv"`,
		`clean_cache go ".go/pkg/mod/cache"`,
		`clean_cache go ".cache/go-build"`,
	];
	const removeNm = [
		`cloud_real="$1"; shift`,
		NM_CLASSIFY_SH,
		`for d in "$@"; do`,
		`  [ ! -L "$d" ] && [ -d "$d" ] || continue`,
		`  resolved="$(cd -P -- "$d" 2>/dev/null && pwd -P)" || continue`,
		`  case "$resolved" in "$cloud_real"/*) ;; *) continue ;; esac`,
		`  verdict="$(classify_nm "$d")"`,
		`  if [ "$verdict" = "tracked" ]; then`,
		`    printf 'PI_CLEAN_NM_SKIP\\n'`,
		`    continue`,
		`  fi`,
		`  if [ "$verdict" = "no_pkg" ]; then`,
		`    printf 'PI_CLEAN_NM_NOPKG\\n'`,
		`    continue`,
		`  fi`,
		`  [ "$verdict" = "ok" ] || continue`,
		`  if ! rm -rf -- "$d" 2>/dev/null; then`,
		`    chmod -R u+w -- "$d" 2>/dev/null || true`,
		`    rm -rf -- "$d" 2>/dev/null || continue`,
		`  fi`,
		`  printf 'PI_CLEAN_NM_REMOVED\\n'`,
		`done`,
	].join("\n");

	return [
		commonPrelude(home),
		// On Linux (including the cloud container), refuse if an unrelated background process is currently working inside ~/cloud.
		`if [ -d /proc ] && [ -r /proc/self/stat ]; then`,
		`  anc=" $$ "`,
		`  p="$$"; i=0`,
		`  while [ "$i" -lt 16 ]; do`,
		`    pp="$(sed 's/.*) //' "/proc/$p/stat" 2>/dev/null | awk '{print $2}')" || break`,
		`    [ -n "$pp" ] && [ "$pp" -gt 1 ] 2>/dev/null || break`,
		`    anc="$anc$pp "; p="$pp"; i=$((i + 1))`,
		`  done`,
		`  for pdir in /proc/[0-9]*; do`,
		`    pid="\${pdir#/proc/}"`,
		`    case "$anc" in *" $pid "*) continue ;; esac`,
		`    pp="$(sed 's/.*) //' "$pdir/stat" 2>/dev/null | awk '{print $2}')" || continue`,
		`    [ "$pp" = "$$" ] && continue`,
		`    cwd="$(readlink "$pdir/cwd" 2>/dev/null)" || continue`,
		`    case "$cwd" in`,
		`      "$cloud_real"|"$cloud_real"/*)`,
		`        comm="$(cat "$pdir/comm" 2>/dev/null || echo process)"`,
		`        printf 'PI_CLEAN_BUSY\\t%s\\t%s\\n' "$pid" "$comm"`,
		`        exit 3`,
		`        ;;`,
		`    esac`,
		`  done`,
		`fi`,
		...(sessions === undefined
			? [`find . ${FIND_PRUNE} -o -type d -name node_modules -prune -exec sh -c ${quote(removeNm)} _ "$cloud_real" {} + || exit $?`, ...cleanCaches]
			: [
					`clean_session() {`,
					`  safe_rel_dir "sessions/$1" || return 0`,
					`  find "./sessions/$1" ${FIND_PRUNE} -o -type d -name node_modules -prune -exec sh -c ${quote(removeNm)} _ "$cloud_real" {} + || exit $?`,
					`}`,
					...sessions.map((name) => `clean_session ${quote(name)}`),
				]),
	].join("\n");
}

/** Why a finished session's checkout stayed: what it has that GitHub doesn't, or that git couldn't tell. */
export type CheckoutKept = "changes" | "commits" | "stash" | "submodules" | "worktrees" | "unreadable" | "undeletable";

const KEPT_REASONS: ReadonlySet<string> = new Set<CheckoutKept>(["changes", "commits", "stash", "submodules", "worktrees", "unreadable", "undeletable"]);

/**
 * Build the POSIX `/bin/sh` script that deletes these checkouts (folders under ~/cloud/sessions) whole. One stays if
 * it has changed or untracked files, a stash, commits on any branch that origin's branches don't have, submodules or
 * linked worktrees, or git can't read it. Files git ignores (packages, builds, a local .env) go with it.
 */
export function buildRemoveCheckoutsScript(home: string, names: readonly string[]): string {
	return [
		commonPrelude(home),
		`rm -rf -- ./${REMOVING}.* 2>/dev/null`,
		`unsaved() {`,
		`  [ ! -L "$1/.git" ] && [ -d "$1/.git" ] || { echo unreadable; return; }`,
		`  [ ! -d "$1/.git/modules" ] || { echo submodules; return; }`,
		// The ceiling keeps git from answering for an outer repository when this one is corrupt.
		`  g() { GIT_CEILING_DIRECTORIES="$(dirname -- "$co")" git -c core.fsmonitor=false -C "$co" "$@" 2>/dev/null; }`,
		`  co="$1"`,
		`  out="$(g status --porcelain --untracked-files=normal --ignore-submodules=none)" || { echo unreadable; return; }`,
		`  [ -z "$out" ] || { echo changes; return; }`,
		`  out="$(g stash list)" || { echo unreadable; return; }`,
		`  [ -z "$out" ] || { echo stash; return; }`,
		`  out="$(g rev-list --max-count=1 HEAD --branches --not --remotes=origin)" || { echo unreadable; return; }`,
		`  [ -z "$out" ] || { echo commits; return; }`,
		`  out="$(g worktree list --porcelain)" || { echo unreadable; return; }`,
		`  [ "$(printf '%s\\n' "$out" | grep -c '^worktree ')" -le 1 ] || echo worktrees`,
		`}`,
		`remove_checkout() {`,
		// Exactly owner/repo/name: never a folder that holds checkouts, nor one inside a checkout.
		`  case "$1" in /*|*/|*//*|*/*/*/*) return 0 ;; */*/*) ;; *) return 0 ;; esac`,
		`  safe_rel_dir "sessions/$1" || return 0`,
		`  dir="$cloud_real/sessions/$1"`,
		`  why="$(unsaved "$dir")"`,
		`  [ -z "$why" ] || { printf 'PI_CHECKOUT_KEPT\\t%s\\t%s\\n' "$why" "$1"; return 0; }`,
		`  n=$((n + 1)); gone="$cloud_real/${REMOVING}.$$.$n"`,
		`  mv -- "$dir" "$gone" 2>/dev/null || { printf 'PI_CHECKOUT_KEPT\\tundeletable\\t%s\\n' "$1"; return 0; }`,
		`  printf 'PI_CHECKOUT_REMOVED\\t%s\\n' "$1"`,
		`  rm -rf -- "$gone" 2>/dev/null || { chmod -R u+w -- "$gone" 2>/dev/null; rm -rf -- "$gone" 2>/dev/null; }`,
		`  repo="$(dirname -- "$dir")"; rmdir -- "$repo" 2>/dev/null && rmdir -- "$(dirname -- "$repo")" 2>/dev/null`,
		`  return 0`,
		`}`,
		`n=0`,
		...names.map((name) => `remove_checkout ${quote(name)}`),
		`exit 0`,
	].join("\n");
}

/** The coding sessions' checkouts on the machine, as folders under ~/cloud/sessions (owner/repo/name). */
export async function listCheckouts(machine: CloudStorageMachine, home: string): Promise<string[]> {
	let out = "";
	const script = `cd ${quote(`${home}/cloud/sessions`)} 2>/dev/null || exit 0; for d in */*/*; do [ -d "$d" ] && [ ! -L "$d" ] && printf 'PI_CHECKOUT\\t%s\\n' "$d"; done; exit 0`;
	const result = await machine.exec(script, { timeout: 30, onOutput: (text) => (out += text) }, context);
	if (!result.ok || result.value.exitCode !== 0) return [];
	return out.split(/\r?\n/).flatMap((line) => (line.startsWith("PI_CHECKOUT\t") ? [line.slice("PI_CHECKOUT\t".length)] : []));
}

/** Delete these finished sessions' checkouts, but those with something to lose. One neither removed nor kept wasn't there. Undefined: the machine didn't say. */
export async function removeCheckouts(machine: CloudStorageMachine, home: string, names: readonly string[]): Promise<{ removed: string[]; kept: Record<string, CheckoutKept> } | undefined> {
	const removed: string[] = [];
	const kept: Record<string, CheckoutKept> = {};
	if (names.length === 0) return { removed, kept };
	let out = "";
	// Cut off by the timeout, what it said it did is still so.
	const result = await machine.exec(buildRemoveCheckoutsScript(home, names), { timeout: REMOVE_TIMEOUT_S, onOutput: (text) => (out += text) }, context);
	if (!result.ok && out === "") return undefined;
	for (const line of out.split(/\r?\n/)) {
		const [kind, first = "", ...rest] = line.split("\t");
		if (kind === "PI_CHECKOUT_REMOVED") removed.push([first, ...rest].join("\t"));
		else if (kind === "PI_CHECKOUT_KEPT" && KEPT_REASONS.has(first)) kept[rest.join("\t")] = first as CheckoutKept;
	}
	return { removed, kept };
}

const kib = (raw: string | undefined): number => {
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? Math.round(value) * 1024 : 0;
};

/** Parse the stdout of `buildMeasureScript` into a `CloudStorageReport`. */
export function parseMeasureOutput(output: string, measuredAt = Date.now()): CloudStorageReport | undefined {
	let disk: CloudDisk | undefined;
	let cloudBytes = 0;
	let npmBytes = 0;
	let uvBytes = 0;
	let goBytes = 0;
	let nodeModulesBytes = 0;
	let nodeModulesCount = 0;
	let skippedTrackedNodeModules = 0;
	let skippedNoPackageJson = 0;
	const sessions: CloudSessionUsage[] = [];

	for (const line of output.split(/\r?\n/)) {
		if (!line.startsWith("PI_")) continue;
		const parts = line.split("\t");
		switch (parts[0]) {
			case "PI_DISK":
				disk = diskOf(`${line}\n`);
				break;
			case "PI_CLOUD":
				cloudBytes = kib(parts[1]);
				break;
			case "PI_CACHE":
				if (parts[1] === "npm") npmBytes = kib(parts[2]);
				else if (parts[1] === "uv") uvBytes = kib(parts[2]);
				else if (parts[1] === "go") goBytes = kib(parts[2]);
				break;
			case "PI_NM":
				nodeModulesCount++;
				nodeModulesBytes += kib(parts[1]);
				break;
			case "PI_NM_SKIP":
				skippedTrackedNodeModules++;
				break;
			case "PI_NM_NOPKG":
				skippedNoPackageJson++;
				break;
			case "PI_SESSION": {
				const name = parts.slice(3).join("\t").trim();
				if (name) sessions.push({ name, bytes: kib(parts[1]), nodeModulesBytes: kib(parts[2]) });
				break;
			}
		}
	}
	if (disk === undefined) return undefined;
	sessions.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
	return {
		measuredAt,
		disk,
		cloudBytes,
		nodeModulesBytes,
		nodeModulesCount,
		skippedTrackedNodeModules,
		skippedNoPackageJson,
		cachesBytes: npmBytes + uvBytes + goBytes,
		caches: { npmBytes, uvBytes, goBytes },
		sessions,
	};
}

/** Extract a compact non-protocol stderr/stdout tail for error reporting. */
function errorTail(output: string): string {
	const lines = output
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("PI_"));
	return lines.slice(-3).join(" | ").replace(/\s+/g, " ").trim().slice(0, 220);
}

/** Measure disk, ~/cloud, removable node_modules, package caches, and coding sessions on `machine`. */
export async function measureCloudStorage(machine: CloudStorageMachine, home: string, now = Date.now()): Promise<{ ok: true; report: CloudStorageReport } | { ok: false; error: string }> {
	let out = "";
	const result = await machine.exec(buildMeasureScript(home), { timeout: MEASURE_TIMEOUT_S, onOutput: (text) => (out += text) }, context);
	if (!result.ok) return { ok: false, error: result.error.message };
	if (result.value.exitCode !== 0) {
		const tail = errorTail(out);
		return { ok: false, error: `measuring ~/cloud exited with ${result.value.exitCode}${tail ? `: ${tail}` : ""}` };
	}
	const report = parseMeasureOutput(out, now);
	if (report === undefined) return { ok: false, error: "could not read disk usage from ~/cloud" };
	return { ok: true, report };
}

/**
 * Measure before, optionally run a final busy/guard check right before deleting (`beforeDelete`), remove only the
 * fixed re-downloadable targets, and measure after. Never takes a path from the caller.
 */
export async function cleanCloudStorage(
	machine: CloudStorageMachine,
	home: string,
	options: { beforeDelete?: () => Promise<string | undefined>; now?: () => number; sessions?: (measured: CloudStorageReport) => readonly string[] } = {},
): Promise<CloudCleanOutcome> {
	const now = options.now ?? (() => Date.now());
	const before = await measureCloudStorage(machine, home, now());
	if (!before.ok) return { ok: false, error: before.error };

	const refused = await options.beforeDelete?.();
	if (refused !== undefined) return { ok: false, busy: true, error: refused, before: before.report };
	// Chosen now, not before the slow measuring: a session used meanwhile is not idle any more.
	const sessions = options.sessions?.(before.report);
	if (sessions?.length === 0) return { ok: false, busy: true, error: "No coding session with packages has been unused for two weeks.", before: before.report };

	let out = "";
	const cleaned = await machine.exec(buildCleanScript(home, sessions), { timeout: CLEAN_TIMEOUT_S, onOutput: (text) => (out += text) }, context);
	if (!cleaned.ok) return { ok: false, error: cleaned.error.message, before: before.report };

	let removedNodeModules = 0;
	let skippedTrackedNodeModules = 0;
	let skippedNoPackageJson = 0;
	const cleared = new Set<CloudCacheKind>();
	let busyProc: { pid: string; comm: string } | undefined;

	for (const line of out.split(/\r?\n/)) {
		if (!line.startsWith("PI_CLEAN_")) continue;
		const parts = line.split("\t");
		if (parts[0] === "PI_CLEAN_BUSY") busyProc = { pid: parts[1] ?? "?", comm: parts[2] ?? "process" };
		else if (parts[0] === "PI_CLEAN_NM_REMOVED") removedNodeModules++;
		else if (parts[0] === "PI_CLEAN_NM_SKIP") skippedTrackedNodeModules++;
		else if (parts[0] === "PI_CLEAN_NM_NOPKG") skippedNoPackageJson++;
		else if (parts[0] === "PI_CLEAN_CACHE" && (parts[1] === "npm" || parts[1] === "uv" || parts[1] === "go")) cleared.add(parts[1]);
	}

	if (cleaned.value.exitCode === 3 || busyProc !== undefined) {
		const who = busyProc ? `${busyProc.comm} (pid ${busyProc.pid})` : "another process";
		return { ok: false, busy: true, error: `a background process is still running in ~/cloud: ${who}`, before: before.report };
	}
	if (cleaned.value.exitCode !== 0) {
		const tail = errorTail(out);
		return { ok: false, error: `cleaning ~/cloud exited with ${cleaned.value.exitCode}${tail ? `: ${tail}` : ""}`, before: before.report };
	}

	const after = await measureCloudStorage(machine, home, now());
	if (!after.ok) {
		return {
			ok: false,
			error: `cleaned ~/cloud, but measuring afterwards failed: ${after.error}`,
			before: before.report,
			removedNodeModules,
			skippedTrackedNodeModules,
			skippedNoPackageJson,
			clearedCaches: [...cleared],
		};
	}

	const freedBytes = Math.max(0, before.report.cloudBytes - after.report.cloudBytes);
	return {
		ok: true,
		before: before.report,
		after: after.report,
		freedBytes,
		removedNodeModules,
		skippedTrackedNodeModules,
		skippedNoPackageJson,
		clearedCaches: [...cleared],
	};
}

/** Human-readable byte size (e.g. "0 B", "512 KB", "42 MB", "2.7 GB"). */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
	if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 ** 2)} MB`;
	return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}
