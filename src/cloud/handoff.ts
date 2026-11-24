/**
 * Moving a chat off the cloud machine without losing its work there (the owner's decision: only the user moves a chat
 * off it, and a move must not lose data). The cloud machine's ~/cloud and /tmp's git repositories survive its stops
 * (src/cloud/workspace.ts), but neither exists on the user's computer. So before a chat leaves, this script, run on the
 * cloud machine, carries what exists only there into the synced workspace (~/workspace, which reaches the computer through
 * its own repo), one folder per hand-off:
 *
 * - each git repository under ~/cloud (six folders deep) and in /tmp (as the save keeps them: two to four deep) that has
 *   commits on no remote-tracking branch, uncommitted changes, untracked files (.gitignore respected) or stashes: a
 *   `git bundle` of the commits no remote has (branches, tags and HEAD; the whole history when it has no remote), a
 *   patch of its uncommitted changes, a tarball of its untracked files, a patch per stash, and a README entry with its
 *   path, branch and the commands that restore it on the computer;
 * - the other files under ~/cloud (not in a repository, not a cache): one tarball.
 *
 * Caches and tools (~/cloud/.cache, .go, .local), node_modules, ~/cloud/projects (kept in R2), the save's mirror of /tmp
 * (~/cloud/.tmp-repos), pi-term's own files and ignored files are never carried; SKIPPED.txt lists them. A repository
 * that is pushed and clean has nothing to carry. Nothing is ever pushed. Every file written is under the size the
 * workspace sync carries (runner/media.ts MAX_NOTE_BYTES), or that repository fails, and all of it under
 * MAX_HANDOFF_TOTAL_BYTES, or the hand-off fails, as does anything the script can't read or write; the caller then keeps the chat on the cloud machine. Built in a folder of its own in /tmp and moved
 * into place whole, replacing a folder of the same name, so running it again is harmless.
 *
 * Without `dest` it only looks (the inventory an approval card summarises). Its output is one record per line, fields
 * separated by tabs: `repo <path> <branch> <commits> <dirty 0|1> <untracked> <stashes> <remotes>`, `saved <path>
 * <folder>`, `failed <path> <why>`, `files <count> <bytes>`, `files-saved`, `files-failed <why>`, `handoff <folder>`
 * (or `nothing`, when there was nothing to carry: no folder is written), then `done`. A run cut off (the caller's time limit) never says `done`.
 */

import { quote } from "./workspace.ts";

/** Where hand-offs go inside the synced workspace: <workspace>/pi-term/handoff/<UTC time>/. */
export const HANDOFF_FOLDER = "pi-term/handoff";
/** The most any one file written may be: under the 30 MB the workspace sync carries (runner/media.ts MAX_NOTE_BYTES). */
export const MAX_HANDOFF_FILE_BYTES = 29 * 1024 * 1024;
/**
 * The most one hand-off may write in all: it goes into the workspace repo's history for good, which the cloud machine
 * fetches whole at each start. Past it the hand-off fails (the chat stays; the user may move without it).
 */
export const MAX_HANDOFF_TOTAL_BYTES = 100 * 1024 * 1024;
/** How long a hand-off (or an inventory) may run on the machine. */
export const HANDOFF_TIMEOUT_S = 240;

/** A hand-off folder's name for a time: sortable, and safe in a path (no colons). */
export function handoffStamp(at: number): string {
	return new Date(at).toISOString().replace(/\.\d+Z$/, "Z").replace(/:/g, "-");
}

/**
 * The script. `home`: the machine's home path; `dest`: the hand-off folder to write (none: only look); `tmp`: where /tmp
 * is (tests point it elsewhere).
 */
