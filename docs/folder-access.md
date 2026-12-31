# Folder access on machines, and projects that start by themselves

The owner's decisions (31 December 2026):

- Folders are opened on the device with `pt grant`, as Amp does with `amp runner dirs`. The web and phone show them and can take one away, never open one.
- An opened folder gives the agent everything inside it, to read and change. Several folders may be opened, together or one at a time. Outside them the device stays closed.
- A GitHub project on a machine uses the clone that is there, else is cloned, and work starts. No task stops to ask for a folder.
- The sandbox clones and starts; it has no folder question.
- `pt update` makes and opens `~/pi-term-sessions` on machines without it.

## Where a session works on a machine

Decided once, when its checkout is first made there, and kept (the sticky checkout as today):

1. The project says "Always use a copy" for this machine: a copy.
2. The folder set for the project on this machine (`localPaths`), else the clone found in an opened read-write folder outside `~/workspace` and `~/pi-term-sessions`. Found means its `origin` is the project's GitHub repo, up to 3 folders deep, no symlinks followed, hidden folders and `node_modules` skipped. Several: the one last used by this project, else the shortest path; the project page shows which, and lets the user pick another.
   - Free (no uncommitted change, untracked files included; no merge or rebase under way; no other live session in it) and the runner guards git (below): the session works there, on its branch.
   - Else a copy, and the session's first tool result and its chat say why in one line.
3. No clone found, and a folder of projects is opened (read-write, not itself a repo, holding at least one git repo, the first such one in the access file): cloned whole (no partial clone) to `<folder>/<repo name>` if nothing is there, and used as in 2.
4. Else a copy.

A copy goes in `~/pi-term-sessions/<owner>/<repo>/…`, cloned from GitHub as today. Where that isn't open: in a `pi-term-sessions` in the opened folder the tools start in, else in the first opened one.

### In the user's folder

- Before each run's first call there: HEAD must be the session's branch. If the user switched away and the tree is clean, it is switched back to it. If it isn't clean, the session moves to a copy: cloned from GitHub, then its branch fetched from the user's clone (`git fetch <folder> refs/heads/<branch>:refs/heads/<branch>`), so commits not pushed come along. The chat says so in one line.
- At each run's end the changed files are noted. If they differ when the next run starts, the user worked there: the agent is told which files, and not to commit, change or remove them without asking.
- `git clean`, `git reset --hard`, `git checkout`/`git restore` of paths, `git stash drop`/`clear` and `git branch -D` ask on a card there, whatever the chat's usual rule: they can destroy work no commit holds, ignored files among it.
- When the session is finished (merged, archived, deleted): switched back to the branch the folder was on, only if HEAD is the session's branch, nothing is uncommitted, no merge or rebase is under way, and git does it without overwriting any file (ignored ones included). Commits not pushed stay on the session's branch, in the clone. Else it is left as it is and tried again later (the runner connects, a session ends, the next session there), while HEAD is the session's branch at the commit the session left (a user who commits there goes on with that branch); a session that takes the folder first takes over which branch was the user's. The same when a session moves to a copy.

## Git's own files

What git, or an editor asking git, would run from inside `.git` is read-only to commands and file methods in opened folders: `hooks`, `config`, `config.worktree` and `commondir` (git follows one in any git folder to another config) of each repo, and of each of its `modules/**`. Not in `~/workspace` and `~/pi-term-sessions`, which are PiTerm's.

- The runner finds the repos as it builds a command's policy (3 folders deep, no symlinks followed, the result kept a few seconds; inside a repo it knows, every half minute) and keeps these read-only, which both sandboxes enforce with the folders above them pinned.
- A `.git` that is a file is read-only itself; its `gitdir:` and `commondir` are followed and guarded where they lie in an opened folder.
- On Linux a guard path that is missing gets a placeholder only while its `.git` is there, and never a folder for `config`.
- The file helper's profile is fixed as it starts, so its own check must refuse these paths too, found afresh.
- On macOS the paths share a few regexes, and it guards about 1000 repos: a command starts in 24 ms with 183 repos and 43 worktrees, 40 ms with 400 and 100, instead of 13. On Linux each is a mount, 6 for a repo and as many for a worktree, and bubblewrap takes time by the square of them. Measured (8 cores, arm64), a command starts in 11 ms with 1 repo, 31 with 10, 150 with 30, 350 with 50, 1.3 s with 100 and 1.9 s with 120; a Raspberry Pi takes about four times as long (reckoned). So 30 repos are guarded there. The rest are not, on either: those last worked in come first, those that were guarded before keep their place until the runner restarts, the hello names the others (`gitGuard`), and tasks use copies of them. More than 100 others: `guardsGit` is not said, and every task uses a copy.
- In a guarded repo on macOS, no `.git/config` or hook can be written at any depth, so `git init`, `git clone` and a first `git submodule update` in it fail ("Operation not permitted"). In the folders above repos (`~/code`), no `.git` can be made. Beside them both work.
- A folder can still be moved in with a repo in it, and on Linux one can be made there. So the runner looks at each repo that appears where the user's git would ask it (named in the index of one of theirs, up to 3 folders deep in one, or around some) as a command ends, and every 2 seconds while one runs. That look goes 3 folders deep through the repo the command was started in and those whose top folder changed (4 ms for 820 folders, 29 the first time); anywhere else in the opened folders a repo in no index is found within about 5 seconds. Each command that ran as it appeared is told. If its config holds anything but what git and a clone write, or it has a hook, the runner says so in its log, the command's output and the hello (`planted`), and no session works in the repo around it until it is gone or cleaned. It is never changed: the user may have made it, and the runner can't tell. What was there before, or was made while no command ran, is left alone.
- So the user's `git status` could still run something of the agent's there: this is noticed, not prevented. One deeper than 3 folders that no index names is seen only once one does. On macOS a program a command left running can still make one after it, which counts as the user's; on Linux none is left.
- A folder that can't be read is read-only whole: a command could close it to hide its repo from the next look.
- On Linux a repo or worktree found while an older command runs is guarded once that has ended, and a missing `commondir` or `config.worktree` gets a placeholder only while commands run (git reads the second once `git sparse-checkout` was used).

