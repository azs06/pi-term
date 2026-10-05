# Pi mobile (Mario Zechner / @badlogicgames) — agent brief

Status date: 2026-10-05 (posts through day 3 of the build).
Author: Mario Zechner (@badlogicgames), Earendil.
Working name in UI: **Pi**. Internal paths: `~/pi-mobile`, Android package `works.earendil.pi.mobile`.
Public name he uses: "the pi mobile thing", "a little pi durable thing", "pi durable demo".

This is **not** Pi Pocket (community project by Tanner), and **not** third-party Android clients that remote-control a laptop Pi over Tailscale. Those are separate.

## What it is

A personal, on-device coding-agent client built to battle-test **Pi Durable**. He is replacing Claude for Android / ChatGPT for Android with it.

Explicit constraints he stated:

- Not an official Earendil product.
- Not a product. A "slop design study" for where the Pi coding agent may go next.
- **Decided not to publish** (2026-10-05). Repo was going to be shared, then he walked that back.
- Built on the phone, by Pi, on top of Pi Durable. ~24h to a usable demo, native shell by day 2, workspace panel by day 3.
- Size on day 3: **~12k LOC total, ~6k of that frontend**. He calls that minimal.
- Runs **on the phone**. No cloud VM. LLM calls are the only off-device work ("except the llm obv"). Confirmed when asked.
- Local-first. ngrok was used to expose the phone for multiplayer / a second client (`pim.ngrok.pro`).

## Stack and runtime

- Harness: **Pi Durable** (Earendil). Task-based workflow engine. Every model call, tool call, queued message, and subagent is a durable task. Process death → reopen same storage → resume from last checkpoint. That is why hot reload works: kill and respawn session workers; Durable restores in-flight work.
- Frontend: web UI (TSX). Syntax highlighting via `lowlight`. Phone shell is a **native Android app** as of 2026-10-04 night ("no more termux needed"). Before that it ran in Termux and was opened at `127.0.0.1:8787` / ngrok.
- OAuth is localhost-based. A 404 in the native-app demo was the dev server already bound, not a product bug.
- Hot reload: web uses HMR; server/session workers are kill-and-respawn. Durable covers the rest. He live-edits the app from inside the app.
- Tools observed executing on device: Read, Write, Bash, `python3`, `node`, `rg`, `git`, `npm run check`, `node --test`.
- Uploads (design he accepted while building): `~/.pi/mobile/uploads/<session-id>/`, not inside the project. Attach tells the agent the absolute path. Images should go into the message when the model accepts images. As of the Oct 3 build note, Durable's read tool could not read image files yet.
- Model config the agent rewrote in the demo: `.pi/mobile/models.json` (`modelOverrides` / `contextWindow`). Change applies on the next request, not the in-flight one.
- Execution environment is a first-class object (`ExecutionEnv`). File reads go through the worker's env. Planned: switch env so the agent jumps from local phone to a remote machine while the "brain" stays on the phone. Not shipped as of the day-3 post.

## Timeline (his posts)

| When (UTC) | Post | What landed |
|---|---|---|
| 2026-10-02 | pi codemode on Android in Termux | Pi already runs in Termux |
| 2026-10-03 07:34 | replacing Claude for Android | On-phone Pi Durable app, subagents, built in Pi on the phone |
| 2026-10-03 13:57 | internal multiplayer | Multiple agents on the phone, exposed via ngrok |
| 2026-10-03 14:14 | hot reload | Web HMR + worker kill/respawn |
| 2026-10-03 18:32 | artifacts | Artifact tool, versioned previews, multiplayer, any provider |
| 2026-10-04 18:46 | agent-to-agent | `conversations` tool: list + send between active agents |
| 2026-10-04 21:12 | native app | No Termux. Package `works.earendil.pi.mobile`. Built in 2 days |
| 2026-10-05 14:49 | day 3 | cwd file browser + git viewer. Inline comments in progress. Will not publish |

## Features confirmed in demos or his captions

### Sessions and chat

- Session list with search, `+ New session`, folder grouping by cwd (`~/pi-mobile`, `exec env`), archived.
- Session title, cwd under the title, model badge, relative time.
- Dark transcript. Owner bubbles vs agent replies. Copy on assistant messages.
- Streaming replies, expandable **Thought** blocks.
- Tool cards: Read, Write, Bash (`python3`, `node`, `rg`, `sleep`/`curl`), `conversations`, Artifact, Subagent spawn, Subagent send. Status check / spinner. Expand for args.
- **Steer** the current run (composer becomes "Steer the current run…" while a run is active; steer chip shown above the composer, dismissible).
- **Queue a follow-up** while a run is in flight.
- Stop button.
- Attach (`+` / paperclip).
- Footer: model + thinking level (examples seen: `GPT 5.6 Sol · high`, `GPT-6.1 Sol`, `Claude Opus 5.5 · high`), context usage (`3%/500k`, `70%/1.00M`), cache hit %, running cost. Client count when shared (`1 client`).
- Cost sheet: per-response bars, cache-hit bars, table of timestamp / model / result (`stop` | `toolUse`) / cache / cost. "Viewed conversation · committed assistant messages. The session footer can also include subagents and tools."

### Models and providers

