# Multi-device: several machines, several devices

Status: all nine PRs are built: **PR1** (runner registry, #124), **PR2** (per-chat pin, `use_machine`, the fallback card, #314), **PR3** (relay and `claude_code` across machines, #317), **PR4** (UI and `pt` for machines, #318), **PR5** (web pairing, #319), **PR6** (Linux runner, #127), **PR7** (WSL, #315), **PR8** (client devices and smart push, #125) and **PR9** (draft handoff, #316). They are combined on the branch `feat/multi-device-runner` (see "Combined" below), which is not yet merged into main. Started 2026-10-18.

## Goal

Today pi-term knows two machines: the Mac (runner `mac`) and the cloud machine (runner `cloud`), and the policy layer
reads the Mac directly in about twenty places. The transport, auth and liveness already handle any number of runners.
The goal is to run tools on several of the user's own machines at once (macOS, Linux, Windows through WSL), each chat
on one of them, and to treat phones, browsers and `pt` as devices the user is on, so notifications go only where the
user isn't looking and a half-typed message follows them.

## Decisions

| Topic | Decision |
|---|---|
| Machines | Several of the user's own machines run as runners at once, beside the cloud machine. |
| Routing | Each chat (and task) is pinned to one machine and never switches mid-run. A new chat uses the primary machine. The user can move a chat; the agent only with the user's yes. |
| Stays where it started (2026-12-03) | A chat put on one of the user's machines on purpose (the user's move, a move they approved for the agent, a coding session whose first run used it) stays on that machine. While it sleeps, the chat goes nowhere by itself: an attended run asks a card (another awake Personal machine, else the cloud), and a no, no answer, or nobody there leaves it on its machine, whose tools fail until it wakes. A chat with no machine of its own ("Automatic") follows the primary, and still goes to the cloud by itself while the primary sleeps. This replaces the Fallback row for chats put on a machine. |
| Fallback | Pinned machine asleep and another personal machine awake: a card asks "use <machine>?". Approve continues there; deny goes to the cloud; no answer in 2 minutes goes to the cloud. No other machine awake: the cloud. After an approval the chat stays there even when the Mac wakes; the agent is told, and moving back to the primary is free. |
| Agent moves | Every move the agent makes asks the user on a card first, the primary and the cloud included (2026-12-03; it was free to those two). The user's own move from the machine sheet asks nothing more than the sheet does. |
| Trust | Two presets, Personal and Restricted, stored as per-capability toggles. Restricted is tools only: no GitHub, workspace sync, Artifacts, USER.md or relay. |
| Relay | Any machine with a login relays subscription models and runs `claude_code`. Order: the chat's machine, the primary, any other (same account first), then the API chain. The relay machine is independent of the tool machine and sticky per chat. |
| Platforms | macOS, then Linux (systemd, bubblewrap sandbox), then Windows through WSL. |
| Pairing | Both `pt runner-token <id>` and web pairing. Web pairing is a device flow: the machine prints a code and the user approves it in Settings → Add machine. |
| Client devices | Smart notifications (push only to devices not being viewed), a device list in Settings, and draft handoff. "The agent knows your device" is out of scope. |
| Drafts | Text plus references to uploaded files, never photos. Last write wins, and an actively typed composer is never overwritten. |
| Machine ids | `mac` stays the existing machine's id for good; it gets a display name and a separate primary setting. `cloud` is reserved. |
| Projects | Cloud-only in v1: an open project overrides a chat's machine and refuses moves. |
| Jobs | `machine` is `none`, `any` or a machine id. A stored `mac` keeps working. |
| Naming | The sidebar's list is **Machines** (runners); Settings → **Devices** lists browsers, phones and `pt`. |

## Terms

- **Machine**: a runner, where tools run. The user's own machines are paired with a token; the cloud machine is pi-term's
  own and gets a fresh token on each start.
- **Device**: a client (web app, installed PWA, `pt`), where the user reads and types.
- **Primary**: the machine a new chat uses, and the canonical source of git identity, skills ties and quick captures.
  Stored in KV `primary-runner`. Unset, it reads as `mac` when that token exists, else the oldest Personal machine.
- **Caps**: per-machine capabilities, stored on the token. A token with none (every token minted before PR1, `mac`
  included) reads as Personal. The cloud machine keeps its current behaviour.

