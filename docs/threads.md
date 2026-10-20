# Design: threads and temporary chats in pi-term

Design for ChatGPT-style threads and temporary chats (2026-10-19). Line references are from main at the time of writing. `pd/` means `node_modules/@earendil-works/pi-durable/dist`.

## 0. What I checked, and what it changed

| Claim from the maps | Result |
|---|---|
| Compaction is off for the whole harness (`settings: { compaction: { enabled: false }, extensions: mainChat }`, agent-do.ts:867), and `HarnessSettings` has no setting per conversation (pd/harness/types.d.ts:334-342) | Confirmed. |
| The "turn compaction on, let root decline it in `beforeCompact`" option | **Rejected.** `thresholdCompaction` (pd/harness/generation.js:214-224) estimates tokens from the raw `view` during the prepare phase (:63). That happens before `beforeRequest` rewrites the messages in the request phase (:109). Root's raw transcript never stops growing, so root would cross the blocking threshold on every turn. Each turn would then create a compaction task, wait for it, decline it, and prepare again. That is an extra task, extra commits and a full context read per main-chat turn. |
| Manual `compact()` ignores `enabled` (pd/harness/types.d.ts:312) | Confirmed. The compaction task (pd/harness/compaction.js:60-99) only needs `selectCut` to find a cut, and it summarizes with the conversation's own model. **So threads use manual compaction, which pi-term triggers itself (§6).** |
| ClientHub is bound to one conversation (`conversation: () => Conversation`, clients.ts:99-104; `attach` → `watchEvents(..., this.conversation().id)`, :233) | Confirmed. |
| Client sockets have no attachment | Confirmed. `serializeAttachment` is used only for `RunnerAttachment` (agent-do.ts:1285, 1308, 1317, 1380). A missing attachment therefore means "root", and that is the whole backward-compatibility story (§4). |
| The forget sweep searches `entries` with no conversation filter | Confirmed (erase.ts:188, 197, 205, 213). |
| Tables a purge must cover | The maps miss two. `record_ids` (one row per id) is in pd/storage/sqlite/migrations.js:9-11. So are `documents` with `scope_kind='task'` whose owner is one of the conversation's tasks. There are no foreign keys. |
| `/conversations` must be routed to the DO | It must go into `AGENT_PATHS` (index.ts:122) plus a `startsWith("/conversations/")` check (index.ts:~217). Without that the Worker serves static assets and skips `authorizeClient`. |
| Codemode is built over `mainChat`'s tool list (agent-do.ts:836-839) | It cannot be reused as-is for a thread's tool set (§3.3). |

## 1. Storage model: side conversations inside the root AgentDO

**Decision:** a thread is an ownerless pi-durable conversation in the existing root DO, created with `harness.createConversation({ownership:{kind:"ownerless"}, agent})`. This is the same mechanism background helpers (helpers/background.ts:70) and jobs (jobs/jobs.ts:435) already use.

**Rejected:** one DO per thread, through `?agent=thread-<id>`.
- Its one real advantage is true deletion (`ctx.storage.deleteAll()` with no restart), plus forget and storage isolation for free.
- Against it: everything a thread needs lives in the root DO.
  - Runner sockets and machine links (`this.link(runnerId)`), machine pins and `cloudBusy`.
  - The approval store and its parking.
  - The usage ledger, push subscriptions, the model relay through the Mac (`RELAYED_PROVIDERS`), and connector tokens.
  - Instructions and skills KV.
  - "The main agent can read and search threads".