- Any Pi provider / model. Signed-in model picker with search and context-window size.
- Providers list seen: OpenRouter, Qwen Token Plan (+ CN, Individual), Radius, Together, TypeSafe, Vercel AI Gateway, xAI, Xiaomi (+ Token Plan AMS/CN/SGP), Z.AI.
- Per-session model. Thinking level in the picker label (`· high`).
- Agent can rewrite its own context window (demo: set `radius/gpt-5.6-sol` to 500k via `models.json`).

### Subagents

- Spawn a named background subagent (`Subagent spawn`, e.g. `counting-test`) with a task and tool allow-list.
- Open that subagent's own transcript (`SUBAGENT` header).
- Send a follow-up to a live subagent (`Subagent send`) without blocking the parent forever; parent is told when it answers (`counting-test answered`).
- Subagent runs are durable (unique tool-invocation id → reuse subagent id + request id on replay, then join). This is the Pi Durable primitive he described, and the app uses it.

### Multiplayer / agent-to-agent

- Several sessions live on one phone at once.
- `conversations` tool: `{"action":"list"}` and `{"action":"send","to":"<id>"}`.
- An agent can find another active agent by session name and message it. Reply is routed back to the calling conversation UUID. Demo: "yo dumbo" asked "yo smith" where Neo is; Smith answered into Dumbo's transcript. Messages labeled `yo dumbo · agent` / `yo smith · agent`.
- He called this "going full gastown": an agent can talk to its background subagents and to other agents on the phone. Use: context transfer and coordination.
- Humans: session can be opened from another client (ngrok URL `pim.ngrok.pro/s/<id>`). Footer shows client count. Sidebar has **Devices**.
- Access model in his design note: owner and read/write guests. Optional owner action to offer a viewed file to guests.

### Artifacts

- Agent publishes versioned artifacts (`Artifact Simple Three.js Scene · version 2`, `Artifact Neon Orbital Garden`).
- Open from the tool card. In-app preview (HTML / WebGL) plus "Open tab".
- Version picker. Previews are explicit-click and version-specific.
- Sandboxed iframe. Diagnostics (runtime, promise, CSP, console, WebGL) via `postMessage`, bottom panel.
- Download of the original uninstrumented artifact (`.html` / `.svg` / `.md` / `.txt`), session auth, `Content-Disposition: attachment`. Marked implemented in his `docs/ideas.md`.

### Workspace panel (day 3, v1 implemented)

Right-side panel for the viewed conversation and its execution env. On the phone it is a full-screen sheet from the top bar.

- **Files**: full working tree of the conversation cwd. Directories. Recent cwds. Browse + "Use ~".
- **Changes**: `git diff` of the worktree. Branch + short sha (`main · 5e862ae7`). Per-file status `M` / `A` / `?`. Count badge (`Changes 23`). Refresh.
- Open a file from the tree or from a tool-card path. Tabs: Changes (diff), File (full, syntax highlighted), Preview (Markdown). Wrap toggle.
- Live refresh when tool results touch files (stated in the design note as v1).
- Reads go through the worker `ExecutionEnv`.
- "Tap line numbers to comment" is in the UI. He said inline comments that go back to the agent are **in progress**, not done.

### Self-hosting / dogfood

- The app is the project (`~/pi-mobile`). He builds it inside itself.
- cwd picker so a session can retarget (`/data/data/com.termux/...` during the Termux phase; native app uses `/data/user/0/works.earendil.pi.mobile/files/...`).
- Tests he had the agent run: `npm run check`, `test/http.test.ts`, `test/web.test.ts`.

## Explicitly not done (his words, 2026-10-05)

- **Codemode** support. Needs a small Pi Durable change. Pi's codemode tool exists elsewhere; this app does not have it yet.
- **MCP** support. Same: minor Durable changes required.
- Git worktrees / conflict handling ("don't have conflicts/worktrees at the moment").
- Execution-env switch (local → remote, brain stays on phone). Next after inline comments.
- Publish / ship. Design study only.

Panel follow-ups the agent itself listed as next, not confirmed shipped: path links in tool cards, diff context expansion, git grep with jump-to-line, ignored-files toggle, resizable column.

## Do not assume

- Not Jetpack Compose (asked; he did not claim it — UI is the web frontend inside a native shell).
- Not a cloud agent with a thin client.
- Not Temporal, not Effect.ts. Pi Durable is a hand-rolled task engine. He recommends Effect only in the app layer above it.
- Feature lists on Pi Pocket's site (built-in Chromium, QR sign-in, Omarchy themes, scheduled messages, plan mode) are that other project. Do not copy them onto this app unless a Zechner post shows them.

## Primary sources

- https://x.com/badlogicgames/status/2106286641551675411 — kickoff, subagents, on-phone
- https://x.com/badlogicgames/status/2106383122183196709 — multiplayer + ngrok
- https://x.com/badlogicgames/status/2106387323390960086 — hot reload
- https://x.com/badlogicgames/status/2106452296087302173 — artifacts, no cloud VM, any provider
- https://x.com/badlogicgames/status/2106818236264427975 — agent-to-agent messaging
- https://x.com/badlogicgames/status/2106855108680024232 — native app, no Termux
- https://x.com/badlogicgames/status/2107121062655774922 — day 3 file browser + git viewer; will not publish
- https://x.com/badlogicgames/status/2107121673811984637 — 12k LOC; codemode + MCP still missing
