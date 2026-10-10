# pi-term feature inventory (current state and plans), as of 2026-10-07

Scope: the user's own always-on agent, read from the repo at `/Users/soikat/code/temp/pi-term`, branch `cloud-sandbox` (HEAD 2939b22). Sources are repo files (linked by absolute path). Two kinds of non-code sources are used and flagged as such:
- The user's Claude session memory notes (`pi-term-architecture.md`, `pi-mobile-ideas.md`). They record decisions and deploy status. Use them only for "planned / discussed / deployed" claims, and they can lag the code: one note says phase 2 is "NOT deployed" and then, further down, "DEPLOYED".
- `pi-mobile-badlogic-agent-brief.md`, which describes **Mario Zechner's Pi mobile app, not pi-term**. It only feeds the list of ideas pi-term could borrow. None of its features are pi-term features.

Git history (branch `cloud-sandbox`, oldest first): 104d045 "pi-term: always-on agent on a Durable Object, with a Mac runner" → dfaebce folder grants → 04a888b/5eba109 cloud sandbox plan + spike → 648ba0f cloud machine → 423ea92/966dd2e idle/lifetime caps → 7586c11 notes sync → e8c6564/88a81ca notes sync polish → 2939b22 GitHub token guide (`git log --oneline`). That is 11 commits in total: one big initial commit, then the cloud work.

---

## Clients and channels: what surfaces exist (web app, CLI), what they show (streaming, tools, steer/queue/stop, model picker, cost/usage display?, notifications?)

### Takeaway
There are two clients: a phone-installable web app (PWA manifest, no service worker) and the `pt` terminal CLI. Both share one WebSocket protocol and one reducer. Each shows live streaming text, expandable thinking, live tool cards with streamed shell output, Steer, Queue, Stop, a model picker, Mac online/asleep status, and transient notices. Neither shows cost, tokens, or context usage, though usage data reaches the client. There is no thinking-level control, no push notification, and no messaging channel such as Telegram, Slack, SMS, or email.

### Cited Findings
- Web app: open the Worker URL on any device, or "Add to Home Screen" on a phone. Answers stream in, commands running on the Mac stream their output, and while the agent works the user can **Steer** (fold a message into the current task), **Queue** (send after it), or **Stop**. The header shows whether the Mac is online and lets the user switch model. Messages sent while disconnected are delivered on reconnect, exactly once. — [README.md §Clients](/Users/soikat/code/temp/pi-term/README.md)
- How the PWA is built: `manifest.webmanifest` with `display: standalone`, apple/mobile web-app meta tags, a header with a Mac status chip and a model `<select>`, a composer with Stop/Queue/Send buttons (Send becomes "Steer" while busy), and a token dialog for bearer mode. Markdown is rendered client-side with `marked` + `DOMPurify` from jsDelivr. — [public/index.html](/Users/soikat/code/temp/pi-term/public/index.html), [public/manifest.webmanifest](/Users/soikat/code/temp/pi-term/public/manifest.webmanifest)
- No notifications or offline support. A grep of `public/` for `serviceWorker`, `Notification(`, `PushManager`, `getUserMedia`, `SpeechRecognition` and `type="file"` returns nothing. (The only `push` hits are `Array.push`.) — [public/app/app.js](/Users/soikat/code/temp/pi-term/public/app/app.js)
- Exactly-once delivery: unacknowledged sends sit in an `outbox` map and are replayed on reconnect with the same `requestId`, which the agent deduplicates. — [public/app/app.js lines 33–34, 86–113](/Users/soikat/code/temp/pi-term/public/app/app.js); the server uses pi-durable `requestId` dedup — [src/clients.ts `message()`](/Users/soikat/code/temp/pi-term/src/clients.ts)
- Transcript rendering: user turns, assistant Markdown, collapsible "Thinking" blocks, tool cards (name, one-line summary of the arguments, state, live output). Running tool cards stay open and finished ones fold away. Errors and "New context" / "Older context summarized" dividers are also shown. — [public/app/app.js `renderItem`](/Users/soikat/code/temp/pi-term/public/app/app.js), [public/app/state.js `transcript`](/Users/soikat/code/temp/pi-term/public/app/state.js)
- Snapshots over 768 KB are trimmed from the oldest entries, and the UI then says "Showing recent history (N older entries not loaded)". There is no paging back through older history. — [src/clients.ts `MAX_SNAPSHOT_BYTES`, `fitSnapshot`](/Users/soikat/code/temp/pi-term/src/clients.ts), [public/app/app.js `renderNotices`](/Users/soikat/code/temp/pi-term/public/app/app.js)
- Notices are transient banners, kept 30 s and at most 3 on screen. They come from server `notice` (e.g. a notes sync conflict), `error`, `auto_retry_start`, `task_failed`, and unanswered submissions. — [public/app/state.js `reduce`](/Users/soikat/code/temp/pi-term/public/app/state.js), [public/app/app.js `renderNotices`](/Users/soikat/code/temp/pi-term/public/app/app.js), [src/clients.ts `broadcastNotice`](/Users/soikat/code/temp/pi-term/src/clients.ts)
- Model picker: the cloud models are hard-coded as `deepseek/deepseek-flash` and `deepseek/deepseek-v4-pro`. Models the Mac relays are listed with the suffix "· via Mac" and only while the Mac is online. — [public/app/app.js line 4 `CLOUD_MODELS`, `renderStatus`](/Users/soikat/code/temp/pi-term/public/app/app.js)
- Thinking level can only be changed through HTTP/WS `configure`, which accepts `thinkingLevel` ([src/agent-do.ts `/configure`](/Users/soikat/code/temp/pi-term/src/agent-do.ts), [src/clients.ts](/Users/soikat/code/temp/pi-term/src/clients.ts)). Neither the web `<select>` nor `pt /model` sends it. — [public/app/app.js model change handler](/Users/soikat/code/temp/pi-term/public/app/app.js), [cli/pt.ts lines 246–248](/Users/soikat/code/temp/pi-term/cli/pt.ts)
- Cost/usage is not displayed. The reducer stores `state.usage` from the snapshot and `usage_changed` events, and `totalCost(usage)` is defined, but `totalCost` and `usage` are never referenced in `app.js` or `cli/pt.ts` (grep). — [public/app/state.js `totalCost`](/Users/soikat/code/temp/pi-term/public/app/state.js)
- Memory compactor spend is only exposed as `compactorSpend` from `GET /memory`. No UI shows it. — [src/agent-do.ts `/memory`](/Users/soikat/code/temp/pi-term/src/agent-do.ts), [src/memory/memory.ts `compactorSpend`](/Users/soikat/code/temp/pi-term/src/memory/memory.ts)
- Machine labels in the UI are hard-coded to the Mac: a tool card says "running on Mac", the composer says "Running X on your Mac", and the header chip says "Mac online"/"Mac asleep". A run on the cloud machine is identified only by the "Ran on the cloud machine." diagnostic inside the tool result. — [public/app/app.js `renderItem`, `renderComposer`, `renderStatus`](/Users/soikat/code/temp/pi-term/public/app/app.js), [src/agent-do.ts `machineExtension`](/Users/soikat/code/temp/pi-term/src/agent-do.ts)
- The web app polls runner status every 30 s while visible, because a sleeping Mac sends no event. — [public/app/app.js `refreshStatus`](/Users/soikat/code/temp/pi-term/public/app/app.js)
- `pt` CLI commands:
  - `pt` attaches: prints the last 40 items, streams append-only, and a plain line steers while the agent is busy.
  - In-session commands are `/queue`, `/stop`, `/model <provider/id>`, `/status`, `/quit`.
  - `pt send <msg>` sends one message, streams the run, and exits when it ends.
  - Also `pt status`, `pt runner-token <id>`, `pt revoke-runner <id>`.
  - Thinking is printed truncated to 200 characters.

  — [cli/pt.ts header lines 3–17, 77, 209–260](/Users/soikat/code/temp/pi-term/cli/pt.ts)
