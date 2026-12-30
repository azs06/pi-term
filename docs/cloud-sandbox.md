# Cloud sandbox: keep working while the Mac sleeps

Status: **plan, for approval**. Nothing here is built yet except the spike (`spike/cloud-sandbox/`).

## Goal

The brain (AgentDO) is always on, but its tools only run on the Mac, which sleeps with the lid closed. When the Mac is
asleep, tools should run on a cloud machine instead, so that:

- "write a note" works, and the note shows up in `~/workspace` on the Mac when it wakes;
- coding on a GitHub repo works, and the result lands on a branch for review;
- nothing the user hasn't granted becomes reachable from the cloud.

## Decisions so far

| Topic | Decision |
|---|---|
| Fallback | Automatic: the Mac when it is awake, else the cloud. |
| Billing | Workers Paid (Containers). |
| Synced folder | Only `~/workspace` (the workspace) for now: Markdown notes and other files, a git repo. |
| Sync hub | A Cloudflare Artifacts repo. The Mac and the cloud are both clones. |
| Authorship | Commits are the user's own (their git name and email, plain messages, no PiTerm branding). |
| Conflicts | Merge, never force. Leave conflict markers and tell the user. Rare: the user seldom hand-edits agent notes. |
| Code while asleep | Clone GitHub repos in the sandbox; push a branch for review, never the default branch. |
| R2 mount | Dropped for now: notes go through git. |
| Access | The Mac's `access.jsonc` stays the only authority over the Mac. The cloud machine holds only granted content (the workspace repo, plus GitHub repos the user names). |

## Design

### Two machines, one picked per task