export function handoffScript({ home, dest, tmp = "/tmp", max = MAX_HANDOFF_FILE_BYTES, total = MAX_HANDOFF_TOTAL_BYTES }: { home: string; dest?: string; tmp?: string; max?: number; total?: number }): string {
	return [
		"set -u",
		`HOME_DIR=${quote(home)}; CLOUD="$HOME_DIR/cloud"; TMP_ROOT=${quote(tmp)}; DEST=${quote(dest ?? "")}; MAX=${Math.floor(max)}; TOTAL_KB=${Math.floor(total / 1024)}`,
		// Never ask for a password, nor (git 2.44 and later) fetch what a partial clone lacks. It needs nothing fetched: its
		// new commits' objects and its checkout are local (checked with git 2.39, the image's, and the origin unreachable).
		"export GIT_TERMINAL_PROMPT=0 GIT_NO_LAZY_FETCH=1 LC_ALL=C",
		"tab=$(printf '\\t'); nl=$(printf '\\nx'); nl=${nl%x}",
		`out() { (IFS="$tab"; printf '%s\\n' "$*"); }`,
		// A field never holds a tab or a line break: the caller splits on them.
		`clean() { printf '%s' "$1" | tr '\\t\\n' '  '; }`,
		`size() { wc -c < "$1" | tr -d ' '; }`,
		// find -path takes a pattern: a path's own [ ] * ? \\ are escaped.
		`pattern() { printf '%s' "$1" | sed 's/[][*?\\\\]/\\\\&/g'; }`,
		`stage=""; [ -n "$DEST" ] && { stage=$(mktemp -d "\${TMPDIR:-/tmp}/pi-term-handoff.XXXXXX") && chmod 755 "$stage" || { out failed "$DEST" "could not make a folder to build it in"; out done; exit 0; }; trap 'rm -rf "$stage"' EXIT; }`,
		// The repositories: ~/cloud's (caches, projects and the mirror aside) and /tmp's, as the save keeps them.
		`list="\${TMPDIR:-/tmp}/pi-term-handoff-repos.$$"; : > "$list"`,
		`[ -d "$CLOUD" ] && find "$CLOUD" -mindepth 1 -maxdepth 7 \\( -name node_modules -o -path "$(pattern "$CLOUD")/.cache" -o -path "$(pattern "$CLOUD")/.go" -o -path "$(pattern "$CLOUD")/.local" -o -path "$(pattern "$CLOUD")/.tmp-repos" -o -path "$(pattern "$CLOUD")/projects" \\) -prune -o -name .git -prune -print0 2>/dev/null >> "$list"`,
		`[ -d "$TMP_ROOT" ] && find "$TMP_ROOT" -mindepth 2 -maxdepth 4 \\( -name node_modules -o -name 'pi-term-handoff*' \\) -prune -o -name .git -prune -print0 2>/dev/null >> "$list"`,
		`readme="$stage/README.md"; n=0; repos=""`,
		`[ -n "$stage" ] && { printf '%s\\n\\n' "# Work carried from the cloud machine" "PiTerm copied this from the cloud machine when this chat moved to the user's computer: work that existed only there. Nothing was pushed. Each section says where a repository was and how to restore it here, in a clone of the same repository (\\\`git clone <remote>\\\` first if there is none). Paths below are as they were on the cloud machine, which uses the same home path: they do not exist here." > "$readme"; }`,
		`while IFS= read -r -d '' gitdir; do`,
		`  repo=\${gitdir%/.git}; shown=$(clean "$repo")`,
		`  case "$repo" in *"$tab"*|*"$nl"*) out failed "$shown" "its path has a tab or a line break"; continue;; esac`,
		`  repos="$repos$repo$tab"`,
		`  cd "$repo" 2>/dev/null && git rev-parse --git-dir >/dev/null 2>&1 || { out failed "$shown" "not a readable git repository"; continue; }`,
		`  head=0; git rev-parse -q --verify HEAD >/dev/null 2>&1 && head=1`,
		`  branch=$(git symbolic-ref -q --short HEAD 2>/dev/null) || branch="(detached at $(git rev-parse --short HEAD 2>/dev/null))"`,
		`  remotes=$(git remote 2>/dev/null | wc -l | tr -d ' ')`,
		`  if [ "$head" = 1 ]; then commits=$(git rev-list --count HEAD --branches --tags --not --remotes 2>/dev/null) || commits=error; else commits=$(git rev-list --count --branches --tags --not --remotes 2>/dev/null) || commits=error; fi`,
		`  if [ "$head" = 1 ]; then git diff --quiet HEAD -- 2>/dev/null && git diff --cached --quiet HEAD -- 2>/dev/null; else [ -z "$(git ls-files 2>/dev/null | head -1)" ]; fi && dirty=0 || dirty=1`,
		`  untracked=$(git ls-files --others --exclude-standard -z 2>/dev/null | tr '\\0' '\\n' | grep -v -E '(^|/)node_modules(/|$)' | grep -c .)`,
		`  stashes=$(git stash list 2>/dev/null | wc -l | tr -d ' ')`,
		`  out repo "$shown" "$(clean "$branch")" "$commits" "$dirty" "$untracked" "$stashes" "$remotes"`,
		`  [ "$commits" = error ] && { out failed "$shown" "git could not list its commits"; continue; }`,
		`  [ -z "$stage" ] && continue`,
		`  [ "$commits" = 0 ] && [ "$dirty" = 0 ] && [ "$untracked" = 0 ] && [ "$stashes" = 0 ] && continue`,
		// Its folder: where it was, made safe for a path (never .git or node_modules, which the sync skips).
		`  n=$((n + 1)); case "$repo" in "$CLOUD"/*) rel="cloud-\${repo#"$CLOUD"/}";; *) rel="tmp-\${repo#"$TMP_ROOT"/}";; esac`,
		`  name="$(printf '%s' "$rel" | tr '/' '_' | tr -c 'A-Za-z0-9._-' '_' | cut -c1-80)-$n"; dir="$stage/$name"; mkdir -p "$dir" || { out failed "$shown" "could not write its folder"; continue; }`,
		`  why=""; carried=""`,
		`  if [ "$commits" != 0 ]; then`,
		`    if [ "$head" = 1 ]; then git bundle create "$dir/repo.bundle" HEAD --branches --tags --not --remotes >/dev/null 2>"$dir/.err"; else git bundle create "$dir/repo.bundle" --branches --tags --not --remotes >/dev/null 2>"$dir/.err"; fi || why="git bundle failed: $(clean "$(tail -1 "$dir/.err")")"`,
		`    carried="$carried $commits commits on no remote branch (repo.bundle);"`,
		`  fi`,
		`  if [ -z "$why" ] && [ "$dirty" = 1 ]; then`,
		`    if [ "$head" = 1 ]; then git diff --binary HEAD -- > "$dir/uncommitted.patch" 2>"$dir/.err"; else git diff --binary --cached -- > "$dir/uncommitted.patch" 2>"$dir/.err"; fi || why="git diff failed: $(clean "$(tail -1 "$dir/.err")")"`,
		`    carried="$carried uncommitted changes (uncommitted.patch);"`,
		`  fi`,
		`  if [ -z "$why" ] && [ "$untracked" != 0 ]; then`,
		`    git ls-files --others --exclude-standard -z 2>/dev/null | tr '\\0' '\\n' | grep -v -E '(^|/)node_modules(/|$)' | tr '\\n' '\\0' > "$dir/.untracked"`,
		`    tar -czf "$dir/untracked.tar.gz" --null -T "$dir/.untracked" 2>"$dir/.err" || why="packing its untracked files failed: $(clean "$(tail -1 "$dir/.err")")"`,
		`    carried="$carried $untracked untracked files (untracked.tar.gz);"`,
		`  fi`,
		`  i=0; while [ -z "$why" ] && [ "$i" -lt "$stashes" ]; do`,
		`    git stash show -p --binary --include-untracked "stash@{$i}" > "$dir/stash-$i.patch" 2>/dev/null || git stash show -p --binary "stash@{$i}" > "$dir/stash-$i.patch" 2>"$dir/.err" || why="git stash show failed: $(clean "$(tail -1 "$dir/.err")")"`,
		`    i=$((i + 1)); done`,
		`  [ "$stashes" != 0 ] && carried="$carried $stashes stashes (stash-<n>.patch);"`,
		`  rm -f "$dir/.err" "$dir/.untracked"`,
		`  for f in "$dir"/*; do [ -f "$f" ] && [ "$(size "$f")" -gt "$MAX" ] && why="\${why:-$(basename "$f") is $(( $(size "$f") / 1048576 )) MB, over the $((MAX / 1048576)) MB the workspace sync carries}"; done`,
		`  if [ -n "$why" ]; then rm -rf "$dir"; out failed "$shown" "$why"; continue; fi`,
		`  remote=$(git remote get-url "$(git remote | head -1)" 2>/dev/null || true)`,
		`  at="$DEST/$name"`,
		`  {`,
		`    printf '## %s\\n\\nBranch %s; remote %s.\\nCarried:%s\\n\\nRestore, in a clone of it:\\n\\n' "$shown" "$(clean "$branch")" "\${remote:-none}" "$carried"`,
		`    if [ "$remotes" = 0 ]; then printf "    git clone '%s/repo.bundle' <folder>   # it had no remote: the bundle holds its whole history\\n" "$at"; else printf '    git fetch origin\\n'; fi`,
		`    [ -f "$dir/repo.bundle" ] && [ "$remotes" != 0 ] && printf "    git fetch '%s/repo.bundle' 'refs/heads/*:refs/remotes/handoff/*' 'refs/tags/*:refs/tags/*'   # then: git switch -c <branch> handoff/<branch>\\n" "$at"`,
		`    [ -f "$dir/repo.bundle" ] && case "$branch" in "(detached"*) printf "    git fetch '%s/repo.bundle' HEAD && git switch --detach FETCH_HEAD\\n" "$at";; esac`,
		`    [ -f "$dir/uncommitted.patch" ] && printf "    git apply --index '%s/uncommitted.patch'\\n" "$at"`,
		`    [ -f "$dir/untracked.tar.gz" ] && printf "    tar -xzf '%s/untracked.tar.gz'\\n" "$at"`,
		`    for f in "$dir"/stash-*.patch; do [ -f "$f" ] && printf "    git apply '%s/%s'   # a stash, if wanted\\n" "$at" "$(basename "$f")"; done`,
		`    printf '\\n'`,
		`  } >> "$readme"`,
		`  out saved "$shown" "$name"`,
		`done < "$list"`,
		`rm -f "$list"; cd / || exit 0`,
		// The other files under ~/cloud: not in a repository, not a cache or a tool, not pi-term's own.
		`flist="\${TMPDIR:-/tmp}/pi-term-handoff-files.$$"; : > "$flist"`,
		`if [ -d "$CLOUD" ]; then`,
		`  set -- ; set -f; old_ifs=$IFS; IFS="$tab"; for r in $repos; do case "$r" in "$CLOUD"/*) set -- "$@" -o -path "$(pattern "$r")";; esac; done; IFS=$old_ifs; set +f`,
		`  find "$CLOUD" -mindepth 1 \\( -name node_modules -o -name '.pi-term-*' -o -path "$(pattern "$CLOUD")/.cache" -o -path "$(pattern "$CLOUD")/.go" -o -path "$(pattern "$CLOUD")/.local" -o -path "$(pattern "$CLOUD")/.tmp-repos" -o -path "$(pattern "$CLOUD")/projects" "$@" \\) -prune -o \\( -type f -o -type l \\) -print0 2>/dev/null > "$flist"`,
		`fi`,
		`count=$(tr -cd '\\0' < "$flist" | wc -c | tr -d ' '); bytes=0`,
		`if [ "$count" != 0 ]; then bytes=$( (cd / && tr '\\0' '\\n' < "$flist" | while IFS= read -r f; do [ -f "$f" ] && [ ! -L "$f" ] && wc -c < "$f"; done) | awk '{ s += $1 } END { print s + 0 }'); fi`,
		`out files "$count" "$bytes"`,
		`if [ -n "$stage" ] && [ "$count" != 0 ]; then`,
		// Paths in the tarball are relative to ~/cloud, so it unpacks into a folder of the user's choosing.
		`  (cd "$CLOUD" && tr '\\0' '\\n' < "$flist" | while IFS= read -r f; do printf '%s\\0' "\${f#"$CLOUD"/}"; done | tar -czf "$stage/cloud-files.tar.gz" --null -T - 2>"$stage/.err")`,
		`  if [ $? -ne 0 ]; then out files-failed "packing them failed: $(clean "$(tail -1 "$stage/.err")")"; rm -f "$stage/cloud-files.tar.gz";`,
		`  elif [ "$(size "$stage/cloud-files.tar.gz")" -gt "$MAX" ]; then out files-failed "they come to $(( $(size "$stage/cloud-files.tar.gz") / 1048576 )) MB packed, over the $((MAX / 1048576)) MB the workspace sync carries"; rm -f "$stage/cloud-files.tar.gz";`,
		`  else out files-saved; printf '## Other files under ~/cloud\\n\\n%s files, not in a repository. Unpack them where you want them:\\n\\n    mkdir -p <folder> && tar -xzf %s -C <folder>\\n\\n' "$count" "'$DEST/cloud-files.tar.gz'" >> "$readme"; fi`,
		`  rm -f "$stage/.err"`,
		`fi`,
		`rm -f "$flist"`,
		// Nothing carried, nothing written: no folder.
		`[ -n "$stage" ] && [ -z "$(ls "$stage" | grep -v -x README.md)" ] && { out nothing; stage_done=1; }`,
		`if [ -n "$stage" ] && [ -z "\${stage_done:-}" ] && [ "$(du -sk "$stage" | cut -f1)" -gt "$TOTAL_KB" ]; then out failed "$DEST" "the hand-off comes to $(( $(du -sk "$stage" | cut -f1) / 1024 )) MB, over the $((TOTAL_KB / 1024)) MB one may write into the synced workspace"; stage_done=1; fi`,
		`if [ -n "$stage" ] && [ -z "\${stage_done:-}" ]; then`,
		`  { printf 'Not carried (never work, or kept elsewhere):\\n'; for p in .cache .go .local projects .tmp-repos; do [ -e "$CLOUD/$p" ] && printf '%s\\n' "$CLOUD/$p"; done; printf '%s\\n' "node_modules folders, files a repository's .gitignore ignores, pi-term's own files (.pi-term-*), processes that were running"; } > "$stage/SKIPPED.txt"`,
		`  mkdir -p "$(dirname "$DEST")" && rm -rf "$DEST.partial" && cp -R "$stage" "$DEST.partial" && rm -rf "$DEST" && mv "$DEST.partial" "$DEST" && out handoff "$DEST" || out failed "$DEST" "could not write the hand-off folder"`,
		`fi`,
		`out done`,
	].join("\n");
}

