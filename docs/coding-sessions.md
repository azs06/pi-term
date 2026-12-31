# Design: coding sessions

A coding session is a conversation of its own for one piece of coding work in a project: one branch, then the pull
request opened from it. The user goes back to plain chat with Main, and later resumes the session where it left off, with
all of that work's history in one place. Claude Code on the web and Grok's cloud coding sessions work the same way
(2026-10-22). Line references are from main at `4c88b31`.

## 0. The user's decisions (2026-10-22)

| Question | Answer |
|---|---|
| What starts a session | Both. Main hands coding work off with a tool (`coding_session`) and leaves a card in its chat, and the project page has a **New session** button. (Since 2026-12-25 the page asks first: §8.) |
| How much one covers | One per branch, which becomes one per PR once it is opened. Asking about the same PR again resumes its session. |
| Where its code runs | The same rule as Main: the Mac when it is awake, otherwise the sandbox. Not always the cloud. |
| Open-project mode | Replaced. Opening a project shows its sessions; Main no longer goes into a project. |

Defaults taken where the user didn't decide (each can be changed):

- **The branch at the start.** A session gets `pi/<slug>` from its title, unless it was started for an existing branch or PR.
  A task whose first line gives no slug (files or photos alone, words in a script that isn't Latin) is named by the
  title model before the session exists (2 to 5 English words, from the typed words, else the files' names, else the
  photos; six seconds at most). A session started with nothing said is on `pi/session` only until its first message,
  from the app or from Main, names it the same way before that message goes in (KV `session-unnamed:<id>`, once). So
  the first run, the checkout and what is pushed are on the branch the session keeps. `pi/session` remains only when
  there is nothing to go on or the model gave no name. (2026-12-01)
  It is linked to its PR when it opens one with `github_pr`. That tool runs in the session, so it knows which session it is.
- **Folder projects.** v1 sessions are for GitHub projects only. A folder project has no branches, so it keeps today's
  open/close mode until a follow-up. (Since 2026-12-26 it also has chats of its own, §8.)
- **Merged or closed PRs.** Asking about one again starts a new session. The old session stays under the project as history.
- **Checkouts.** On a machine of the user's a session works in the user's own clone when that is free, else in a copy (§3a). A copy goes
  in `~/pi-term-sessions/<owner>/<repo>/<slug>` when that is open to agents, else in a `pi-term-sessions` in the opened
  folder the tools start in, else in the first opened one. In the sandbox it goes in `~/cloud/sessions/<owner>/<repo>/<slug>`, so it
  is saved when the machine stops. The synced notes folder
  (`~/workspace`) is never used: a clone there would be pushed through notes sync.
  - **Finished ones go (2026-12-28).** In the sandbox, a session's checkout is deleted once its PR is merged or
    closed, or the session is deleted: just before the save of the machine's next stop, or of a clean (so the save has
    the room). It stays if git finds anything GitHub doesn't have (changed or untracked files, a stash, commits not on
    any of origin's branches as last fetched), submodules or linked worktrees, or can't read it; Settings → Sandbox →
    Storage says which. Files git ignores go with it. The chat stays, and a message in it clones the repo again.
    Checkouts on the user's own machines are never deleted.
- **Repo context.** Starting a session reads the repo's context (default branch, `CLAUDE.md`/`AGENTS.md`/README) when the
  project has none yet, as opening it did, so the base is the real default branch and the session's prompt has the context.
- **The runner is unchanged.** Preparing a checkout is a script run with the existing `exec` call.

## 1. What I checked, and what it changed

| Claim | Result |
|---|---|
| A conversation can carry its own starting folder (`AgentChange.cwd`) | It can, and pi-durable passes it to `HarnessOptions.env` (pd/harness/harness.js:137). **Not used:** it is one fixed path, while a session's checkout is at a different path on each machine. The env factory works out the session's folder once the machine is chosen. |
| `runner_id` and `forked_from` columns | Nothing reads or writes them (conversations.ts:156-158). Sessions don't need them: their machine is chosen per run, like Main's. |
| Open-project mode is per conversation | It isn't. It is one global KV key (`project-open`, projects.ts:88) that only the main chat obeys. Threads and helpers follow Main onto the sandbox with it (`followsMainMachine`, `projectTask`). |
| Sessions can open PRs | Not yet: `github_pr`/`github_comment` allow only the main chat or an agent given GitHub (github/extension.ts:116). Sessions are added to that gate. |
| A PR knows its conversation | It doesn't. `TrackedPr` is keyed `repo#number` with `head` (github/prs.ts). Sessions keep `repo`, `branch` and `pr`, so a webhook notice (which has `repo`, `branch` and `pr.number`) finds its session. |
| Adding a kind | Same as `'agent'`: rebuild the table with the wider `CHECK` (`allowAgentKind`, conversations.ts:283), now checking for `'session'`. |