- `ExecutionEnv` factory in `AgentDO` picks the machine **when a run starts**: the Mac runner if its link is alive and
  it answers (one not heard from in the last 5 s gets a cheap call first, and one silent for 5 s more is dropped), else
  the cloud box. The choice is pinned for the whole run (a run hops machines only when its machine goes away: a Mac
  that sleeps mid-run hands the run's next call to the cloud box, and that tool result says what stayed behind), stored with the run, and
  named in every tool result (`[cloud]` / `[mac]`), so the model and the user always know where a file was written.
- The system prompt's machine section stays stable text (prompt caching); it describes both machines and the rule, not
  the current state.
- A run that started on the cloud keeps the cloud even if the Mac wakes mid-run. Every lasting chat (the main chat, a
  thread, a temporary chat, an agent, a coding session; a helper follows the chat that started it) keeps it for later
  runs too, while its work is there (`cloud-task`, `cloud-task:<id>` in storage): a follow-up like "push it" must find
  the clone it made. Only the user ends that (the owner's decision, 2026-11-24): `stay_on_cloud` with `stay=false` asks
  them with a card, and on approval the hand-off (`src/cloud/handoff.ts`) carries what exists only on the cloud machine
  into `~/workspace/pi-term/handoff/<time>/` and syncs it before the chat moves (a failure keeps it there; `force=true`
  asks again and moves without it; no card is asked while nothing could be copied, and that counts as such a failure). The
  card names the copy as the whole machine's work, every chat's: nothing records which chat made what on the machine, so
  scoping it to the moving chat isn't possible. The hand-off holds new cloud calls and lets running ones finish
  (`holdingCloud`), waits for the machine's restore (`restoreMissing`), and counts only once the runner confirms the pushed
  repo holds each file it wrote (the notes frame's `expect`). Otherwise it ends after 24 h without a cloud tool call of the chat's own (what it left stays in the saved
  `~/cloud`, and the chat is told); there is no cap since the task went there. An agent's scheduled check neither starts
  nor keeps its task, so one check while the Mac slept doesn't send every later one to the cloud machine. A chat's
  first result on the other machine says why it moved and what is not there; `stay=true` goes back, from the next tool
  call. A late approval of a call asked on the Mac, in a chat whose work went to the cloud since, runs nothing (the agent
  asks again); an approved call runs only on the machine it was asked on. Sticking to it never keeps the box awake between runs: the next run restarts it and restores `~/cloud`. Jobs
  still choose per run.
- The agent is told when the box starts again with a restored `~/cloud` (and when it was saved), and both the agent
  and the app hear when a save failed, so stale work is never mistaken for current.

### The cloud machine (`Box`)

- A Durable Object class with a container (`scheduling_policy: "durable_object"`), in the same Worker as `AgentDO`.
  Sandbox SDK 1.0 means our DO starts the container itself (`ctx.container`); the SDK adds only `Files`, `S3Mount`, and
  `DirectoryBackup`.
- Started lazily on the first tool call of a cloud run, stopped after a few idle minutes. Cold start time comes from
  the spike.
- Implements the same `ExecutionEnv` surface as the runner (file methods + `exec`), so tools don't care which machine
  they're on. File methods go through `Files` (or `exec` if simpler); `exec` streams output like the runner does.
- Same path layout as the Mac: the workspace lives at `/Users/<user>/workspace`, so a path in the transcript means
  the same file on either machine. GitHub clones go under `/Users/<user>/cloud/<owner>/<repo>`.
- Its own allowlist, enforced in `Box` like the runner's: the workspace path (read-write), the cloud clones
  (read-write), temp. Everything else fails with `permission_denied` and the same wording as on the Mac.

### Workspace sync through Artifacts

- One Artifacts repo, `notes` (the name predates the workspace), in namespace `pi-term`. `AgentDO` holds the binding
  and mints short-lived tokens (`createToken(scope, ttl)`; default 1 day, min 60 s, max 1 year).
- **Credentials never sit on disk.** The DO passes a fresh token per sync; git gets it through an `http.extraHeader`
  from the environment, not in the remote URL or a credential store. (Preferred, to verify: the container's outbound
  HTTPS is intercepted by the Worker, which adds the token, so the container never sees it at all.)
- **Cloud side:** on box start, clone or pull. After each tool call that changed something under the workspace path,
  commit (as the user) and push. Push again before the box stops.
- **Mac side (runner):** after each agent write under `~/workspace`, commit and push. On every (re)connect: commit
  anything pending, `git pull --no-rebase`, push. A merge conflict leaves markers, gets committed, and the agent is
  told so it can tell the user.
- **Author identity:** the runner sends the user's `git config user.name/user.email` in its hello; the DO keeps it and
  the cloud commits with it.
- **Bootstrap:** the first sync turns the existing `~/workspace` into a clone of the Artifacts repo (or pushes it as the
  first commit when the repo is empty).

### Coding on GitHub repos while the Mac sleeps

- A GitHub App the user creates and installs on their account, choosing its repos; its private key is a Worker secret.
  The Worker makes hour-long installation tokens from it. Same credential rule as Artifacts: injected per command (or by
  outbound interception), never written to disk. Pushes and pull requests show as the App's bot, so the user can
  review and approve them.
- The agent works on a branch (`pi/<topic>`) and pushes it; it never pushes the default branch. Enforced twice: the
  prompt and the box refuse default-branch pushes, and the user should add a GitHub ruleset protecting the default
  branch (no App or token permission can express "no pushes to main").
- The Mac's clone of the same repo is untouched; the user reviews and merges the branch on GitHub.

### Out of scope here

Self-modification (tiers 1–3), the workspace panel, attachments, and artifacts previews. They build on this but are
separate PRs.

## Beyond `~/workspace`: the `artifact` tool

The workspace is one Artifacts repo; the same namespace holds the agent's own repos through the `artifact` tool
(`src/artifacts/repos.ts`), so a project or a long task keeps its files where a restarted cloud machine cannot lose
them (`~/cloud` is kept as a tarball, but only from its last save) and where they can be read with every machine
asleep. Reads (`list`, `info`, `tree`, `read`, `log`) are answered by the binding in the Worker, so they need no
machine at all; `create` and `delete` round it out, behind an approval (and absent when approvals are off).

Writes are ordinary git, and no credential is ever handed to the model. The agent clones and pushes
`https://artifacts.pi-term/<repo>.git`; that host exists only in the agent's shell, where the runner's git forwarder
(`runner/git-proxy.ts`, the one GitHub traffic already goes through) sends it to the Worker's `/runner/artifacts/`.
There the AgentDO checks the runner's credential and mints a token for that one request (`src/artifacts/git-proxy.ts`:
five minutes; write scope only for a push, read otherwise), and the Worker passes the request on to the repo's real
remote. A write token is minted only while a `git push` the user approved is running and for five minutes after
(`PUSH_WINDOW_MS`; a command that merely mentions `git push`, or a dry run, opens nothing, and a push cancelled or cut
short stops counting as running), so the command check isn't the only gate: a push from a script, which that check can't see, is refused, and with approvals off
every push is. A token that lived in the chat would have reached the model provider, memory, the approval card for the push,
and its push and Telegram notifications; this way it stays in the Worker. A runner older than this doesn't know the
host, so git says it can't resolve it. The `notes` repo is not reachable this way: the runner's workspace sync owns it.

## Spike

Throwaway Worker in `spike/cloud-sandbox/`, deployed as `pi-term-spike`, deleted afterwards. It answers:

1. Can one Worker hold a SQLite DO, a container DO, and an Artifacts binding? (`wrangler deploy --dry-run` already
   accepts the config; this checks it at runtime.)
2. Can the container clone from and push to Artifacts with a minted token, and which credential form works
   (`x:token@`, `token@`, or a Bearer header)?
3. Does the commit carry the user's name and email (read back with `repo.log()`)?
4. Can the Mac clone and pull the same repo with a short-lived token?
5. How long does a cold container take to answer its first command?

Not covered by the spike, verified during the build: outbound HTTPS interception for credential injection, and idle
stop behavior.

### Results (2026-10-06, all five pass)

1. **One Worker:** deployed and ran with the SQLite DO, the container DO, and the Artifacts binding together.
2. **Git auth from the container:** clone and push work with `git -c "http.extraHeader=Authorization: Bearer <token>"`
   (keeps the token out of the remote URL and git config). A token placed raw in the URL fails, because tokens contain
   URL-special characters; URL-encoded it works too, but the header is the one to use.
3. **Authorship:** `repo.log()` shows the commits with the user's name and email as author and committer.
4. **Mac side:** a 10-minute read token from `wrangler artifacts repos issue-token` cloned and pulled the repo with
   the same header form.
5. **Timing:** the first cold start took 7.2 s (image pull); a later cold start took 0.45 s; a warm command 33 ms.

Also learned: `createToken` returns `{ id, plaintext, scope, expiresAt }`; tokens look like `art_v2_…`; the remote is
`https://<account>.artifacts.cloudflare.net/git/<namespace>/<repo>.git`. Error output can echo pieces of a token a URL
parser split off, so tool output must redact tokens (the build will pass them only through the header).

## Implementation notes

- **Phase 1 is built.** The cloud machine is PiTerm's own runner in the container, connecting back to `/runner` as
  runner `cloud`, rather than a second `ExecutionEnv` over the Sandbox SDK. That reuses the runner protocol, liveness,
  streaming, and `access.ts` unchanged; `Box` only starts the container (with a freshly minted runner credential) and
  stops it after 5 idle minutes, asking the AgentDO first whether a run still uses it.
- The harness builds an environment for every model turn, not only for tool calls, so the machine is chosen lazily
  (`DeferredExecutionEnv`) at the first file or command call. A chat turn never starts the container.
- The pin stores the run it belongs to (the run's first input), so the next run chooses again without depending on
  event timing.
- **Starts that fail.** `AgentDO.startCloud` runs one start at a time (a second would revoke the first's credential);
  a caller's abort stops only its own wait. A start that throws, or gets no hello within `cloudTiming.startMs`, is
  recorded in KV (`cloud-start-failed`: when, and the error's first line or "no hello within N s"; cleared once the
  machine is ready) and appended to the offline error. **Up is not ready:** each start stores its credential's stamp
  (`cloud-unrestored`); the first hello with that credential, even one after its start gave up waiting, restores
  `~/cloud` (`readyCloud`), and only once the restore has finished is the stamp dropped, the failure and any mark
  cleared. Until then `startCloud`'s already-up path waits, the agent's calls wait (`gateCloudCall`), `choose` waits
  (so a late hello's machine is used once ready), and saves refuse ("not restored"). A full copy that won't unpack is
  a finished restore: the machine is used with an empty `~/cloud`, the agent is told, `cloud-restore-incomplete` keeps
  saves off the saved copy, and it is not a failed start (no failure, no mark: another start would only find the same
  copy). A restore that throws (half done, perhaps) leaves the machine never used: it is cut off (close code 4003, so
  it does not reconnect), the start counts as failed with the reason "~/cloud could not be restored (…)", a mark
  stays, and the next start replaces the container. A reconnect of a ready machine (same credential) restores nothing.
  A caller already aborted starts nothing; one aborted while a shared start is under way leaves that start running.
  **One start a run** (the user's decision): the pin tells a start that never came up (`up: false`) from a crash; the
  first is never started again by the run (it marked the machine, below), the second keeps its one restart and its
  notice (`restartCloud`). The agent's `cloud_machine` tool (in the `machine` extension, so wherever `stay_on_cloud`
  is) gives `status` (up/starting/stopped and since when, the last failure, the run's pin, the Mac) and `start`
  (absent without a cloud machine, and for an agent whose tool allowlist keeps no machine tool): before any failure,
  it wakes the machine for a run whose tools use it, as a first tool call would; once marked, it asks (`askWake`,
  below). The Box's idle stop and 2-hour limit are unchanged.
- **A failed start marks it unavailable** (the user's decision): when a run's one start fails (or its crash restart,
  or a wake the user approved), `cloud-unavailable` is stored (`at`, `reason`); `bootCloud` stores it itself, so a start
  whose caller was cancelled meanwhile still marks it (unless a newer start replaced its credential, or the machine is
  ready after all). `wouldUseCloud` (the one predicate
  `choose` and `machineOf` share) then picks the cloud machine only for a chat whose work is there (its cloud task;
  strict, the owner's decision of 2026-11-24): `choose` pins it unstarted, and its tools fail with `keptText` (why, that
  its work is there, `cloud_machine` start or `stay_on_cloud` stay=false). Others never pick it, and `restartCloud`
  starts nothing. Chats' cloud tasks are kept, with a notice; a task is written only once a start got the machine up. A
  run pinned to the cloud is repinned to the Mac once it is online only when the chat isn't kept there (`keptOnCloud`:
  no task, and its tools never ran there; `leaveCloud`), and its
  `DeferredExecutionEnv` resolves again at the next call (`moved`), so the move is immediate. With the Mac asleep, both
  envs' offline error is "No machine is available: the cloud machine failed to start at <time> (<reason>) and the
  computer is asleep". Nothing checks it in the background (no alarm, no re-check). The mark goes only when a start
  gets the machine ready, and while it is marked only the user's approval starts it:
- **The wake card.** `cloud_machine start` while marked calls `askWake`, which asks through `Approvals.ask` with a
  record of kind `cloud-wake` (`approval:cloud-wake:<taskId>`, so a rerun of the same tool call finds it; `wake`: the
  mark's `at` and `reason`; no grant, so no "always"). It is announced like other approvals (the `approvals` frame,
  shown in every chat's strip, and a push notification titled "☁ Start the sandbox again?") and decided by
  `POST /approvals/<id>`. One card at a time: a request from any conversation while one is pending waits on that one's
  id (a parked one is reported instead, and nothing is asked); nothing awaits between looking for the pending card and
  storing a new one, so two asking at once share it. Its text (and push) says when it failed, at the user's time zone,
  and why, but not where tools run, which only the card keeps current. The card (`cloudWakeView`, public/app/state.js) says
  when it failed (the device's local time) and why, where tools run meanwhile (the Mac as the device sees it now), and
  that a start takes 2 to 3 minutes, billed; Wake it approves, Not now denies. Approved: one `startCloud` (shared by every
  chat waiting on the card; `cloud-wake-attempt:<id>`, the card's `at`, is stored when the start is asked of the Box,
  just before `cloud.start` with nothing awaited between, or at once when it joins a start that already did, and kept as
  long as the card's record, so a rerun of the call after a restart finds its approval spent, however many wakes came
  since: it joins a start still under way, or reports the failure, and starts nothing. A start that ends before that,
  a restart while its credential is minted, say, or a call cancelled first, spends nothing, and the call run again
  makes its one start); ready, `readyCloud` clears the mark and
  `backOnCloud` repins this run to the cloud machine when it needs it (the Mac asleep), else says later runs use it
  (ready counts even if the start then reports an error). A start that fails renews the mark (`at`, `reason`) and
  returns: nothing retries, and a new card comes only when the agent asks again. A failed start marks the machine
  only if its credential is still the current one and the machine is not ready (`markFailedStart`), whoever notices
  the failure (`bootCloud`, `choose`, `restartCloud`, `askWake`). Denied: nothing starts, the mark
  stays. A scheduled job can't ask (it is told to say so). Unanswered within `approvalTiming.waitMs`, the card parks
  for a lasting chat (main, thread, agent) as other approvals do; approving it later starts the chat again
  (`resumeApproved`), telling the agent to call `cloud_machine start`, whose ask goes through at once, with no second card (the
  resume record matches the call's digest; its approved record keeps the parked card's id and `at`, `resumedFrom`), so
  that is still one start: the rerun and the parked call (run again after a restart) both spend the parked card's
  `cloud-wake-attempt:<id>`, kept while either record is (`Approvals.holds`): the parked card, decided first, is pruned
  first, and the rerun run again after that still finds the start made. The second crash in a run (its one restart
  spent) is not a failed start and marks nothing.
- In the container, `access.jsonc` uses `"shell": "container"` (no macOS sandbox there) and `"shellUser": "agent"`:
  the runner runs as root, commands as `agent`, which cannot read `/proc/1/environ` or the runner's state folder.
  `~/workspace` and `~/cloud` are setgid `root:agent` with umask 002, so files either side creates stay editable by
  both.
- The test pool's bundled wrangler (4.124) rejects DO-managed containers, so `vitest.config.ts` loads `wrangler.jsonc`
  without `containers` and the `BOX` binding; tests use a fake cloud machine.

- **Phase 2 is built.** Workspace sync lives in the runner (`runner/notes.ts`), so the Mac and the cloud machine run the
  same code. The AgentDO only hands out credentials (an hour-long Artifacts write token, and the user's git identity
  from the Mac's hello) and, after a push, asks the other connected machine to pull.
  - The git directory is in the runner's protected state folder (`~/.config/pi-term/notes.git` on the Mac,
    `/var/lib/pi-term/notes.git` in the container), not `~/workspace/.git`: the agent can write `~/workspace`, and a
    hook or config it planted there would run with the runner's rights (root, in the container). Hooks are off
    regardless.
  - The token reaches git only through its environment (`GIT_CONFIG_*`), never arguments (other users can read those)
    or disk.
  - Triggers: on connect and on the agent's nudge (fetch, merge, push); after any write or command, a local check that
    commits and pushes only if something changed (no network otherwise); every 15 minutes while connected. A tool
    call waits (up to 30 s) for a sync in progress, so it sees freshly pulled files.
  - Conflicts: the merge is finished with both sides between markers, the agent gets a notice in its next tool result,
    and clients show it.
  - Merges run without touching the folder (`git merge-tree`, then only the changed files are checked out), so the
    access rules hold: a path the agent may not write on that machine is neither uploaded nor written by a pull, and
    the repo keeps its copy there. A workspace folder the agent may not write is not synced on that machine.
  - A pull never writes over what changed here after its commit (2026-12-22; commands and the user's editor don't wait
    for a sync, and the fetch takes a while): just before writing, a path that a commit made now would take stops the
    pull, which commits it and merges again, up to three times, then fails and retries later. A file no commit takes
    (too large, a video, in a skipped folder) that was changed here is left as it is, and the repo keeps the other
    machine's version.
    What stays: something written while the pull's own writes are under way (milliseconds, more for a large pull), and
    the agent's `write` (and `edit`, between its read and its write), which replaces a whole file, so one based on a
    read older than a pull still drops what the pull brought.
  - Before an idle stop, the Box asks the cloud machine to push its workspace and waits for its confirmation
    (asking again each minute, up to 5 times). If the last try fails, the machine copies what the repo lacks into
    `~/cloud/recovered-notes/<time>/` (at most 200 MB a stop and 500 MB in all, through the confined file helper)
    before the stop's save of `~/cloud`, and the agent tells the user where it is and how much was kept; also in an
    Artifacts outage (a keep-only frame, without credentials). It says changes may be lost when nothing could be kept,
    the machine didn't answer, the save failed, or `CLOUD_WORKSPACE` is off; nothing when nothing was unpushed. A stop
    cut off before its save finished is redone once by its successor alarm; a touch during a stop ends it without a
    destroy. A failed sync is retried after 30 s, backing off to 5 minutes.
  - Every git command has a timeout (network 15 minutes, behind git's own low-speed limit; workspace-wide commands such as add 15 minutes, other local ones 1 minute), and the
    runner's media transfers have their own, so a stalled network fails a sync rather than holding it (and every tool
    call waiting on it) forever.
  - A folder in the workspace that is a git repository of its own (a `.git` in it, as the disk says) is never synced
    and is reported: nothing of it is added, a pull writes and deletes nothing in it, and the repo keeps the other
    machine's version there. When it stops being one it is merged back from where it was when it became one (both
    versions kept where both changed). On the cloud machine it counts as unpushed, and a stop's keep copies its bytes.
    git never runs inside one: no gitlink is in the index while `add` runs, every status and diff ignores submodules,
    and fetch and push don't recurse.
  - No credentials are handed out until the Mac has reported the user's git identity, so commits are never anonymous.

## Build phases (each its own commit on this branch, tests first)

1. **Cloud machine:** `Box` DO + container image, `ExecutionEnv` over it, per-run machine pinning, `[cloud]`/`[mac]`
   labels, the cloud allowlist. Tests: the workerd suite with a fake container, plus machine selection.
2. **Notes sync:** Artifacts binding, token minting, cloud-side commit/push, runner-side commit/push/pull, author
   identity in the hello, conflict reporting.
3. **GitHub coding:** GitHub App key secret and installation tokens, clone into the box, branch-only pushes, pull requests.
   Built as a git forwarder in every runner plus a Worker proxy that adds the token and allows only `pi/` branches
   (no HTTPS interception needed, and the Mac uses the same path); see [github-app.md](github-app.md).
4. **Polish:** the web app and `pt` show which machine a run used; README.

## Answered

1. Idle stop after 5 minutes, once the cloud machine's workspace is pushed.
2. Instance size: 2 vCPU, 4 GiB, 8 GB disk, a custom instance type (first `standard-1`, the same with 1/2 vCPU). It
   started as `lite` (1/16 vCPU, 256 MiB), which ran out of memory during `npm ci` of PiTerm itself. Billing is per 10ms
   while running.
3. GitHub access is a GitHub App, not a PAT: its own bot identity, hour-long tokens, repos chosen at install. No
   permission can express "branches only", and personal accounts have no account-wide rulesets, so the Worker itself
   refuses default-branch pushes. Setup: [github-app.md](github-app.md).