export type HandoffRepo = {
	readonly path: string;
	readonly branch: string;
	readonly commits: number;
	readonly dirty: boolean;
	readonly untracked: number;
	readonly stashes: number;
	readonly remotes: number;
	/** Its folder in the hand-off, once written. */
	readonly saved?: string;
	readonly failed?: string;
};

/** What a run of the script found (and, with a destination, carried). */
export type Handoff = {
	/** It ran to the end (a run cut off says nothing of what it didn't reach). */
	readonly done: boolean;
	readonly repos: readonly HandoffRepo[];
	/** The other files under ~/cloud: how many, their size, and whether they were carried. */
	readonly files: { readonly count: number; readonly bytes: number; readonly saved?: boolean; readonly failed?: string };
	/** Failures not about one repository (the folder couldn't be written). */
	readonly errors: readonly string[];
	readonly folder?: string;
};

export function parseHandoff(output: string): Handoff {
	const repos = new Map<string, { -readonly [K in keyof HandoffRepo]: HandoffRepo[K] }>();
	const errors: string[] = [];
	let files: { count: number; bytes: number; saved?: boolean; failed?: string } = { count: 0, bytes: 0 };
	let done = false;
	let folder: string | undefined;
	for (const line of output.split("\n")) {
		const [kind, ...f] = line.split("\t");
		if (kind === "repo" && f.length >= 7) {
			repos.set(f[0]!, { path: f[0]!, branch: f[1]!, commits: Number(f[2]), dirty: f[3] === "1", untracked: Number(f[4]), stashes: Number(f[5]), remotes: Number(f[6]) });
		} else if (kind === "saved" && repos.has(f[0]!)) repos.get(f[0]!)!.saved = f[1];
		else if (kind === "failed") {
			const repo = repos.get(f[0]!);
			if (repo !== undefined) repo.failed = f[1] ?? "failed";
			else errors.push(`${f[0]}: ${f[1] ?? "failed"}`);
		} else if (kind === "files") files = { count: Number(f[0]) || 0, bytes: Number(f[1]) || 0 };
		else if (kind === "files-saved") files = { ...files, saved: true };
		else if (kind === "files-failed") files = { ...files, failed: f[0] ?? "failed" };
		else if (kind === "handoff") folder = f[0];
		else if (kind === "done") done = true;
	}
	return { done, repos: [...repos.values()], files, errors, ...(folder === undefined ? {} : { folder }) };
}

