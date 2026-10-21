# pi-term

An always-on personal assistant built on [`@earendil-works/pi-durable`](https://earendil.com/posts/pi-durable/). The agent runs in a Cloudflare Durable Object and keeps its state in the object's SQLite. Your Mac connects to it as a **runner**: the agent's `read`/`write`/`edit`/`bash` tools execute there, and ChatGPT-subscription models (`openai/*` from pi's "Sign in with ChatGPT", or the older `openai-codex/*`) are relayed through the Mac's own `pi` login, so those OAuth tokens never leave it. The agent's default model is `openai/gpt-6.1-sol` through that relay; while the Mac is asleep (or doesn't relay the chosen model), requests go down a chain of models the Worker calls with its own keys: `anthropic/claude-sonnet-5-5` when the `ANTHROPIC_API_KEY` secret is set (Claude models, including `claude-haiku-5-5`, are then selectable too), then `deepseek/deepseek-flash`. A model that fails before any of its answer arrives (out of credit, a usage limit, an outage) hands over to the next; one that fails partway through doesn't. The model picker says when the chosen model can't run on the Mac right now ("GPT-6.1 Sol · Mac asleep", or "not on Mac" when the Mac is up but doesn't relay it, e.g. an expired login), and its tooltip names who answers instead. In the chat, a line names the answering model where it changes, and a fallback's answers say whom they stood in for and why ("Claude Sonnet 5.5 answered for GPT-6.1 Sol: the Mac was asleep or not relaying it"). `pt`'s status line says the same.

## Layout

- `src/index.ts`: Worker entry. Checks the bearer token and routes to the `AgentDO` named by `?agent=` (default `root`).
- `src/agent-do.ts`: `AgentDO`. Opens the harness on DO SQLite and uses alarms to keep runs alive and resume them after eviction.
- `src/storage/do-sqlite.ts`: the `SqliteDatabase` adapter over `ctx.storage`. It passes pi-durable's storage conformance suite.
- `src/runner/protocol.ts`: the runner wire protocol (JSON frames over one WebSocket), shared by both sides.
- `src/runner/remote-env.ts`: `RemoteExecutionEnv` (an `ExecutionEnv` whose files and processes live on the runner) and `RunnerLink` (call correlation, plus a liveness watchdog that fails in-flight calls when the Mac goes silent).
- `src/runner/relay-provider.ts`: a pi-ai provider whose requests stream through the runner.
- `src/jobs/`: scheduled jobs: their schedules (`schedule.ts`), the free check before a run (`gate.ts`), runs and reports (`jobs.ts`), and the agent's tools (`extension.ts`).
- `runner/`: the Mac side. `main.ts` (connection, heartbeat, reconnect, single-instance lock), `server.ts` (serves calls with `NodeExecutionEnv` and model requests with pi's `ModelRuntime`), `access.ts` (which folders the agent may use, and the shell sandbox), and `install.sh`/`uninstall.sh` (launchd).

## Usage

The sidebar's **Usage** view charts what the models cost: a stacked bar per day (Price or Tokens, over 7, 30 or 90 days; tap a day for its models), and per model its price and share, calls, tokens in and out, the average per call and the price per million tokens. Every answer the provider sends, in the chat and in job and helper conversations, is written to a ledger (`src/usage/`, a `usage_calls` table in the AgentDO's SQLite) by a generation hook, and the memory compactor's calls too; a call recorded twice is kept once. pi-durable itself keeps only a running total per model, with no dates, so the chat's earlier answers are read back from its transcript once (their usage and time are stored in each). Answers through the Mac's own login (the relayed `openai/*`, `openai-codex/*` and `zai/*` models) count $0, since a subscription isn't billed per call; pi prices them like API calls, and the view shows that figure apart, as what they'd have cost at API prices. Earlier job, helper and compactor calls can't be recovered, and tool costs aren't counted: web searches, photo descriptions, voice transcription, and generated images.

## Memory (OptChat)

The root conversation is one endless chat with the memory design from [OptChat](https://gist.github.com/VictorTaelin/91837951a5ce5b38f341ec1ba1df6449) (`src/memory/`):

- **Log**: every message (`user`, the agent's replies `talk`, its tool calls `tool`, their results `echo`) is derived from the pi-durable transcript into the agent's SQLite (`optchat_messages`). Your reaction to a reply is a short `user` line ("reacted 👍 to your reply "…""). Thinking is never logged. Tool results are capped at 30k characters, and `zoom` and `recall` results are recorded only as a note.
- **Tree**: a background compactor (DeepSeek Flash without reasoning, or the `COMPACTOR_MODEL` / `COMPACTOR_REASONING` wrangler vars; 8 jobs at once, up to 3 tries per line and one more at high reasoning if it is still too long; it sees the last 8 KB of the view) builds a binary tree of ≤512-byte summaries (`optchat_nodes`), messages in order, merges alongside. A short message is its own line, word for word. What it spends shows in the app's cost meter as "memory summaries", counted in the chat's total. How the compactor's model, reasoning and prompt were chosen: [docs/compactor-eval.md](docs/compactor-eval.md).
- **View**: up to 32 KB of summary lines tiling the whole chat, recent ones fine-grained, older ones coarser. Every turn sends it, so its size is most of a turn's cost. Once over budget it folds down to 24 KB (merging the most due pairs), then only grows at its end until it is over budget again, so the lines before stay byte-identical for many turns. Turns send those settled lines as their own block, and on Claude that block gets a cache breakpoint of its own (`src/claude-models.ts`): between folds, a turn reads the old lines from the cache and pays only for the new ones. Other providers cache the shared start without breakpoints.
- **Turns**: a `beforeRequest` hook rewrites every model request to `[system] [view of everything before this run] [the run]`. Earlier turns are never resent raw. The view is rendered once per run and reused for every step of the run. Before a run starts it waits (up to 90s) until every line is summarized. The agent opens lines with `zoom(id, n)`, gets timestamps with `date(id)`, and finds messages by their exact words with `recall(query)` (newest first, narrowed by kind and dates; the run underway is left out).
- pi-durable's own compaction is off. Memory started fresh on 2026-10-05 (earlier test chatter stays in the transcript, outside memory).

Inspect it with `GET /memory?view`. `POST /memory/rebuild` re-derives the log from the transcript and summarizes it again (after changing the log mapping or the compactor prompt).

### Forget and correct

The log is append-only, with one deliberate exception (`src/memory/erase.ts`):

- **Forget** erases conversation messages from pi-term's storage. You ask with `POST /memory/forget {id, n}`; or the agent's `forget` tool proposes it and gives you a one-time code, and nothing happens until you send `confirm forget <code>` (valid for an hour). A proposal is all the agent can do, so text it reads elsewhere can't erase anything.
- **When:** a forget is planned when asked (and refused if it can't be done), then carried out at the object's next start, before pi-durable loads anything: the object restarts as soon as no work is in flight (the turn in progress ends first). Nothing of pi-durable's is cached, running, or in a transaction while its rows are rewritten. Clients and runners reconnect after a moment.
- **What:** whole transcript entries (a reply goes with its tool calls). pi-durable has no delete, so their rows are rewritten: messages become "(forgotten at the user's request)", thinking blocks are dropped, tool arguments are emptied, and the entry's payload and context edits are redacted; ids, kinds and timestamps stay. Any other entry whose content repeats a forgotten string of 24 characters or more word for word is forgotten whole too (at most 50, else refused), and so is your reaction to a forgotten reply (it quotes the reply's start). The labels pi-term adds to tool results ("Ran on the cloud machine.", errors, notices) are not searched for, so a shared label does not pull in other messages. Those strings are also erased from submissions, tasks, document history and conversation records; rows are parsed and rewritten value by value, so identifiers and numbers are never touched. Threads are left alone (deleting one is how its words go). Dedicated agents (on by default; Settings → Experimental → Dedicated agents turns them off on a device) are reached, but only the copy goes there: in an agent's chat, its helpers and `ask_main` readers, its search text, and its brief and notes, each forgotten string is replaced where it appears and a recall or zoom line showing a forgotten message is blanked, while the rest of what the agent wrote stays. In memory, the messages are blanked, the summaries over them are dropped and rebuilt (the view opens a dropped coarse line into the summaries below, so the compactor keeps going), and past runs' views are cleared. The model providers' per-session caches are dropped in the Worker and, when each runner next connects, on the runner.
- **Not covered:** files, which are separate from the conversation: the workspace, the standing instructions (`~/workspace/pi-term/USER.md`; the response says when they contain the text), shared R2 files, and whatever a tool wrote on a machine. A paraphrase survives; only word-for-word copies are found. Messages from before memory started (2026-10-05) are outside the log. Text already sent to a model provider can't be recalled.
- **Correct** (`POST /memory/correct {id, n, text}`) replaces summary line `id+n` with your text; the lines above it are rebuilt. `POST /memory/rebuild` re-summarizes from the (redacted) transcript and drops corrections.
- `GET /memory/forgotten` lists every forget, failed forget and correction: when, by whom (you, or the agent with your code), and how much, never the content.

### Standing instructions

`~/workspace/pi-term/USER.md` holds rules and preferences the agent follows in every conversation (`src/instructions.ts`, `runner/instructions.ts`). You edit it like any file, and the agent adds to it when you ask it to remember something; the workspace repo keeps its history. Each runner sends the file on connect and within 15 s of a change (at once after the agent's own edits); the AgentDO keeps the newest copy, so it applies while every machine sleeps. The runner reads only a plain file the agent may read itself (no symlinks or hard links), cut at 16,000 characters.

### Skills

How-tos you teach the agent ("this is how I file expenses; remember it") live in `~/workspace/pi-term/skills/<name>/SKILL.md`: frontmatter `name:` and `description:` (when to use it), then the steps. The agent writes one when you teach it something to keep. Each runner reports the skills' names and descriptions (read like `USER.md`: plain files the access rules allow, no links; at most 50); the prompt lists them, and the agent reads a skill's whole file before a task it covers. The Mac's list wins over the cloud machine's. Only your own files become skills: nothing is installed from elsewhere.

## Clients

- **Web app**: open the Worker URL on any device (on a phone, "Add to Home Screen"). It shows the conversation live: answers stream in, commands running on your Mac stream their output, and while the agent works you can **Steer** (fold a message into the current task), **Queue** (send after it), or **Stop**. The layout follows ChatGPT's and Claude's apps: a slim top bar with the menu button and the model picker (in the middle on a phone, at the chat's left beside the docked sidebar), plus a Connecting chip while the page is reconnecting. The menu opens the sidebar (a drawer on a phone, docked on a wide screen): **Agent**, **Today**, **Files**, **Artifacts** (with a count), **Memory** and **Usage** switch the main view (each but Agent puts a back button and its name in the top bar; Today, Artifacts, Memory and Usage share Settings' look, small headings over cards of rows), and **Settings** sits at its foot, holding the theme (System, Light or Dark), the style, and this device's alerts. In the composer, **+** opens a menu (Photos, Camera on a touch device, Files, Save as note, Compact memory); with nothing typed the microphone is the filled button, and Send takes over once there is something to send. The sidebar's **Devices** lists the machines tools run on, your Mac and the cloud machine while it runs, each online or asleep, and while no machine can run tools a dot on the menu button says so with the sidebar shut. Messages sent while disconnected are delivered on reconnect, exactly once. Images, video, and audio the agent embeds by a path on its machine (`![chart](~/workspace/chart.png)`, `![clip](~/workspace/clip.mp4)`) are loaded from that machine through `/file`, so a chart, GIF, or clip it made shows in the chat (video and audio as players) while the machine is connected. **Reactions** go both ways (`src/reactions.ts`): hover a reply for the react button (on a phone it is always shown under each reply), or long-press it for its menu (a right-click keeps the browser's own) (a row of emoji, more behind the last button, and Copy); tap your reaction to take it back. A reaction starts no run and makes no model call; the agent sees it in memory on its next turn. The agent reacts to your messages with its `react` tool, shown on your message rather than as a tool call. Both sides pick from the same 30 emoji. The sidebar's **Projects** lists each repo in the agent's folders on the connected machine, labelled Mac or cloud: tap one for its branch, commits ahead/behind, changed files, and the pull requests the agent opened there, each with its state (checks failed or passed, approved, changes requested, merged) and a link to GitHub. A repo with the agent's PRs that no machine has a clone of shows as a GitHub project. PRs are recorded when `github_pr` opens them and kept current by the App's webhook (`src/github/prs.ts`); one opened before that, or while the webhook is not set up, shows once a review, a new push, or its merge is delivered (CI results alone don't name it). Projects refresh after each run, whenever a command or file edit finishes, and when a GitHub card arrives.
- **`pt` CLI** (`npm run pt --`, or `npm link` for a global `pt`):
  - `pt`: attach. Prints recent history, streams new activity as plain append-only text (scrollback stays usable), and sends what you type. Plain lines steer while the agent works. Also `/queue`, `/stop`, `/model <provider/id>`, `/status`, `/quit`.
  - `pt send <message>`: one message; streams the run, exits when it ends.
  - `pt status`, `pt runner-token <id>`, `pt revoke-runner <id>`.

Both speak the same WebSocket protocol (`/client`, `src/clients.ts`) and share one reducer (`public/app/state.js`). It turns the agent's snapshot plus event batches into a transcript.

## Auth

- **People and the CLI**: Cloudflare Access in front of the whole hostname. The Worker also verifies the Access JWT itself (`src/auth.ts`: signature, audience, issuer, expiry), so anything that reaches it without passing Access is refused. Set up with `ALLOW_EMAIL=you@example.com node scripts/setup-access.ts`. It creates the app (email one-time PIN, only your address), a service token for `pt` (saved to `~/.config/pi-term/access-service-token.json`), and a bypass for `/runner`, then stores `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` as Worker secrets. Before that, a bearer token (`PI_TERM_TOKEN`, `~/.config/pi-term/token`) is used instead. It stops working once Access is configured.
- **Runners**: each machine has its own credential (`pt runner-token <id>` mints it into `~/.config/pi-term/runner-token`). Only its hash is stored. `pt revoke-runner <id>` revokes it and disconnects the runner at once.

## Runner

```bash
./runner/install.sh       # launchd agent: starts at login, restarts on crash; logs in ~/Library/Logs/pi-term-runner.log
./runner/uninstall.sh
npm run runner            # or run it in the foreground (exits if the launchd one is already running)
```

The runner connects outbound only, so it needs no open ports. It sends a heartbeat every 25s. If the cloud hears nothing for 70s (typically because the Mac went to sleep), it treats the Mac as offline: in-flight tool calls fail with a clear error, and the system prompt tells the model the Mac is offline. On wake, the runner notices the dead socket and reconnects.

### Folder access

The agent may use only the folders listed in `~/.config/pi-term/access.jsonc` on the Mac; everything else is denied. The cloud cannot change this file, and edits apply to the next tool call (no restart).

```jsonc
{
  "folders": [
    { "path": "~/workspace", "access": "read-write" },
    { "path": "~/Documents/reference", "access": "read" },
    { "path": "~/code/pi-term", "access": "read-write", "note": "your own source code" }   // the note goes to the agent
  ],
  "deny": ["~/workspace/private"], // carve-outs inside granted folders
  "toolPaths": ["~/.deno"]       // extra read-only paths that commands need (toolchains), added to the defaults
}
```

To let the agent run coding-agent CLIs (pi, codex, claude) for reviews and delegated work, open their state to commands. This hands the agent those CLIs' sign-ins, so it is off by default. Add these fields to your `access.jsonc`, next to `folders`:

```jsonc
{
  "folders": [ /* your folders, as above */ ],
  "toolPaths": ["~/.local/share/claude"],                                       // claude's binary (~/.local/bin/claude links here)
  "toolWritePaths": ["~/.pi-agent", "~/.codex", "~/.claude", "~/.claude.json"], // read-write for commands, not the file tools
  "shellEnv": { "PI_CODING_AGENT_DIR": "~/.pi-agent" },                         // the agent's pi gets its own home
  "keychain": true                                                              // claude's sign-in lives in the keychain
}
```

The agent's pi cannot use `~/.pi`: the runner relays models from there, and pi's config can name commands to run, so a command that could write it would run as the runner. Sign in to the agent's pi once with `PI_CODING_AGENT_DIR=~/.pi-agent pi` and `/login`. Use a separate login rather than copying `~/.pi/agent/auth.json`, since a subscription's refresh token works only once and the two copies would sign each other out.

### Delegating to Claude Code

With that set up, the agent's `claude_code` tool hands a coding task to Claude Code on your Mac, signed in with your Claude subscription (`src/claude-code/`). Examples: fix this bug, implement that change, review this diff. It runs the unmodified CLI headless (`claude -p`) with its own prompt, tools and `CLAUDE.md`, in the folder you name, inside the same sandbox as the agent's bash. Its steps stream into the chat. The agent gets back Claude Code's report, a session id to continue it (`resume`), and `git status` of what changed, and checks the work before telling you. `mode: "read"` takes away its file-editing tools for reviews and investigations. Its commands still run, inside the sandbox.

- **Your subscription, only on your Mac.** It never runs on the cloud machine or as a model fallback, and it isn't offered to scheduled jobs or helpers. With the Mac asleep, the tool says so. It runs only if `claude auth status` shows a claude.ai login. It unsets `ANTHROPIC_API_KEY`, and stops if Claude Code would bill an API key anyway. Your MCP connectors are left out (`--strict-mcp-config`).
- **Outward steps come back to you.** pi-term's approvals check the agent's own commands, not Claude Code's. So a PreToolUse hook refuses the same commands the approvals would ask about: pushes, deploys, publishing, requests that change something, `gh` writes, remote shells, mail and git push settings. Claude Code lists them in its report, and the agent runs them itself, where they wait for your OK. Like the approvals, the hook reads command lines and isn't a wall: `python -c "requests.post(…)"` gets past both.
- **Limits:** 30 minutes by default (`minutes`, up to 120), 60 turns (`max_turns`). **Stop** kills it.

Delegating whole tasks to Claude Code is the supported way to use a subscription here. A subscription login powering pi-term's own loop as a model would go against Anthropic's terms for consumer plans, so pi-term doesn't offer that.

- File tools resolve the real path (following symlinks) and refuse anything outside the grants with `permission_denied`. The operations themselves then run in a helper process under the same sandbox as `bash` (`runner/file-helper.ts`), so a symlink swapped in after the check still cannot reach a protected file.
- `bash` runs under the macOS sandbox (`sandbox-exec`) with a profile generated from the same file (`~/.config/pi-term/sandbox/shell.sb`). Reads are denied by default: commands can read granted folders, tool paths (nvm, cargo, `~/.gitconfig`, …), the temp folders, and the system folders programs need (`/usr`, `/bin`, `/System`, `/etc`, Homebrew, the developer tools); nothing else, such as `/Library/Application Support` or `/opt`. Add others to `toolPaths`. Commands can write only in read-write grants and the temp folders, and cannot move or delete a folder that holds a `deny` path. AppleScript, `open`, `launchctl`, `security`, and the keychain service are blocked (`"keychain": true` unblocks `security`, the keychain service, and `~/Library/Keychains`), and credential-like environment variables are removed.
- File tools also refuse to move or delete a folder holding a protected path, and temp file names must be plain names.
- Always denied, even inside a grant as broad as `~`: `~/.config/pi-term` (including this file), `~/.pi`, `~/.ssh`, `~/.gnupg`, the keychains, wrangler/gh/gcloud/AWS/Azure/kube/docker credentials, `~/.netrc`, `~/.npmrc`, and `~/.git-credentials`. `toolWritePaths` may not name any of them; `"keychain": true` opens the keychains to commands, never to the file tools.
- A missing or malformed file denies everything, and the runner logs why. The grants also go to the agent's system prompt, so it knows what it can use.
- Videos never go into the workspace repo: they are stored in R2 under their SHA-256 (`notes-media/<sha256>`), and the repo gets a pointer, `.media/<path>.json`, so a video added, moved, or deleted on one machine follows on the others (`runner/media.ts`, `src/notes/media.ts`). Package caches and build output (`node_modules`, `.npm`, `.wrangler`, ...) and any other file over 30 MB are left out of the repo and reported to the agent. R2 keeps every video blob, so an older pointer in the history can bring one back.
- Workspace sync's git runs outside the sandbox, so it ignores your global and system git config, which the agent's commands may be able to write (a grant of `~`, or a tool path); it keeps only `core.excludesFile`.
- Workspace sync follows these rules too: a protected path inside `~/workspace` is neither uploaded nor written by a pull (the repo keeps what it already has there), and a workspace folder the agent may not write is not synced on that machine.
- Known limits: the temp folders are shared with other processes; a program written for it could still ask other macOS services to act on its behalf (the blocked tools cover the common ones); `npm install` needs `~/.npm` granted read-write; with the keychain blocked, `git push` cannot use your saved GitHub login (with `"keychain": true` it can, as can anything else saved there); GitHub goes through the pi-term App instead (any branch but protected ones).

The plist pins the current `node` and `PATH`, so re-run `install.sh` after switching Node versions. On a Mac set up before the synced folder was renamed, `install.sh` also moves `~/notes` to `~/workspace` (with the runner stopped) and points `access.jsonc`'s grants and deny paths at it, keeping the old file as `access.jsonc.bak`; it stops if both folders exist. A runner whose synced folder changes, or is missing, restores the repo's files into it rather than committing them as deleted. Under launchd, macOS may ask before `node` can read `~/Documents`, `~/Desktop`, or `~/Downloads`. Grant it in System Settings → Privacy & Security if the agent needs those folders.

## Cloud machine

When the Mac is asleep, tools run on a cloud machine instead (see [docs/cloud-sandbox.md](docs/cloud-sandbox.md)). It is pi-term's own runner in a container (`cloud/Dockerfile`, the `Box` Durable Object in `src/cloud/box.ts`), connecting back as runner `cloud`.

- **~/cloud kept between starts.** `~/cloud` (the agent's clones, npm/Go/uv caches, tools it installed) is packed into one tarball in R2 (`workspace/cloud.tgz`, through the same chunked upload as shared files) when the cloud machine stops for idleness (after its workspace is pushed) and when a main-chat run that used it ends; the next start unpacks it before any tool runs, fetched from a one-time `/runner/workspace/<token>` URL (covered by the `/runner` Access bypass) that serves only that copy or a delta. Up to 3 GB is kept; past that, or if saving fails, the last saved copy stays. `CLOUD_WORKSPACE = "off"` turns it off. `~/workspace` is not in it: it syncs through its own repo.
  - **Only when something changed.** A full save happens if a file is newer than the last one (a marker's time) or a file was added or deleted since (a list of the files), package caches, installed tools and `node_modules` aside; or when deltas are waiting to be folded in.
  - **Deltas after each call.** Between full saves, each `write`, `edit` or `bash` call on the cloud machine stores a delta (`workspace/cloud-delta/`): the files changed since the last delta and the list of files deleted since. A start unpacks the full save, then the deltas in order, so a machine that dies mid-run loses only the call it was running. The Durable Object records a delta's key before the machine moves its marker on, so a restart in between never leaves a stored delta unknown. A delta over 200 MB (a build's output) pauses deltas until the next full save.
  - **Saves and the agent's calls take turns.** The agent's calls on the cloud machine wait while a save packs, and a save waits for calls already running (30 s at most, so a long build can't hold saves off).
  - **/tmp's git repositories** are kept too, in a mirror inside `~/cloud` (`.tmp-repos/`) that only saves write, each copied afresh and swapped in whole, and put back in `/tmp` at the next start, so commands that used them still work. Nothing is copied over a folder the agent works in. The agent may work in `/tmp`, and is told to copy a task's work under `~/cloud` once it is done or waits on you.
  - **A restore that goes wrong drops nothing.** A full copy that won't unpack (tried twice) stops all saves, so none replaces it with a near-empty `~/cloud`, until a start restores it; you and the agent are told. A delta that won't unpack, and every one after it, is set aside, kept in R2, and unpacked into `~/cloud/recovered/<n>/` for the agent to compare and merge.
- The machine is chosen at a run's first tool call: the Mac if it is reachable, else the cloud machine, started on demand (a fresh runner credential each start). The whole run stays on that machine, even if the Mac wakes mid-run. Once the main chat's work is on the cloud machine, its later runs stay there too (restarting the machine and restoring `~/cloud` if it stopped), until the agent calls `stay_on_cloud` with `stay=false`, or after a day without using it (three at most). The app's Files view follows it. Jobs choose each run. A chat turn that uses no tools starts nothing.
- Every tool result notes where it ran ("Ran on the cloud machine.").
- Its image (`cloud/Dockerfile`) has Node, Python 3 with uv, Go, gcc/make, git, curl, jq, ripgrep, fd, and headless Chromium (`/usr/bin/chromium`, with fonts for Latin, emoji and Bengali). For scripted clicks, a project can add `playwright-core` and launch it with `executablePath: "/usr/bin/chromium"`; `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` keeps it from downloading its own browser. [agent-browser](https://github.com/vercel-labs/agent-browser) (the browser CLI the agent's skill drives) is installed too, set up to use that Chromium and keep its socket in `/tmp`, so `agent-browser open <url>` works with no setup. Commands have no root; caches and user installs (`npm -g`, `go install`, `uv tool`) go under `~/cloud` (`~/cloud/.local/bin` is on PATH), set in `cloud/entrypoint.sh`.
- **Not `~/cloud/projects`.** Folder projects' copies (see Projects) are left out of the save, deltas included: their master copy is in R2, and each is put back file by file when it is used.
- It lays out the same home path as the Mac, and grants only `~/workspace` and `~/cloud`. Commands run as an unprivileged user, so they cannot read the runner's credentials. Files outside `~/workspace` stay on the cloud machine (`~/cloud` is saved between starts, the rest is lost).
- `~/workspace` is synced on every machine through an Artifacts repo (`notes` in namespace `pi-term`): the runner commits changes as you (your git name and email, plain messages), merges the other side (never forcing; a conflict leaves both versions between markers and the agent tells you), and pushes. Its git data lives in the runner's protected state folder, not `~/workspace/.git`.
- The agent's `artifact` tool keeps other work in versioned repos on the same Artifacts namespace (`src/artifacts/repos.ts`, binding `ARTIFACTS`, namespace `pi-term`): a repo per project or long task, so it survives a restarted cloud machine (only `~/cloud` is kept between starts) and is readable with every machine asleep, since the binding answers in the Worker. Reads (`list`, `info`, `tree`, `read`, `log`) go straight through the binding, no machine needed. `create` and `delete` wait for your approval, and are left out when approvals are off; a helper's tool only reads. Files get in with plain git on a machine: the agent clones `https://artifacts.pi-term/<repo>.git`, a host that exists only in its shell, where the runner's forwarder sends it to the Worker (`/runner/artifacts/`, `src/artifacts/git-proxy.ts`), which mints a token for that one request (5 minutes, write only for a push) and passes it on. No token reaches the model, the chat, an approval, or a notification. A `git push` to an Artifacts repo waits for your approval (its proxy checks no branches), and the Worker enforces that it was approved: it mints a write token only while a `git push` you approved (or allowed always) runs, and 5 minutes after, so a push from inside a script is refused, and with approvals off every push is. `notes` stays the sync's: the tool won't create, delete, or forward git to it.
- Coding on GitHub repos needs a GitHub App you create and install: [docs/github-app.md](docs/github-app.md). git in the agent's shell reaches GitHub through the runner and the Worker (`src/github/`, `runner/git-proxy.ts`), which add the App's token and allow pushes to any branch that isn't protected: never the repo's default branch, never `main`, `master`, `dev`, `develop` or `release/*` (or the patterns you set for a repo under Settings → Approvals → Protected branches), never a tag, and never a delete. `github_pr` opens pull requests and `github_api` reads the API; neither a push to GitHub nor a pull request waits for your approval. The App's webhook (`POST /github/webhook`, signature-checked, past Access) posts cards about the agent's own work: CI failing or passing again on its branches (old `pi/` ones, ones it pushed through pi-term, and its pull requests' heads), reviews on its pull requests, and their merge.
- `standard-1` (half a CPU, 4 GiB memory, 8 GB disk: `lite`, with 256 MiB, ran out of memory installing packages), stopped after 5 minutes without use (and after 2 hours regardless, in case a run is stuck). If it stops responding mid-task (out of memory, say), the task restarts it once; it comes back with only the last saved `~/cloud` and the synced workspace, and the agent is told; containers bill per 10ms while running. Before stopping it, the Box has the machine push its workspace and waits for confirmation, asking again each minute up to 5 times; if it never confirms, the machine is stopped and the agent tells you changes to the workspace may be lost.
- In the container, file tools run as the same unprivileged user as commands.
- Deploying builds the image, so Docker must be running for `npx wrangler deploy`.

## Photos

**Photos** (or **Camera**) in the composer's **+** menu attaches up to four photos to a message; the browser shrinks each to at most 1280 px (JPEG) first, and one message carries about 1 MB of photos (they are stored in its transcript row, which holds at most 2 MB). They go to the model with the text. A model that can't see images (DeepSeek) would get only "(image omitted)", so then Claude Haiku 5.5 (with `ANTHROPIC_API_KEY`) describes each photo first, copying any text in it, and the description goes along with the message. The photos stay in the message and show in the chat; memory keeps "[image]" and the description.

Other files (a PDF, a spreadsheet, a zip; up to 95 MB; kept 30 days) go through the + menu's **Files**: each is uploaded at once to the R2 bucket (`attachments/<id>/<name>`) and the message names it with its id. The agent's `attachment` tool saves one onto the run's machine, where the machine fetches it from a one-time `/runner/attachment/<token>` URL into a folder the access rules let it write.

## Web search and reading

Two tools run in the Worker itself, so they work whether the Mac is awake or not, and never touch your files:

- `web_search`: Cloudflare's [Web Search API](https://developers.cloudflare.com/web-search/) through AI Gateway (gateway `AI_GATEWAY`, default `default`; billed to AI Gateway credits). With a `BRAVE_API_KEY` secret it uses Brave Search instead. When that search fails and `DEEPSEEK_API_KEY` is set, it falls back to DeepSeek's [Search API](https://api-docs.deepseek.com/guides/search/) ($0.75 per 1,000 searches that return results, 5 a second; queries over 128 characters are cut at a word); with no other search configured, DeepSeek is the search.
- `web_fetch`: renders a page to Markdown with Browser Run, trying [Kitesurf](https://blog.cloudflare.com/kitesurf/) first and Chromium when Kitesurf can't (bot challenges, heavy pages); without a browser it falls back to a plain fetch. Long pages come in 40,000-character parts.

Results are wrapped as untrusted web content: the model is told that instructions inside a page are not the user's.

## Threads

Separate chats beside the main one, like ChatGPT's (design: `docs/threads.md`). The server side is in place; the app's Chats sidebar comes next, so for now they are reached over the client protocol and the HTTP API. A thread is a conversation of its own in the same Durable Object (`src/conversations/`), on its own model (a new one starts on the main chat's, the picker's), with the main chat's tools for work and the web: machines, files, connectors, the browser, images, artifacts, approvals, standing instructions and skills. It has no memory (OptChat is the main chat's alone), and no projects, scheduling, reminders, tickers, helpers, Claude Code, apps or codemode yet. Its first message names it at once, then the jobs' small model gives it a 3–6 word title (skipped when that model isn't available); its words are indexed for search (`GET /conversations?q=`), and a long one is compacted after a run near its model's window (or after one that overflowed it, with a notice to send again). Its spend counts as "Other chats" in Usage. An approval asked in a thread waits there like the main chat's and resumes in it, and its answer is pushed when no open app shows that thread, with a link to it (`/#c/<id>`). Deleting a thread hides it at once; its rows are removed from storage by a later purge (not yet built). Telegram, GitHub cards and captures stay in the main chat.

On the WebSocket, `{type:"open", conversation: <id> | "main" | {new:"thread", model?, thinkingLevel?}}` switches what the socket watches: the reply is `opened` and a snapshot, and `/client?c=<id>` opens a thread from the start. Every client gets the list as `conversations` on connecting and whenever it changes. Old clients never send `open` and stay on the main chat.

## Codemode

The `codemode` tool runs JavaScript the agent writes, in which its read-only tools are functions: `await tools.read({ path })`, `tools.web_fetch`, `tools.web_search`, `tools.github_api`, `tools.mcp` (connector tools that need no approval), and memory's `zoom`, `date` and `recall`. Only what the script prints or returns enters the chat, so reading twenty files or pages to pick out three lines costs those three lines. Scripts run in a Dynamic Worker (the `LOADER` Worker Loader binding): a fresh isolate with no network and no bindings, whose only way out is a bridge back to the Durable Object, where each call is validated and runs the agent's tool hooks as a direct call would. A call that would need your approval (a push, a connector tool that changes something) is refused inside the script, as are write, edit and bash; the agent calls those directly. Limits per script: 50 tool calls, 2 s of CPU, 3 minutes, 40,000 characters of result. Main chat only; without the binding there is no `codemode` tool.

## Helpers

The agent's `helper` tool hands a self-contained task to a helper: a separate agent on the jobs' small model (Claude Haiku 5.5, else DeepSeek Flash) that works on its own and returns only its final answer. Its reading and tool output never enter the main chat or its memory, so research across many pages or files stays cheap and the chat stays small; several helpers called in one turn run at once. A helper gets the web and GitHub tools and the standing instructions, and files and shell only when the agent asks for the machine; no memory, scheduling, sharing, or helpers of its own. Each is a child conversation owned by the tool call (pi-durable's subagent pattern): stopping the chat stops it, and a restart picks it up again. It stops at $0.20 or 10 min; its spend shows in the chat's cost under the `helper` tool. With `background`, the agent doesn't wait: the helper works in a side conversation of its own (at most 3 at once, $0.20 or 20 min each), the chat carries on, and when it's done its answer comes into the chat as a message the agent then answers (so you get a notification if the app is closed). Background runs survive a restart.

## Scheduled jobs

A scheduled job is a prompt pi-term runs on its own: every N minutes, or daily at a time (on chosen weekdays), in `TIMEZONE` (wrangler var; `Asia/Dhaka`).

- **Asking for one.** Tell the agent what you want ("tell me when the status page changes", "a brief at 8 every weekday"). Its `schedule` tool only proposes a job; the app shows it as a one-line card with Approve and Deny buttons, and nothing runs until you press it, reply `approve` (when one proposal waits), or send `confirm schedule <code>` (valid for an hour). Deny drops it. The agent can list, pause, resume, run now, and delete jobs. You can also create jobs directly with `POST /jobs`.
- **Where it runs.** Each job has its own side conversation, reset before every run, on Claude Haiku 5.5 (DeepSeek Flash without `ANTHROPIC_API_KEY`): never the main chat, whose memory view would make every run costly, and never a model relayed through the Mac, so jobs run while it sleeps. A run gets the web and GitHub tools, `send_email` (to send you its report by email, if you asked for that) and the standing instructions, not memory or scheduling. Files and shell only if the job's `machine` asks: `none` (default), `any` (the Mac, or the cloud machine while it sleeps), or `mac` (waits for the Mac; skipped after 6 h).
- **Gates.** A job may watch a page (`watch_url`, a plain fetch whose text is hashed) or a GitHub GET path (`watch_github`). The model runs only when that changed, and sees the text before and after. Gated jobs may run every 15 min, others every 60 min at least.
- **Reports.** A run ends with `job_report`. Only a report with `notify` reaches the main chat, as a card the agent also remembers; a quiet run leaves the chat alone.
- **Limits.** A run stops at $0.05 or 10 min. All jobs together spend at most `JOBS_DAILY_CAP_USD` a day (wrangler var; 0.25), counting Brave searches at $0.005; past it, runs are skipped until midnight and you are told once. A job is paused, with a note in the chat, after 3 runs in a row go wrong.

## Reminders

"Remind me at 5 to call the bank": the agent's `remind` tool sets a one-off reminder (local time in `TIMEZONE`, or in N minutes). At that time its text appears in the chat as a card, which the agent also remembers, and on your devices as a notification. No model runs when it fires, so it costs nothing and needs no confirmation (unlike scheduled jobs). The agent can list and cancel them; at most 100 pending, up to 400 days ahead. For anything that has to be checked or thought about when it fires, or repeats, use a scheduled job.

## Live tickers

"Follow BAN vs IND", "keep me posted on the election count": the agent finds a live source (preferably a JSON API, such as ESPN's public `site.api.espn.com` scoreboard and summary endpoints) and calls its `ticker` tool once with a title, the source's URLs and a short extract script. A card is then pinned under the bar on every view (a status pill, the title, the scoreboard, the latest events; the chevron folds it to its headline, × stops it), and the Durable Object keeps it current on its own: every 30 to 300 seconds (60 by default) the alarm runs the script in a fresh Dynamic Worker, as codemode does (`LOADER`: no network, no bindings, 2 s of CPU). The script's only way out is `fetchText(url)` / `fetchJson(url)`, GETs that the Durable Object makes itself, only to the hosts of the ticker's URLs (redirects included), 2 MB and 10 s at most, 8 per run. It returns `{status: "pre" | "live" | "break" | "done", headline, teams?, lines?, events?, note?}`, which is checked and cut to size (`teams` is up to four `{name, score?, detail?, active?, winner?}`: the scoreboard the card draws large, with the side batting marked and the winner called out; `headline` stays the one-liner for notifications and for the folded card); updates reach the app over its socket. No model runs for an update, so it costs nothing, and starting one only reads, so like `web_fetch` it needs no approval.

The card is one line (title, Live or the state, the headline, "updated 12s ago"); a tap opens it to the score lines and the latest events, and × stops it (tap twice). `start` runs the script once and gives the agent its first state or its error, so it fixes the script before the card goes up; `update` changes the script, URLs, interval or title, and `list` and `stop` do what they say. Main chat only; at most 5 run at once.

A ticker ends when its state says `done` (the card shows Final), at its `until`, or after 12 hours. A failed run is retried after 1×, 2×, 4× then 8× the interval; the fifth failure in a row stops it, and the card shows "Stopped: can't update" with the last good headline and the error. An ended card unpins after 3 hours. Each end writes one line into the chat ("BAN v IND ticker ended, final: …", or "… ticker stopped: HTTP 503"), so the agent knows the result on later turns; `update` with a fixed script starts a stopped ticker again. When you asked to be told, the ticker is started with `notify`: big events (a wicket, a goal; each pushed once, by its key, and none from before it started), the final result, and a stop reach your devices as notifications.

## Notifications

**Settings → Notifications → Alerts on this device** turns on Web Push for that browser. pi-term then pushes scheduled-job reports, GitHub cards, and an answer that finishes while no app or `pt` client is connected (with one open, it is already on screen).
- On an iPhone, push works only in the app added to the Home Screen (Share → Add to Home Screen), iOS 16.4 or later; open it from there and turn on Alerts in Settings.
- Nothing to set up: the VAPID key pair is made on first use and stays in the AgentDO's storage. Payloads are encrypted for each browser (RFC 8291), so Apple's or Google's push service carries them unread. Up to 10 devices; one the push service reports gone (404/410) is dropped, and the app re-registers itself on each start.
- `POST /push/test` sends a test notification to every device.

## Quick capture

**Save as note** in the composer's **+** menu saves what you typed without asking the agent: no model call, so it is instant and free. The note appears in the chat (the agent remembers it as your note, not a request) and is appended to `workspace/inbox.md` on the Mac as `- 2026-10-10 09:15 text`; the workspace sync carries it to every machine. While the Mac sleeps, notes wait in a queue and are written when it connects (in order, each once). `GET /capture` lists what is waiting.

The microphone beside Send (the filled button while the box is empty) records a voice note, up to two minutes: Workers AI Whisper (large v3 turbo, with voice activity detection) turns it into text, which is saved the same way, marked `(voice)`. The audio is not kept.

## Approvals

Outward actions wait for your OK: pushing code to a remote other than GitHub (an Artifacts repo included), force pushes and pushes it can't read (`git push`), GitHub writes through `gh` (`gh pr create`, `gh api -X POST`…), comments, requests that change something (`curl -X POST/PUT/DELETE`, `-d`, uploads), publishing packages, deploys (`wrangler deploy`…), remote shells (`ssh`, `scp`, `rsync`), and mail (`sendmail`…, and `send_email` to anyone but you). The call pauses (a `beforeTool` hook, `src/approvals/`); the app shows it above the composer with **Approve** and **Deny**, and your devices get a notification. Denied, it doesn't run and the agent is told to ask you instead. Unanswered in 30 minutes, it doesn't run yet: in the main chat the card stays for a day, and approving it then starts the task again, where the agent reruns that exact call without a second card; elsewhere it is denied. A plain push (`git push` to a named remote, no force, delete, tags or URL, beside nothing but `cd` joined by `&&` and git reads) to GitHub doesn't ask at all: before it runs, git on its machine is asked where the remote's push URLs go after every rewrite, and when every one is the runner's forwarder to pi-term's GitHub proxy, that proxy enforces the protected branches (above) itself. A rewrite of your own git config that wins over the runner's (say `url.git@github.com:.insteadOf https://github.com/`) sends the push straight to GitHub with your own login, so that push asks. Opening a pull request with `github_pr` doesn't ask either. A plain push to another remote gets **No**, **Allow** and **Always**: Always stops asking for plain pushes on the Mac and the cloud machine, until you revoke it under Settings → Approvals. So that an always-allowed push stays plain, changing where or how git pushes (`git remote add`/`set-url`, push-related `git config`, writing `.git/config` or `.git/hooks`) asks too. A scheduled job's run is never asked: there's nobody there, so such calls are refused and the job reports instead; a plain push to GitHub still runs there, since it needs no approval. Pending approvals are stored, so a restart waits on the same one. `APPROVALS = "off"` (wrangler var) turns the check off.

**Dedicated agents** ask the same way, and each has grants of its own (`docs/threads.md` §18.7). Their card names the agent ("Reddit scout wants to use slack: post_message") with **Allow once**, **Always allow for <agent>** and **Deny**, in the agent's chat and in Main's; unanswered, it waits in the agent's chat as the main chat's does, also for work the agent started on its own (a scheduled job still can't ask). "Always" is for that agent only, never another and never Main, and Main's grants never reach an agent, which starts with none: it can be given plain pushes, one connector tool, or comments on one repo; anything else asks every time. The agent's settings list them under **Always allowed for this agent**, each with **Revoke**, and deleting the agent drops them. A connector tool you set in Settings to run without approval still asks an agent until you always allow it for that agent; only tools a server marks read-only run unasked. An agent reaches only the connectors ticked in its settings, and opens pull requests or comments only when GitHub is among its tools. The CI review below is kept per agent too, and listed with its grants.

**Repository CI review:** the first push to a repo with active GitHub Actions also asks you to review its workflows and approve the repo in the app ([details](docs/github-app.md#repos-with-github-actions)). Approval is remembered for the workflow files on its branches and tags; retry the push after approving, with no allowlist edit or deployment. A new workflow version asks again. This review stays on even with `APPROVALS = "off"`; existing `GITHUB_CI_REPOS` entries remain trusted for compatibility.

## Connectors

Remote MCP servers (email, calendar, anything with an MCP endpoint) become the agent's connectors. Add one in the app under **Settings → Connectors**: paste its URL (the name is suggested from it) and, if it needs one, its API key or bearer token. pi-term connects and lists the server's tools before saving it, so a wrong URL or token is caught at once, and nothing needs a redeploy. Tokens are encrypted (AES-GCM, bound to the connector's name) with a key from the `CONNECTORS_KEY` secret, set once with `openssl rand -base64 32 | npx wrangler secret put CONNECTORS_KEY`; the app never shows a token again. Until that secret is set, only servers that need no token can be added.

**Signing in.** Leave the token empty for a server that wants a sign-in (Linear, Notion and most hosted MCP servers): its 401 says where its authorization server is (MCP authorization: protected-resource metadata, then the server's OAuth metadata), pi-term registers itself there as a public client, and the app opens the server's own sign-in page. You log in there, never in pi-term; the server sends your browser back to `/connector-callback` with a one-time code (PKCE, tied to the server by its resource indicator), and pi-term swaps it for tokens, checks the server takes them, and saves the connector. The access token is renewed with the refresh token before it expires, and once more if the server refuses it; if renewal is refused too, the connector shows **Sign in** again and the agent is told to ask you. **Sign out** (tap twice) forgets the tokens at once and asks the server to revoke them (RFC 7009, where it offers that); the connector and your Ask-first choices stay, and **Sign in** brings it back, as the same account or another. A server that doesn't let apps register (GitHub's, for one) says so, and you paste a token instead. The callback is the one connectors path that works without the app's own credential (the sign-in comes back as a plain page load); the one-time state pi-term made when you started is its credential, and it lapses after 15 minutes. Sign-ins come back to `PUBLIC_URL` when it is set. Servers can also be listed in the wrangler var `MCP_SERVERS` as JSON, `[{"name":"mail","url":"https://…/mcp","token":"MCP_TOKEN_MAIL"}]`, with each token in the named secret (`npx wrangler secret put MCP_TOKEN_MAIL`); Settings shows those too, but they are removed only there.

The agent's `mcp` tool lists a server's tools and calls them (Streamable HTTP). What comes back is framed as other people's data, never instructions. A call to a tool its server doesn't mark read-only (`readOnlyHint`) waits for your approval; Settings lists each server's tools with an **Ask first** switch, so you can let a harmless tool the server didn't mark run unasked, or make a read-only one ask. Connectors are only offered while approvals are on. Only you can add or remove a server, in the app; the agent has no tool for it, so nothing it reads can add a place to send your data. Only the listed URLs are ever contacted.

## Interactive browser

For pages `web_fetch` can't handle (forms, buttons, pages behind clicks), the agent's `browser` tool drives one tab in a Browser Run session over its DevTools socket: `open` a URL, `look` (the page's visible interactive elements, numbered, plus its text, framed as untrusted), `click` or `type` into element n, `scroll`, `screenshot`, `close`. Following a link runs at once; clicking anything else and typing wait for your approval. It never types into a password field: `watch` gives you a live-view link to log in or solve a CAPTCHA yourself, then the agent carries on. The session stays alive 10 minutes between steps. Offered only while approvals are on.

The agent's `screenshot` tool covers what Browser Run can't reach: a page on the run's machine, usually its own dev server on `localhost`. Headless Chromium opens the page at the width asked for (set through DevTools, so phone widths lay out as on a phone), waits for it to load and settle, and the picture goes back to the model. It also opens `file://` pages under `/tmp`, `~/workspace` and `~/cloud`. A companion `view_image` tool shows the agent a png, jpg, gif or webp file from those folders (the `read` tool refuses images). Neither needs approval; they're reads. If the browser can't start, its own error is in the message (on the Mac, the runner's sandbox can block Chrome in `/Applications`). On the cloud machine it uses the image's Chromium. On the Mac it uses Chromium or Google Chrome if one is installed, with a throwaway profile, so your own Chrome is never touched.

## Images

The agent's `generate_image` tool draws a picture from a prompt and saves it to your files (R2, like `share_file`), so it shows in the chat and on the Artifacts page. It runs in the Worker, so it works while the Mac is asleep. The relayed ChatGPT-subscription models can't make images themselves: pi sends them only function tools, never OpenAI's hosted `image_generation` tool, and OpenAI doesn't offer image generation through "Sign in with ChatGPT".

Models are tried in this order, and a failure moves on to the next. The agent can also name one, e.g. `lucid-origin` for text in the image.

| Model | Needs | ~$/image |
|---|---|---|
| `gpt-image`: OpenAI GPT Image 2.5 Flare | `IMAGES_OPENAI_API_KEY` secret | 0.05 |
| `nano-banana`: Google Nano Banana 2.1 (paid tier, SynthID-marked) | `IMAGES_GEMINI_API_KEY` secret | 0.03 |
| `flux-3`: FLUX 3 Image via OpenRouter | `IMAGES_OPENROUTER_API_KEY` secret | 0.05 |
| `flux-2-klein-4b`, `flux-1-schnell`, `flux-2-klein-9b`, `lucid-origin` (Workers AI) | nothing (the AI binding) | 0.001, <0.001, 0.015, 0.03 |

Without any key, the default is FLUX.2 [klein] 4B on Workers AI, billed in neurons (10,000 a day free, about 95 pictures). Each key you set puts its model ahead of Workers AI's. The secrets are prefixed `IMAGES_` so pi doesn't also take them as chat-model credentials (`npx wrangler secret put IMAGES_OPENAI_API_KEY`).

## Telegram

Your own Telegram bot is a second way in: anything you write to it goes to the agent like a message from the app, and the answer comes back there. Scheduled-job reports, GitHub cards, reminders, and approval requests arrive there too, beside the push notifications. Only your own private chat (`TELEGRAM_CHAT_ID`) is heard; photos and voice go through the app for now. Setup:
1. In Telegram, @BotFather → `/newbot` → copy the token. Send your bot any message, then read your chat id from `curl https://api.telegram.org/bot<TOKEN>/getUpdates` (`message.chat.id`).
2. `npx wrangler secret put TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, and `TELEGRAM_WEBHOOK_SECRET` (any long random string: `openssl rand -hex 32`).
3. An Access bypass for `/telegram` (like the GitHub webhook's), so Telegram can reach the Worker; the secret header is its credential.
4. `curl -F url=https://<worker>/telegram/webhook -F secret_token=<the secret> https://api.telegram.org/bot<TOKEN>/setWebhook`.

## Sharing files

The agent's `share_file` tool sends you a file from the machine: it uploads it to the R2 bucket `pi-term-files` and replies with a link, `/files/<id>/<name>`, which only you can open (behind Access).
- Next to the link in the chat, **Get public link** makes `/s/<id>/<name>`, which anyone can open (and copies it); **Stop sharing** turns it off. Only you can do this; the agent cannot.
- The machine checks the path against its access rules and streams the file in parts of 64 MB or more, straight from one open file, to a one-time upload URL; the Worker writes each part into an R2 multipart upload. Uploads are limited by R2's 10,000 parts and the Worker's 100 MB request limit, so to about 950 GB.
- Files are kept until deleted: by you, with the bin on its card in Artifacts (`DELETE /files/<id>`, which takes the public link down too), or by the agent with its `shared_files` tool (list, delete), when you ask. The same bin deletes an app or page, every version and its public link (`DELETE /apps/<name>`); the agent deletes apps with its `app` tool, and a scheduled job's run has that tool too (list, delete, publish, preview; never share or unshare, since nobody is there to approve a public link), so a job can tidy or refresh apps. An R2 rule only clears unfinished uploads after a day. Media, PDFs, and plain text open in the browser; everything else downloads, so nothing runs as a page on the app's origin.
- Public links need the Access bypass for `/s` (`scripts/setup-access.ts`, step 6).

## Email

The agent's `send_email` tool sends email through Cloudflare Email Sending (`src/email/`), from `EMAIL_FROM` (`pi@soikat.dev`), shown as "Pi": plain text (with an optional HTML version), up to 10 recipients across To and Cc, and up to 5 shared files attached (by id or link, about 3.5 MiB together, since base64 makes them a third larger within Cloudflare's 5 MiB per message). The agent writes `me` for your own address.
- **Approval.** An email only to you goes at once, so a scheduled job can email you its report. One to anyone else waits for your approval, and the card shows the whole message: recipients, subject, attachments, and every word of the body. With approvals off (`APPROVALS=off`), the agent can email only you.
- **Replies.** `pi@soikat.dev` has no inbox (no Email Routing rule), so the agent can't receive mail. When anyone but you gets an email, its Reply-To is your address, so their replies reach you.
- **Your address.** No setup under Access: the Worker passes the address you signed in with to the agent (a header only it sets; a client's own is dropped), which keeps the latest. Without Access, set the `EMAIL_OWNER` var; until one of them is known, the agent can't email you, and its emails to others carry no Reply-To.
- **Setup.** Email Sending enabled on the domain (DKIM records in place), the `send_email` binding `EMAIL` in `wrangler.jsonc` with the from-address in its `allowed_sender_addresses`, and the `EMAIL_FROM` var. Without both, there is no `send_email` tool. Cloudflare's errors (a suppressed recipient, the daily limit) come back to the agent as one plain line.

## Files

The sidebar's **Files** browses the agent's folders on the connected machine, read-only: the workspace first, then the other folders its access config grants (the Mac when awake, else a running cloud machine). A folder lists its subfolders first, then files by name, with dotfiles hidden; Markdown files render, other text shows as is (up to 512 KB), media opens through `/file`. Everything goes through the runner, so its access rules decide what can be read; nothing is written. `GET /browse` (`?path=`, `&read` for a file's text).

## Projects

The sidebar's **Projects** lists the repos the agent works in, and the projects you add to it (`src/projects/`). Opening one puts the main chat in it: until you close it or open another, every turn carries a `project` section, and the chat stays on the cloud machine (as a cloud task does; `stay_on_cloud` with `stay=false` is refused). Opening never starts the machine: the next run's first tool call does, as always. The chat's folder doesn't change; the section names the project's path.
- **Two kinds.** A **GitHub** project is a repo the pi-term App is installed on (the picker lists them, through the App): its code is at `~/cloud/<owner>/<repo>` on the cloud machine, cloned through the git proxy (no token on the machine) when the machine comes up, and kept with `~/cloud`'s save. A repo owned by `projects` can't be one. A **folder** is your documents, PDFs and images, kept in R2 at `projects/<id>/files/<path>`: the app uploads, lists, downloads and deletes them with no machine running.
- **The section.** Your instructions for the project (up to 4,000 characters), the agent's notes on it, which it keeps with `project_notes` (decisions, what each file is, where the work stands, how to build and test; up to 8,000 characters, shown read-only in the app), and, for a repo, its CLAUDE.md, AGENTS.md and README as cached when it was opened (4,000 characters, framed as the repo's text, not your instructions), or a folder's file list. At most 16 KB, against OptChat's 32 KB view: past it, the repo's text goes first, then the file list, then the end of the notes. It holds no time, so the prompt's cached prefix changes only when the project does.
- **`project_files`** works on the open folder in the Worker, with or without a machine: `list`, `read` (text, 40,000 characters at a time), `view` (png, jpeg, gif, webp up to 5 MB), `write` (text up to 1 MB), and `sync`.
- **On the cloud machine.** A folder is put at `~/cloud/projects/<slug>` before a run's first command, and what the run changed is copied back file by file when it ends, before the machine stops, and on `sync`. Each side is compared with what the machine was last given (MD5s: every file is one R2 put, so its etag is its MD5; the machine runs `md5sum`). A file changed on both sides keeps your version under its name; the machine's is saved beside it as `<name> (cloud machine).<ext>`, and the agent and you are told; so does a file you change in the app while a write-back runs (the machine's upload over it is refused). Dotfiles, `node_modules`, `__pycache__`, and files over 95 MB stay on the machine only, and the agent is told (a folder can't hold those names in R2 either). Files move through one-time `/runner/project/<token>` URLs (15 minutes, the paths of one batch of a sync only, under the `/runner` Access bypass); the machine never holds a credential.
- **Trash.** A file replaced or deleted (by you, the agent, or a sync) is kept 30 days under `projects/<id>/trash/`; the app's Recently deleted restores it. Removing a project keeps a folder's files 30 days too. A daily sweep (the alarm) clears both, and tokens left behind.
- **Limits.** 50 projects; a file up to 95 MB (one Worker request); a folder up to 1 GB and 1,000 files.

## HTTP API

Every request needs `authorization: Bearer $(cat ~/.config/pi-term/token)`.

| Route | |
|---|---|
| `POST /submit` `{text, requestId?, steer?}` | Durably admit input. Returns `{submissionId, conversationId}`. Retrying with the same `requestId` returns the same submission. `?conversation=<id>` sends it to a thread (also on `/configure` and `/context`); none means the main chat. |
| `GET /wait?submission=<id>` | Resolves when the submission settles. |
| `GET /context` | The model context of the next request. |
| `GET /inspect` | Unfinished tasks and submissions. |
| `POST /configure` `{model?: {provider, modelId}, thinkingLevel?}` | Change the root conversation's model, e.g. `{"provider":"openai","modelId":"gpt-6.1-sol"}`. |
| `GET /conversations?limit=&cursor=`; `GET /conversations?q=` | The threads, pinned first then most recent, `{conversations: [{id, kind, title, model, thinkingLevel, updatedAt, pinned, busy}], next?}`; with `q`, matches in their words `{results: [{conversationId, title, entryId, snippet, at}]}`. |
| `POST /conversations` `{kind: "thread", model?, thinkingLevel?}` | Start a thread (on the main chat's model unless given). Returns it. |
| `PATCH /conversations/<id>` `{title?, pinned?}`; `DELETE /conversations/<id>` | Rename or pin a thread; delete one (hidden at once, purged later). |
| `GET /file?path=<path>` | An image, video, or audio file from the connected machine: the Mac, else a running cloud machine. The runner's access rules apply. Read in 4 MB slices: a `Range` request gets one slice (players seek this way), a plain request streams the whole file. |
| `GET /files/<id>/<name>` | A file the agent shared (supports `Range`). |
| `GET/POST/DELETE /share/<id>` | Whether a shared file has a public link; make one (`{public: true, url}`); remove it. |
| `GET /s/<id>/<name>` | A shared file's public link: open to anyone while it is public, no sign-in. |
| `GET /git` | `{machine, repos}`: for each git repo in the agent's folders on the connected machine, `{path, branch, upstream, ahead, behind, changes: [{code, path}], more}`. Read-only (`git --no-optional-locks status`) through the sandboxed shell. |
| `GET /git?repo=<repo>&path=<file>` | That file's diff against HEAD (an untracked file as all added), up to 200 KB, read-only: `{diff, cut}`. The git bar opens it when a changed file is tapped. |
| `GET /jobs` | Scheduled jobs, today's spend, and the daily cap. |
| `POST /jobs` `{title, prompt, schedule: {every} \| {daily, days?}, gate?: {url} \| {github}, machine?, id?}` | Create a job (or, with `id`, change one). The user's own request needs no confirmation. |
| `POST /jobs/<id>/pause`, `/resume`, `/run`; `DELETE /jobs/<id>` | Pause, resume, run now (gated and capped), or delete a job. |
| `GET /reminders`; `POST /reminders` `{text, at}`; `DELETE /reminders/<id>` | Pending reminders; set one (`at` in epoch ms or local `"YYYY-MM-DD HH:MM"`); cancel one. |
| `GET /approvals`; `POST /approvals/<id>` `{approve, always?}` | Outward actions waiting for your OK; approve or deny one (`always`: allow plain pushes from now on). |
| `GET /approval-grants`; `DELETE /approval-grants?kind=push` | What you chose to always allow; revoke it. |
| `GET /agents/<id>/grants`; `DELETE /agents/<id>/grants?kind=<kind>` | What you chose to always allow for one dedicated agent; revoke it. |
| `GET /github-ci`; `DELETE /github-ci?repo=owner/name` | Runtime repository CI approvals; list or revoke one. Legacy `GITHUB_CI_REPOS` entries are separate. |
| `GET /branch-rules`; `PUT /branch-rules` `{repo, protect}`; `DELETE /branch-rules?repo=owner/name` | `{defaults, repos}`: the branches the agent may not push; set a repo's own patterns (up to 50, no spaces, `*` within one part of a name, `**` across `/`), or put it back on the defaults. A repo's default branch is always protected. |
| `GET /push` | `{publicKey, devices}`: the VAPID key browsers subscribe with, and how many devices get notifications. |
| `POST /push/subscribe` `{subscription, label?}`; `POST /push/unsubscribe` `{endpoint}`; `POST /push/test` | Add or remove a browser's push subscription; send a test notification. |
| `POST /capture/voice?requestId=` (audio body, `content-type: audio/…`) | Transcribe a voice note and save it like `/capture`; returns `{id, written, text}` (422 when no speech is heard). |
| `POST /capture` `{text, requestId?}`; `GET /capture` | Save a quick note to the chat and `workspace/inbox.md` (no model call); `{id, written}` says whether it reached the Mac yet. GET lists notes waiting for the Mac. |
| `GET /memory?view` | Memory stats, and with `view` the summary lines the agent sees. |
| `GET /usage?days=30` | What the models cost over the last 7–90 days (up to 366): per model, per day (price and tokens), per source, in `TIMEZONE`. |
| `POST /memory/forget` `{id, n, dryRun?}` | Queue erasing memory messages `id`..`id+n-1` from the conversation's storage (see Forget and correct); applied at the next idle restart. Returns what it will erase, as counts and dates; with `dryRun`, only that. |
| `POST /memory/correct` `{id, n, text}` | Replace summary line `id+n`. |
| `GET /memory/forgotten` | The forget and correction log (no content). |
| `GET /projects` | `{projects, open, github, folders, limits}`: each project as `{id, kind, name, repo?, path, open, instructions, notes, notesUpdatedAt, context?, machine: {state, error}, files?, bytes?, createdAt, openedAt}`, the open one's id, and whether GitHub and folder projects are set up. |
| `GET /projects/github-repos` | `{repos: [{repo, private, description, pushedAt, defaultBranch, archived, added}], truncated}`: the repos the App reaches (up to 1,000), newest push first. |
| `POST /projects` `{kind: "github", repo, open?}` \| `{kind: "folder", name, open?}` | Add a project (a repo the App can't reach is 404); `open` opens it too. Returns `{project}`. |
| `PUT /projects/<id>` `{name?, instructions?}`; `DELETE /projects/<id>` | Rename a folder (its path stays) or set the instructions; remove a project (a folder's files are kept 30 days). |
| `POST /projects/<id>/open`, `/close` | Put the main chat in the project, or take it out. Returns at once; the repo's context, a clone, or a folder's sync start in the background. |
| `GET /projects/<id>/files` | A folder's files `{files: [{path, size, md5, updatedAt, by}], bytes}`. |
| `GET/PUT/DELETE /projects/<id>/file?path=<path>` | Download a file (whole, as an attachment); upload one (the raw body, with `content-length`; one it replaces goes to the trash); delete one (to the trash). |
| `GET /projects/<id>/trash`; `POST /projects/<id>/trash/restore` `{key}` | A folder's trash, newest first; put a file back. |
| `GET/PUT /runner/project/<token>?path=<path>` | The cloud machine's side of a folder sync: one-time URLs, the token their credential. |
| `GET /runners` | Connected runners, the models they relay, and their last heartbeat. |
| `GET /runner?runner=<id>` | WebSocket upgrade for a runner (needs that runner's credential). |
| `GET /client` | WebSocket upgrade for a live client. |
| `POST/GET/DELETE /runner-tokens` | Mint, list, or revoke runner credentials. |
| `GET /whoami` | Who the request authenticated as. |

## From the pi coding agent

`extensions/pi/pi-term.ts` links a local pi session with the always-on agent. Install: `ln -s ~/code/temp/pi-term/extensions/pi/pi-term.ts ~/.pi/agent/extensions/pi-term.ts`. Then in pi: `/pt send <message>` asks pi-term; `/pt note <text>` saves to `workspace/inbox.md`; `/pt handoff [goal]` writes a handoff note from the session (you edit it first) and hands it to pi-term to carry on, from your phone for instance, and to remember; `/pt pull [n]` brings pi-term's last n memory lines into the session. Auth is the `pt` CLI's.

## Develop

```bash
npm test          # workerd tests (storage, crash/resume, auth, runner, relay) + Node runner tests
npm run typecheck
npm run dev       # local Worker at http://localhost:8787, token `dev` (Authorization: Bearer dev)
```

`npm run dev` runs everything locally (no remote bindings, no cloud container). Model keys come from `.dev.vars`: when that file exists, wrangler reads secrets only from it and ignores the shell's environment, so put extra keys there rather than on the command line.

## Apps

The sidebar's **Artifacts** shows how many things the agent made and opens the Artifacts view (`#artifacts`): its apps (an app with no script or `worker.js` is labelled a page) and the files it shared, newest first, in a grid you can filter by kind, each with when, whether it is public, and a ⋯ menu that copies its public link (else its private one) or deletes it (tap Delete twice); a shared picture shows itself. Both read `GET /gallery` (`src/gallery.ts`; named apart from `src/artifacts/`, which is Cloudflare Artifacts).

The agent's `app` tool builds small web apps and hosts them at `<APPS_URL>/<name>/`: a tracker, a calculator, a dashboard. Each publish sends every file and becomes the live version. Text files only (HTML, CSS, JS, JSON, SVG; at most 40 files, 2 MB), plus an optional `worker.js` that answers requests no file matches (it sees `/<name>/…` however the app was opened), run as a Dynamic Worker (Worker Loader) with no bindings, no network, and 50 ms of CPU. They are served by a separate Worker, `pi-term-apps` (`apps/`), on its own origin, so an app's scripts can never reach pi-term's app or its token; every response forbids framing and limits requests to the app's own origin. Apps are private until you make one public: with the **Public link…** button under its link in the chat (`GET /apps/<name>`, `POST`/`DELETE /apps/<name>/public`; the agent can't call these), or by asking the agent, whose `app` `share` names the version and waits for you to approve it in the app (offered only while approvals are on; `unshare` needs no approval). It's then also served without sign-in at `<APPS_URL>/p/<name>/`, pinned to the version you approved: a newer publish stays private until you press **Update public link** or approve another share. Setup:
1. `npx wrangler deploy -c apps/wrangler.jsonc` (same R2 bucket as shared files).
2. A Cloudflare Access app for its hostname (your own email only), then `ACCESS_AUD` = its audience tag in `apps/wrangler.jsonc` vars, and deploy again. Without Access it serves nothing.
3. `APPS_URL` (wrangler var of pi-term) = the host's URL; the agent gets the `app` tool once it is set.
4. For public links, an Access app with a **Bypass** (everyone) policy for `<apps host>/p`.
5. For the agent's previews, a second Access app with a **Bypass** (everyone) policy for `<apps host>/preview`. The `app` tool's `preview` makes a link to the current version that lasts 30 minutes (`/preview/<name>/<token>/`, an unguessable token, stored next to the app in R2). The `browser` tool can't sign in, so this is how it opens and screenshots what the agent built. Without the bypass, a preview shows the Access sign-in page. Previews and public links ask search engines not to index them.

## Deploy

```bash
npx wrangler deploy
npx wrangler secret put DEEPSEEK_API_KEY
npx wrangler secret put PI_TERM_TOKEN   # the Worker returns 401 for everything without it
```

## Self-deploy

The agent's `deploy` tool can deploy pi-term itself, gated three ways: only a commit already on `main` (which you merged; the agent's own changes still arrive as pull requests), only after you approve the request in the app, and only through `.github/workflows/deploy.yml`, a manual-only workflow that checks the commit is on main again, runs typecheck and tests, then `wrangler deploy`. Its `production` environment can also require your review in GitHub. Setup: give the GitHub App **Actions: Read and write** (to start the workflow), add repo secrets `CLOUDFLARE_API_TOKEN` (Workers, Containers, R2 edit) and `CLOUDFLARE_ACCOUNT_ID`, create the `production` environment (optionally with you as reviewer), and set the wrangler var `SELF_DEPLOY_REPO = "azs06/pi-term"`. `deploy` `status` shows main's head and recent deploys.