- The HTTP API (`/submit`, `/wait`, `/context`, `/inspect`, `/configure`, `/runners`, `/runner-tokens`, `/whoami`, `/memory`, `/memory/rebuild`) is a third, programmatic surface. — [README.md §HTTP API](/Users/soikat/code/temp/pi-term/README.md), [src/index.ts `AGENT_PATHS`](/Users/soikat/code/temp/pi-term/src/index.ts)
- `?agent=<name>` routes to a differently named AgentDO, so separate agent instances are possible in principle (default `root`). Neither client exposes this. — [src/index.ts](/Users/soikat/code/temp/pi-term/src/index.ts)

### Inferences
- Without push notifications, a reminder system, or a messaging channel, the agent can only "reach" the user while a client is open. When the user is away, it can do work but cannot tell them it finished.
- The cost footer is low effort: the data is already on the client and only rendering is missing.

### Gaps
- No session list, search, or conversation switcher exists. That follows from the single-conversation design (see the agent section).
- No light/dark theme toggle was found in the inspected files. Dark/light follows `prefers-color-scheme` via `theme-color` metas. `style.css` was not read in full.

---

## Agent: models/providers, tools available to the model, system prompt sections, memory system (OptChat), single vs multiple conversations

### Takeaway
There is one endless root conversation on pi-durable, with OptChat memory replacing compaction. Model calls go to DeepSeek (server-side API key) or, through the Mac, to OpenAI Codex (ChatGPT subscription) and Z.ai. The model has six tools: `read`, `write`, `edit`, `bash`, `zoom`, `date`. The prompt has two custom sections (memory and machine), and there are no subagents.

