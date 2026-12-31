import { quote } from "../cloud/workspace.ts";
import type { RunnerHello } from "../runner/protocol.ts";
import { cloneLines, effectiveFolderAccess, expandHelloPath, matchingWritableRoot, type SessionRecord, STAGE } from "./sessions.ts";

/**
 * A coding session in the user's own clone on a runner (docs/folder-access.md): finding the clone, the test that it is
 * free, the check before each run, and the switch back. All of it is shell run in the runner's sandbox.
 *
 * The files there are the user's, so every script stops short rather than guess: git is never told to force anything,
 * nothing is stashed, cleaned or reset, and a file git ignores counts as much as a tracked one. Whatever a script isn't
 * sure of, it refuses (REFUSED), and the session works in a copy.
 */

/** The runner keeps git's hooks and config in opened folders read-only, so a session may work in the user's clone (but see `guardOff`). */
export const guardsGit = (hello: RunnerHello | undefined): boolean => hello?.guardsGit === true;

/** Why a runner that knows the guard has it off: too many repos, one that a command put there and that runs something, or it can't. */
export type GuardOff = "many" | "planted" | "unguarded";

/**
 * Whether git is unguarded at `dir`, and why: in a repo the runner names, or anywhere when it names none. Without `dir`,
 * whether it is everywhere. An old runner says nothing (`guardsGit` is false).
 */
export function guardOff(hello: RunnerHello | undefined, dir?: string): GuardOff | undefined {
	const guard = hello?.gitGuard;
	if (hello === undefined || guard === undefined) return undefined;
	if (guardsGit(hello)) {
		if (dir === undefined) return undefined;
		// A Mac's folders are the same in any case.
		const plain = (path: string) => expandHelloPath(path, hello.home).toLowerCase();
		const at = plain(dir);
		if (!(guard.repos ?? []).some((repo) => at === plain(repo) || at.startsWith(`${plain(repo)}/`))) return undefined;
	}
	return guard.off === "many" || guard.off === "planted" ? guard.off : "unguarded";
}

/** The same, for the agent. */
export const GUARD_OFF: Record<GuardOff, string> = {
	many: "there are too many repos on the machine to protect this one",
	planted: "a repo in it could run programs on the user's machine",
	unguarded: "the machine can't protect git's settings there",
};

/** Most repos a hello may name; the runner names none when there are more. */
const MOST_NAMED = 100;

/** What a hello says of git's guard, checked (sanitizeHello). What can't be read counts as no guard at all. */
export function guardFields(hello: RunnerHello): Pick<RunnerHello, "guardsGit" | "gitGuard"> {
	const guard: unknown = hello.gitGuard;
	if (guard === undefined) return guardsGit(hello) ? { guardsGit: true } : {};
	const { off: said, repos, planted: seen } = (guard ?? {}) as { off?: unknown; repos?: unknown; planted?: unknown };
	const off = (["many", "windows", "sandbox", "planted"] as const).find((each) => each === said) ?? "sandbox";
	const path = (repo: unknown): repo is string => typeof repo === "string" && /^[~/]/.test(repo) && repo.length <= 1024;
	const named = Array.isArray(repos) && repos.length <= MOST_NAMED && repos.every(path);
	const planted = Array.isArray(seen) ? seen.filter(path).slice(0, MOST_NAMED) : [];
	const why = { off, ...(planted.length > 0 && { planted }) };
	return guardsGit(hello) && named ? { guardsGit: true, gitGuard: { ...why, repos } } : { gitGuard: why };
}

/** The hello's folder fields the app shows, as sent (sanitizeHello): how many repos are in it, and what it is for. */
export function folderExtras(folder: unknown): { projects?: number; use?: "notes" | "copies" } {
	const { projects, use } = (folder ?? {}) as { projects?: unknown; use?: unknown };
	return {
		...(Number.isSafeInteger(projects) && (projects as number) >= 0 && { projects: projects as number }),
		...((use === "notes" || use === "copies") && { use }),
	};
}