| Cap | Gates | Personal | Restricted |
|---|---|---|---|
| `workspace` | Workspace sync credentials (`~/workspace` through the `notes` repo), sync nudges, quick captures, the skills listed in the prompt, the folder's sync with the cloud workspace where it is turned on ([workspace-sync.md](workspace-sync.md)) | yes | no |
| `relay` | Relaying subscription models for chats | yes | no |
| `github` | The GitHub App token through the git proxy, CI approvals, the Artifacts push window | yes | no |
| `instructions` | Replacing the standing instructions (USER.md) that the agent follows | yes | no |
| `claudeCode` | Running `claude_code` delegations | yes | no |

A Restricted machine still runs the agent's file and shell tools within its own `access.jsonc`.

## Routing

- **Choice.** At a run's first tool call: the chat's machine if it is awake; else the fallback below; else the cloud.
  One pure `decideMachine(conv, job?)` serves both `choose()` and `machineOf()`, since approvals and push destinations
  rely on the two agreeing.
- **Fallback card.** Pinned machine asleep and another awake Personal machine: the run waits on a card "use <machine>?".
  Approve: the run continues there and the chat stays there, even when the pinned machine wakes. Deny: the cloud. No
  answer in 2 minutes: the cloud. Jobs never get the card; they go straight to the cloud (or wait, for a named machine).