### Cited Findings
- Default model: `deepseek/deepseek-flash`. The DeepSeek provider is installed server-side and reads `DEEPSEEK_API_KEY` from the Worker env. — [src/agent-do.ts lines 36, 223–232](/Users/soikat/code/temp/pi-term/src/agent-do.ts)
- Relayed providers run on the Mac with its own `pi` credentials and keep their native provider ids: `openai-codex` ("OpenAI Codex (via your Mac)"; "the OAuth tokens never leave the Mac") and `zai`. — [src/agent-do.ts lines 43–51](/Users/soikat/code/temp/pi-term/src/agent-do.ts), [src/runner/relay-provider.ts](/Users/soikat/code/temp/pi-term/src/runner/relay-provider.ts)
- The runner relays a provider only if its credential resolves, refreshing expired OAuth logins and leaving out ones that cannot be refreshed. It does this through pi's own `ModelRuntime`, which uses the same auth.json and models.json as the `pi` CLI. — [runner/server.ts `modelRuntime`, `relayableModels`](/Users/soikat/code/temp/pi-term/runner/server.ts). The default relay list is `openai-codex,zai`, set by `PI_TERM_RELAY`. — [runner/main.ts header](/Users/soikat/code/temp/pi-term/runner/main.ts)
- A relayed model is used only if the Mac link is alive and advertises that model. Otherwise the request fails cleanly (tested). — [src/agent-do.ts lines 264–275](/Users/soikat/code/temp/pi-term/src/agent-do.ts); test "fails a Codex request cleanly when no runner relays it" — [test/relay.test.ts](/Users/soikat/code/temp/pi-term/test/relay.test.ts)
- Tools: `registry.install(CodingTools)` gives `read`, `write`, `edit`, `bash` ([src/agent-do.ts line 277](/Users/soikat/code/temp/pi-term/src/agent-do.ts); the four tools are listed in the [pi-durable README §Tools](/Users/soikat/code/temp/pi-term/node_modules/@earendil-works/pi-durable/README.md)). The memory extension adds `zoom(id, n)` and `date(id)`. — [src/memory/extension.ts](/Users/soikat/code/temp/pi-term/src/memory/extension.ts)
- There is no web search, fetch/browse, email, calendar, scheduling, subagent, or artifact tool. Only the six tools above are registered. — [src/agent-do.ts lines 276–290](/Users/soikat/code/temp/pi-term/src/agent-do.ts)
- System prompt sections, in install order:
  1. `memory`: the OptChat MASTER and VIEW_DOC text, root conversation only. — [src/memory/extension.ts](/Users/soikat/code/temp/pi-term/src/memory/extension.ts), [src/memory/prompts.ts](/Users/soikat/code/temp/pi-term/src/memory/prompts.ts)
  2. `machine`: where tools run (the user's computer when awake, else the cloud machine), the folders granted on each, a rule not to work around `permission_denied`, and the instruction to tell the user if both machines are offline. The text is kept deliberately stable for prompt caching.

  — [src/agent-do.ts `machineExtension`, `machineText`](/Users/soikat/code/temp/pi-term/src/agent-do.ts)
- MASTER prompt (abridged): "You are pi-term, an AI agent that works for one user in a single chat that never ends… You keep no memory between turns. Each turn starts with the view… Messages the user sends while you work reach you between tool calls." — [src/memory/prompts.ts `MASTER`](/Users/soikat/code/temp/pi-term/src/memory/prompts.ts)
- OptChat memory design:
  - Log: user/talk/tool/echo, with thinking never logged and tool results capped at 30k characters.
  - Tree: a binary tree of summaries of at most 512 bytes, built by a DeepSeek Flash compactor (reasoning "high", 8 jobs at a time).
  - View: up to 128 KB of summary lines, folded incrementally so it stays prompt-cacheable.
  - A `beforeRequest` hook rewrites each request to `[system] [view + run's first message] [rest of run]`.
  - Before a run, the agent waits up to 90 s for summaries, then proceeds with placeholders.
  - pi-durable compaction is off, and memory started fresh on 2026-10-05.

  — [README.md §Memory](/Users/soikat/code/temp/pi-term/README.md), [src/memory/memory.ts `DEFAULT_MEMORY_OPTIONS`](/Users/soikat/code/temp/pi-term/src/memory/memory.ts), [src/memory/log.ts](/Users/soikat/code/temp/pi-term/src/memory/log.ts), [src/agent-do.ts line 297](/Users/soikat/code/temp/pi-term/src/agent-do.ts)
- Memory administration: `GET /memory?view` inspects the view, and `POST /memory/rebuild` re-derives the log and summarizes again. A stalled compactor stops retrying after 10 minutes so it doesn't keep the DO awake. — [README.md](/Users/soikat/code/temp/pi-term/README.md), [src/memory/memory.ts `stallMs`, `needsKeepAlive`](/Users/soikat/code/temp/pi-term/src/memory/memory.ts)
- Memory has no user-editable or agent-editable long-term facts store, "instructions" document, or CLAUDE.md-style file. Memory is purely the summarized chat log. A `note` kind ("memories from before this chat") exists in the prompts, but nothing in the code produces it. — [src/memory/prompts.ts](/Users/soikat/code/temp/pi-term/src/memory/prompts.ts), [src/memory/log.ts `entryToMessages`](/Users/soikat/code/temp/pi-term/src/memory/log.ts) (only user/talk/tool/echo are emitted)
- Single conversation: only `harness.root()` is ever opened. The memory tools return "Memory is only available in the main chat." for any other conversation. The prompts file says the subagent parts were "dropped, since pi-term has none yet". — [src/agent-do.ts line 313](/Users/soikat/code/temp/pi-term/src/agent-do.ts), [src/memory/extension.ts](/Users/soikat/code/temp/pi-term/src/memory/extension.ts), [src/memory/prompts.ts header](/Users/soikat/code/temp/pi-term/src/memory/prompts.ts)
- Durability: the harness runs on DO SQLite through a custom `SqliteDatabase` adapter that passes pi-durable's storage conformance suite, and a crash or eviction resumes the run (tested). — [README.md §Layout](/Users/soikat/code/temp/pi-term/README.md), [src/storage/do-sqlite.ts](/Users/soikat/code/temp/pi-term/src/storage/do-sqlite.ts); tests "resumes an interrupted generation after a crash" — [test/agent-do.test.ts](/Users/soikat/code/temp/pi-term/test/agent-do.test.ts)

### Inferences
- Model choice is narrow. API-key providers are DeepSeek only. Anthropic, Google and OpenRouter are not configured server-side, and only Codex and Z.ai can be reached, and only while the Mac is awake. With the Mac asleep, only DeepSeek models are usable.
- The single endless chat plus OptChat is a deliberate design and the core differentiator. It also rules out parallel work streams unless subagents are added.

### Gaps
- Which exact DeepSeek model ids the server provider exposes beyond the two in the web picker was not checked in `node_modules/@earendil-works/pi-ai`.
- Whether pi-durable's default `toolExecution` is parallel or sequential was not checked. pi-term doesn't set it.

---

## Execution: Mac runner, cloud container fallback, per-run machine pinning, folder access config + macOS sandbox, notes sync via Artifacts, GitHub plans

### Takeaway
Tools run on the user's Mac through an outbound-only WebSocket runner. When the Mac is asleep, they run on an on-demand Cloudflare container that runs the same runner code. The machine is chosen at a run's first tool call and pinned for the whole run. Folder access is default-deny, driven by a Mac-side JSONC file, and enforced both by path checks and by a macOS Seatbelt profile for `bash`. `~/notes` syncs between machines through a Cloudflare Artifacts git repo. Branch-only GitHub coding from the cloud is documented, but no code exists for it.

### Cited Findings
- Runner:
  - Mac side, managed by launchd: starts at login, restarts on crash, single-instance lock.
  - Outbound-only connection. Heartbeat every 25 s; the DO treats 70 s of silence as offline, fails in-flight calls with a clear error, and the runner reconnects on wake.

  — [README.md §Runner](/Users/soikat/code/temp/pi-term/README.md), [runner/main.ts](/Users/soikat/code/temp/pi-term/runner/main.ts), [src/agent-do.ts `runnerTiming`](/Users/soikat/code/temp/pi-term/src/agent-do.ts)
- Runner protocol:
  - Calls: the full `ExecutionEnv` method set (file read/write/rename/list/temp, `exec` with streamed output coalesced every 50 ms).
  - Model relay: `model` / `model-event` frames.
  - Control: `cancel`.
  - Notes frames: `notes`, `notes-request`, `notes-report`.

  — [src/runner/protocol.ts](/Users/soikat/code/temp/pi-term/src/runner/protocol.ts), [runner/server.ts](/Users/soikat/code/temp/pi-term/runner/server.ts)
- Cloud machine:
  - Implementation: a `Box` Durable Object with a container (`scheduling_policy: durable_object`, image from `cloud/Dockerfile`: node 24 + git), started with `instance: "lite"` and `enableInternet: true`. It connects back as runner `cloud` with a freshly minted credential on every start.
  - Stop rules: idle stop after 5 minutes, hard cap at 2 hours. Before an idle stop, the Box asks the AgentDO whether a run is still using it.

  — [src/cloud/box.ts](/Users/soikat/code/temp/pi-term/src/cloud/box.ts), [wrangler.jsonc](/Users/soikat/code/temp/pi-term/wrangler.jsonc), [cloud/Dockerfile](/Users/soikat/code/temp/pi-term/cloud/Dockerfile)
- Container layout:
  - Same home path as the Mac.
  - Grants only `~/notes` and `~/cloud` (read-write).
  - Commands run as the unprivileged `agent` user, while the runner runs as root and holds the credentials.
  - There is no macOS sandbox there (`"shell": "container"`).

  — [cloud/entrypoint.sh](/Users/soikat/code/temp/pi-term/cloud/entrypoint.sh), [docs/cloud-sandbox.md §Implementation notes](/Users/soikat/code/temp/pi-term/docs/cloud-sandbox.md)
- Per-run pinning:
  - When the choice happens: a `DeferredExecutionEnv` chooses at the first file or command call, so a chat turn with no tools never starts the container.
  - Pinned for the run: the pin `{runnerId, run}` is stored in DO KV. A run stays on its machine even if the Mac wakes mid-run, and the next run chooses again.
  - Labelling: each machine tool result gets an info diagnostic, "Ran on the cloud machine." or "Ran on the user's computer."
  - All of this is tested.

  — [src/agent-do.ts `machineFor`, `choose`, `machineExtension`](/Users/soikat/code/temp/pi-term/src/agent-do.ts); tests in [test/cloud.test.ts](/Users/soikat/code/temp/pi-term/test/cloud.test.ts)
- Folder access (`~/.config/pi-term/access.jsonc` on the Mac):
  - What the file holds: `folders` (read / read-write), `deny` carve-outs, `toolPaths`. The cloud cannot change it, and edits apply on the next call.
  - Defaults and fail-safe: a missing or malformed file denies everything, and the grants are reported to the system prompt.
  - Always protected: credentials such as `~/.ssh`, `~/.pi`, keychains, cloud CLI creds, `.npmrc`, `.netrc`, and the pi-term state folder.
  - Commands: credential-like environment variables are stripped from commands.

  — [README.md §Folder access](/Users/soikat/code/temp/pi-term/README.md), [runner/access.ts `builtInDeny`, `scrubbedEnv`](/Users/soikat/code/temp/pi-term/runner/access.ts)
- `bash` runs under `sandbox-exec` with a generated Seatbelt profile:
  - Starts from `(allow default)`.
  - Denies AppleEvents and `osascript`/`open`/`launchctl`/`security`, plus keychain mach services.
  - Denies reads of `/Users` and `/Volumes`, except granted folders and tool paths.
  - Allows writes only in read-write grants and temp.
  - Has no network rule, so network access is allowed.

  — [runner/access.ts `seatbeltProfile`](/Users/soikat/code/temp/pi-term/runner/access.ts)
- Notes sync (phase 2):
  - Repo: an Artifacts repo `notes` in namespace `pi-term`, created on first use. The DO mints hour-long write tokens and sends them only after the Mac reports the user's git identity, so commits are always the user's own.
  - Git setup: the git dir lives in the runner's protected state folder, not `~/notes/.git`. Hooks are off, and the token is passed only through `GIT_CONFIG_*` env.
  - Triggers: on connect, after writes (with a 2 s debounce), every 15 minutes, and on a nudge after the other machine pushes.
  - Conflicts: merges never force. A conflict leaves markers, is reported to the agent in the next tool result, and is shown to clients as a notice.

  — [docs/cloud-sandbox.md §Phase 2](/Users/soikat/code/temp/pi-term/docs/cloud-sandbox.md), [runner/notes.ts](/Users/soikat/code/temp/pi-term/runner/notes.ts), [src/agent-do.ts `artifactsNotes`, `sendNotes`, `notesReported`](/Users/soikat/code/temp/pi-term/src/agent-do.ts)
- GitHub coding from the cloud (phase 3) is planned and not built:
  - The design: a fine-grained PAT stored as the Worker secret `GITHUB_TOKEN`; the container never holds the token, because the Worker intercepts its HTTPS and adds it; the Worker refuses pushes that touch the default branch; work happens on `pi/<topic>` branches.
  - The code: `GITHUB_TOKEN` appears only in the guide and in an env-scrub unit test. It is not in `Env`, `wrangler.jsonc`, or any code path.

  — [docs/github-token.md](/Users/soikat/code/temp/pi-term/docs/github-token.md), [docs/cloud-sandbox.md](/Users/soikat/code/temp/pi-term/docs/cloud-sandbox.md), [src/index.ts `Env`](/Users/soikat/code/temp/pi-term/src/index.ts), [runner/access.test.ts line 62](/Users/soikat/code/temp/pi-term/runner/access.test.ts)
- Phase 4 polish (UI shows which machine a run used, plus a README update) is listed as a build phase and is not done in the UI. — [docs/cloud-sandbox.md §Build phases](/Users/soikat/code/temp/pi-term/docs/cloud-sandbox.md), [public/app/app.js](/Users/soikat/code/temp/pi-term/public/app/app.js)
- Deploy status per the user's memory notes (not repo state): phase 1 was deployed and checked live on 2026-10-06, including a 150 s command surviving on both machines and the idle stop. Phase 2 was deployed (Worker 86e151ed) with a live round trip of the notes sync. — user memory note `pi-term-architecture.md` (`/Users/soikat/.claude/projects/-Users-soikat-code-temp-pi-term/memory/pi-term-architecture.md`)
- Known limits stated in the README:
  - Temp folders are shared with other processes.
  - A program could ask other macOS services to act on its behalf.
  - `npm install` needs `~/.npm` granted.
  - `git push` cannot use the keychain GitHub login.
  - Files outside `~/notes` created on the cloud machine stay there.

  — [README.md](/Users/soikat/code/temp/pi-term/README.md)

### Inferences
- Only one Mac runner id (`mac`) is assumed for tool routing (`DEFAULT_RUNNER`). Several personal machines, or choosing a machine per conversation, are not supported ("The runner tool calls go to until conversations can pick their own"). — [src/agent-do.ts line 38](/Users/soikat/code/temp/pi-term/src/agent-do.ts)
- Because `bash` has network access on both machines, the agent can `curl` the web. It has no structured web tool, though.

### Gaps
- The cloud container image has only node and git. Whether other toolchains (python, rg) are present in `node:24-bookworm-slim` was not verified.
- Whether the doc's "Status: plan, for approval" header is stale: phases 1–2 say "built" further down in the same file. Treat the header as stale.

---

## Proactivity: any scheduling, reminders, alarms used for user-facing tasks? (DO alarms are used internally — say how.)

### Takeaway
None of these exist for the user. pi-term only acts when the user sends a message. There is no cron, no reminders, no scheduled or recurring tasks, no heartbeat or "check in" runs, and no way for the agent to wake itself. DO alarms and timers are used only internally.

### Cited Findings
- `AgentDO.alarm()` keeps the harness alive while work is pending. It runs in 10-minute slices, re-arms 1 s later while tasks, submissions, or memory compaction remain, and also pumps the memory compactor. `keepAlive()` arms the alarm on submit and when the DO restarts with pending work. — [src/agent-do.ts `alarm`, `hasPendingWork`, `keepAlive`, `ALARM_SLICE_MS`](/Users/soikat/code/temp/pi-term/src/agent-do.ts)
- `Box.alarm()` is the cloud machine's idle stop: 5 minutes after the last touch, unless the AgentDO says a run still uses it, with a 2-hour hard cap. — [src/cloud/box.ts](/Users/soikat/code/temp/pi-term/src/cloud/box.ts)
- Runner timers: heartbeat every 25 s, an access-config re-read every 30 s, and a notes pull every 15 minutes while connected. — [runner/main.ts](/Users/soikat/code/temp/pi-term/runner/main.ts), [runner/notes.ts `PERIODIC_MS`](/Users/soikat/code/temp/pi-term/runner/notes.ts)
- No tool or route schedules anything for the user. The tool set is `read/write/edit/bash/zoom/date`, and the routes list contains no scheduling endpoint. — [src/agent-do.ts](/Users/soikat/code/temp/pi-term/src/agent-do.ts), [src/index.ts `AGENT_PATHS`](/Users/soikat/code/temp/pi-term/src/index.ts)

### Inferences
- "Always-on" here means durable and reachable (the brain survives Mac sleep and DO eviction), not proactive. Comparable always-on agents typically offer scheduled tasks, reminders, and morning briefs, and this is likely the largest functional gap. pi-durable plus DO alarms would be a natural base for a `schedule` tool (an alarm that submits an input), but nothing like it exists or is planned in the repo.

### Gaps
- The repo docs and memory notes don't mention a reminder or scheduler plan.

---

## Integrations: web search/browse, email, calendar, MCP, messaging channels — present or absent?

### Takeaway
All absent. The only external integrations are infrastructure ones: Cloudflare Access, Artifacts (git), Containers, and model providers relayed through the Mac. A GitHub integration is documented but not built.

### Cited Findings
- No web search or browse tool. The registered tools are CodingTools plus zoom/date. — [src/agent-do.ts lines 276–290](/Users/soikat/code/temp/pi-term/src/agent-do.ts)
- Indirect web access exists. On the Mac, `bash` runs under a Seatbelt profile with `(allow default)` and no network deny ([runner/access.ts `seatbeltProfile`](/Users/soikat/code/temp/pi-term/runner/access.ts)). The cloud container starts with `enableInternet: true` ([src/cloud/box.ts](/Users/soikat/code/temp/pi-term/src/cloud/box.ts)). So `curl` from `bash` can reach the web on both machines.
- No email, calendar, contacts, or messaging bindings or secrets exist. The `Env` has AGENT, BOX, PUBLIC_URL, ARTIFACTS, STORAGE_PROBE, ASSETS, DEEPSEEK_API_KEY, ACCESS_TEAM_DOMAIN, ACCESS_AUD, PI_TERM_TOKEN. — [src/index.ts `Env`](/Users/soikat/code/temp/pi-term/src/index.ts)
- No MCP client. Nothing in `src/` or `runner/` references MCP. The Pi mobile brief notes that MCP support "needs a small Pi Durable change" for that app, too. — [pi-mobile-badlogic-agent-brief.md §Explicitly not done](/Users/soikat/code/temp/pi-term/pi-mobile-badlogic-agent-brief.md)
- GitHub (branch-only pushes from the cloud machine) is planned only. — [docs/github-token.md](/Users/soikat/code/temp/pi-term/docs/github-token.md)
- Because `bash` sanitizes the environment and blocks the keychain, even CLI-based integrations on the Mac (`gh`, cloud CLIs) are blocked from their stored credentials by design: `~/.config/gh`, `~/.aws`, etc. are always denied. — [runner/access.ts `builtInDeny`](/Users/soikat/code/temp/pi-term/runner/access.ts)

### Inferences
- Integrations would have to come through new tools in the DO, such as a Worker-side fetch/search tool, OAuth connectors, or MCP once pi-durable supports it. The current security model, which blocks credentials on the Mac, means "just use the Mac's CLIs" is closed off deliberately.

### Gaps
- Whether pi-durable 1.0.x has any MCP hook was not checked beyond its README, which doesn't mention MCP.

---

## Media: attachments, images, voice — present or absent?

### Takeaway
All absent. Input is plain text only. There is no file picker, image upload, camera, microphone, or voice. The harness's `read` tool cannot read images either.

### Cited Findings
- The composer is a single `<textarea>` with Stop/Queue/Send buttons and no file input. A grep finds no `type="file"`, `getUserMedia`, or `SpeechRecognition` in `public/`. — [public/index.html](/Users/soikat/code/temp/pi-term/public/index.html)
- The client protocol's `submit` carries only `text`. — [src/clients.ts `ClientToServer`](/Users/soikat/code/temp/pi-term/src/clients.ts)
- pi-durable: "Reading images is not supported yet." — [node_modules/@earendil-works/pi-durable/README.md §Tools](/Users/soikat/code/temp/pi-term/node_modules/@earendil-works/pi-durable/README.md)
- The memory log renders image blocks as `[image]` placeholders only. — [src/memory/log.ts `textOf`](/Users/soikat/code/temp/pi-term/src/memory/log.ts)
- Attachments are explicitly out of scope for the cloud sandbox work ("Self-modification (tiers 1–3), the workspace panel, attachments, and artifacts previews… separate PRs"). — [docs/cloud-sandbox.md §Out of scope here](/Users/soikat/code/temp/pi-term/docs/cloud-sandbox.md)

### Inferences
- Phone-first use, such as snapping a receipt or dictating a note, isn't possible today. Attachments are on the proposal list and depend on the cloud sandbox being done.

### Gaps
- None.

---

## Security/auth: Cloudflare Access, runner tokens, credential handling

### Takeaway
Security is strong for a personal agent. Cloudflare Access (email one-time PIN, a single allowed address, 30-day sessions) fronts the hostname, and the Worker re-verifies the Access JWT itself. Each runner has its own revocable hashed credential. Subscription OAuth tokens never leave the Mac. The Mac is default-deny with a Seatbelt sandbox, the cloud container runs commands as an unprivileged user, and the git tokens for notes are short-lived and live in memory only.

### Cited Findings
- `authorizeClient` checks the Access JWT for signature (RS256, cached JWKS with a refetch limit), audience, issuer, expiry and nbf (60 s leeway). Once Access is configured, the bearer token stops working, and the check fails closed when nothing is configured. — [src/auth.ts](/Users/soikat/code/temp/pi-term/src/auth.ts); tests in [test/auth.test.ts](/Users/soikat/code/temp/pi-term/test/auth.test.ts), [test/worker-auth.test.ts](/Users/soikat/code/temp/pi-term/test/worker-auth.test.ts)
- `scripts/setup-access.ts` sets up:
  - The Access app with one-time PIN login for one email, and `session_duration: "720h"`.
  - A service token for `pt`, saved to `~/.config/pi-term/access-service-token.json`.
  - A bypass app for `/runner`.
  - The Worker secrets `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD`.

  — [scripts/setup-access.ts lines 135–176](/Users/soikat/code/temp/pi-term/scripts/setup-access.ts), [README.md §Auth](/Users/soikat/code/temp/pi-term/README.md)
- Hardening in `wrangler.jsonc`: `preview_urls: false`, so preview URLs can't bypass Access, and `run_worker_first: true`, so static assets also pass the Worker auth once Access is set up. — [wrangler.jsonc](/Users/soikat/code/temp/pi-term/wrangler.jsonc), [src/index.ts](/Users/soikat/code/temp/pi-term/src/index.ts)
- Runner credentials:
  - Minting and storage: minted per runner id, and only a hash is stored.
  - Rotation and revocation: rotating a credential cuts live connections (close code 4003, and the runner exits cleanly without retrying); revocation takes effect at once.
  - Identity: runner identity comes from the socket tag set by the credential, never from what the hello claims, and the hello is sanitized before it reaches the prompt.

  — [src/runner/tokens.ts](/Users/soikat/code/temp/pi-term/src/runner/tokens.ts), [src/agent-do.ts `runnerTokens`, `disconnectRunner`, `webSocketMessage`, `sanitizeHello`](/Users/soikat/code/temp/pi-term/src/agent-do.ts), [runner/main.ts](/Users/soikat/code/temp/pi-term/runner/main.ts)
- Credential handling:
  - Codex/Z.ai: OAuth stays on the Mac, which relays the requests.
  - DeepSeek: the key is a Worker secret.
  - Artifacts: notes tokens last 1 hour, are held in memory, and reach git through `GIT_CONFIG_*` env only.
  - Cloud machine: gets a fresh runner token per start.
  - Planned GitHub PAT: would be injected by the Worker and never reach the container.

  — [src/agent-do.ts](/Users/soikat/code/temp/pi-term/src/agent-do.ts), [runner/notes.ts](/Users/soikat/code/temp/pi-term/runner/notes.ts), [docs/github-token.md](/Users/soikat/code/temp/pi-term/docs/github-token.md)
- No per-tool approval or human-in-the-loop confirmation exists: no `beforeTool` blocking hook. Safety rests on the folder grants and the sandbox, not on asking the user before acting. — [src/agent-do.ts registry setup](/Users/soikat/code/temp/pi-term/src/agent-do.ts); the capability itself is documented in the [pi-durable README §Hooks](/Users/soikat/code/temp/pi-term/node_modules/@earendil-works/pi-durable/README.md)
- Before Access is configured, the web app stores the bearer token in `localStorage` and sends it as a WebSocket subprotocol (`bearer.<token>`). — [public/app/app.js](/Users/soikat/code/temp/pi-term/public/app/app.js), [src/auth.ts `BEARER_SUBPROTOCOL_PREFIX`](/Users/soikat/code/temp/pi-term/src/auth.ts)
- An external code review (Codex, 2026-10-06) found issues #1–#10, and the user's memory note says they were fixed and deployed. — user memory note `pi-term-architecture.md`

### Inferences
- The model is single-user by design. There are no multi-user, guest, or sharing roles, and multiplayer was explicitly rejected (see the next section).

### Gaps
- The `src/runner/tokens.ts` hashing algorithm was not read in detail. The README's "Only its hash is stored" is the source.

---

## Planned/discussed but not built: self-modification tiers, workspace panel, attachments, artifacts, subagents, cost footer (see docs and the brief)

### Takeaway
The in-repo plan has phases 1–2 built and phases 3–4 not built: GitHub branch-only coding, and the UI showing which machine ran a tool. A ranked list of ideas from Pi mobile and three self-modification tiers exist only in the user's session memory, and nothing from them has been chosen or coded yet. Many pi-durable features that would support these, such as subagents, forks, compaction, reset/handoff and usage, are not used.

### Cited Findings

**(a) In-repo plan (`docs/cloud-sandbox.md`)**
- Build phases:
  1. Cloud machine: built.
  2. Notes sync: built.
  3. GitHub coding (PAT secret, clone into the box, branch-only pushes): not built.
  4. Polish (web app and `pt` show which machine a run used; README): UI not done.

  — [docs/cloud-sandbox.md §Build phases, §Implementation notes](/Users/soikat/code/temp/pi-term/docs/cloud-sandbox.md)
- Out of scope, as separate future PRs: "Self-modification (tiers 1–3), the workspace panel, attachments, and artifacts previews. They build on this but are separate PRs." — [docs/cloud-sandbox.md §Out of scope here](/Users/soikat/code/temp/pi-term/docs/cloud-sandbox.md)
- R2 mount: dropped for now. Only `~/notes` syncs, and no other folders sync. — [docs/cloud-sandbox.md §Decisions so far](/Users/soikat/code/temp/pi-term/docs/cloud-sandbox.md)

**(b) Ideas proposed in the user's session memory only, undecided, no code** — user memory note `pi-mobile-ideas.md` (`/Users/soikat/.claude/projects/-Users-soikat-code-temp-pi-term/memory/pi-mobile-ideas.md`), in recommended order:
1. A cost/context footer in the web app (usage is already streamed; `totalCost` exists but isn't shown). Small.
2. Background subagents (spawn / send / "answered"), built on pi-durable's documented pattern, with only the final answer entering OptChat memory. Medium.
3. A read-only workspace panel (files, Markdown preview, git changes) through the ExecutionEnv. Medium.
4. Attachments from the phone (cloud storage, path given to the agent, images inline if the model supports them). After the sandbox.
5. Versioned HTML/SVG artifacts in a sandboxed iframe on a separate origin behind Access. After the sandbox.
6. Line comments sent back to the agent. Later.
- Rejected in the same note: multiple sessions (they would split the single OptChat memory), an agent-to-agent tool, guests/multiplayer/ngrok, hot reload, and the agent editing its own models.json.

**(c) Self-modification tiers, discussed with no decision and no code** — user memory note `pi-term-architecture.md`:
- Tier 1: an instructions document the agent can edit, stored in the DO and added to the system prompt, needing no deploy.
- Tier 2: code changes go through branch → typecheck/tests → staging Worker → the user's approval → deploy, with an outside health check and automatic rollback. Auth, Access, and secrets are off-limits. Deploys need approval by default, with an optional owner-only auto mode. Deploys run only through the Mac runner.
- Tier 3: agent-written tools in Dynamic Workers (Worker Loader isolates).

**(d) Pi mobile (Mario Zechner) features relevant to borrowing, describing his app and not pi-term** — [pi-mobile-badlogic-agent-brief.md](/Users/soikat/code/temp/pi-term/pi-mobile-badlogic-agent-brief.md):
- Footer with model, thinking level, context usage %, cache-hit %, running cost, and client count, plus a cost sheet per response.
- Subagent spawn/send, with the parent told when a subagent answers.
- A `conversations` tool for agent-to-agent messaging.
- Versioned artifacts with sandboxed preview and diagnostics.
- A workspace panel (files, git changes, file and Markdown preview, line comments in progress).
- Attachments to `~/.pi/mobile/uploads/<session-id>/`.
- A session list with search, cwd grouping and archive.
- A per-session model picker with search and context size.
- Missing in his app too: MCP, codemode, git worktrees.

**(e) pi-durable harness capabilities pi-term does not use** — [node_modules/@earendil-works/pi-durable/README.md](/Users/soikat/code/temp/pi-term/node_modules/@earendil-works/pi-durable/README.md) vs [src/agent-do.ts](/Users/soikat/code/temp/pi-term/src/agent-do.ts):
- Not used:
  - Subagents and child conversations: task-owned conversations, examples 22 (foreground) and 23 (persistent background subagents with spawn/steer/stop/list and answers reported back).
  - `harness.createConversation()` (more conversations) and `fork()`.
  - Built-in compaction: deliberately disabled, `settings: { compaction: { enabled: false } }`, because OptChat replaces it.
  - `reset()`/handoff, and tool result `control: { terminate | handoff }`.
  - `write` submissions (appending entries without a model call).
  - `onYield` (continue-the-run) and `afterTools` hooks; `beforeTool` blocking/approval.
  - Per-conversation `configure` of extensions, tools, instructions and cwd. Only model and thinkingLevel are wired.
  - Tool `wraps`/overrides; plan mode (example 27); the reviewer conversation (example 28); a sandbox per conversation (example 29).
  - `harness.taskGraph()`/`watchTaskGraph()` (a task panel).
  - `steeringMode`/`followUpMode: "all"`, `toolExecution`, and stream/retry settings.
  - Custom documents (`defineDoc`) for app state.
  - Session-wide `harness.usage()` and any display of `pi.usage`.
- Used:
  - `whenBusy: "steer"` and the default follow-up queue, `abort()`, `requestId` dedup.
  - The `beforeRequest` (memory) and `afterTool` (machine label) hooks.
  - Prompt `section`s, `watchEvents` for clients, `LiveDoc` snapshots.
  - A per-call `env` factory (deferred remote env), and a custom DO SQLite storage adapter.

### Inferences
- The most-discussed, cheapest gaps are the cost/context footer and the thinking-level picker, since the data and API exist and only UI is missing. Background subagents come next, since the harness already has the primitive. The tier-1 instructions document would give the agent editable standing instructions and preferences, which pi-term lacks beyond the summarized chat.
- Proactive features (scheduling, reminders, notifications) and integrations (web search, email, calendar, MCP, messaging) are not on any written plan. Next to other always-on agents, these are pi-term's biggest blind spots, rather than the planned items.

### Gaps
- No written decision exists on which Pi mobile ideas to adopt. The memory note says "the user hasn't picked yet".
- The tier 2/3 self-modification details are memory-only and may have changed in conversation since 2026-10-06.