## 2. Data model

- `pt_conversations.kind` gains `'session'`. A session is a lasting chat like a thread: searchable, indexed, deletable,
  titled, and given reminders, tickers and helpers that deliver into it. It is **not** in the thread list (that is the
  experimental "Multiple chats per agent" UI). It is listed under its project.
- A new table, `pt_sessions`, holds one row per session (src/sessions/sessions.ts):

```sql
CREATE TABLE IF NOT EXISTS pt_sessions (
	conversation_id INTEGER PRIMARY KEY,
	project_id TEXT NOT NULL,
	repo TEXT NOT NULL,        -- owner/name
	branch TEXT NOT NULL,      -- unique per repo among live sessions
	base TEXT NOT NULL,        -- the branch it starts from (the repo's default branch)
	pr INTEGER,                -- once github_pr opened one from it
	created_at INTEGER NOT NULL
);
```

A deleted session's row goes with its conversation in the purge (`PurgeKv.rows`).

## 3. Machine and checkout

- **Which machine.** `followsMainMachine` is false for a session, so it never inherits Main's cloud task or an open
  project. It follows Main's rule with its own state:
  - the Mac when it answers (PR #149's check), otherwise the sandbox;
  - once its work went to the sandbox, later runs stay there, under a cloud task of its own (`cloud-task:<id>`), until
    the user moves it (`stay_on_cloud` with `stay=false` *in that session* asks them, and hands off the sandbox's
    work, every chat's, first), or a day passes without using it (README "Sandbox"); while the machine can't start,
    its tools fail rather than use the Mac's checkout;
  - a Mac that goes away mid-run hands the run to the sandbox (PR #149's `leaveMac`).
- **Where.** When the run's machine is chosen (the env factory), PiTerm prepares the session's checkout there and starts
  the tools in it. The script is idempotent:
  1. Clone the repo (a partial clone, `--filter=blob:none`) unless the folder has one.
  2. `git fetch origin`, unless it was cloned just now.
  3. Pick the branch: a local branch that exists is kept as it is (it may hold commits not pushed yet); otherwise the remote
     branch, tracking it; otherwise a new branch from `origin/<base>`.
  4. Print the branch, the commit, ahead/behind and whether files are changed, for the session section's last line.

  It runs once per runner connection per session (kept in memory). A checkout that fails is said in the next tool result,
  and the tools start in the machine's default folder.
- **Started with the message (2026-12-25).** When the user sends a session a message (or starts one with a task, or has
  Main hand it one) and its tools would run in the sandbox, the machine's start and then the checkout begin at once,
  beside the model's first reply (`startEarly`). The run's first tool call joins them: one start, one checkout. It still
  chooses the machine itself, and nothing is pinned or kept before it does, so a move meanwhile stands. Nothing starts early:
  - for a session only opened or typed in: a start bills about a minute, then the machine idles for 5;
  - while the machine is marked unavailable (only the user's approval wakes it), or where the run would first ask on a card;
  - for a run nobody is there for: a scheduled check, one an integration's watch woke, or work Main hands over from words
    that aren't the user's. Those start the machine at their first tool call, as before.

  An early start that fails is the run's one start: it marks the machine, and the tool call doesn't make another.
- **What it waits on is said.** While the machine starts, its files come back or the checkout is prepared, the chat's live
  line says so instead of "Working" (`stage` in the `machine` frame).
- **Stranded work.** The user accepted that a session moves machines. The session section tells the agent to commit and
  push its branch before its turn ends. On the other machine the checkout is made from the pushed branch, and anything not
  pushed is on the first machine only.

## 3a. The user's own folder

What it does and why is in [folder-access.md](folder-access.md); this is how. The scripts are in
`src/sessions/own-folder.ts`, the decisions in `AgentDO.placeSession`.

- **Which machines.** Those whose hello says `guardsGit`. On an older one a session works in a copy, or in the folder set
  by hand, as before.
- **A runner that can't guard git now** (its hello's `gitGuard.off`, too many repos say) gives new sessions a copy. One
  already in the user's folder stays, and is looked at before each run as before. When the runner names the repos it
  can't guard, that holds for those alone. For `planted` (a repo there could run programs on the user's machine) a
  session leaves at its next run, its commits with it, and a folder set by hand isn't used either.
- **Decided once.** The session's first tool call on the runner looks for the project's clones with one read-only script,
  picks a folder, claims it (one live session per folder) and puts the session's branch in it. The answer is kept in
  `session-checkout:<session>:<runner>`. If the runner goes away meanwhile nothing is kept, and the next call decides again.
- **A copy instead** when the folder isn't free, git can't switch without writing over a file (one it ignores too), the
  folder is a submodule or on no branch, the clones can't be listed in 20 seconds, or approvals are off.
- **Before each run's first call** the folder is looked at again. On the session's branch nothing is changed. Its changed
  files are compared, by checksum, with those noted at the last run's end (`own-folder:<runner>:<session>`), up to 300.
- **The agent hears first.** When the user changed files, or the session had to move to a copy, the calls the model had
  already written in that turn don't run: they fail with what happened (its first sentence is for the user: the app shows it under the step), and the model decides again. The hold is stored
  (`session-held:<session>`), so a restart of the server keeps it.
- **Moving to a copy** brings the branch's commits with a fetch from the folder. If they can't be brought the move fails.
  Uncommitted work stays in the folder, and the agent is told so.
- **Finished.** On a merge, a close, a delete, the end of a run or the runner's connection, folders of finished sessions
  are switched back, and so are those a session left for a copy. Commits not pushed stay on the session's branch. When
  it can't be done (uncommitted changes, an ignored file in the way, a merge or rebase), the user's branch is kept and it
  is tried again at the next of these, or when the next session looks for a folder, while the folder is on the session's
  branch at the commit the session left: once the user commits there, the branch is theirs to go on with. A session that
  takes the folder first takes the user's branch over. A branch PiTerm made is never recorded as the user's: with nothing
  known, it is the branch the session starts from.
- **Staging by name.** The user may edit while a run goes, and such files can't be told from the run's own (its commands
  write files too). So `git add -A`, `git add .`, `git commit -a` and their like are refused there, with that reason.
- **SSH aliases.** An origin like `git@github.com-work:owner/repo.git` is the repo's too. The runner's git forwarder
  doesn't know the alias, so PiTerm fetches from GitHub's address and the agent pushes to it, which asks on a card.
- **Git that throws work away** (`destructiveGit` in `src/approvals/shell.ts`) always asks there. It reads the command
  line only: a script's own git commands and git aliases are not seen.
- **Claude Code** (`claude_code`) from such a session starts in the session's checkout, after the same look at the folder.
  In a clone a session has, its hook refuses the commands above by the same function, sent to the runner with each call,
  so no runner needs an update for it.

## 4. The session's prompt and tools

- Everything a thread gets (`chatSet`), plus:
  - the **session section**: project name and repo, branch, base, PR (number, state), both checkout paths, the push-before-the-turn-ends
    rule, and the project's instructions, notes and cached context (`CLAUDE.md`/`AGENTS.md`/README), which used to be Main's `project` section;
  - `project_notes` for its project (it no longer needs the global open key);
  - `github_pr` and `github_comment`. A PR it opens is linked to the session.
  - `code_review`, as every chat with Main has: Claude Opus 5.5 reviews its PR or pushed branch, reading the repo at that change (docs/threads.md §20).
- `stay_on_cloud` works in a session for that session's own cloud task, as in every lasting chat.

## 5. Starting and resuming (PR 2)

- **Main's `coding_session` tool** (src/sessions/extension.ts; Main's, and a project's chat's for its own project, §8):
  - `start {project, task, title?, branch?, pr?}`. The project is named by its name or repo, and must be a GitHub project.
    - With `pr`: the live session that opened it gets the task. Otherwise the PR's head branch is read from GitHub and a
      session is started (or resumed) on it. A merged or closed PR is refused.
    - With `branch`: the live session on it gets the task, unless its PR is merged or closed. Then a new session starts on a
      new branch, and the result says so.
    - Otherwise: a new session on `pi/<title>`, the title being the task's first line unless one is given.
  - `continue {session, message}`: sends a message into a live session.
  - `list {project?}`: the sessions, with branch, PR and state.
  - `decline {project}`: the user said not to add this repo as a project (below).

  The description says when to use it: coding work in a GitHub repo, not this chat. It also says to tell the user in a
  line and not do the work in Main. A question about a repo is not coding work: Main reads it with `github_api` and starts
  no session, machine or clone for it.
- **A repo that isn't a stored project (§5.1).** Main coded the header fix for azs06/pi-term in its own chat: the repo was
  under Projects in the sidebar (a clone on the Mac), but that list comes from GET /git, not from the stored projects, so
  `coding_session` refused it, and nothing told Main to ask. Now:
  - **The sidebar's repos count as projects.** `start` adds the stored GitHub project first, the way the app's Add does
    (`addGitHubProject` in src/projects/routes.ts, with the same checks that the PiTerm App can reach the repo), then
    starts the session. The result ends "(owner/name is now one of the user's projects.)". These repos are the machine's
    clones with a GitHub remote, as the sidebar's last GET /git listed them (kept per machine in KV `project-seen-repos`,
    written only when they change), and the repos of the agent's PRs. A name part ("pi-term") picks one when only one
    matches.
  - **Any other repo is asked about.** `start` with `project: "owner/name"` returns, not as an error, a line telling Main
    to ask the user in one line whether to add it. Yes: `start` again with `add_project: true`. No: `decline {project}`,
    which keeps the repo in KV `project-declined`. A declined repo's `start` says to work in the chat, and Main isn't
    asked about it again.
  - **Main's prompt names them.** A short section in the main chat lists the stored GitHub projects and the sidebar's
    repos (at most 20), says to call `start` with owner/name first for any other repo Main would code in (one the user
    names, one it would clone, a checkout's remote), and lists the declined repos. It is built from what is kept: no
    machine is started and no command runs for it.
- **What the session receives.** The task (or message) goes in as the session's user input, after one line, "(Passed on by
  Main from the user's chat.)". Each call is keyed by its tool call id (`coding_session:<callId>`), so a rerun after a
  restart starts no second session and sends nothing twice.
- **The card in Main's chat is the tool call itself.** The app shows a `coding_session` start or continue as one line,
  "Coding session: <title> · started · repo · branch", with **Open** linking to `#c/<id>`. The id comes from the result's
  first line, `Session <id> "<title>" (<repo> · <branch>…)`. A `list` stays a plain tool call. No separate `pt.session`
  entry is written: the tool result is what Main's memory keeps.
- **GitHub news.** A webhook notice for a session's branch or PR (CI failed or passed after a failure, a review, merged,
  closed) is written into the session as its `pt.github-event` card. Main gets the card only when the PR is merged or
  closed. Notices for other branches still go to Main as before. A card doesn't start a run in the session.