- **Stickiness.** A fallback stays until it expires (the cloud's 1 day idle, 3 days at most). An explicit move by the
  user or the agent never expires.
- **A chat put on a machine stays (2026-12-03).** `staysHome` in `src/runner/routing.ts`: the preference is a pin on
  one of the user's machines (or a fallback from one). Its machine asleep, `decideMachine` asks a card only for an
  attended run, offering another awake Personal machine, else the cloud machine; otherwise the run stays on its own
  machine (`why: "offline"`) and its tools fail with an error that says the chat stays there. The card's no or timeout
  leaves it there too, and a run that loses the machine midway is not moved to the cloud machine (`lostToCloud`). A
  coding session is pinned to the machine its first run uses (`choose`), a pre-token Mac included.
- **Moves.** `use_machine(name | "cloud" | "primary" | "auto")` takes effect from the next run, and always asks the
  user on a card (`moveCard`). With several machines, "primary" pins the chat to the primary; "auto" (the sheet's
  **Automatic**) clears the preference, so the chat follows the primary and goes to the cloud machine by itself while it
  sleeps. With one computer, "primary" is as before (no preference). `stay_on_cloud` stays as an alias; its stay=true
  asks too, unless the chat's work is on the cloud machine already.
- **Prompt.** The machine section lists every paired machine (name, platform, home, grants, primary marker) and no
  online state, so sleep and wake don't break the prompt cache. State changes go into tool-result notices.

## Relay order

Per chat: the chat's machine, then the primary, then any other awake machine with the `relay` cap (same account first),
then the API chain. Sticky per chat and decoupled from the tool machine, since switching accounts loses the prompt cache
and encrypted reasoning replay. `claude_code` resolves its `machine` argument, then the chat's machine, then the
primary, then any awake machine logged in; never the cloud. A resume always goes to the session's machine and fails if
that machine is asleep. Any machine but the chat's and the primary needs the user's approval on a card, as a move does.

## PR plan

Each PR targets main and ships alone. Rules for all of them: hello fields are additive and optional, `?runner` still
defaults to `mac` for old runners, `viaMac` and `macRunner` stay as aliases, and `mac` is never renamed. Order:
1 → (2, 6, 8 in parallel) → 3 → 4 → 5 → 7 → 9.

1. **Runner registry and N-runner plumbing** (built, #124). No behaviour change for one Mac plus cloud: an old runner
   (no `?runner`, old hello, same token file) works as before. Token `name` and `caps` (Personal/Restricted), `rename`
   and `setCaps`, `cloud` reserved, re-minting a connected id refused unless replaced on purpose, revoke cleanup
   (hello, skills, notes-skipped). KV `primary-runner`. Per-runner last-seen (`runner-seen:<id>`, written on hello and
   disconnect). Hello gains `os` and `sandbox`. `runnerStatuses()` and `/runners` list every paired machine with
   name, primary, state (online, asleep, never), os, last seen and restricted. Fixes that need no routing: git identity
   from the primary, notes fan-out to every machine, forget reset for every machine, skills as a union (primary wins a
   tie), captures to any Personal machine, a per-runner Artifacts push window, jobs `machine` as `none | any | <id>`,
   conflict copies instead of markers for USER.md and skills, and multi-runner test helpers.
2. **Per-chat pin, `use_machine` and the fallback card** (built; see "PR2 as built" below). `decideMachine`, a per-chat preference replacing
   `CLOUD_TASK_KEY`, `use_machine`, the N-machine prompt, per-chat notices, "Ran on <name>" labels, cwd reset on a
   move, frozen cloud HOME, helpers inheriting the parent's machine, `resumeApproved` for any machine, `?runner=` on
   `/browse`, `/git` and `/file`, screenshot prefixes. The preference needs states for fallback-pending (card shown,
   source machine recorded) and fallback-approved (source machine recorded, so the agent can be told and move back),
   and `machineOf()` must account for a pending card so a late approval runs where the card said.
3. **Relay and `claude_code` across machines** (built; see "PR3 as built" below). sessionId-to-conversation map, ordered candidates, a fast-fail relay
   timeout, structured fallback reasons, `relayedBy`, hello `claudeCode` and `relayAccounts`, the `claude_code`
   resolver with resume pinned to its machine, `machine` on usage rows.
4. **UI and `pt` for machines** (built; see "PR4 as built" below). Sidebar Machines list, machine chip and sheet (move chat, set primary), server-sent
   relay path, copy without "Mac", media tagged with its machine, multi-machine `/git`, `pt machines` and `/machine`.
5. **Web pairing** (built; see "PR5 as built" below). The device-flow claim endpoint (outside Access, rate-limited, single use, 10-minute codes),
   Settings → Add machine with caps presets, a runner that starts unpaired and keeps `runner.json` with no `mac`
   default, `pt pair`, `install.sh --pair`.
6. **Linux runner** (built, #127; the README's Linux section). bubblewrap backend from `AccessPolicy`, per-platform system and deny lists, exec gate, the file
   helper no longer unconfined off macOS, systemd user unit with linger, a bwrap probe. `claude_code` works on Linux
   after this.
7. **WSL** (built, #315; the README's Windows (WSL) section; not yet run on a real WSL 2). Detection, `/mnt` denied unless granted, interop blocked, keep-alive notes, ext4 checks. Needs a real WSL2.
8. **Client devices and smart push** (built, #125). Device ids on `/client`, presence through visibility and heartbeat freshness,
   a devices store with names, push suppressed per device being viewed, Settings → Devices, Telegram as a channel.
9. **Draft handoff** (built, #316). Per-chat drafts on the server, broadcast to other devices, a "Newer draft from <device>" chip.

## PR2 as built

- **One decision.** `src/runner/routing.ts` `decideMachine` is pure; `choose()` and `machineOf()` both read it (src/agent-do.ts
  `decide`). `choose()` also checks a machine that looks connected before it uses it, as it always checked the Mac.
- **The preference** (`machine-pref`, `machine-pref:<id>`, replacing `cloud-task`): `pin` (a move by the user or the agent,
  never expires), `pending` (a fallback card is shown: its id and the machine it falls back from) and `fallback` (where the
  chat went, the machine it came from, and whether that was itself a pin, which comes back when the fallback ends). A
  `cloud-task` from before is read once at start as a fallback to the cloud machine from the Mac.
- **Expiry.** A fallback to another machine: a day unused, three days at most. A fallback to the cloud machine: a day
  unused and no cap, as the owner decided after this plan was written (the 72 h cap was dropped on purpose; a test pins it).
- **The card** waits two minutes (`fallbackTiming.cardMs`) and is denied, not parked, when nobody answers: approving it
  later would move a chat that has carried on elsewhere. While it waits, `machineOf()` answers with the card's machine, so a
  call approved meanwhile (and its late approval's rerun) runs where the run goes once the card is approved, even if the
  chat's own machine wakes meanwhile. The card belongs to its run: a Stop withdraws it (one asked once an approved call may
  go too), a card another run left is never taken as an answer (nor counts as waiting: the chat's own machine, awake, wins
  over it), and one past its wait drops out of the app. A move made while it waits stands, and a machine that slept
  before the user approved is not used. Jobs, an agent's scheduled checks, runs an integration's watch woke, and helpers
  never get it, and neither does a run whose machine went away midway: it goes to the cloud machine, never to another of
  the user's machines. A helper that chooses its machine while its chat's run has used none yet has that run choose first
  (its card included), and follows it.
- **Moves.** `use_machine` takes effect from the next run, or from the next tool call when this run hasn't used a machine
  yet (nothing is left behind then). Off the cloud machine it is the user's move with its hand-off, whatever the target,
  as `stay_on_cloud stay=false` was: the plan's "free to the primary" is read as needing no trust approval, not as
  skipping the hand-off. Once the hand-off is done the run moves too, at its next tool call, as `stay_on_cloud stay=false`
  does: the hand-off carried what the run made there, and what it made after would stay behind. While the run's own cloud
  start is under way (or its machine went away and it is headed there), a move off is refused until the run has used the
  machine, when it is the hand-off: a plain move then would leave that run's work behind. `stay_on_cloud` keeps its own
  timing (the next tool call). A run an integration's watch woke can't move the chat (`stay_on_cloud stay=true`
  included), and a coding session never goes to a Restricted machine, off the cloud machine included. A move denies a
  fallback card still waiting. A card's approval covers only that card: a plain move's doesn't approve a hand-off to the
  same machine, nor a move to a machine that has become Restricted since.
- **Revoke.** Pins, moves and cards naming the removed machine go (calls asked on it too); a chat that fell back from
  it to another machine, the cloud machine included, stays there, now counted as from the primary.
- **A new chat** has no preference and follows the primary: changing the primary moves such chats from their next run.
- **Text.** With one machine of the user's, every prompt and notice reads as before ("the user's computer"); names appear
  once two are paired.

## PR3 as built

- **One order.** `src/runner/relay-route.ts` `relayOrder` is pure: the machine that answered the chat's last relayed
  request while it still serves the model (sticky, KV `relay-by:<provider session>`, with its account tag), then the
  chat's machine (`workMachine`), the primary, then any other machine that serves it, those on the same account as the
  sticky one (else the chat's machine's, else the primary's) first. A machine without the `relay` cap and the cloud
  machine are never in it. After them, the API chain. `claudeCodeOrder` is the same for `claude_code`.
- **Which chat a request is.** A relayed request carries only pi-durable's provider session id. The usage extension,
  which every conversation has, notes each conversation's session before every request and after every answer, into
  a map kept in memory (`relaySessions`). A new conversation has its session from creation, so even its first request is
  known, and a compaction's too; only one that a restart cut off while it waited for its summary is not, and it
  starts at the primary.
- **Fast fail.** Each machine is checked before its request (`RunnerLink.check`, answered within 5 s or given up on),
  and a request that has heard nothing in `relayTiming.firstEventMs` (10 s) checks the machine again; a machine that
  doesn't answer is given up on and the next one, or the API chain, answers.
- **What the user sees.** A fallback's stamp keeps its text `reasons` and adds `why`: `{ model, code, machine?, detail? }`
  with `no-relay`, `asleep`, `timeout`, `failed` or `unavailable`. Every relayed message carries `relayedBy` (its runner
  id), which the usage ledger keeps as the row's `machine` and the app's model divider names with two or more machines.
  A second machine relaying the same model is not a fallback, so its answer has no `fallback` stamp. Sign-ins in the
  picker read as working when any machine that may relay reports them working, else as the first report (the primary's).
- **Hello.** `claudeCode` (`ok`, `signed-out`, `other`, `missing`, from `claude auth status` with the environment
  commands get, access.jsonc's `shellEnv` included) and `relayAccounts` (per provider, a 16-character hash of the
  ChatGPT account id in the login's token; none for an API key). Both are optional, also ride on the `relay` frame, and
  are rechecked with the sign-ins (on `auth.json` changes and every five minutes). A runner that doesn't send them is
  treated as before.
- **`claude_code`** takes `machine`. A resume goes to the machine its session ran on (KV `claude-session:<id>`, written
  from each run's result; an id that isn't 1–64 letters, digits, `-` or `_` is refused or not recorded); a session from
  before this was recorded ran on the Mac. A machine whose hello says Claude Code isn't signed in is passed over for
  one that is, and, named, the tool says why. The chat's machine and the primary are the exception: they are tried last
  whatever their hello said, and their command checks the login itself, since the hello is rechecked only every five
  minutes and a `claude /login` doesn't reach it sooner. So one Mac behaves as before PR3. One too old to say is tried.
  On a machine that is neither the chat's nor the primary (named, a fallback, or a resume's), the call asks the user on
  a card first (`claude-code-machine:<task>:<machine>`, never kept for a late answer, withdrawn on Stop), as
  `use_machine`'s move there does. The card names the folder and the start of the task, and once approved the machine
  is checked again (still Personal, still answering). The chat's machine counts only as the user approved it: a fallback
  card still waiting (`pending`) doesn't make its machine the chat's. A run nobody can be asked in (an agent's scheduled
  check, a job) or one an integration's watch woke is refused there instead, and the card in an untrusted run says so.
  A failure the command reports names the machine it ran on once two are paired ("the Mac" with one).
- **Generalised from the Mac:** `relayServes` (was `macServes`), `AgentCaps.machineConnected` (`macConnected` kept as an
  alias) on the hello or new models of any machine that may relay, sign-ins, and `claude_code`. With one Mac and the
  cloud machine, every order collapses to the Mac and then the API chain, and every message reads as before.
- **Sticky per provider.** A chat's relay choice is kept per provider (`relay-by:<session>:<provider>`): each is its own
  login with its own cache and account tag, so a turn on another provider neither moves it nor decides its account.
- **Cleanup.** Revoking a machine drops the chats' relay choices naming it; its Claude Code sessions are kept, so a resume
  says the machine is gone. The daily upkeep lets both go after 30 days unused.
- **Not here (PR4):** the server-sent relay path and the picker's copy still say "Mac". The app's prediction counts any
  online Personal machine listing the model as relaying it.

## PR4 as built

- **The chat's machine, from the server.** Each socket is sent a `machine` frame for the chat it watches (src/clients.ts
  `ChatMachine`): where its next run's tools go (decideMachine, with nobody to answer a card), its own machine, where its
  work is (`workMachine`), how it got there, why it can't move (an open project, a helper, an agent without files and
  shell, which has no use_machine to move back with), whether it is a coding session,
  whether its work is on the cloud machine, and, for each relayed model the picker offers, the machine the relay order
  asks first for this chat, or null. It is sent on attach, with every `runners` frame, and after each `summaries` build
  (a run started or ended, a message landed), when a project opens or closes, after the agent's use_machine or
  stay_on_cloud, and when a run's machine choice writes the chat's preference (a fallback card asked or answered, the
  cloud machine up), only when it changed. `GET /conversations/<id>/machine` answers the same.
- **Server-sent relay path.** The app's `answerPath` reads the frame's `relay` and stops guessing; a server too old to
  send it is predicted as before. Restricted machines and the cloud machine never appear, as relayOrder never names them.
- **The user's move** (`POST /conversations/<id>/machine {machine, approved?}`, `moveChat`) calls use_machine's own
  `useMachine` with `byUser`: its refusals and trust rules, no card (the sheet asked), and the agent's next notice says
  "the user moved it there in the app". A move use_machine would ask a card for (not the primary, not the cloud machine)
  answers its question (`ask`) until sent with `approved`. With only Restricted machines paired there is no primary, so
  every move to one of them asks, and says it is Restricted. An agent's scheduled check or a watch-woken run under way
  doesn't refuse the user's move (it refuses only the run's own use_machine). Off the cloud machine the hand-off must
  run in a run (releaseCloud copies the machine's work, under a card), so the route asks the agent to call use_machine,
  as a late approval's rerun does; only where the chat's work is kept on the cloud machine (its preference: the frame's
  `handoff`), and only to a machine awake (one asleep is refused at once, and the sheet doesn't offer it). A run under
  way on the cloud machine that keeps nothing there (an agent's scheduled check, a cloud machine that keeps nothing, a
  start that failed) finishes there, and the move is the next run's, which nothing in that run overwrites. An attended
  run whose cloud start is still under way keeps the chat's work there once it is up, so a move then is refused for the
  minute it takes ("try again"), and is the hand-off after. The agent's use_machine is refused then by the same rule
  (`cloudStarting`, one predicate for both), so neither move is written during the start; `choose()` still keeps a move
  made in the short window after the start comes up rather than write its fallback over it. The app is never told a
  move happened that a run then undoes. The primary is
  `PATCH /runner-tokens {primary: true}` from PR1.
- **Machines list.** The sidebar pill's flyout is headed Machines (Settings → Devices is PR8's, beside Settings → Machines). With one machine of the
  user's each row is as before; with several it adds Primary and Restricted tags, platform and "last seen". "Never
  connected" is said as such. The Mac reads as asleep when it isn't paired only while no other machine of the user's is.
- **Chip and sheet.** Only with several machines, in the chips' row above the composer; the sheet lists the user's
  machines and, when a chat can be kept there, the cloud machine; Make primary on each Personal machine.
- **Copy.** "via Mac", "Mac asleep", "not on Mac", sign-in notes, the empty main chat, capture toasts, Files' empty state,
  Projects' "Mac" label and an agent's "When the Mac sleeps" name the machine, or say "your machines", once several are
  paired; with one they read as before.
- **Media.** A `/file?runner=` embed is the machine's media in the app (its failure names the machine). Files lists a
  machine's folders and then reads and opens files from that machine (`/browse` says `runnerId`).
- **Multi-machine `/git`.** With several machines and no `?runner=`, `/git` adds `name` and `others` (each other awake
  machine's clones). The project page names the machine ("Active on <name>", the unnamed Mac as "Mac"), once a machine
  and only while it is online, and lists the repo's other checkouts.
- **Usage.** `report().machines` sums calls by the row's `machine`; Usage shows By machine beside By source with several.
- **`pt`.** `pt machines [primary <m> | move <m> [--yes]]`, and `/machine [<m> [--yes]]` while attached; the status line
  names the chat's machine with several: its first line waits for the chat's `machine` frame, and a frame that
  changes the line prints it again.
- **Not here:** a picture the agent embeds by a bare path (not a screenshot) is still read from the main chat's machine
  first (`fileRunners`), since the message doesn't say which machine its run used.

## PR5 as built

- **The flow.** `src/runner/pairing.ts`. The machine claims on `POST /runner/pair` (public, under the `/runner` Access
  bypass, so the owner adds no Access app) with its hostname and platform, gets a code and a 256-bit secret, and asks
  on `POST /runner/pair/poll` every 5 s. The user checks the code (`POST /pairing/check`: what the machine said, its
  address and country, and the user's own), then approves it with a name and a preset, or refuses it. The credential
  is minted when the machine next asks, and the claim is removed in the same step, so it is given out once and never
  stored or shown in a browser.
- **Codes.** Eight Crockford base32 characters (`ABCD-2345`, 40 bits); O, I and L read as 0, 1, 1. Ten minutes from
  the claim, approved or not; the alarm sweeps expired claims, and nothing else of a claim is kept. Only the secret's
  hash is stored. Before approval the machine learns only `pending`; every claim that isn't live is the same `gone`.
- **Limits.** 20 claims waiting at once, 5 per network (CF-Connecting-IP, counted by its IPv4 /24 or its IPv6 /48: one
  host can use its whole /64, and a home or server is often given a /56 or a /48); after 10 codes that match nothing in a 10 minute window, no code is looked up, approved or
  refused until it ends. A machine asking faster than its interval is told to slow down. The claim gives `expiresIn`
  as well as `expiresAt`, and the runner times its wait by its own clock from it, so a clock off the Worker's neither
  gives up at once nor waits for ever.
- **The public routes.** `/runner/pair` and `/runner/pair/poll` take only the runner's request: a POST of
  `application/json` (at most 4 KB, read no further) with no browser Origin or Sec-Fetch-Site. The Worker checks this
  before the root AgentDO is woken, and the AgentDO checks it again. So a page the user visits can't use up the claims
  allowed from the user's address with no-cors POSTs, and a long chunked body can't fill the object's memory. Four
  networks (four IPv4 /24s, or four IPv6 /48s) can still fill the 20, and keep them filled by claiming again every 10
  minutes; the user can still pair with `pt runner-token` then. No per-network limit can stop that, since a claim is
  anonymous by design, and a higher global cap would give a guessed code more claims to land on. No Cloudflare rate
  limiting binding or WAF rule is used (the project has none). The full fix would be a short-lived ticket from Settings
  that the machine presents with its claim, which changes the flow.
- **Trust.** The preset has no default. A claim's id, name, preset or caps fields are dropped: only the user sets them.
  An id already paired is replaced only with `replace` (the app's "Replace and approve", `pt pair --replace`), whether
  or not it is connected. The approval records the stamp of the credential it replaces (none for a new machine), and
  the collection mints only while that is still the current one, checked in the same step as the write: a machine
  paired, re-minted or removed between approval and collection stays so, and the machine is told to pair again.
  An approved code not yet collected also gives way to every later change the user makes to its id: removing the
  machine (`DELETE /runner-tokens`, even for a machine approved as new, which has no credential to revoke yet; the
  answer then says `cancelled`), minting it (`pt runner-token`), changing its name, preset or primary (`PATCH`), or
  approving another code as it (a pairing that stopped before it collected doesn't hold the name). The code is dropped
  and its machine is told it is gone. `cloud` is refused. The approval routes take only `application/json` and refuse
  a browser request whose Origin isn't this origin or whose Sec-Fetch-Site isn't same-origin or none (none comes only
  with a navigation the user starts, which can't send JSON): the Access cookie is SameSite=Lax, which a same-site page
  (the apps host) would otherwise send with a form's POST.
- **Runner.** `runner/pair.ts`. `runner.json` (id, name, and the Worker and agent when not the defaults) beside
  `runner-token`; the environment still wins. A `runner-token` with no `runner.json` is `mac`, as before. Neither: the
  runner exits saying how to pair, with no `mac` default. `--pair` refuses a state dir that already holds either file
  (a dotfile-synced `~/.config/pi-term` would otherwise hand one machine's credential to the others), and writes
  `runner.json` before the credential, so a crash between them never leaves a credential that reads as the Mac's.
  `pt runner-token` keeps an existing `runner.json` naming the id it minted.
- **`pt pair <code> --personal|--restricted [--name] [--id] [--replace] [--yes]`**, and **`install.sh --pair`**, which
  pairs and then installs, the plist naming `runner.json`'s machine and Worker.
- **Settings → Machines** (General) lists the user's machines and opens Add machine.
- **With #127 (Linux runner).** Its `install.sh` takes a positional name and requires one on Linux. Combined, the id is
  the name, else PI_TERM_RUNNER, else `runner.json`'s, else `mac` on macOS only; `--pair` runs before that and before
  the credential check, so `install.sh --pair` needs no name on Linux (and refuses one: the approval names the machine).

## Combined (`feat/multi-device-runner`)

What joining the machines line (PR1–PR5), the Linux line (PR6, PR7) and the devices line (PR8, PR9) changed:

- **Which machine a runner is.** `runner/pair.ts` `identity()`: the environment, then `runner.json`, then `mac` for a
  bare `runner-token` on macOS only. Off macOS a bare credential with no PI_TERM_RUNNER doesn't start (it would connect
  as the Mac and evict it). An unpaired runner exits 78 (EX_CONFIG), which the systemd unit doesn't restart.
- **The hello.** `os` is `runner/platform.ts` `runnerOs()`: `wsl` under WSL, `linux` in a container even on a WSL
  kernel. `sandbox` is `runnerSandbox()`: `seatbelt` on macOS, `container` where access.jsonc says (the cloud machine),
  `bwrap` on Linux and WSL while bubblewrap can run (`sandboxUnavailable()` is undefined), else `none`.
- **Pairing a Linux or WSL machine.** `./runner/install.sh --pair` (no name) pairs, then installs the systemd unit as
  the machine the approval named; or `pt runner-token <name>` on that machine and `./runner/install.sh <name>`.
- **Claude Code on WSL.** PR3's `claude auth status` check drops the Windows folders from PATH, as commands get it.
- **Settings.** General has Machines (PR5, with Add machine) and then Devices (PR8). The sidebar pill is Machines.
- **Sandbox tools on Linux and WSL.** Nobody installs bubblewrap or passt by hand any more. `runner/access.ts`
  `probeSandbox()` tries the machine's `bwrap` and `pasta` (from the PATH; every place on the way to one root's and
  writable by no one else, none in the working directory, in a folder commands may write, or on a Windows drive), then
  pi-term's static builds in `~/.local/share/pi-term/sandbox-tools/<version>/` (`runner/sandbox-tools.ts` checks owner
  and mode from / down, symlinks and the sha256 `runner/sandbox-tools.json` pins, and runs the checked bytes from a 700
  folder in the state folder, whose every folder it checks the same way), takes the first that works and logs which.
  `install.sh` downloads them (`--sandbox-tools=auto|system|bundled`) and asks the runner's own probe which copies it
  will use (`runner/sandbox-probe.ts`); `.github/workflows/sandbox-tools.yml` builds and publishes them. On Ubuntu
  23.10+ AppArmor blocks any copy in a user's folder, so install.sh prints one sudo command that installs the
  `pi-term-sandbox` .deb from a copy only root can write, checked first (Debian's bubblewrap and passt, plus narrow
  AppArmor profiles; pasta hands commands to bubblewrap's profile by a safe `Px` exec).

## Versions

The Worker deploys on every merge and machines do not (docs/pt-cli/phase-1.md, section 3). `src/runner/versions.ts` holds
what the Worker still works with; tests change it.

- **The hello** carries the runner's version and `protocol` (`PROTOCOL` in `src/runner/protocol.ts`). No number, or none
  that makes sense, is 0. Hellos stored before there were numbers load as they are.
- **`versions.minProtocol`** is 0 now, so every machine in use works. A machine below it stays connected but has no
  `link()` in the AgentDO, the one way to use a machine: routing, fallback cards, relay, claude_code, files, captures, jobs,
  checks and screenshots all see it as asleep. Of what it sends, only its hello is read, and its own requests (skills,
  media, git) are refused. Until its hello, the `protocol` in the URL it connects with counts, not its last hello.
  `connection()` is the connection itself, for listing the machine and for its credential.
- **It shows as Needs update** in Settings, the machine sheet, the Machines list, `pt machines` and `pt status` (`needsUpdate`, still
  `state: "asleep"` for clients that don't know it). The agent's prompt and errors, skipped jobs
  and the line on a chat's machine say so instead of "asleep".
- **The cloud machine** below it is cut off (4003, which ends its runner) and its start fails at once with the reason, as
  one whose ~/cloud won't restore. Nothing can be asked of it, a save included. So `minProtocol` must never rise before the
  deployed image is new enough.
- **Close code 4004**, update required: a runner logs it once and tries again every 15 minutes. The Worker doesn't send it
  to runners yet. A `pt` older than `versions.minPt` gets it with the words to print, and exits 1.
- **The newest release** is `cli/release.json`, committed after publishing one; `"version": null` until then. A machine on an
  older one is listed with it (`newVersion`) and `pt update`, never one on a dev version (`0.0.0-dev…`), nor the cloud machine.

## Risks

- **Trust widens with pairing.** Every token gets GitHub, workspace, Artifacts and USER.md power, and minting `cloud`
  would hijack the cloud runner. Caps, the reserved id and the re-mint guard land in PR1, before web pairing (PR5).
- **Linux ran unconfined before PR6.** Off macOS and outside the container the file helper had no kernel sandbox; PR6
  confines it under bubblewrap and refuses shell and file tools when bubblewrap can't run. Under WSL, interop and
  `/mnt/c` escape a Linux sandbox (PR7 closes both). Ubuntu 23.10 and later block bwrap and pasta until the pi-term-sandbox package's AppArmor profiles are in (install.sh prints the one sudo command).
- **Paths are per machine.** cwd, embedded media, screenshots and the cloud's "same home" point at the wrong file after
  a move unless media is tagged with its machine and the cloud HOME is frozen.
- **Prompt cache.** Online state or verbose grants for N machines in the prompt would break the cache on every sleep
  or wake; per-turn size is the main cost driver.
- **Prediction drift.** `machineOf()` and `choose()` must agree, or late approvals re-ask or run on the wrong machine.
- **Relay.** A machine that just slept looks alive for up to 70 s. Switching accounts loses the cache. A login copied
  between machines rotates the refresh token and signs the other out: log in separately on each.
- **Workspace divergence.** Offline edits on two machines would commit conflict markers into USER.md and skills, which
  go straight into the prompt. macOS is case-insensitive and Linux is not.
- **Stale state after removal.** Hellos, skills, pins, preferences, jobs and approvals naming a removed machine must be
  cleaned up on revoke.
- **Duplicate identities.** The `mac` default in the runner, `install.sh` and `pt`, or a dotfile-synced
  `~/.config/pi-term`, makes two machines evict each other in a loop.
- **Availability.** systemd user units stop at logout without linger and WSL stops when idle, so those machines will
  often look asleep.
- **Push presence.** A dead or hibernated socket counted as viewing before PR8; presence now uses visibility and heartbeat
  freshness (90 s).
- **Version skew.** The Worker deploys on merge; runners update by hand. Protocol changes stay additive where they can, and
  `versions.minProtocol` rises only one release after the change that needs it (Versions, above).