/** Why a session works in a copy, not in the user's clone; the app words it (ChatMachine.checkout). */
export type CopyWhy = "dirty" | "busy" | "chosen" | "outdated" | GuardOff | "moved";

/** How deep a clone may lie in an opened folder. */
const DEPTH = 3;

const COPIES = /(?:^|\/)pi-term-sessions(?:\/|$)/;

/** The opened read-write folders the user's clones are looked for in, in the access file's order: never the notes or the copies. */
export function cloneRoots(hello: RunnerHello): string[] {
	const roots = (hello.access?.folders ?? []).filter((each) => each.access === "read-write").map((each) => expandHelloPath(each.path, hello.home));
	return [...new Set(roots)].filter((path) => !COPIES.test(path) && usable(path, hello));
}

/** Read-write, and neither the notes folder nor a copy's. A folder that only holds those is fine. */
function usable(path: string, hello: RunnerHello): boolean {
	const notes = expandHelloPath(hello.workspace ?? "~/workspace", hello.home);
	return !COPIES.test(path) && path !== notes && !path.startsWith(`${notes}/`) && effectiveFolderAccess(path, hello) === "read-write";
}

/** Shell shared by the scripts here. `g` is git with nothing of the user's run by it (hooks, a file monitor), and no upkeep. */
const LIB = String.raw`g() { git --no-optional-locks -c core.fsmonitor=false -c core.quotePath=false -c core.hooksPath=/dev/null -c submodule.recurse=false -c gc.auto=0 -c maintenance.auto=false "$@"; }
norm_origin() { g config --local --get remote.origin.url 2>/dev/null | tr '[:upper:]' '[:lower:]' | sed -E 's#^ssh://git@github\.com(-[^/:]+)?/#https://github.com/#; s#^git@github\.com(-[^/:]+)?:#https://github.com/#; s#^https://[^/@]+@github\.com/#https://github.com/#; s#/$##; s#\.git$##'; }
changes() { st=$(g status --porcelain --no-renames --untracked-files="$1" --ignore-submodules=none 2>/dev/null) || return 1; printf '%s\n' "$st" | grep -vE '^$|^\?\? .*\.DS_Store"?$'; return 0; }
aliased() { g config --local --get remote.origin.url 2>/dev/null | grep -qE '^(ssh://)?git@github\.com-'; }
under_way() { gd=$(git rev-parse --absolute-git-dir 2>/dev/null) || return 0; for p in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG sequencer; do [ -e "$gd/$p" ] && return 0; done; return 1; }
not_free() {
  g rev-parse -q --verify HEAD >/dev/null 2>&1 || { echo "it has no commits yet"; return; }
  if under_way; then echo "a merge or rebase is under way in it"; return; fi
  if ! git symbolic-ref -q HEAD >/dev/null; then
    [ "$1" = again ] && [ -n "$(git for-each-ref --count=1 --contains HEAD 2>/dev/null)" ] || { echo "no branch is checked out in it"; return; }
  fi
  c=$(changes normal) || { echo "git can't read it"; return; }
  [ -z "$c" ] || { echo "it has uncommitted changes"; return; }
  if g ls-files -v 2>/dev/null | grep -q '^[a-z]'; then echo "it has files git is told to take as unchanged"; fi
}
in_the_way() {
  g diff-tree -r --no-renames --name-only --diff-filter=A HEAD "$1" 2>/dev/null | while IFS= read -r p; do
    case $p in \"*) echo "$p"; break;; esac
    if [ -e "$p" ] || [ -L "$p" ]; then echo "$p"; break; fi
    d=$p
    while :; do
      case $d in */*) d=${"$"}{d%/*};; *) break;; esac
      if [ -L "$d" ] || { [ -e "$d" ] && [ ! -d "$d" ]; }; then echo "$d"; break 2; fi
    done
  done
}
switch() {
  target=$1; shift
  w=$(in_the_way "$target"); [ -z "$w" ] || { echo "$w is in the way: git doesn't track it, and the branch has a file there"; return 1; }
  trap '' HUP INT TERM
  s=$(g checkout --quiet --no-overwrite-ignore "$@" 2>&1); r=$?
  trap - HUP INT TERM
  [ $r -eq 0 ] || { printf '%s\n' "$s" | tail -1; return 1; }
}
files() {
  echo "head $(g rev-parse -q --verify HEAD 2>/dev/null || echo -) $(git symbolic-ref -q HEAD || echo -)"
  c=$(changes all) || { echo unread; return; }
  [ -n "$c" ] || return 0
  [ "$(printf '%s\n' "$c" | wc -l)" -le ${"$"}{MAX} ] || echo more
  printf '%s\n' "$c" | head -n ${"$"}{MAX} | while IFS= read -r l; do
    p=${"$"}{l#???}
    if [ -L "$p" ]; then s=$(readlink "$p" | cksum)
    elif [ -f "$p" ]; then s=$(cksum < "$p" 2>/dev/null) || s=unread
    elif [ -e "$p" ]; then s=other
    else s=gone; fi
    printf 'file %s\t%s\n' "$(printf %s "$s" | tr ' ' :)" "$p"
  done
}
MAX=300`;