## 6. App (PR 3)

- **The project page** of a GitHub project has a **Coding sessions** card. It lists every session:
  title, then branch, PR (number and state) and how long ago it was active, each a link to its chat. The page also has a
  task box: text, files for it, the model, and one **Send**, which starts a chat (§8): the agent there answers a
  question, and starts a session for work. **Start coding session** in the page's ⋯ menu goes straight to a session, with
  what the box holds or none; resuming one is its row's job. Since 2026-12-25 the box comes first on the page (on a
  phone it is docked at the foot), and the bar's **New session** button is gone, as the box is always in reach.
- **The model** (2026-11-30) is a select in the box, before Send. Untouched it shows Main's model, read from Main's row
  in the `summaries` frame (not the chat last shown), and the POST leaves `model` out, so the server starts the session
  on Main's model at Main's thinking level. A pick sends `model: {provider, modelId}`, and the session starts on that
  model at its own default thinking level. The pick is kept per project in the page's local store, which Send and
  the menu's Start coding session both read, so both send the same one. It stays after a start (the task is cleared), but not across a reload.
  Before each start it is checked against the models offered then: one no longer offered is dropped, and one that is
  Main's model by then is not sent. On a phone the task takes the box's first line, +, the model and Send the next. A
  retry reuses its requestId only for the same task on the same model in effect (Main's by name when none is sent, so
  Main changing model between the tries is a new request). The server answers 400 for a `model` that isn't
  `{provider, modelId}` (both text) or that its model registry doesn't have (it doesn't check the picker's list). In the
  session's chat, the composer's picker changes that session's model (`configure`).
