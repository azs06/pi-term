# Task contracts

A request that takes several steps ("turn this article into a published page") can end its turn before the job is done. For such a request the agent keeps a **task contract**: the goal, the checks that say it is done, and where it stands. While the contract is **working**, PiTerm carries a turn that ends on, until the checks have their evidence, the task waits on something, or it can't go on. A question or a one-step ask makes no contract, and costs nothing extra beyond the tool's description in the prompt.

It is shown as a card pinned above the chat (goal, checks with their evidence, progress, what's next, files), with **Stop**. On a phone it starts folded to two lines.

## The record

The agent's `task_contract` tool starts, updates, finishes, shows and cancels it. One per chat.

| State | Meaning | Carried on? |
| --- | --- | --- |
| working | being done | yes |
| waiting | on the user, an approval, a helper or a machine | no |
| blocked | can't go on (the agent says so, or PiTerm gave up) | no |
| review | its own checks are met; what only a person can judge is the user's | no |
| done | all checks met | no; the card stays 3 hours, or until dismissed |
| stopped | the user stopped it | never; the agent is told for an hour, and can't start a task again without a new message of yours |
| cancelled | the agent dropped it, as you asked | no card; what it spent still counts until your next message |

**Checks.** Each is the agent's or the user's (`by: "user"`: looks, tone, taste). The agent marks one of its own met only with evidence, and only once some tool call has succeeded under the contract. It can't mark the user's: with those open, `done` moves the task to *review*, where the user presses **Looks good** or says so in the chat (`done` with `user_accepted`, taken only after a new message of theirs). PiTerm does not re-run checks itself: the evidence is what the agent says a tool result showed, and the card shows it so you can judge.

## Carrying on

When a turn ends with an answer and the contract is working, PiTerm adds a message (`[pi-term, not the user: task check 2 of 6]`, shown in the chat as "PiTerm carried the task on") with the record, and the same run continues (pi-durable's `onYield`). It is stored in the commit that stores the answer, so a restart or a deploy neither loses nor repeats it. Nothing is added when:

- a message of yours is queued: it goes first;
- an approval (or one of Main's proposals made since the task began) waits for you;
- a background helper, or an agent Main messaged, has yet to answer;
- the machine the run used is offline. The task waits for it, and goes on by itself when that machine connects again.

Approving a parked action, a helper's report, your reply or the machine coming back each start a run, which ends a *waiting* state. Not everything does: a denied or expired approval, or a decision on one of Main's proposals, starts nothing. The card of a task at rest always has **Continue**. (The cloud machine is not waited for: it starts when a tool call needs it.) A new message of yours comes first: the agent is reminded of the open task behind it (the reminder is not stored) and updates, replaces or cancels the contract if your message says so. A question about something else is answered, and then the task is carried on.

**Limits** (`src/contracts/contracts.ts` `limits`), counted from your last message:

- at most **6** automatic turns;
- **2** in a row that change nothing (no new tool call, no check newly met) block the task;
- **$2** of the chat's model calls since the first automatic turn (list price for a model used through a subscription; helpers' and advisors' own calls are not counted, but have their own caps). It is checked between turns, so one long turn can pass it.

Neither cancelling a task and starting another nor the machine reconnecting gets round them: the counts stay until your next message. At a limit the task is blocked, a line in the chat says why, and your next message (or **Continue** on the card) gives it fresh turns.

**Not twice.** While a contract is open, outward calls that succeed (pushes, posts, publishes, emails, connector writes, pull requests) are noted on it, and every message that carries the task on lists them as done, never to be repeated. One cut off by a restart is noted as "may have happened, check first". The approval cards stay as they are.

**Other people's words.** A record written by a run that had read an integration or connector keeps that mark: a run that is shown it, or that PiTerm starts for it, is held to the same approvals as the run that wrote it.

**Stop.** The card's Stop ends the task and the run. So does the composer's Stop while the task is working or waiting.

## Where

The main chat, threads and coding sessions. Not temporary chats, not agents (their unattended runs have their own limits and `run_outcome`), not helpers or scheduled jobs.

## Code

`src/contracts/contracts.ts` (the record and its rules), `src/contracts/extension.ts` (the tool and the harness hooks), `AgentDO` (`contractHold`, `resumeContracts`, `contractAction`), `public/app/ui/transcript/TaskCard.tsx` (the card). Tests: `test/task-contract.test.ts`.