export type FoundClone = { readonly path: string; readonly branch?: string; /** Not free: changes, a merge or rebase under way, or no branch checked out. */ readonly dirty: boolean };
/** `kept`: the session's own copy is there already. */
export type Found = { readonly kept?: true; readonly clones: readonly FoundClone[]; /** Opened folders that hold repos and aren't one, in the access file's order. */ readonly holders: readonly string[] };

/** Looks for clones of `repo` in `roots` (and at `also`, the folder set for the project), and whether `copy` is there, read-only. */
export function findScript(repo: string, roots: readonly string[], also?: string, copy?: string): string {
	return [
		LIB,
		`repo=${quote(repo.toLowerCase())}`,
		String.raw`one() (
  cd "$1" 2>/dev/null && [ -e .git ] || exit 0
  [ "$(norm_origin)" = "https://github.com/$repo" ] || exit 0
  [ -z "$(git rev-parse --show-superproject-working-tree 2>/dev/null)" ] || exit 0
  b=$(git symbolic-ref -q HEAD); d=0; [ -z "$(not_free first)" ] || d=1
  printf 'clone\t%s\t%s\t%s\n' "$d" "${"$"}{b#refs/heads/}" "$1"
)
scan() (
  cd "$2" 2>/dev/null || exit 0
  list=$(find . -maxdepth ${DEPTH + 1} \( -name .git -type d -print -prune \) -o \( \( -name '.?*' -o -name node_modules -o -name pi-term-sessions -o -path ./Library \) -prune \) 2>/dev/null)
  [ -n "$list" ] || exit 0
  git rev-parse --is-inside-work-tree >/dev/null 2>&1 || printf 'holds\t%s\n' "$1"
  printf '%s\n' "$list" | sed 's#$#/config#' | tr '\n' '\0' | xargs -0 grep -liF -- "$repo" 2>/dev/null | while IFS= read -r c; do
    d=${"$"}{c%/.git/config}; d=${"$"}{d#.}
    one "${"$"}{2%/}$d"
  done
)`,
		...roots.map((root, i) => `scan ${i} ${quote(root)}`),
		...(also === undefined ? [] : [`one ${quote(also)}`]),
		...(copy === undefined ? [] : [`[ ! -e ${quote(`${copy}/.git`)} ] || echo kept`]),
		"echo looked",
	].join("\n");
}

