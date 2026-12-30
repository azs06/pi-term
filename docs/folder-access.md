# Folder access on runners, and projects that start by themselves

The owner's decisions (31 December 2026):

- Folders are opened on the device with `pt grant`, as Amp does with `amp runner dirs`. The web and phone show them and can take one away, never open one.
- An opened folder gives the agent everything inside it, to read and change. Several folders may be opened, together or one at a time. Outside them the device stays closed.
- A GitHub project on a runner uses the clone that is there, else is cloned, and work starts. No task stops to ask for a folder.
- The sandbox clones and starts; it has no folder question.
- `pt update` makes and opens `~/pi-term-sessions` on runners without it.

## Where a session works on a runner

Decided once, when its checkout is first made there, and kept (the sticky checkout as today):

1. The project says "Always use a copy" for this runner: a copy.
2. The folder set for the project on this runner (`localPaths`), else the clone found in an opened read-write folder outside `~/workspace` and `~/pi-term-sessions`. Found means its `origin` is the project's GitHub repo, up to 3 folders deep, no symlinks followed, hidden folders and `node_modules` skipped. Several: the one last used by this project, else the shortest path; the project page shows which, and lets the user pick another.
   - Free (no uncommitted change, untracked files included; no merge or rebase under way; no other live session in it) and the runner guards git (below): the session works there, on its branch.
   - Else a copy, and the session's first tool result and its chat say why in one line.
3. No clone found, and a folder of projects is opened (read-write, not itself a repo, holding at least one git repo, the first such one in the access file): cloned to `<folder>/<repo name>` if nothing is there, and used as in 2.
4. Else a copy.

A copy goes in `~/pi-term-sessions/<owner>/<repo>/…`, cloned from GitHub as today.

### In the user's folder

- Before each run's first call there: HEAD must be the session's branch. If the user switched away and the tree is clean, it is switched back to it. If it isn't clean, the session moves to a copy: cloned from GitHub, then its branch fetched from the user's clone (`git fetch <folder> refs/heads/<branch>:refs/heads/<branch>`), so commits not pushed come along. The chat says so in one line.
- At each run's end the changed files are noted. If they differ when the next run starts, the user worked there: the agent is told which files, and not to commit, change or remove them without asking.
- `git clean`, `git reset --hard`, `git checkout`/`git restore` of paths, `git stash drop`/`clear` and `git branch -D` ask on a card there, whatever the chat's usual rule: they can destroy work no commit holds, ignored files among it.
- When the session is finished (merged, archived, deleted): switched back to the branch the folder was on, only if HEAD is the session's branch, nothing is uncommitted, every commit is pushed, and git does it without overwriting any file (ignored ones included). Else left as it is. A runner offline then does it when it is next connected.

## Git's own files

What git, or an editor asking git, would run from inside `.git` is read-only to commands and file methods in opened folders: `hooks`, `config`, `config.worktree` and `commondir` (git follows one in any git folder to another config) of each repo, and of each of its `modules/**`. Not in `~/workspace` and `~/pi-term-sessions`, which are PiTerm's.

- The runner finds the repos as it builds a command's policy (3 folders deep, no symlinks followed, the result kept a few seconds; inside a repo it knows, every half minute) and keeps these read-only, which both sandboxes enforce with the folders above them pinned.
- A `.git` that is a file is read-only itself; its `gitdir:` and `commondir` are followed and guarded where they lie in an opened folder.
- On Linux a guard path that is missing gets a placeholder only while its `.git` is there, and never a folder for `config`.
- The file helper's profile is fixed as it starts, so its own check must refuse these paths too, found afresh.
- The limit is about 200 repos on macOS: each command then starts in 72 ms instead of 14 (18 with 50 repos); 500 cost over 300 ms. On Linux it is about 65, reckoned and not measured. Past it `guardsGit` is not said.
- A folder that can't be read is read-only whole: a command could close it to hide its repo from the next look.
- On Linux a repo or worktree found while an older command runs is guarded once that has ended, and a missing `commondir` gets a placeholder only while commands run.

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
- Settings → Runners: one row per folder: path, what for, ×. Below: "To open a folder, run `pt grant` on the device." No form.
- Project page: per runner the folder used, and "Always use a copy". With several clones, a choice of them. No typed path.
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

- Hello: `guardsGit?: true`; `access.folders[]` gains `projects?: number` (repos found in it), `use?: "notes" | "copies"`.
- `Project` gains `copyOn?: string[]` (runner ids that always use a copy). `PATCH /projects/<id>` takes `copyOn` and, as today, `localPaths` (now a choice among found clones).
- `GET /projects/<id>/folders`: `{runners: [{runnerId, name, online, guardsGit, why?: "outdated" | "many" | "unguarded", folder?: string, clones: [{path, branch?, dirty?: boolean}], copy: boolean}]}`; `folder` is what a session would use now, absent for a copy. Asks awake runners only, 3 s at most each, and keeps the last answer for those asleep.
- `ChatMachine` of a session gains `checkout?: {dir: string, own: boolean, why?: "dirty" | "busy" | "chosen" | "outdated" | "many" | "unguarded" | "moved"}`; `own`: the user's folder. `many`: too many repos on the runner to guard; `unguarded`: it can't guard them for another reason; `moved`: the session had to leave the folder.
