# The cloud workspace

Files and a shell that every PiTerm has from the first minute, with no computer connected. The app calls working here **Auto**. Code: `src/workspace/`.

**Status:** an agent, or Main, uses it once its setting **Where it works** says **Auto**; a new install's Main and every new agent start there, and what was set up before stays where it was. Its `~/workspace` and the folder of that name on a machine are still two stores; a sync that makes them one is experimental and off unless turned on for a machine: [workspace-sync.md](workspace-sync.md).

## What it is

`WorkspaceDO` is a Durable Object of its own, apart from the agent's. A heavy command there doesn't slow the chats, and Cloudflare's point-in-time recovery, which takes a whole object back, would not take the chats with it.

| Part | Where | What |
|---|---|---|
| Files | `store.ts` | SQLite, up to 8 MB a file; larger ones (to 1 GB) in R2, streamed |
| Undo | `store.ts` | What a write replaced or a command deleted: 30 versions a file, 30 days |
| Shell | `shell-worker.ts` | bash and the usual text commands ([just-bash](https://github.com/vercel-labs/just-bash)) in a Dynamic Worker |
| Python | `python.ts`, `python-runner.ts` | `python3` with the standard library, in another Dynamic Worker |
| git | `git.ts` | The everyday commands, by [isomorphic-git](https://isomorphic-git.org), for the agent's Artifacts repos |
| Tools | `env.ts` | The same `ExecutionEnv` as a machine, so read, edit, write and bash work unchanged |

Paths are a machine's: the home folder is `/home/pi`, the workspace `~/workspace`, scratch files `/tmp` (kept a day, no versions).

## Which agent uses it

An agent's `place` is `"cloud"`, one of the user's machines by id, or none for the default machine (`placeInput` in `src/agents/agents.ts`). Main's is kept beside its name (`PATCH /main`), and its threads and temporary chats go by it. With `"cloud"`, its chats and its helpers run read, edit, write and bash in the workspace, whether or not any machine is paired or awake (`inWorkspace` in `src/agent-do.ts`). In routing it stands where a machine's id does: `"cloud.workspace"`, which no runner's id can be.

- **Borrowing a machine:** when a step needs a real program, a build or a network, the agent calls `borrow_machine` (`borrowMachine` in `src/agent-do.ts`). From its next tool call the run works on the user's awake machine, the default machine first, else in the sandbox, which is started. No card asks. The files it names go along into a new `/tmp/pi-borrow-…` folder (`src/runner/carry.ts`: 500 files, 40 MB, in pieces), and those it names come back with `return`. The chat is not moved: the next run is in the workspace again, and so is this one if the machine goes offline. A run the user's own message didn't start (a schedule, a watch, another agent, a background helper's report, a late approval), or one that read other people's words, gets the sandbox only; a loan of the user's own machine ends as soon as that becomes so, or the machine is Restricted or paired anew (`loanEnds`). One that failed to start still needs the user's approval.
- **Moving a chat:** `use_machine` or the chat's sheet takes one chat to a machine or the sandbox, on the user's card, and `"auto"` brings it back. No files go along.
- **Coding sessions** need a checkout from GitHub, so they never run here.
- **An open project** has Main's chats in the sandbox, as before; they come back once it closes.
- **Changing the setting** ends an earlier move of the agent's chat, except while its work is in the sandbox: it stays until the user moves it. A move to a machine copies that work first; a move here doesn't (it stays in the saved `~/cloud`), and the question says so. A thread the user moved keeps its own machine.
- **With a machine chosen,** the chat uses that one where it would use the default machine (`primaryFor`): while it sleeps, the same card or sandbox stands in.
- **Scheduled jobs of Main's** (not an agent's own checks) still choose per run: a machine, or the sandbox while it sleeps.

## What it can't do

- **No network and no secrets.** The shell and Python isolates are handed the files and nothing else. The one way out is `git` to `https://artifacts.pi-term/<repo>.git`: the workspace's object sends it on and adds the token (`gitRequest` in `do.ts`). A push goes through only while one the user approved is running or just ran, as on a machine.
- **git does the everyday commands:** clone, status, add, commit, push, pull, log, diff, branch and the like. What it doesn't do (rebase, stash, a forced push) it refuses by name, a merge with conflicts changes nothing, and a pull or switch never replaces a file that is not committed or not tracked. A change of only the executable bit is not seen.
- **No real programs:** node, npm, ffmpeg and packages from pip need a machine. The shell says so when one is asked for.
- **Limits:** 30 s of computing a command, 8 MB of output, 48 MB of one file in the shell. Output comes when the command ends, not as it runs.
- **Python opens copies.** A script gets its folder's files (1,000 of them, 12 MB in all) and any it names (up to 32 MB in all). Opening one it was not given is an error, and listing a folder that is short says so.
- **What a script changed is saved when it ends,** all together or not at all (`save` in `python.ts`). A file it was never given is not replaced or deleted. If another command changed a file meanwhile, the script's write wins and the other is a version.
- **A stopped or timed-out command changes nothing more** from that moment, though its isolate may still be running. A stopped Python isolate is left behind and the next script gets a new one.
- **Undo is for files.** Links and empty folders that were deleted have no versions, nor does anything in `/tmp`, including what was moved there.
- **Only the home folder and `/tmp` can be written.**

## Cost

Each workspace uses two Dynamic Workers a day at most, whatever the number of commands: their ids are fixed. An id of its own for each command would be billed for each. The ids include the workspace, so no isolate ever serves two.

## The shell's bundle

`scripts/shell-bundle.ts` builds `shell-worker.ts` with just-bash into `src/workspace/shell-bundle.js` (not committed), before every dev server, deploy and test run.