/** Undefined when it didn't look to the end. */
export function parseFound(out: string, hello: RunnerHello): Found | undefined {
	const lines = out.split("\n");
	if (!lines.includes("looked")) return undefined;
	const roots = cloneRoots(hello);
	const clones = new Map<string, FoundClone>();
	const holders: string[] = [];
	for (const line of lines) {
		const [kind, a, b, ...rest] = line.split("\t");
		if (kind === "holds" && roots[Number(a)] !== undefined) holders.push(roots[Number(a)]!);
		const path = rest.join("\t");
		// A folder in an opened one may be closed again by a rule of its own; a path the app can't send back isn't offered.
		if (kind !== "clone" || !path.startsWith("/") || /[\u0000-\u001f\u007f]/.test(path) || !usable(path, hello)) continue;
		clones.set(path, { path, ...(b !== "" && { branch: b }), dirty: a !== "0" });
	}
	// The shortest path first: the one used when no other was.
	return { clones: [...clones.values()].sort((a, b) => a.path.length - b.path.length || (a.path < b.path ? -1 : 1)), holders, ...(lines.includes("kept") && { kept: true as const }) };
}

/**
 * Which folder of the user's a new session goes to: the one set for the project, else the clone it last used, else the
 * one with the shortest path, else a new clone in the first opened folder that holds projects. None: a copy, as with
 * `off`: git isn't guarded there, and in no other clone.
 */
export function chooseFolder(repo: string, hello: RunnerHello, found: Found, set?: string, last?: string): { readonly dir: string; readonly make?: true; readonly off?: GuardOff } | undefined {
	const chosen = set === undefined ? undefined : expandHelloPath(set, hello.home);
	const at = (dir: string) => {
		const off = guardOff(hello, dir);
		return { dir, ...(off !== undefined && { off }) };
	};
	if (chosen !== undefined && usable(chosen, hello)) return at(chosen);
	const guarded = found.clones.filter((each) => guardOff(hello, each.path) === undefined);
	const clone = guarded.find((each) => each.path === last) ?? guarded[0] ?? found.clones[0];
	if (clone !== undefined) return at(clone.path);
	const name = repo.split("/")[1]!;
	const home = expandHelloPath("~", hello.home);
	const named = new Set((hello.access?.folders ?? []).filter((each) => each.note?.startsWith("Project: ")).map((each) => expandHelloPath(each.path, home)));
	// Never straight into the home folder, and no hidden folder, which wouldn't be found again.
	const folder = name.startsWith(".") ? undefined : found.holders.find((each) => each !== home && !named.has(each) && usable(`${each}/${name}`, hello) && guardOff(hello, `${each}/${name}`) === undefined);
	return folder === undefined ? undefined : { dir: `${folder}/${name}`, make: true };
}

/** A script's last word when it left the folder alone: `refused <why>\t<in words>`. */
export const REFUSED = 5;
const REFUSE = `refuse() { printf 'refused %s\\t%s\\n' "$1" "$2"; exit ${REFUSED}; }`;

const COUNT = String.raw`counts=$(g rev-list --left-right --count "refs/remotes/origin/$branch...HEAD" 2>/dev/null || echo "- -")
set -- $counts; echo "ready $branch $(g rev-parse --short HEAD) ${"$"}{2:--} ${"$"}{1:--} $(changes normal | grep -c .)"`;

/**
 * Put the session's branch in the user's clone at `dir`.
 *
 * - `first`: only if the clone is free. `make`: the clone isn't there yet: made if nothing is ("new"), or in an empty
 *   folder too ("empty", for one the user set).
 * - `again`: before each run. It first lists the changed files (`files`), for `userChanges`. On the session's branch it
 *   changes nothing; switched away from and clean, it is switched back; else refused.
 *
 * `was` says which branch the folder was on before a switch. The branch: a local one as it is, else the remote's, else
 * a new one from the base; none tracks its remote, as git can't save that here. `fetch`: ask GitHub first.
 */
