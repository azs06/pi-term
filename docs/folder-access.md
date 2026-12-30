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
3. No clone found, and a folder of projects is opened (read-write, not itself a repo, holding at least one git repo, the one with the most): cloned to `<folder>/<repo name>` if nothing is there, and used as in 2.
4. Else a copy.

A copy goes in `~/pi-term-sessions/<owner>/<repo>/…` as today. With a clone on the machine it is made from that: `git clone --no-hardlinks --no-tags`, hooks off, then `origin` set to GitHub and fetched. If that fails, from GitHub, without a word.

A finished session (merged, deleted, archived) in the user's folder: switched back to the branch it was on, only if the session's branch is checked out, nothing is uncommitted, and no commit is left unpushed. Else left as it is.

## Git's own files

`.git/hooks` and `.git/config` of every repo in an opened folder are read-only to commands and file methods: both can name programs that git, or an editor asking git, runs outside the sandbox. Not in `~/workspace` and `~/pi-term-sessions`, which are PiTerm's. The runner finds them as it builds a command's policy (3 folders deep, at most 500, the result kept a few seconds) and adds them to `readOnly`, which both sandboxes already enforce, the folders above them pinned included. A `.git` that is a file (a worktree, a submodule) leads to the real one: that is covered if it is in an opened folder.

What follows: git can't save an upstream there. PiTerm's own scripts use `--no-track` and name `origin/<branch>`; the session's text tells the agent to push with `git push origin HEAD`. A repo the agent makes itself is guarded from the next command on.

A runner that does this says `guardsGit: true` in its hello. Without it a session never uses the user's folder by itself (a folder set by hand works as today).

## `pt`

- `pt grant <path>…  [--read]` takes several; all are checked before any is saved. It prints each, with how many projects are in it.
- `pt grant` lists path, what for (`notes`, `task copies`, `read-write, 12 projects`, `read`).
- `pt onboard` asks `Where is your code? One folder or several. [~/code ~/work, Enter: skip]`. It makes and opens `~/pi-term-sessions` without asking, and says so.
- `pt update`, and the runner of a checkout as it starts: the same once, if no opened folder can hold copies. Once: a user who removes it is not given it again.

## Server and app

- `POST /machines/<id>/folders` is gone (410, "Open folders on the device: pt grant <folder>"). `DELETE` stays, but refuses to take a read-only rule out of a read-write folder, which would widen access.
- Settings → Runners: one row per folder: path, what for, ×. Below: "To open a folder, run `pt grant` on the device." No form.
- Project page: per runner the folder used, and "Always use a copy". With several clones, a choice of them. No typed path.
- A runner without any folder for copies no longer refuses a session once it is updated; one not updated refuses as today and says `pt update`.

## Old runners and rollback

`access.jsonc` keeps its form. A new server with an old runner behaves as today, but for the copy made from the user's clone. An old server ignores `guardsGit` and the project counts.

## Done when

- With only `~/workspace` opened before, a project task on an updated runner starts with no question.
- With `~/code` opened and the repo in it, the task works in that folder; with changes in it, in a copy, and the changes are untouched.
- An agent's command can't change `.git/hooks` or `.git/config` in `~/code`, on macOS and Linux, by any of: writing, renaming over, moving `.git` or a folder above it away, a symlink; and `git commit`, `git fetch`, `git push origin HEAD` work there.
- Neither the web nor the agent can open a folder.
