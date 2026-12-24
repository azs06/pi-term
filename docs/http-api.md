# HTTP API

This guide summarizes the primary client API. Internal routes are also used by the clients and services. Owner endpoints use verified Cloudflare Access identity or the configured bearer token in bearer mode. Runner connections use machine credentials, webhooks use provider-specific verification, and public shared-file links intentionally allow access without owner credentials. See [authentication](auth.md).

| Route | |
|---|---|
| `POST /submit` `{text, requestId?, steer?}` | Durably admit input. Returns `{submissionId, conversationId}`. Retrying with the same `requestId` returns the same submission. `?conversation=<id>` sends it to a thread (also on `/configure` and `/context`); none means the main chat. |
| `GET /wait?submission=<id>` | Resolves when the submission settles. |
| `GET /context` | The model context of the next request. |
| `GET /inspect` | Unfinished tasks and submissions. |
| `POST /configure` `{model?: {provider, modelId}, thinkingLevel?}` | Change the root conversation's model, e.g. `{"provider":"openai","modelId":"gpt-6.1-sol"}`. |
| `GET /models`; `PATCH /models` `{models: {"<provider>/<modelId>": true \| false}}` | The models this deployment has, `{models: [{value, label, off?, …}]}`; turn some on or off for the pickers ([models](models.md#which-models-the-pickers-offer)). The ones not named stay as they are; at least one stays on. |
| `GET /conversations?limit=&cursor=`; `GET /conversations?q=` | The threads, pinned first then most recent, `{conversations: [{id, kind, title, model, thinkingLevel, updatedAt, pinned, busy}], next?}`; with `q`, matches in their words `{results: [{conversationId, title, entryId, snippet, at}]}`. |
| `POST /conversations` `{kind: "thread", model?, thinkingLevel?}` | Start a thread (on the main chat's model unless given). Returns it. |
| `PATCH /conversations/<id>` `{title?, pinned?}`; `DELETE /conversations/<id>` | Rename or pin a thread; delete one (hidden at once, purged later). |
| `GET /conversations/<id\|main>/machine`; `POST` `{machine, approved?}` | Where a chat's tools run, and who relays its models (`{machine, machines}`); the user's move of it (`machine`: an id, a name, `primary` or `cloud`). A move use_machine would ask a card for answers `{ask: {what, detail}}` until it is sent with `approved`; a move off the cloud machine asks the agent to make it (202 `{handoff: true}`). Refusals are 409 with the reason. |
| `GET /file?path=<path>[&runner=<id>]` | An image, video, or audio file from a connected machine: the one `runner` names, else the Mac first (the cloud machine first for a path in `~/cloud`, or while Main works there; with several machines, the one machine whose home holds the path, then Main's machine), then the other running machines when the first has no such file or may not read it. The runner's access rules apply. Read in 4 MB slices: a `Range` request gets one slice (players seek this way), a plain request streams the whole file. |
| `GET /files/<id>/<name>` | A file the agent shared (supports `Range`). |
| `GET/POST/DELETE /share/<id>` | Whether a shared file has a public link; make one (`{public: true, url}`); remove it. |
| `GET /apps/<name>/pdf` | An app's current version as an A4 PDF attachment, rendered by Browser Run ([apps](apps.md#download-as-pdf)). 404 no such app, 400 a demo, 501 no `BROWSER` binding, 429/502/504 the render failed (`{error}` says why). |
| `GET /s/<id>/<name>` | A shared file's public link: open to anyone while it is public, no sign-in. |
| `GET /git[?runner=<id>]` | `{machine, runnerId, repos}` (with several machines and no `runner`, also `name` and `others: [{runnerId, name, repos}]`, the other awake machines' clones): for each git repo in the agent's folders on the machine `runner` names (else the main chat's machine, then the Mac, the other machines and the cloud machine, the first connected), `{path, branch, upstream, ahead, behind, changes: [{code, path}], more}`. Read-only (`git --no-optional-locks status`) through the sandboxed shell. |
| `GET /git?repo=<repo>&path=<file>` | That file's diff against HEAD (an untracked file as all added), up to 200 KB, read-only: `{diff, cut}`. The git bar opens it when a changed file is tapped. |
| `GET /git?session=<id>&scope=branch\|uncommitted[&path=<file>]` | A coding session's changes, for its Changes panel: `{branch, base, scope, source, machine?, files: [{code, path, added?, removed?}], more}`, or with `path` that file's diff `{diff, cut}`. Branch compares with where the branch left its base, uncommitted with HEAD. Read from its checkout on the machine its work is on, else where it last ran, else the others (none is started), else for branch from GitHub's compare of the pushed branch. |
| `GET /jobs` | Scheduled jobs, today's spend, and the daily cap. |
| `POST /jobs` `{title, prompt, schedule: {every} \| {daily, days?}, gate?: {url} \| {github}, machine?, id?}` | Create a job (or, with `id`, change one). The user's own request needs no confirmation. |
| `POST /jobs/<id>/pause`, `/resume`, `/run`; `DELETE /jobs/<id>` | Pause, resume, run now (gated and capped), or delete a job. |
| `GET /reminders`; `POST /reminders` `{text, at}`; `DELETE /reminders/<id>` | Pending reminders; set one (`at` in epoch ms or local `"YYYY-MM-DD HH:MM"`); cancel one. |
| `GET /approvals`; `POST /approvals/<id>` `{approve, always?}` | Outward actions waiting for your OK; approve or deny one (`always`: allow plain pushes from now on). |
| `GET /approval-grants`; `DELETE /approval-grants?kind=push` | What you chose to always allow; revoke it. |
| `GET /agents/<id>/grants`; `DELETE /agents/<id>/grants?kind=<kind>` | What you chose to always allow for one dedicated agent; revoke it. |
| `GET /mcp-access`; `POST /mcp-access` `{name, all?, agents?, main?, can?: {message?, pause?, resume?}}`; `PATCH`, `DELETE /mcp-access/<id>` | The MCP clients that may operate your agents: list them; add one (the answer has its token, this once); change what it reaches and does; remove it. |
| `POST /runner/mcp` | Where those clients connect ([integrations](integrations.md#piterm-as-an-mcp-server)), with their own token. |
| `GET /github-ci`; `DELETE /github-ci?repo=owner/name` | Runtime repository CI approvals; list or revoke one. Legacy `GITHUB_CI_REPOS` entries are separate. |
| `GET /branch-rules`; `PUT /branch-rules` `{repo, protect}`; `DELETE /branch-rules?repo=owner/name` | `{defaults, repos}`: the branches the agent may not push; set a repo's own patterns (up to 50, no spaces, `*` within one part of a name, `**` across `/`), or put it back on the defaults. A repo's default branch is always protected. |
| `GET /push` | `{publicKey, devices}`: the VAPID key browsers subscribe with, and how many push subscriptions there are. |
| `POST /push/subscribe` `{subscription, label?, deviceId?}`; `POST /push/unsubscribe` `{endpoint}`; `POST /push/test[?device=<id>]` | Add or remove a browser's push subscription (one per device: a newer one from the same `deviceId` replaces it); send a test notification to the devices not in use, or to one. |
| `GET /devices` | `{devices: [{id, kind, name, autoLabel, lastSeenAt, viewing, online, alerts}]}`: the clients you use (`kind` web, pwa or pt; up to 30, newest first), whether each is on screen now, connected, and subscribed to notifications. |
| `PATCH /devices/<id>` `{name}`; `DELETE /devices/<id>` | Name a device (up to 60 characters; empty goes back to its automatic label, like "iPhone · Safari" or "pt on host"); forget one: drop its push subscription, close its connections (code 4010), delete its record. It is not signed out: connecting again brings it back. |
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
| `POST /projects/<id>/notes` `{requestId?}` | Ask Main to bring the agent's notes up to date (the page's Ask Main to update): a framed input into the main chat, with the notes and a repo's coding sessions; Main rewrites them with `project_notes` naming the project, open or not. `202 {project}`, with `notesAskedAt` until it has (or for an hour). |
| `POST /projects/<id>/open`, `/close` | Put the main chat in the project, or take it out. Returns at once; the repo's context, a clone, or a folder's sync start in the background. |
| `GET /projects/<id>/files` | A folder's files `{files: [{path, size, md5, updatedAt, by}], bytes}`. |
| `GET/PUT/DELETE /projects/<id>/file?path=<path>` | Download a file (whole, as an attachment); upload one (the raw body, with `content-length`; one it replaces goes to the trash); delete one (to the trash). |
| `GET /projects/<id>/trash`; `POST /projects/<id>/trash/restore` `{key}` | A folder's trash, newest first; put a file back. |
| `GET/PUT /runner/project/<token>?path=<path>` | The cloud machine's side of a folder sync: one-time URLs, the token their credential. |
| `GET /runners` | Every paired runner (online, asleep, or never connected) with its name, whether it is primary or Restricted, and when it was last seen; for a connected one, the models it relays and its last heartbeat. |
| `GET /runner?runner=<id>` | WebSocket upgrade for a runner (needs that runner's credential). |
| `GET /client` | WebSocket upgrade for a live client. |
| `POST /runner/pair` `{host?, os?}`; `POST /runner/pair/poll` `{code, secret}` | A new machine's side of web pairing, with no credential (under the `/runner` Access bypass): a JSON POST only, at most 4 KB, from no browser page (else 405, 415, 413 or 403). A claim (`{code, secret, expiresAt, expiresIn, interval, approveAt}`), then `pending` until the user approves it, then `{status: "approved", runnerId, name, preset, token}` once. Anything not live (unknown, expired, refused, collected, a wrong secret) is 404 `gone`; asking faster than `interval` is 429 `slow-down`. |
| `POST /pairing/check` `{code}`; `/pairing/approve` `{code, name, preset, runnerId?, replace?}`; `/pairing/refuse` `{code}` | The user's side: what a waiting machine said of itself and where it asked from (and `you`, where the request came from); approve it with a name and `personal` or `restricted` (409 for a paired id without `replace`, or a code approved already); or refuse it. JSON from this origin only (403 otherwise). |
| `POST/GET/PATCH/DELETE /runner-tokens` | Mint (`{runnerId, name?, preset?, replace?}`; a connected machine only with `replace`), list, change (`{runnerId, name?, preset?, primary?}`), or revoke (`?runner=`) runner credentials. |
| `GET /whoami` | Who the request authenticated as. |