export function ownScript(record: Pick<SessionRecord, "repo" | "branch" | "base">, dir: string, mode: { readonly again?: boolean; readonly make?: "new" | "empty"; readonly fetch?: boolean }): string {
	const repo = record.repo.toLowerCase();
	const url = `https://github.com/${record.repo}.git`;
	const again = mode.again === true;
	const base = `refs/remotes/origin/${record.base}`;
	return [
		LIB,
		REFUSE,
		`dir=${quote(dir)}; branch=${quote(record.branch)}; base=${quote(base)}`,
		"fresh=",
		...(mode.make === undefined
			? [`[ -e "$dir/.git" ] || refuse gone "it is gone"`]
			: [
					...(mode.make === "new" ? [`if [ -e "$dir" ] || [ -L "$dir" ]; then refuse other "there is something else"; fi`] : [`if [ ! -e "$dir/.git" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then refuse other "there is no clone of $(printf %s ${quote(record.repo)})"; fi`]),
					// The user's own from here on, to use offline too: with every file of its history.
					...cloneLines(url, true),
				]),
		`cd "$dir" 2>/dev/null || refuse gone "it can't be opened"`,
		`[ "$(norm_origin)" = ${quote(`https://github.com/${repo}`)} ] || refuse other ${quote(`there is no clone of ${record.repo}`)}`,
		// Another branch in a submodule is a change in the repo that holds it.
		...(again ? ["files"] : [`[ -z "$(git rev-parse --show-superproject-working-tree 2>/dev/null)" ] || refuse other "it is a submodule of another repo"`]),
		`h=$(git symbolic-ref -q HEAD)`,
		"on=",
		...(again
			? [
					`[ "$h" != "refs/heads/$branch" ] || on=1`,
					// A rebase of the session's own branch, left at a conflict: git has no branch checked out meanwhile.
					`gd=$(git rev-parse --absolute-git-dir)`,
					`[ "$(cat "$gd/rebase-merge/head-name" 2>/dev/null || cat "$gd/rebase-apply/head-name" 2>/dev/null)" != "refs/heads/$branch" ] || on=1`,
				]
			: []),
		`if [ -z "$on" ]; then w=$(not_free ${again ? "again" : "first"}); [ -z "$w" ] || refuse dirty "$w"; fi`,
		...(mode.fetch === true
			? [
					// To origin's own branches alone, whatever the clone's settings say to fetch into or prune.
					`[ -n "$fresh" ] || { echo "${STAGE}fetch"; g fetch --quiet --no-prune --no-tags --no-recurse-submodules --refmap= ${quote(url)} '+refs/heads/*:refs/remotes/origin/*' 2>&1 | tail -1; }`,
				]
			: []),
		"! aliased || echo aliased",
		`echo "${STAGE}branch"`,
		`if [ -z "$on" ]; then`,
		// Asked again: a fetch takes a while, and the user may have begun something.
		`  w=$(not_free ${again ? "again" : "first"}); [ -z "$w" ] || refuse dirty "$w"`,
		`  if [ "$h" != "refs/heads/$branch" ]; then`,
		`    if g show-ref --verify --quiet "refs/heads/$branch"; then w=$(switch "refs/heads/$branch" "$branch" --)`,
		`    elif g show-ref --verify --quiet "refs/remotes/origin/$branch"; then w=$(switch "refs/remotes/origin/$branch" --no-track -b "$branch" "refs/remotes/origin/$branch" --)`,
		`    else`,
		`      [ "$base" != refs/remotes/origin/HEAD ] || g show-ref --verify --quiet "$base" || g remote set-head origin -a >/dev/null 2>&1`,
		`      g rev-parse -q --verify "$base^{commit}" >/dev/null || refuse branch "it doesn't have the branch to start from"`,
		`      w=$(switch "$base" --no-track -b "$branch" "$base" --)`,
		`    fi || refuse branch "it can't be switched to $branch ($w)"`,
		`    [ "$(git symbolic-ref -q HEAD)" = "refs/heads/$branch" ] || refuse branch "it couldn't be switched to $branch"`,
		`    [ -z "$h" ] || echo "was \${h#refs/heads/}"`,
		`  fi`,
		`fi`,
		COUNT,
	].join("\n");
}

/** The folder's changed files as a run leaves them (`readFiles`). */
export function noteScript(dir: string): string {
	return [LIB, `cd ${quote(dir)} || exit 3`, "files", "echo noted"].join("\n");
}