/** Whether a repository has anything a hand-off carries. */
export const hasWork = (repo: HandoffRepo) => repo.commits !== 0 || repo.dirty || repo.untracked > 0 || repo.stashes > 0 || repo.failed !== undefined;

/** Whether the machine holds anything a hand-off would carry (or couldn't tell: a run cut off). */
export function toCarry(found: Handoff): boolean {
	return !found.done || found.errors.length > 0 || found.repos.some(hasWork) || found.files.count > 0;
}

/** What failed in a hand-off, one item each; none when everything to carry was carried. */
export function handoffFailures(found: Handoff): string[] {
	if (!found.done) return ["the hand-off did not finish in time"];
	const failures = [
		...found.errors,
		...found.repos.filter((repo) => repo.failed !== undefined || (hasWork(repo) && repo.saved === undefined)).map((repo) => `${repo.path}: ${repo.failed ?? "not carried"}`),
		...(found.files.count > 0 && found.files.saved !== true ? [`${found.files.count} other files under ~/cloud: ${found.files.failed ?? "not carried"}`] : []),
	];
	// Something was carried, so its folder must be there.
	if (failures.length === 0 && toCarry(found) && found.folder === undefined) failures.push("the hand-off folder was not written");
	return failures;
}

/** A repository's work, as a card or notice says it: "3 unpushed commits, uncommitted changes". */
function workOf(repo: HandoffRepo): string {
	const parts = [
		...(repo.commits > 0 ? [`${repo.commits} ${repo.commits === 1 ? "commit" : "commits"} on no remote branch`] : []),
		...(repo.dirty ? ["uncommitted changes"] : []),
		...(repo.untracked > 0 ? [`${repo.untracked} untracked ${repo.untracked === 1 ? "file" : "files"}`] : []),
		...(repo.stashes > 0 ? [`${repo.stashes} ${repo.stashes === 1 ? "stash" : "stashes"}`] : []),
	];
	return parts.join(", ");
}

/** What the machine holds to carry, in a line: "2 repositories with work found only there (…) and 4 other files under ~/cloud". */
export function handoffSummary(found: Handoff, home: string): string {
	const shown = (path: string) => (path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path);
	const repos = found.repos.filter(hasWork);
	const parts = [
		...(repos.length > 0 ? [`${repos.length} ${repos.length === 1 ? "repository" : "repositories"} with work found only there (${repos.map((repo) => `${shown(repo.path)}: ${workOf(repo)}`).join("; ")})`] : []),
		...(found.files.count > 0 ? [`${found.files.count} other ${found.files.count === 1 ? "file" : "files"} under ~/cloud (${Math.max(1, Math.round(found.files.bytes / 1024 ** 2))} MB at most)`] : []),
	];
	return parts.join(" and ");
}