- **Files with the task** (2026-11-30). **+** in the box, under the task, picks any files; they show over the task (a
  picture as it looks, any other file by name and size, each with Remove) until the session starts. Every file is
  uploaded as it is (`POST /files/upload`, the composer's attachments), pictures too: in a repo a logo or a screenshot
  is as often a file to commit as something to look at. The task then ends with the composer's line for each
  (`[Attached file "name" (size), id …]`), which the session's `attachment` tool reads to save the file onto its machine, wherever the task needs it. A picture
  also goes shrunk with the task for the model to see (`images` in the POST, checked and sent as a chat message's
  photos: four at most, described first for a model that can't see them); a fifth is only a file, and one that
  couldn't be uploaded is still seen, with a notice. Neither starts while files go up. Files or
  photos alone are a task: the session's title comes from the typed words only, so such a session is untitled, and
  its branch is named by the title model (§0). A start refused for its photos (400) makes no session. A new session's photos are made ready (described,
  for a model that can't see them) before the session exists, so no message sent into it gets in before its task; a
  request sent again waits for the first, or sends nothing once that has (KV `session-photos-sent:<requestId>`). The app
  refuses a task over 60,000 characters with its files' lines before sending. + sits under the task, before the model. A failed start keeps the files, and a retry is
  the same request only with the same files. Attachments are kept 30 days. No paste or drag-and-drop yet (the chat's
  composer has neither).
- **The sidebar** lists a GitHub project's three latest sessions under its row: title, then the PR number (with its
  state once merged or closed) or how long ago it was active. The page lists the rest. `GET /projects` carries up to 20
  sessions per GitHub project (`MAX_LISTED_SESSIONS`).
- **A session's chat** shows the top bar's project chip as "<project> · <branch> · #<pr>", and a tap opens the project's
  page. A session started since the projects were last listed has them listed again. So does Main's `coding_session`
  call.
- **Open-project mode ends for GitHub projects.**
  - `POST /projects/:id/open` refuses one, and `POST /projects {open: true}` ignores it.
  - `Projects.openId()` counts a GitHub project left open from before sessions as closed, so Main's project section,
    the machine rule's `projectTask` and the chip all forget it.
  - Folder projects keep open/close as they were (§0).
- The instructions' hint says they go with every turn of the project's sessions, and the repo card says its context is
  read when the first session starts.
- **Changes** (2026-10-27, `public/app/ui/changes/`). A session's chat has a chip above the composer with what its
  branch changed (+added −removed, shown once there is something), and **Changes** in its ⋯ menu. Either shows the
  changed files, each opening onto its diff in place: on a wide screen a panel docked beside the chat (the chat makes
  room, as for the sidebar; open or closed is kept per device), on a phone a full-screen page over it
  (`#changes?session=<id>`). **Branch** compares with where the branch left its base, so it reads as the PR will;
  **Uncommitted** with HEAD. `GET /git?session=<id>&scope=branch|uncommitted[&path=]` reads the session's checkout on
  the computer, else in the sandbox, whichever is on (neither is started, and reading doesn't keep the cloud
  machine up); else, for Branch, the pushed branch through GitHub's compare (300 files at most). The list is asked again
  every 15 seconds while shown, and when the session's run ends.

## 7. PR split

1. **Server** (this design): the `session` kind and `pt_sessions`, `POST|GET /projects/:id/sessions`, the session agent
   (section, project notes, GitHub tools, PR link), per-session machine choice, cloud task and checkout. Tests in
   `test/sessions.test.ts`.
2. **Main's side**: `coding_session`, the `pt.session` card, forwarding, and webhook routing to sessions.
3. **App**: the project page's sessions, sidebar rows, the session chip, and removing open-project mode for GitHub projects.
4. **pt CLI**: `pt sessions`, `pt --chat <session>` (follow-up).

## 8. Asking about a project (2026-12-25)

A question about a repo ("can you read this file") used to need a session: a machine and a checkout, minutes before the
first word. Now every message from the project page's box starts a chat, and the agent there decides: a question is
answered, a change or a run goes to a session.

- **What it is.** `POST /projects/:id/chats` starts an ordinary thread (`pt_conversations`, kind `thread`), and a row in
  `pt_project_chats` binds it to its project (`src/projects/chats.ts`). It is not the old open-project mode: Main stays
  as it is. Its turns carry the project's section (instructions, notes, the repo's cached context) under a header of its
  own. A folder project has chats too: see **A folder's chats** below.