- A DO per thread would have to proxy every tool call and runner exec back to root, or connect runners to N DOs. That fights the multi-device design too, where machines attach to one hub.
- The costs of staying in one DO are known and bounded: one SQLite file (10 GB ceiling according to Cloudflare's docs, not checked in this repo), one commit line, and deletion through a restart purge (§7). At personal scale these are acceptable.

## 2. Data model

### 2.1 Conversation index: a pi-term table, not KV

A table is used because the sidebar needs a list sorted by `updated_at`, filtering, and search joins. KV can do none of those cheaply. The table is created `IF NOT EXISTS` in the constructor, the way `usage_calls` and `optchat_*` are.

```sql
CREATE TABLE IF NOT EXISTS pt_conversations (
  id          INTEGER PRIMARY KEY,      -- pi-durable ConversationId (root = 1 is NOT stored; root is implicit)
  kind        TEXT NOT NULL CHECK (kind IN ('thread','temp')),   -- later: 'agent'
  title       TEXT NOT NULL DEFAULT '',
  title_auto  INTEGER NOT NULL DEFAULT 1,   -- 0 once the user renames
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,             -- last user input or run_end
  pinned      INTEGER NOT NULL DEFAULT 0,
  deleted_at  INTEGER,                      -- hidden; purge queued
  expires_at  INTEGER,                      -- temp chats: auto-delete deadline
  indexed_to  INTEGER NOT NULL DEFAULT 0,   -- last entry id copied into pt_thread_text
  handled_to  INTEGER NOT NULL DEFAULT 0,   -- last entry id of the last run whose end was handled in full
  reconciled_to INTEGER NOT NULL DEFAULT 0, -- usage reconcile cursor (per conversation)
  forked_from TEXT,                         -- JSON {conversationId, entryId} for "continue in new thread"
  -- reserved, unused in v1:
  agent_id    TEXT,                         -- dedicated agents
  runner_id   TEXT                          -- multi-device: preferred machine
);
CREATE INDEX IF NOT EXISTS pt_conversations_list ON pt_conversations (kind, deleted_at, pinned DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS pt_thread_text (     -- search corpus, normal threads only
  conversation_id INTEGER NOT NULL,
  entry_id        INTEGER NOT NULL,
  role            TEXT NOT NULL,                -- 'user' | 'assistant'
  at              INTEGER NOT NULL,
  text            TEXT NOT NULL,
  PRIMARY KEY (conversation_id, entry_id)
);
```

- The model is not stored in the index. It lives in `pi.agent` for each conversation (`conversation.agent()`) and is read when the list is built.
- Search uses its own text table instead of `instr()` over `entries.record`. That avoids depending on pi-durable's internal record JSON while the harness is open. It also skips tool output, so results are not polluted, and temp chats are never in it. FTS5 can come later behind the same function.

### 2.2 Writing the index and the agent in one step

`createConversation({ownership, agent})` first. The `pt_conversations` row is then inserted synchronously right after it, in the same DO turn.

A crash between the two leaves an orphan conversation that is not in the index. That is harmless and matches what jobs and helpers already leave behind. A startup check can ignore it.

## 3. Server: the conversation layer

### 3.1 New module `src/conversations/` (`Conversations` class)

It owns the table and these operations:

| Operation | What it does |
|---|---|
| `create(kind, {model?, thinkingLevel?, forkFrom?})` | Creates the conversation with `threadAgent(kind, model)` (§3.3) and inserts the row. Temp chats get `expires_at = now + TEMP_TTL`. The default model is root's current model (see open questions). |
| `list({q?, cursor?, limit})` | Rows with `kind='thread' AND deleted_at IS NULL`, plus each conversation's model and a busy flag from `harness.inspect()`. Temp chats are never listed. |
| `rename(id, title)` | Sets `title_auto = 0`. |
| `pin(id, on)` | Sets `pinned`. |
| `remove(id)` | Sets `deleted_at`, aborts the conversation if it is busy, queues the purge (§7) and broadcasts the list. |
| `search(q, limit)` | `instr(lower(text), lower(?))` over `pt_thread_text` joined to live threads. Returns `{conversationId, title, entryId, snippet, at}`. |
| `resolve(id)` | Returns the conversation handle. It throws for deleted ids and unknown ids. Id `1`, `"main"` or a missing id means `this.root`. |

`forkFrom` uses `conversation.fork(entryId, opts)` for "continue in new thread" (README:390-397). It is **not** in v1: see open question 6.

### 3.2 Thread watchers (`ThreadWatchers`)

A thread needs side effects that nothing else gives it. There is one in-memory `watchEvents(harness, cid)` stream per **active** thread.

**When a watcher starts:**
- When a submit is admitted to a thread (ClientHub `onSubmitted(cid)`).
- At startup, for each `pt_conversations` id that has live tasks or submissions in `harness.inspect()`. As built (PR 2), also for each thread with user or assistant entries past `handled_to`: a run that ended before its end was handled in full (before its stream opened, or before a restart, even one between indexing and the end's other work). This runs before anything resumes the harness's tasks, and the ends it finds are handled only once the main chat's watcher is attached too (`ThreadWatchers.release`), since a compaction resumes every task, the main chat's with them. `handled_to` is written only after steps 2-6 below are done (or failed; a compaction once it has started, since the harness resumes it), so a restart in between handles the end again. The answer pushed is the last one between `handled_to` and the run's last entry, so a run that finished before its watcher opened still gets its push. This is the same survival trick as `helper-run:` and `job-run:` (background.ts:78, jobs.ts:461), but driven by the index, so no run record is needed.

**When it stops:** at `run_end`, when the conversation is idle.

**What it does at each `run_end`:** bounded by the run's last entry (the newest the stream had seen at `run_end`, or the newest in the snapshot for a run already over), so a run that starts meanwhile has none of its words indexed or pushed for the one that ended. Ends are handled one at a time per thread, and a thread compacts at most once at a time.
1. Sets `updated_at` and broadcasts `conversations`.
2. For `kind='thread'` only: copies new user and assistant text entries after `indexed_to`, up to the run's last entry, into `pt_thread_text` (via `conversation.entries(…, cursor)`), then advances `indexed_to`.
3. Titles: on the first `run_end` with `title_auto=1`, the title is the first user message cut to 60 characters, set immediately. Then an asynchronous `JOB_MODEL` (Haiku) call writes a 3-6 word title, recorded as usage source `"thread"`. Temp chats get no model-made title.
4. Compaction check (§6).
5. Usage reconcile for replies stopped mid-stream, using `reconciled_to`. This is the same logic as `reconcileUsage` (agent-do.ts:2908-2933) with the conversation as a parameter.
6. Push notification (§9), unless the thread was deleted meanwhile.

### 3.3 `threadAgent(kind, model)`

It is built next to `helperAgent` and `jobAgent` (agent-do.ts:766-860). Every extension is already installed in `registry` (agent-do.ts:841).

```ts
const threadAgent = (kind: "thread" | "temp", model: ModelRef, thinkingLevel?: string): AgentChange => ({
  model, thinkingLevel,
  extensions: [
    CodingTools, attachments?, webTools, connectors?, browserTools?, screenshotExtension(), usageTap,
    images?, filesExtension(...), artifacts (writes per approvals)?, approvals?,
    instructions, skills, machine, githubTools?,
    threadReactions,                       // new: renders pt.reaction as a short line in view; no memory lookup
    ...(kind === "temp" ? [tempChatNotice] : []),   // new: section "temporary chat: nothing is remembered; don't write USER.md/notes unless asked"
  ],
});
```

**Left out of v1:**

| Extension | Why it is out |
|---|---|
| `memoryExtension`, `reactionsExtension` | Both are root-gated and look things up in memory. |
| `projectsExtension` | It uses one global `project-open` key. |
| `scheduleExtension`, `remindersExtension`, `tickerExtension` | Their cards are delivered to root (open question 4). |
| `helpersExtension` | It refuses outside root (helpers/extension.ts:71). Opening it up is open question 3. |
| `claudeCodeExtension` | Its comment says "main chat only". |
| `appsExtension` | Open question 3. |
| `deployTools`, `emailTools` | Main-chat sharing tools. Can be revisited later. |
| `codemodeExtension` | It is constructed over `mainChat`'s tools. A thread needs its own instance over its own tool list, and that instance must be installed under a distinct extension name. This is deferred to a follow-up, not v1. |

`usageTap` changes (§3.5) so it can tell thread calls from side calls.

**As built (PR 2):** `threadReactions` (extension name `thread-reactions`) gives a thread the agent's `react` tool on the user's latest message, with no memory lookup. The user's reactions reach a thread's model through the entry itself: in a thread, `userReaction` writes the `pt.reaction` entry with a `model` line (the same words memory logs in the main chat), since a hook has no access to entries to render them. The main chat's reactions are unchanged.

### 3.4 Correctness fixes, needed whether or not threads ship (PR 1)

- `resumeApproved` (agent-do.ts:1575-1594) submits to `harness.conversation(approval.conversationId)` instead of `this.root`. If that conversation is deleted or temporary, it falls back to denying.
- approvals.ts:261 has `conversationId: "root"` hardcoded for CI approvals. It should use the real asking conversation id.
- `parks` (agent-do.ts:698) becomes "root, or an index row with `kind='thread'`". Temp chats and helpers do not park; they keep today's behaviour of denying on timeout.
- `prepareInput(text, photos, conversation)` reads the target conversation's model (agent-do.ts:639-644).
- `TELEGRAM_REPLY_KEY` (set at :2992, cleared on any `run_end` at :2958-2962) becomes `{conversationId: 1, requestId}`. It is cleared only by root's `run_end`. Telegram stays hub-only.
- `afterSubmit` (confirmProposals) runs only for root submits. Proposals are made only by root tools.
- Approval payloads gain `conversationId` and `conversationTitle`, so a card can say "in thread X".

### 3.5 Usage

- `usage_calls` gets `ALTER TABLE ADD COLUMN conversation_id INTEGER`, using the same guarded pattern as `list_cost` (ledger.ts:127-128).
- `UsageSource` gains `"thread"`.
- `usageExtension` classifies a call as follows:
  - root → `chat`
  - in `pt_conversations` → `thread` (temp chats included, because they are user-facing spend)
  - anything else → `side`
- Per-thread totals come from `harness.snapshot(UsageDoc, cid)`, which already exists.
- The Usage page can then group by conversation later.

## 4. Protocol (backward compatible)

**Key rule:** each socket has one focused conversation, stored in the socket attachment as `{focus: ConversationId}`. A missing attachment means root. Old clients never send `open`, so they stay on root unchanged. Sockets accepted by the old build have no attachment, so `reattach()` also gives them root.

### 4.1 ClientToServer, additive

```ts
| { type: "open"; conversation: number | "main" | { new: "thread" | "temp"; model?: ModelRef; thinkingLevel?: string }; requestId?: string }
// existing messages gain an optional target; absent = the socket's focus
| { type: "submit"; …; conversationId?: number }
| { type: "abort"; conversationId?: number }
| { type: "react"; …; conversationId?: number }
| { type: "configure"; …; conversationId?: number }
```

**Handling `open`:**
1. Stop the old stream (`closed()` logic).
2. Run `resolve` or `create`.
3. Call `socket.serializeAttachment({focus})`.
4. Run `watchEvents` for the new id and send `opened` followed by `snapshot`.

Unknown or deleted ids get an `error` and the socket falls back to root.

**Initial focus through the URL:** `/client?c=<id>`. This avoids sending a 768 KB root snapshot and then switching away from it.

### 4.2 ServerToClient, additive

- `snapshot`, `events` and `ack` gain `conversationId`.
- New `{type:"opened", conversationId, kind, title}`.
- New broadcast `{type:"conversations", list: ConversationSummary[]}`, sent on create, rename, delete, title change, `updated_at` change and busy-state change.
- `ConversationSummary` is `{id, kind:"thread", title, model, updatedAt, pinned, busy}`.
- `runners`, `notice`, `approvals`, `memory_spend` and `tickers` stay global.

**As built (PR 4): the `summaries` frame.** This is Fable's plan for the messenger sidebar. `{type: "summaries", list: ConversationSummary[]}` goes to every client on attach, alongside the unchanged `conversations` frame. Its first row is the main chat's: `{id: 1, kind: "main", title: "", model, thinkingLevel?, updatedAt, pinned: true, busy, last?}`, with `updatedAt` = `last.at`. The thread rows follow in list order. `ConversationSummary` gains `last?: {text, at, from: "user" | "assistant", entryId}`. `text` is one line of at most 140 characters, and "Photo" for photos alone. A failed reply is never `last`. `last` is kept in KV `pt.last:<id>` by `notifyFrom` on every `message_end` or `entry_appended` that carries user or assistant words, and only when its entry is newer than the one kept. For a conversation that has no `pt.last` yet, its newest 50 entries are read once, and the result, or `{none: true}`, is kept. The frame is sent when `last` changes, on `run_start` and `run_end` in `notifyFrom` (the main chat's watcher and the thread watchers both route there), and whenever the `conversations` list would be. Sends in the same turn are coalesced. Temporary chats are never rows, and their `pt.last` is never written. There is no multiplexing: a socket still streams only its focus. Unread is the client's to work out: it keeps the newest `entryId` it has shown for each conversation, and a row whose `last.from` is `"assistant"` with a larger `entryId` is unread. Seen markers on the server wait for the agents PR.

### 4.3 HTTP

These are added to `AGENT_PATHS` and the `startsWith` check.

| Route | Purpose |
|---|---|
| `GET /conversations?q=&cursor=&limit=` | List threads, or search them when `q` is given. |
| `POST /conversations` `{kind, model?}` | Create a thread or temp chat. |
| `PATCH /conversations/:id` `{title?, pinned?}` | Rename or pin. |
| `DELETE /conversations/:id` | Delete. |
| `?conversation=<id>` on `/submit`, `/configure`, `/context` | Optional target; missing means root. `/wait` is already global. |

## 5. Web app

### State and switching (state.js, app.js)

- Track `focusId` in app state. `reduce` drops any `snapshot`, `events` or `ack` frame whose `conversationId` (when present) does not equal `focusId`. This covers frames still in flight from the previous focus.
- On a switch:
  - clear `rendered` and `els.log` (app.js:1350-1377);
  - reset `stickToBottom` / `stuckBeforeFiles` (:209-236);
  - drop `pendingReactions` (state.js:129);
  - send `open`.
- The snapshot reset already rebuilds the transcript, inbox, busy state and model picker.
- Every outbox entry (app.js:513) records `conversationId`, so a replay after reconnect goes to the right chat even if the socket's focus changed.

### Routing (app.js:3853-3895)

| Route | Shows |
|---|---|
| `/` and `#agent` | The hub (main chat) |
| `#c/<id>` | A thread |
| `#temp` | A temp chat. No id in the URL; the id is held in memory only, so a reload ends the temp chat (open question 2). |

`showTab("agent")` (:239) becomes chat-aware.

### Sidebar (index.html:79-102)

- The "Agent" row is renamed in the UI to **"Main"**, pinned at the top, with a memory badge.
- A new **Chats** section below it:
  - a "New chat" button, plus a "Temporary" toggle next to it (ChatGPT style);
  - a search field that calls `GET /conversations?q=`;
  - rows: title, relative time, a busy dot; pinned rows first.
- Row menu: Rename (inline edit), Pin, Delete. Delete shows a confirmation that says "Deleted chats are removed from storage within a day."
- On mobile it follows the ChatGPT/Claude drawer, per the memory rule "Mobile follows ChatGPT/Claude".

### Model per thread

- The existing `#model` picker already follows `state.agent.model` from the snapshot, and its `configure` goes to the focused conversation.
- A new chat uses the model in the picker when "New chat" is pressed: `open {new:"thread", model}`.

### Temp chat UI

- A distinct header pill, "Temporary: not saved, not remembered", and a muted composer.
- Leaving the chat (navigating away, or "New chat") sends `DELETE /conversations/:id`.

### Notification clicks (public/sw.js)

`notificationclick` uses `client.navigate(data.url)`, or `postMessage({open})` which app.js handles, instead of a bare `focus()`.

## 6. Thread compaction

Threads do not get OptChat. Instead, the thread watcher calls `harness.conversation(id).compact()` at `run_end`.

**Trigger:** the last assistant response's `usage.input + cacheRead + cacheWrite` is above `contextWindow - 48k`, or 70% of the window, whichever is smaller. The window comes from `models.getModel(...)`, and no other compaction is listed in the conversation's `LiveDoc`.

**Overflow path:** if a thread run ends unanswered with a context-overflow error, the watcher compacts and then posts a `notice` saying "This chat was condensed. Send again." Threshold compaction (`enabled`) cannot catch this case, because it is off for the whole harness.

**Cost:** the summary call uses the thread's own model and is recorded as source `thread`. A follow-up option is to summarize with `JOB_MODEL` instead, through `beforeCompact` returning `{summary}`.

**As built (PR 2):**
- For a window no larger than the 48k reserve, the trigger is 70% of the window alone (otherwise `window - 48k` would be negative and every run would compact).
- What a compaction keeps word for word is a quarter of the window, at most pi-durable's 20k: with the default alone, a chat on a small window never has more than 20k to keep, so its compaction summarizes nothing. `keepRecentTokens` is one harness setting, so it is read through a getter that gives the smallest any compaction in progress asked for (only threads compact).
- A run's end handled twice (after a restart) does not compact again: a `pi.compaction` entry newer than the last answer means one already followed it.
- The summary call's spend is in the thread's `pi.usage` (per-thread totals) but **not** in the usage ledger: the compaction task has no `afterResponse` hook. Recording it needs the `beforeCompact` route above.
- The title model is the jobs' model (`AgentDeps.jobModel`: Claude Haiku with `ANTHROPIC_API_KEY`, else DeepSeek Flash), as jobs pick it; the model title is skipped when the registry can't serve it.

Root is unaffected: its setting stays `enabled: false`.

## 7. Deletion and the temp-chat policy

pi-durable cannot delete conversations. A purge therefore runs where `applyPendingForgets` runs: in the constructor, before `Harness.open`, under the `workInFlight` guard.

**Queue.** KV `purge-pending: number[]`. Delete and expiry add ids to it, and the index row gets `deleted_at` straight away, so the conversation disappears from the list, search, the `threads` tool, `open` and approvals.

**Purge(cid), one SQL transaction**, in `src/conversations/purge.ts`:
1. Collect the conversation and all of its descendants. That is `cid` plus every conversation whose `owner_task_id` is in `tasks WHERE conversation_id IN (…)`, followed recursively, so inline-helper children are included.
2. Collect `T` = the task ids of those conversations.
3. Delete, for those conversations:
   - `document_revisions` of their documents;
   - `documents WHERE (scope_kind='conversation' AND owner_id IN convs) OR (scope_kind='task' AND owner_id IN T)`;
   - `entries`, `submissions` and `tasks`;
   - their `conversations` rows;
   - `record_ids WHERE id IN (all deleted ids)`.
4. Delete `pt_thread_text` rows and the `pt_conversations` row.
5. Delete KV `pinKey(cid)` and `${RESUME_PREFIX}${cid}:*`, and any `helper-run:` record whose conversation is in the deleted set.
6. Set `forget-reset-runners` so provider session caches are dropped.
7. Optionally delete the R2 `attachments/` keys referenced by temp-chat entries. Needs a scan before step 3.

**When the purge runs:**
- On every cold start of the DO. Deploys restart it, so with Workers Builds auto-deploying on merge, this happens often.
- From the daily alarm sweep (next to the attachments and projects sweeps, agent-do.ts:2832-2840). If `purge-pending` is not empty, the oldest entry is more than 12 hours old, no client socket is open and nothing is in flight, the sweep calls `restartWhenIdle()`.
- Along with any forget restart.
- There is never one restart per temp chat. A `MAX_FORGET_TRIES`-style give-up keeps ids queued instead of dropping them.

**Temp chat expiry:**
- `expires_at = created_at + 24h`, refreshed on each message.
- The alarm sweep marks expired temp chats deleted and queues them.
- Closing the tab without leaving the chat is covered by this expiry.

**What "temporary writes nothing" honestly means.** The privacy copy must say this:
- Nothing goes into OptChat memory, search, the chat list, push previews or the main agent's view.
- The transcript rows exist in SQLite until the next purge, at most about 24 hours plus the sweep delay.
- Usage rows (token counts only, no text) are kept.

**As built (PR 4):**
- **Making one.** `open {conversation: {new: "temp", model?, thinkingLevel?}, requestId}` (or `POST /conversations {kind: "temp"}`) makes a `kind='temp'` row with `expires_at = now + 24h`, and answers `opened {kind: "temp", title: ""}`. A requestId sent again (a reconnect) gets the same chat, as for threads. Its agent is a thread's plus `temp-chat` (src/conversations/temp.ts), a prompt section saying nothing of the chat is kept and not to write USER.md, notes or skills unless asked.
- **What it never does.** It is in no `conversations` or `summaries` frame, no GET /conversations, no search (`pt_thread_text` is written for it only while it is being kept, and search reads threads only), gets no title, and its `pt.last` is never kept. Its watcher still runs: `updated_at` and the 24h deadline move on each message and run's end (not while its grace period runs: a run ending after the user left doesn't keep it; the grace period is the row's `unwatched_at`, not inferred from how near the deadline is, so a message in a chat used only over HTTP extends it however little of its day is left), its usage is reconciled (source `thread` with its conversation_id), and a long one is compacted. Its push is `{title: "Your temporary chat answered", body: "", url: "/#temp"}`, sent only when no socket shows it. Its approvals don't park (`parks` is root or `kind='thread'`), so unanswered ones are denied on timeout. Approval pushes still carry the action's detail, since the user needs it to decide.
- **Ending it.** `end {conversationId?, requestId?}` (a temp chat only) or `DELETE /conversations/:id` hides it, stops its run, queues its id, and moves the sockets showing it to the main chat (`opened {conversationId: 1, kind: "main"}` and a snapshot; no error frame for an `end`, the deleted-chat error for a DELETE). Its unanswered approvals, and those of conversations under it (`descendants`), are deleted at once with their command text (`Approvals.cancel`), a call still waiting on one is denied, and clients get the new `approvals` frame. A call its run makes before the abort lands is denied without a record, and any record of a deleted chat is hidden from `pending()` and pruned (`gone`). Decided ones wait for the purge. This applies to a deleted thread too.
- **Leaving it.** A socket stops showing it when it closes or `open`s something else. When no other socket shows it, `expires_at` drops to at most now + 2 minutes (`TEMP_GRACE_MS`), `unwatched_at` is set, and the alarm is set for then. A socket that shows it again (a reconnect with `?c=<id>` or `open <id>`) clears `unwatched_at` and moves the deadline back to a day. At startup, every temp chat no reattached socket shows starts its grace period, which covers deploys. The alarm ends every temp chat past its deadline that no socket shows; one a socket shows is in use, and gets another day instead (so the alarm never loops on it).
- **Keeping it.** `keep {conversationId?, requestId?}` or `PATCH /conversations/:id {kind: "thread"}` marks the row `keeping=1` (giving it a day more, as a temp chat shown again gets), indexes its words so far (a failure fails the keep), replaces its agent's extension list with the same list minus `temp-chat` (an `{remove}` edit would apply to the host default, the main chat's list), and only then, last, sets `kind='thread'`, clears `expires_at` and `keeping` in one statement, re-announces it to the sockets showing it (`opened {kind: "thread", title}` with no requestId, then a snapshot) and names it as a new thread is (first message, then the title model). A temp chat can't be renamed or pinned before that. Until the flip it is a temp chat in every way (no list, no search, its deadline runs), so a keep that fails partway is as temporary as its error tells the page. Every step can run again (indexing follows `indexed_to`, the extension edit is skipped once `temp-chat` is gone). A keep cut short (a failure, a deploy) is finished by a retried `keep` or PATCH, which is acknowledged rather than refused, and at startup for every row still `keeping=1`. Until the flip `end` still takes it. A row an earlier build of this branch flipped to `kind='thread'` before the rest is a thread like any other: startup clears its `keeping`, and `end` and `keep` refuse it.
- **The purge** is `src/conversations/purge.ts`, run in the constructor right after `applyPendingForgets`, before `Harness.open`. It takes chat by chat, one transaction each, and follows owned conversations through `owner_task_id` and `owner_conversation_id`. It deletes `document_revisions`, `documents` (conversation- and task-scoped), `entries`, `submissions`, `tasks`, `conversations`, every one of their ids in `record_ids`, `pt_thread_text`, the `pt_conversations` row, and KV `pinned-runner:<id>`, `pt.last:<id>`, `approval-resume:<id>:*`, and the `helper-run:*` and `approval:*` records of those conversations (global `approval-grant:*` stay). It then sets `forget-reset-runners`. A chat whose conversations still have a non-terminal task or a queued/placed submission is skipped and stays queued (a per-chat guard instead of the global `workInFlight`, so the main chat's work doesn't hold up every purge). So is a chat whose purge throws. The queue is never dropped. `purge-tries` counts starts that purged nothing; at 3 the alarm stops asking for restarts, and the ids wait for the next natural start (a deploy).
- **The restart.** `purge-pending-since` is when the queue last became non-empty. The alarm calls `restartWhenIdle()` once that is 12 hours old, no client socket is open and nothing is in flight. While a client is connected it looks again an hour later (`purge-checked`). Once it is 24 hours old (`PURGE_FORCE_MS`; the alarm is due then, not up to an hour after) the alarm restarts with clients connected too, when nothing is in flight anywhere (`workInFlight`, and `restartWhenIdle` waits for idle again); clients reconnect, and temp chats they show get their day back. An app left open no longer holds a purge back, so an ended chat's rows go about a day after the oldest queued chat was ended, later only while work keeps running or the purge's tries are spent. `nextDue()` includes this time and the earliest temp deadline, so the alarm fires for both. There is one restart for the whole queue.
- **Not done:** R2 attachments referenced by a purged chat's entries are left to the attachments sweep (step 7).

## 8. How the main agent reads threads: a `threads` tool, root only

This is a new `threadsExtension`, added to `mainChat` only and gated on `api.conversationId === ROOT_CONVERSATION_ID`.

| Action | What it does |
|---|---|
| `list {limit?}` | Recent normal threads: id, title, model, updatedAt. |
| `search {query, limit?}` | Runs `Conversations.search` and returns snippets with `{conversationId, entryId}`. |
| `read {conversationId, around?: entryId, limit?}` | Pages `conversation.entries()` and returns user and assistant text only, capped at about 8k tokens with a "more" cursor. |

- Temp chats and deleted threads are invisible to all three actions.
- Tool output must not become new memory text. Add `threads` to the zoom/recall exclusion in src/memory/log.ts:95-99, so what it read is not written into OptChat as new facts.
- A short section in the main prompt: "The user also has separate chats; use `threads` when they refer to one."
- Threads never get this tool, so they cannot read each other or the main chat in v1.

## 9. Notifications

- `notifyFrom` becomes per conversation. `lastAnswer` becomes a `Map<cid, …>`. Root keeps its existing watcher; thread watchers call the same function.
- The "app closed" check changes from "any client socket open" (agent-do.ts:2963) to "no client socket whose attachment `focus` is this conversation".
- Push `url` is `/#c/<id>` for threads and `/` for root. Tags are `c<id>:answer` and `c<id>:entry-<id>`.
- Temp chats push only a generic "Your temporary chat answered", with no preview.
- Approval pushes carry the conversation URL.

## 10. pt CLI (cli/pt.ts)

- New flags: `--chat <id|new|temp>`, also read from `PI_TERM_CHAT`. The flag maps to `/client?c=` or to an `open` message right after connecting.
- While attached:
  - `/chats` lists threads (`GET /conversations`);
  - `/chat <id|main>` switches;
  - `/new [temp]` creates;
  - `/rename <title>` renames.
- One-shot `sendOnce` passes `conversationId` on `submit`.
- The CLI shares state.js, so frame filtering by `conversationId` comes for free.

## 11. Shared and isolated

| | Main | Thread | Temp |
|---|---|---|---|
| OptChat memory, forget, recall | yes | no | no |
| Compaction | OptChat view | manual pi-durable compaction (§6) | manual |
| Listed and searchable in the sidebar | pinned hub | yes | no |
| Readable by the main agent's `threads` tool | n/a | yes | no |
| Model | own | own | own |
| USER.md, skills, notes repo, machines, connectors, artifacts repos | shared | shared | shared (the prompt says don't write unless asked) |
| Approvals | park and resume | park and resume in the thread | ask, deny on timeout |
| Reminders, jobs, tickers, projects, helpers, apps | yes | no in v1 | no |
| Push | yes | yes, deep link | generic, no preview |
| Telegram, GitHub notices, captures | hub only | no | no |
| Usage source | `chat` | `thread` + conversation_id | `thread` + conversation_id |
| Machine pin | `pinned-runner` | `pinned-runner:<cid>` (already exists, agent-do.ts:374-377) | same |

## 12. Hooks for later work

- **Dedicated agents.** `kind='agent'` and `agent_id` are already in the row. The agent record (instructions, model, extensions, triggers) is applied through `createConversation({agent})` and `configure`. Its working memory is the scope map's option (b), which adds `conversation_id` to the `optchat_*` tables. Jobs and reminders gain `deliverTo: conversationId`, and `project-open` becomes `project-open:<cid>`.
- **Multi-device.** `runner_id` in the row is read by `choose()` (agent-do.ts:1432-1503) ahead of the "Mac if alive, else cloud" rule. The root-only branches (`stayOnCloud` :1547, project machine :1464/:1496) generalise to conversations that have a project.

## 13. Migration

- No data migration. Existing data is root (id 1), and new tables and columns are created idempotently.
- Old web clients, old pt builds and cached service-worker app shells keep working on root (§4).
- Helper and job conversations are not in `pt_conversations`, so they never appear as threads.
- The existing forget sweep stays as it is until open question 1 is answered. If it gets scoped, the change is one `AND conversation_id IN (root + root-owned descendants)` on the four queries at erase.ts:188-213.

## 14. Tests

Both configs run: the workers pool via `vitest run`, and node via `vitest.node.config.ts`.

| File | Test |
|---|---|
| `test/clients.test.ts` | `open` switches the stream and the snapshot carries the new `conversationId`. |
| | A socket with no attachment attaches to root, so old clients are unaffected. |
| | After hibernation, `reattach()` restores `focus` from the attachment. |
| | `submit` with an explicit `conversationId` goes there even when the socket's focus is elsewhere. |
| | Frames are tagged with `conversationId`. |
| `test/state` (node) | The reducer drops frames whose `conversationId` is not the focus. |
| | `pendingReactions` are cleared on switch. |
| `test/agent-do.test.ts` | `/conversations` CRUD; `kind='temp'` never appears in the list. |
| | A thread run leaves the `optchat_*` row counts unchanged. |
| | Thread spend is recorded with source `thread` and `conversation_id`. |
| | `/submit?conversation=` targets the thread. |
| | The thread watcher sets the title and `updated_at`, indexes text and is restored after a simulated restart while the run is in flight. |
| | Manual compaction fires above the threshold, using a fake model with a small `contextWindow`. |
| `test/approvals.test.ts` | A late-approved thread action resumes in the thread, not root. |
| | CI approvals carry the real conversation id. |
| | A temp-chat approval does not park. |
| `test/forget.test.ts` (or a new `test/purge.test.ts`) | Purging cid X empties all of X's rows in `entries`, `tasks`, `submissions`, `documents` (conversation- and task-scoped), `document_revisions`, `conversations` and `record_ids`, including inline-helper children. Rows of root and of another thread are untouched. |
| | `Harness.open` succeeds afterwards and root still answers. |
| | A purge is skipped while `workInFlight`. |
| | If forget is scoped: a main-chat forget does not touch thread entries. |
| `test/threads-tool.test.ts` | list, search and read refuse outside root. |
| | Temp and deleted threads are invisible. |
| | Output from `threads` is excluded from the OptChat log. |
| `test/push.test.ts` | A thread answer pushes when no socket is focused on it, even if a root socket is open. |
| | URL and tag are scoped to the conversation. |

## 15. PR split

Every PR targets `main` and branches from `main` after the previous one merges. None are stacked.

1. **Conversation plumbing.** Shippable alone; no user-visible change. Includes:
   - the §3.4 fixes: `resumeApproved`, the CI approval id, `parks` as a predicate, `prepareInput`'s target model, `TELEGRAM_REPLY_KEY` scoped to root, and `afterSubmit` limited to root;
   - the usage `conversation_id` column and `"thread"` source (unused yet);
   - `notifyFrom` taking a cid, with a per-cid `lastAnswer`;
   - the focus-aware "app closed" push check;
   - `ClientHub` taking `resolve(cid)` instead of one conversation, with a missing attachment meaning root;
   - `conversationId` on `snapshot`, `events` and `ack`;
   - tests.
2. **Threads, server side.**
   - `pt_conversations` and `pt_thread_text`;
   - `Conversations` (create, list, rename, pin; delete hides only and queues);
   - `threadAgent` and `threadReactions`;
   - `ThreadWatchers` (titles, indexing, reconcile, push, compaction);
   - the `open` message, the `conversations` broadcast, `/conversations` routes plus `AGENT_PATHS`, and `?conversation=` on `/submit`, `/configure` and `/context`.
   - Usable from pt over raw messages. Delete is "hidden", with the purge in PR 4.
3. **Web app.**
   - The Chats sidebar section, `#c/<id>` routing, switch hygiene, outbox targeting, new-chat model;
   - rename, pin, delete and search UI;
   - the sw.js `notificationclick` navigation fix.
4. **Temporary chats and the purge.**
   - `kind='temp'` in UI and server, plus `tempChatNotice`;
   - `purge.ts` run from the constructor beside `applyPendingForgets`;
   - the alarm sweep (expiry plus `restartWhenIdle` when idle and no sockets are open);
   - deleted threads are now purged too;
   - privacy copy.
5. **The main agent's `threads` tool.** list, search and read, the log.ts exclusion and the main-prompt section.
6. **pt CLI.** `--chat`, `/chats`, `/chat`, `/new` and `/rename`.

Follow-ups, not v1:
- a codemode instance for threads;
- "continue in new thread" through `fork`;
- `history` paging for snapshots over 768 KB (it helps root too);
- opening up helpers and apps in threads, as decided.

## 16. Decisions (2026-10-19)

1. **Forget scope.** Forget applies to the main chat, its helpers and its jobs. Deleting a thread is how its content is removed.
2. **Temp-chat lifetime.** A temp chat ends when you leave or reload it. A 24-hour idle expiry catches tabs that were closed without leaving.
3. **Thread capabilities in v1.** Threads also get these. This overrides the "left out" rows in §3.3 and §11:
   - reminders and tickers, whose cards land in the thread;
   - background helpers, which report back into the thread;
   - `claude_code` on the Mac;
   - app publishing.

   For this, reminders, tickers and background helpers gain a `deliverTo: conversationId`. They ship as their own PR after PR 2.
4. **New-thread model.** A new thread uses whatever model the picker shows, which is the main chat's current model. It can be changed per thread.
5. **"Continue in new thread".** Deferred.
6. **Telegram.** Stays main-chat only.

## 17. Direction change: one conversation per agent (2026-10-19)

The user compared mockups and chose a **messenger model** over ChatGPT-style chat lists:

- **Agents, not chats.** The sidebar's **Agents** group has one row per agent: avatar, last message and time, and an unread badge. Opening a row opens that agent's single ongoing conversation. Main is the first agent, and it is the existing endless chat with OptChat memory. Dedicated agents come later; each will be one conversation of `kind='agent'`.
- **A new topic means a new agent**, created from a "New agent" form: name, what it's for, preferred model, when it runs, tools, and an optional brief from Main.
- **Temporary chat** is a top-bar toggle that works with any agent. It shows a dashed "Temporary chat with <agent>" pill and a dashed composer, isn't listed anywhere, and writes nothing to memory. It ends when you leave or reload. Leaving asks "End this temporary chat?" with *End and delete* or *Keep it as a chat*.
- **Threads stay, behind a flag.** The server side (§2–§9, PR 2) is kept: agents and temporary chats are built on it. The thread UI (chats nested under an agent, with New chat, rename, pin, delete and search) is only shown when **Settings → Experimental → Multiple chats per agent** is on. It is off by default.

The PR plan becomes:
3. the web sidebar with Agents (Main) and the experimental thread UI;
4. temporary chats, server and UI, plus the purge;
5. dedicated agents.

The `threads` tool for the main agent, and pt chat commands, wait until agents exist.