/**
 * Switch the folder back to the branch it was on, once its session is finished or gone from it: only from the session's
 * branch, with nothing uncommitted and no file in the way. Commits not pushed are no reason to stay: the branch keeps
 * them. Its last line is `returned`; `stays` with why, to try again later, after the commit it is at (`leftAt`); or
 * `left` with why: the session's branch isn't checked out there any more, or is at another commit than `at`, where the
 * session left it, so the user goes on with it.
 */
export function returnScript(dir: string, branch: string, was: string, at?: string): string {
	return [
		LIB,
		`left() { printf 'left\\t%s\\n' "$1"; exit 0; }`,
		`stays() { printf 'at %s\\nstays\\t%s\\n' "$(g rev-parse -q --verify "refs/heads/$branch")" "$1"; exit 0; }`,
		`branch=${quote(branch)}; was=${quote(was)}`,
		`cd ${quote(dir)} 2>/dev/null && [ -e .git ] || left gone`,
		// A rebase has no branch checked out until it ends.
		`! under_way || stays "a merge or rebase is under way in it"`,
		`[ "$(git symbolic-ref -q HEAD)" = "refs/heads/$branch" ] || left "on another branch"`,
		...(at === undefined ? [] : [`[ "$(g rev-parse -q --verify HEAD)" = ${quote(at)} ] || left "it is at another commit"`]),
		`w=$(not_free first); [ -z "$w" ] || stays "$w"`,
		`g show-ref --verify --quiet "refs/heads/$was" || stays "$was is gone"`,
		`w=$(switch "refs/heads/$was" "$was" --) || stays "$w"`,
		"echo returned",
	].join("\n");
}

/** What a returnScript came to; undefined when it didn't run to its end. */
export function returned(out: string): "returned" | "stays" | "left" | undefined {
	const word = (out.trim().split("\n").at(-1) ?? "").split("\t")[0];
	return word === "returned" || word === "stays" || word === "left" ? word : undefined;
}

/** The commit of the session's branch, from a returnScript that said `stays`. */
export const leftAt = (out: string): string | undefined => /^at ([0-9a-f]{40,64})$/m.exec(out)?.[1];

export function refusal(out: string): { readonly why: string; readonly text: string } | undefined {
	const line = out.split("\n").findLast((each) => each.startsWith("refused "));
	if (line === undefined) return undefined;
	const tab = line.indexOf("\t");
	return { why: line.slice("refused ".length, tab), text: line.slice(tab + 1) };
}

/** The clone's origin names GitHub by an SSH alias (`git@github.com-work:…`), which the runner's git forwarder doesn't know. */
export const isAliased = (out: string): boolean => /^aliased$/m.test(out);

/** The branch the folder was on before the script switched it, if it did. */
export const wasBranch = (out: string): string | undefined => /^was (.+)$/m.exec(out)?.[1];

/** The changed files of a folder: each one's checksum by path, and the commit and branch it is at. `more`: only the first of them. */
export type Files = { readonly head: string; readonly files: Readonly<Record<string, string>>; readonly more?: true };

export function readFiles(out: string): Files | undefined {
	const head = /^head (\S+ \S+)$/m.exec(out)?.[1];
	if (head === undefined || /^unread$/m.test(out)) return undefined;
	const files: Record<string, string> = {};
	for (const line of out.split("\n")) {
		const found = /^file ([^\t]*)\t(.+)$/.exec(line);
		if (found !== null) files[found[2]!] = found[1]!;
	}
	return { head, files, ...(/^more$/m.test(out) && { more: true as const }) };
}

/**
 * What a session's state on a runner is, while it is in the user's folder, and after it until the folder is off the
 * session's branch (then without `run`, `files` and `theirs`). KV `own-folder:<runner>:<conversation>`.
 */