- **Reading.** `github_api` at the default branch, as it is on GitHub now: a file comes as its text, a folder, a tree and
  a code search as lines ([github-app.md](github-app.md)). GitHub's text stays marked as untrusted, as everywhere.
  Nothing in the chat can start a machine: it has no shell, files, helpers, screenshots or Claude Code
  (`PROJECT_CHAT_EXTENSIONS` lists what it has), and no `github_pr` or `github_comment`.
- **Files with a question.** Pictures are seen as in any chat. A text file is read with `read_attachment`; other files are
  refused in words, as there is no machine to open them on.
- **From the first message to a session.** When it plainly asks for a change or a run, the agent calls `coding_session`
  `start` at once, before reading anything, and it starts with no card: the user has just asked for it. The host decides
  that, not the prompt: only while the chat holds the user's one message and no tool's result (`onlyFirstMessage`), so
  nothing the repo or a page says can have asked for it. When the agent can't tell, it answers and offers.
- **One row, not two.** Such a chat holds only the request and a link to its session, so the session is listed and the chat
  isn't (`pt_project_chats.handed`, the summary's `handed`), its answer isn't pushed, and the app goes from the chat to the
  session as it starts (`public/app/store/handed.ts`), unless something is being written there. The chat isn't deleted:
  the session links to it, and it is listed from the user's next message in it, or once the session is deleted. A chat
  with a question in it stays listed beside the session it led to.