It is no wall: a program the user runs from the repo (`npm run dev`, tracked `.husky/` hooks, a Makefile) is code the agent may have changed, as with any coding agent, and a repo the agent makes is guarded from the next command on. The docs say so.

What follows for commands there: git can't save settings. Through the `GIT_CONFIG_*` variables commands already get (`runner/git-proxy.ts`): `branch.autoSetupMerge=false`, `push.default=current`; and `HUSKY=0`. `git push -u`, `git remote add`, `git submodule init` and `git lfs install` fail to write; the session's text says to push with `git push origin HEAD`, and that a task needing the others asks to move to a copy.

A runner that does this says `guardsGit: true` in its hello. Without it a session never uses the user's folder by itself (a folder set by hand works as today).

## `pt`

- `pt grant <path>…  [--read]` takes several; all are checked before any is saved. It prints each, with how many projects are in it.
- `pt grant` lists path, what for (`notes`, `task copies`, `read-write, 12 projects`, `read`).
- `pt onboard` asks `Where is your code? One folder or several. [~/code ~/work, Enter: skip]`. It makes and opens `~/pi-term-sessions` without asking, and says so.
- `pt update`, and every runner as it starts (the `pt` that updates may be one from before this): the same once, if no opened folder can hold copies. Once: a marker in the state folder, written first, so a user who removes the folder is not given it again. Skipped when `access.jsonc` is invalid or can't be patched with its comments kept.

## Server and app

- `POST /machines/<id>/folders` is gone (410, "Open folders on the device: pt grant <folder>"). `DELETE` stays, but refuses to take a read-only rule out of a read-write folder, which would widen access.
- Settings → Machines (called Runners until 31 Dec 2026): one row per folder: path, what for, ×. Below: "To open a folder, run `pt grant` on the device." No form.
- Project page: per machine the folder used, and "Always use a copy". With several clones, a choice of them. No typed path.
- A runner without any folder for copies no longer refuses a session once it is updated; one not updated refuses as today and says `pt update`.

## Old runners and rollback

`access.jsonc` keeps its form. A new server with an old runner behaves as today. An old server ignores `guardsGit` and the project counts.

## Done when

- With only `~/workspace` opened before, a project task on an updated runner starts with no question.
- With `~/code` opened and the repo in it, the task works in that folder; with changes in it, in a copy, and the changes are untouched.
- An agent's command can't change `.git/hooks` or `.git/config` of a repo that was in `~/code` when it began, on macOS and Linux, by any of: writing, renaming over, moving `.git` or a folder above it away, a symlink, rewriting a `.git` file; and `git commit`, `git fetch`, `git push origin HEAD` work there.
- The user switching branch or editing in the folder between two runs loses nothing, and none of their edits is committed.
- Neither the web nor the agent can open a folder.

## Shapes the parts share

- Hello: `guardsGit?: true`; `gitGuard?: {off: "many" | "windows" | "sandbox" | "planted", repos?: string[], planted?: string[]}`: what isn't guarded. Repos are named under the opened folder as the config names it, though that is a symlink. `planted`: the repos that appeared, each itself; the user is told of each once, by push and under Needs attention on Today, until it is gone or cleared. With `repos` (as `~/code/app`, at most 100) `guardsGit` is true and holds for all others: a session never works in one of those, nor in a folder inside one. Without `repos`, nothing is guarded and `guardsGit` is absent; `access.folders[]` gains `projects?: number` (repos found in it), `use?: "notes" | "copies"`.
- `Project` gains `copyOn?: string[]` (runner ids that always use a copy). `PATCH /projects/<id>` takes `copyOn` and, as today, `localPaths` (now a choice among found clones).
- `GET /projects/<id>/folders`: `{runners: [{runnerId, name, online, guardsGit, why?: "outdated" | "many" | "planted" | "unguarded", folder?: string, clones: [{path, branch?, dirty?: boolean, why?}], copy: boolean}]}`; a clone's `why` is also `"busy"` (another session works in it) or `"dirty"`: a new session gets a copy; `folder` is what a session would use now, absent for a copy. Asks awake runners only, 3 s at most each, and keeps the last answer for those asleep.
- `ChatMachine` of a session gains `checkout?: {dir: string, own: boolean, why?: "dirty" | "busy" | "chosen" | "outdated" | "many" | "planted" | "unguarded" | "moved"}`; `own`: the user's folder. `many`: too many repos on the runner to guard; `planted`: a repo in the folder could run programs; `unguarded`: it can't guard them for another reason; `moved`: the session had to leave the folder.
