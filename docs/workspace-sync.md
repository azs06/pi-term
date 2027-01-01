# One workspace that syncs

`~/workspace` is two stores with one name: the cloud workspace ([cloud-workspace.md](cloud-workspace.md)), where the agent works by default, and the folder on each machine. A note the agent writes in the cloud is not on the Mac, and the other way round. This sync makes them one workspace. PiTerm is cloud first, so **the cloud workspace's copy is the one of record**, and each machine keeps a synced copy that you and the agent there can edit, with edits sent back.

**Status: experimental, and off.** A machine syncs only where you turned it on. Notes and their attachments up to 1 MB sync both ways, conflicts keep both versions, nothing is ever deleted. What is not built is listed at the end.

Code: `src/workspace/sync.ts` (server), `runner/workspace-sync.ts` (machine), the frames and what both sides agree on in `src/runner/protocol.ts`. Tests: `test/node/workspace-sync.test.ts` (both sides' real code, two machines), `test/node/workspace-sync-race.test.ts`, `test/workspace-sync.test.ts` (over the real store and the agent).

## Turning it on

On the machine, in the runner's environment:

```
PI_TERM_WORKSPACE_SYNC=on
PI_TERM_NOTES_SYNC=off
```

**One sync owns the folder.** The machines' notes sync ([cloud-machine.md](cloud-machine.md)) merges with git, and a merge's conflict markers in a note would be taken for its text and sent on. So this sync refuses to run while the notes sync is on for the machine, and the runner's log says so in one line. Turning the notes sync off there is your choice to make: that machine then reaches the others through the cloud workspace only, and loses what the notes sync carries (history, videos, files over 1 MB, deletes). As a second guard, nothing moves while git is in the middle of a merge or rebase in the folder.

Without `PI_TERM_WORKSPACE_SYNC=on` the runner doesn't say it can sync (`workspaceSync` in its hello), sends no frame and is sent none. The machine must also be a Personal one (the `workspace` capability), never the sandbox. Any other that asks is told `off`. The machine asks and the server answers; the server never sends a file unasked.

## What syncs

The machine's workspace folder (`~/workspace`, or `PI_TERM_NOTES`) and the cloud's `/home/pi/workspace`: notes and what is attached to them, up to 1 MB, at the same path on both sides. **A file syncs only if its name ends in one of these** (`SYNC_EXTENSIONS`, any case):

`md markdown txt org csv tsv pdf png jpg jpeg gif webp svg heic mp3 m4a wav`

Every other file stays where it is, and the log counts them. A list of what may pass, not of what may not: a program acts on some files where it finds them (a script, a git repository's `config`, `package.json`, `docker-compose.yml`), and the cloud must never be able to place one on a machine.

Of those, never synced either way, and checked by each side for every path the other names:

- **Nothing whose name, or a folder's on the way to it, begins with a dot.** Dotfiles hold secrets and settings, and programs act on some where they find them (`.git`, `.envrc`, `.vscode/tasks.json`, `.obsidian/`).
  So none leaves a machine, and the cloud can place none on one. Nor what an editor leaves about: `name~`, `name.swp`, `#name#`.
  `.gitignore` is not read: a file it ignores syncs unless these rules leave it out.
- **A folder that is a git repository of its own**, with everything in it: one that holds a `.git` entry, or the three names of a bare one (`HEAD`, `objects`, `refs`), or would with the file. On a machine and in the cloud, where the agent's clones live in the same folder.
- **`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `SKILL.md`**, in any folder and any case, and with anything before the `.md` (`CLAUDE.local.md`): a coding agent started there takes them for its instructions. And `CMakeLists.txt`.
- A name over 200 bytes or a path over 900 (a conflict copy's name is cut to fit).
- `node_modules`, `__pycache__` and the like; files over 1 MB; videos (`runner/media.ts` sends those to R2).
- **PiTerm's own folder, `pi-term/`.** Everything in it has a sync or a copy of its own: `USER.md` and `skills/` ([memory.md](memory.md)), `handoff/`.
- **Names compared as a Mac's disk compares them** (`folded`: compatibility forms composed, upper case, then lower, so `ſ` is `s` and `ς` is `σ`). Every rule and comparison uses that form, on both sides: `.GIT/config` is `.git/config`. A name that folds to other ASCII letters than it shows (`uſer.md`, `straße.md`) is refused, and so is a Windows short name (`VSCODE~1`).
- **Two names that differ only in case or in the form of an accent** (`Notes.md` and `notes.md`): on a Mac they are one file. Neither syncs, whether both are in the cloud, both on the machine, or one on each; the log names them once.
- Links. A symlink is neither read nor written through, a folder reached by one is not walked, and a file with other hard links is left out: the agent can write this folder, and the sync reads with the runner's rights. A named pipe is not waited for.
- A file the agent may not read on that machine, and a file that can't be read whole.
- The cloud's `/tmp` and the rest of `/home/pi`. File times.

A file from the cloud that replaces one keeps that file's mode; a new one is the owner's alone (0600).

## How a change is found

Each file's version is the SHA-256 of its bytes.

- **A machine** keeps, for each path, the version it last had in common with the server (`base`, in `workspace-sync.json` in the runner's state folder, with an id of that state). A pass walks the folder, hashes what changed (by inode, size and time), and lists every file with its hash and base.
- **The server** hashes its own files as they change, and keeps for each machine the version it last saw there (`sync_seen`). That record only ever holds a file back (one deleted in the cloud is not taken again). It never lets a file be replaced.

A pass runs a few seconds after a machine connects, after the agent changes something there, within about a minute of an edit by hand, and every 5 minutes. It begins by asking for the cloud workspace's stamp, which changes with any file there; with nothing new on either side it ends there.

## What happens to each file

| The machine's | The cloud's | Then |
|---|---|---|
| same | same | Nothing; the version is noted. |
| changed from its base | is that base | The machine's is taken. What it replaced stays a version for 30 days, the last 30 of a file (undo). |
| is its base | another | The machine fetches the cloud's and writes it. |
| anything else that differs | | **Both are kept.** The cloud's stays under its name. The machine's is stored beside it as `plan (conflict from mac).md` (then `… mac 2).md`, to 20). The machine fetches that copy, and only once it is on its disk replaces its file with the cloud's, if the file is still what it sent. |
| there | never there | Taken. |
| never there | there | Fetched. |
| deleted | unchanged | Nothing. The cloud keeps it; the machine is not given it back. |
| deleted | changed since | Fetched: the edit wins. |
| unchanged | deleted | Nothing. The machine keeps it; it is not taken again. |
| changed since | deleted | Taken: the edit wins. |

**A missing file is never a delete.** Deletes do not travel yet, so the sync removes nothing on either side.

What a decision is made on is checked again when it is carried out:

- The server decides when the bytes arrive, by what is there then, and writes only if its file is still that version.
- Each side takes a file only if the bytes match the hash sent with them.
- A machine writes only where nothing is, or over a file that is, read at that moment, its base. A conflict copy is written only where nothing is: the machine tells the server which copy names it has other files at, and the server picks the next free one. The bytes go to a new, randomly named `.part` file beside the target, which is then moved into place; a new file is put there only if the name is still free. One left by a runner that stopped midway is cleared at the next pass.
- A machine never writes over a file it can't read, or one that changed while it was read.
- Node can't open a file relative to an open folder, so a link on the way can't be refused at the open. A file is read and written from inside its folder: the runner steps into the workspace folder and down a folder at a time (`process.chdir`), checks after each step that it is where the path says, and opens, makes and moves the file by names relative to that place, so a link swapped in afterwards leads nowhere. That is one stretch of synchronous code, and the working folder is put back before it ends; the runner starts no worker threads, and nothing in it may use a relative path in a call that is not synchronous.
- A merge begun in the folder stops the pass: it is looked for again before each file is read to be sent and before each is written.

## When what a side remembers is not to be trusted

- **A machine with no state, or another's** (a first connect, a lost state file, an old folder put back, a machine paired again under the same id): it has no base, so every file that differs is kept twice. The server drops its `sync_seen` for a machine that comes with another state id.
- **A folder that is not the one last synced.** The state is kept outside the folder, so the two are tied by a token: in the state, and in `.pi-term-sync` at the folder's root (never synced), both written anew whenever a base is noted. A pass that finds the marker missing, unreadable or another's drops every base, and every file that differs is kept twice. That catches the whole folder put back from an older copy, an empty mount point, and the disk mounted again after a pass over one.
- **Not caught:** single files put back in place from a backup, the marker left as it is. Those look like edits and replace the cloud's; what they replaced stays a version there for 30 days, the last 30 of a file. A folder put back together with its state file is only behind, and fetches the cloud's newer files.
- **Stop the runner before you restore the folder in place.** With it running, a pass can mark a half-restored folder as the one synced, and the old files restored after that upload as edits (the cloud keeps what they replace: 30 days, the last 30 of a file).
- **Dropping the bases brings back files deleted on the machine:** with no base, a file only the cloud has is one to fetch.
- **The cloud workspace restored from a backup** ([backup.md](backup.md)): the restore's writes give the server's records a new epoch and empty them. A machine that meets another epoch drops every base, and every file that differs is kept twice. Frames sent under the old epoch are refused.

## Offline

A machine offline changes its folder as it likes. When it connects, its pass compares each file with its base: what only it changed is sent, what only the cloud changed is fetched, what both changed is kept twice. A pass cut off midway has changed only whole files, and the next starts over.

## Limits

The server's object has a 128 MB heap and the machine's socket carries the bytes, so a pass is bounded:

- 1 MB a file, one file a frame.
- 5,000 files listed a pass, 1,000 a frame; the rest of the folder does not sync. A folder with more than 20,000 does not sync at all.
- 200 files or 20 MB moved a pass; the rest goes with the next, 30 seconds later.
- A file refused (by either side) rests for an hour unless it changes, then is tried again.
- One file that fails is left and counted; the pass goes on. What a pass left is logged when it changes, not every pass.
- 20 conflict copies of one file from one machine; then its upload is refused, and the file stays as it is.
- What a pass leaves out for its size or its name is said in the runner's log in one line with counts, when it changes.
- **Two machines sharing one folder over a network mount are not supported.** Each marks the folder as its own, so each drops the other's bases and every edit becomes a conflict copy. The same for a second runner on one machine with another state folder.
- **Markdown the cloud model places reaches the machine**, and is read by whatever you point at the folder there: another agent, a site builder. Only the names above are held back.
- An SVG or a PDF from the cloud is as trustworthy as the cloud workspace: open one as you would a download.

## Not built yet

- **Deletes.** A file deleted on one side stays on the others, and a machine with no state fetches it from the cloud again.
- **A nudge when the cloud changes.** A machine learns of it at its next pass, up to 5 minutes later.
- Files over 1 MB, empty folders, `.gitignore`.
- Anything in the app: no switch in Settings, no list of conflict copies. Conflict copies are ordinary files.
- One sync for everything: the notes sync still carries what this does not, and the two can't share a machine.
- Cloudflare's point-in-time recovery of the workspace's object takes the records back with the files, so the epoch does not change: turn the sync off on every machine before one, and delete their `workspace-sync.json` after.
- A machine removed in Settings leaves its `sync_seen` rows.
