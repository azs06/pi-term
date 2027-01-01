# One workspace that syncs

`~/workspace` used to be two stores with one name: the cloud workspace ([cloud-workspace.md](cloud-workspace.md)), where the agent works by default, and the folder on each machine. A note the agent wrote in the cloud was not on the Mac, and the other way round. Now they are one workspace. PiTerm is cloud first, so **the cloud workspace's copy is the one of record**, and each machine keeps a synced copy that you and the agent there can edit, with edits sent back.

Code: `src/workspace/sync.ts` (server), `runner/workspace-sync.ts` (machine), `src/workspace/sync-rules.ts` (what both agree on), frames in `src/runner/protocol.ts`. Tests: `test/node/workspace-sync.test.ts` (both sides' real code, two machines), `test/workspace-sync.test.ts` (over the real store and the agent).

**Status:** the first part is built: files up to 1 MB sync both ways, conflicts keep both versions, nothing is ever deleted. What is not built is listed at the end.

## What syncs

| On a machine | In the cloud |
|---|---|
| The workspace folder: `~/workspace`, or `PI_TERM_NOTES` | `/home/pi/workspace` |

Plain files up to 1 MB, text or not, at the same path below the folder on both sides.

Never synced, either way, and checked by each side for every path the other names:

- **A folder that is a git repository of its own** (it holds a `.git` entry, as the disk says), with everything in it. The same rule as the machines' notes sync, on a machine and in the cloud, where the agent's clones live in the same folder. A file at that path on the other side is left alone too.
- `node_modules`, `.npm`, `.npmcache`, `.wrangler`, `.venv`, `__pycache__`, `.next`, `.turbo`, `.git`, wherever they appear.
- Files over 1 MB, videos and their pointers (`.media/`), which the machines' notes sync moves.
- `pi-term/USER.md`: the standing instructions have a sync of their own, whose server copy is not a file ([memory.md](memory.md)).
- Links. A symlink is neither read nor written through, a folder reached by one is not walked, and a file with other hard links is left out: the agent can write this folder, and the sync reads with the runner's rights.
- A file the agent may not read on that machine (its access rules), and a file that can't be read whole.
- The cloud's `/tmp` and the rest of `/home/pi`; the sandbox's folder, which is lost at each stop.
- File modes and times. A file arrives as an ordinary one.

## Who syncs

A machine whose runner says `workspaceSync` in its hello, that may sync the workspace (a Personal machine: the `workspace` capability), on a server that has a cloud workspace. An older runner sends no such frame and is sent none, so nothing changes for it. Any other machine that asks is told `off` and stops asking until it connects again. `PI_TERM_WORKSPACE_SYNC=off` (or `PI_TERM_NOTES_SYNC=off`) on a machine turns it off there.

The machine asks and the server answers. The server never sends a file unasked, and keeps nothing between frames but the records below.

## How a change is found

Each file's version is the SHA-256 of its bytes.

- **A machine** keeps, for each path, the version it last had in common with the server (`base`, in `workspace-sync.json` in the runner's state folder). A pass walks the folder, hashes what changed since the last pass (by inode, size and time), and lists every file with its hash and base.
- **The server** keeps, for each machine and path, the version it last saw that machine have (`sync_seen` in the workspace's database), and hashes its own files as they change (`sync_hash`). A machine whose state file is lost is still known by this record.

A pass runs a few seconds after a machine connects, after the agent changes something there, within about a minute of an edit by hand (a look at the folder that opens no file), and every 5 minutes. With nothing new on the machine, it asks only for the cloud workspace's stamp, which changes with any file there.

## What happens to each file

| The machine's | The cloud's | Then |
|---|---|---|
| same | same | Nothing; the version is noted on both sides. |
| changed | as the machine last had it | The machine's is taken. What it replaced stays a version for 30 days (undo). |
| as last synced | changed | The machine fetches the cloud's and writes it. |
| changed | changed | **Both are kept.** The cloud's stays under its name. The machine's is stored beside it as `plan (conflict from mac).md` (then `… mac 2).md`, to 20). The machine fetches that copy, and only once it is on its disk replaces its file with the cloud's, if the file is still what it sent. |
| there | never there | Taken. |
| never there | there | Fetched. |
| deleted | unchanged | Nothing. The cloud keeps it; the machine is not given it back. |
| deleted | changed since | Fetched: the edit wins. |
| unchanged | deleted | Nothing. The machine keeps it; it is not taken again. |
| changed since | deleted | Taken: the edit wins. |

**A missing file is never a delete.** Deletes do not travel yet, so nothing is removed on either side by the sync.

What a decision is made on is checked again when it is carried out:

- The server decides a file's fate when the bytes arrive, by what is there then, and writes only if its file is still that version.
- The server takes a file only if the bytes match the hash sent with them, and so does the machine. A file cut short on the way is refused.
- A machine writes only where nothing is, or over a file that is, read at that moment, the version it last synced. It writes to a new, randomly named `.part` file beside the target and moves it into place; a new file is put there only if the name is still free.
- A machine never writes over a file it can't read, or one that changed while it was read.

## A new machine with an existing folder

Nothing is merged destructively. Files only one side has are copied to the other. Files alike are noted. A file that differs is a conflict like any other: the cloud's takes the name and the machine's is kept beside it, on both sides. The same happens when a machine's state file is lost and the server has no record of it.

## Offline

A machine offline changes its folder as it likes. When it connects, its pass compares each file with its base: what only it changed is sent, what only the cloud changed is fetched, what both changed is kept twice. A pass cut off midway has changed only whole files, and the next starts over.

## Limits

The server's object has a 128 MB heap and the machine's socket carries the bytes, so a pass is bounded:

- 1 MB a file, one file a frame.
- 5,000 files listed a pass, 1,000 a frame. Past that the rest of the folder does not sync, and the runner's log says so.
- A folder with more than 20,000 files (beside what is left out) does not sync at all.
- 200 files or 20 MB moved a pass; the rest goes with the next, 30 seconds later.
- A file refused (by either side) is not tried again for an hour unless it changes.
- 20 conflict copies of one file from one machine; then its upload is refused, and the file stays as it is.

## The machines' notes sync

The machines still sync the same folder with each other through the `notes` repo ([cloud-machine.md](cloud-machine.md)): history, videos, files over 1 MB, deletes, and the sandbox's copy. The two agree because both move whole files: a file one of them brings is, to the other, a file that is already the same.

## Not built yet

- **Deletes.** A file deleted on one side stays on the others, and a machine that is new, or lost its state file, fetches it from the cloud again (and the `notes` repo then gives it back to the rest). The records needed to carry a delete safely (`base`, `sync_seen`) are kept already.
- **A nudge when the cloud changes.** A machine learns of it at its next pass, up to 5 minutes later.
- Files over 1 MB, file modes, empty folders.
- Anything in the app: no list of conflict copies, no switch in Settings. Conflict copies are ordinary files.
- Restoring the machines to one sync: the `notes` repo still carries what this does not.
- A machine removed in Settings leaves its `sync_seen` rows.