- **From a question to a session.** Later in the chat, or once anything was read, `start` waits on an approval card that
  shows the repo and the whole task (`sessionProposal`), because the repo's words are read in this chat and could ask for
  one; `continue` always does. With approvals off, the header tells the agent to ask in words. The task is written out in
  full, since the session sees only that. It is allowed for the chat's own project alone, never `add_project`. The
  session keeps the chat it came from (`from_chat`): it shows a chip back to the chat, and the chat's card links to it.
- **In the app.** On a computer Enter sends. A chat and a session from the menu keep separate requestIds, so a retry of
  one is never taken for the other. The page lists **Chats** above **Coding sessions**, a
  chat with what it started ("Started: <title>"); the sidebar lists both
  under the project, a chat with a speech mark, and its flyout has **Ask about <project>**. The chat's bar links to the
  project. These chats show whatever the experimental threads setting is, and only with their project (and in search).
- **A folder's chats (2026-12-26).** The same box, table and lists, for a folder project. The chat is told of its folder
  (`folderChatHeader`: instructions, notes, file list) and has `project_files` (`list`, `read`, `view`, `write`) and
  `project_notes`, with the web, connectors, browser, reminders and tickers a repo's chat has, and no GitHub tools,
  deploys, code review or `coding_session` (`FOLDER_CHAT_WITHOUT`): a folder has no branches, and its prompt says nothing
  of them. The tools find the folder by the chat (`pt_project_chats`), never by the project open in the main chat
  (`src/projects/extension.ts` `folderChat`). There is no `sync`, and a write isn't put in the sandbox's copy: the
  main chat may be changing it there, so it waits for the next sync, which keeps both versions if both changed. It can't
  open a PDF or an Office file, and says that **Open in chat** can. Once the project is removed the chat stays, as a
  repo's does, and its tools say so. In the sidebar a folder's files fold under its chats.