export type OwnFolder = {
	readonly dir: string;
	readonly branch: string;
	/** The branch the folder was on, to switch back to. */
	readonly was?: string;
	/** The commit the session left its branch at, once that is known: at another, the user goes on with the branch. */
	readonly at?: string;
	/** The run that is, or was last, working there; `files` is noted at its end. */
	readonly run?: number;
	readonly files?: Files;
	/** Files the agent was told the user changed, while they stay changed. */
	readonly theirs?: readonly string[];
};

/** The commit a run left the session's branch at, if it left the folder on that. */
export function notedAt({ branch, files }: OwnFolder): string | undefined {
	const [commit, on] = files?.head.split(" ") ?? [];
	return on === `refs/heads/${branch}` ? commit : undefined;
}

const listed = (paths: readonly string[]) => `${paths.slice(0, 20).join(", ")}${paths.length > 20 ? ` and ${paths.length - 20} more` : ""}`;

/**
 * What the user did in the folder since the last run's end, for the agent: the files whose content isn't what the run
 * left. With nothing noted then (the runner went away first), every changed file may be theirs. `news`: something
 * the agent wasn't told before.
 */
export function userChanges(before: OwnFolder, now: Files | undefined): { readonly theirs: readonly string[]; readonly text?: string; readonly news?: true } {
	if (now === undefined) return { theirs: before.theirs ?? [], news: true, text: "The folder's changed files couldn't be read. The user may have worked there: check git status, and don't commit, change or remove anything you didn't do yourself without asking." };
	const paths = Object.keys(now.files);
	if (before.files === undefined) {
		const kept = (before.theirs ?? []).filter((path) => path in now.files);
		return paths.length === 0 ? { theirs: [] } : { theirs: kept, news: true, text: `Uncommitted in the folder: ${listed(paths)}. What your last run left there couldn't be noted, so some of it may be the user's: don't commit, change or remove what you didn't do yourself without asking.` };
	}
	const last = before.files;
	const changed = paths.filter((path) => now.files[path] !== last.files[path]);
	const theirs = [...new Set([...(before.theirs ?? []).filter((path) => path in now.files), ...changed])];
	const gone = Object.keys(last.files).filter((path) => !(path in now.files));
	const text = [
		...(theirs.length === 0 ? [] : [`The user changed these files in the folder, not you: ${listed(theirs)}. Don't commit, change or remove them without asking; add your own files by name.`]),
		...(gone.length === 0 ? [] : [`Uncommitted when your last run ended, and not any more: ${listed(gone)}. The user committed, stashed or undid it.`]),
		...(last.head === now.head || last.head.split(" ")[1] !== now.head.split(" ")[1] ? [] : ["There are commits since your last run that aren't yours: read git log first."]),
		...(now.more === true || last.more === true ? ["There are more changed files than PiTerm compares: any you didn't change yourself may be the user's."] : []),
	];
	return { theirs, ...(text.length > 0 && { text: text.join(" ") }), ...((changed.length > 0 || text.length > (theirs.length > 0 ? 1 : 0)) && { news: true as const }) };
}

/** The access rule a removal would lift: a read-only folder inside a read-write one, which would become writable. */
export function removalWidens(path: string, hello: RunnerHello): boolean {
	const target = expandHelloPath(path, hello.home);
	const without = { ...hello, access: { folders: (hello.access?.folders ?? []).filter((each) => expandHelloPath(each.path, hello.home) !== target) } };
	return effectiveFolderAccess(target, hello) === "read" && effectiveFolderAccess(target, without) === "read-write";
}

/** Whether the hello has a rule for exactly this path. */
export const hasRule = (path: string, hello: RunnerHello): boolean => (hello.access?.folders ?? []).some((each) => expandHelloPath(each.path, hello.home) === expandHelloPath(path, hello.home));

/** A path as the app shows it: `~/…` in the home folder. */
export function shownFolder(path: string, hello: RunnerHello): string {
	const home = expandHelloPath("~", hello.home);
	return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export const writable = (path: string, hello: RunnerHello): boolean => usable(path, hello) && matchingWritableRoot(path, hello) !== undefined;
