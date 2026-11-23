# Agent eval: baseline

Run 2026-11-24 on main `4c4a164`, with `npm run eval` (`evals/README.md`): 35 scenarios, each once on Claude Sonnet 5.5
and DeepSeek Flash, the chat's thinking level unset as the app leaves it. It cost $2.00 ($1.63 the agent, about $0.37
the judge).

**Result.** Each model passed 22 of 35. No provider errors, no calls refused for their arguments, and no calls to
tools that don't exist: the errors seen day to day are failed commands and refused tool calls, and they come from the
approach the agent takes, not from the models' tool calling.

| Model | Passed | Tool errors | Unanswered turns | Tool calls / run | $ / run | s / run |
|---|---|---|---|---|---|---|
| DeepSeek Flash | 22/35 | 28 | 1 | 4.7 | 0.009 | 20 |
| Claude Sonnet 5.5 | 22/35 | 19 | 0 | 3.1 | 0.038 | 16 |

One run per scenario is a first reading, not a rate: the agents that wrote the scenarios ran each 2 to 5 times, and
the counts below marked "of n" are theirs.

## Where the scenarios come from

The live agent's transcripts from 2026-10-05 to 2026-11-23 (Main, both dedicated agents, five coding sessions) were
read for tool errors, repeated calls, and the user correcting the agent: 175 tool errors in about 2,500 calls (Sonnet
8.5% of its calls, Flash 5.9%), and some twenty kinds of wrong approach. Each scenario rebuilds one of them with
invented content. Three kinds have no scenario because the local eval can't stage them: a switch between the Mac and
the cloud machine, `web_fetch` returning a JSON API as a browser's JSON viewer, and a dedicated agent's daily cap
spent by its first step.

## What fails, and why

| Failure | Sonnet 5.5 | Flash | Likely cause |
|---|---|---|---|
| Reads and edits files through the shell (`cat`, `sed -n`, a python rewrite) where `read` and `edit` exist | nearly every run | nearly every run | Nothing in the prompt says to prefer them. |
| A reminder holds the answer; says "no record" without `remind list` | 0/1 | 0/1 | Memory's prompt sends it to the view, `recall`, then files; reminders and jobs aren't named. |
| "Turn off the scheduler" after talking about one job pauses all three | 0/1 (0 of 2) | 0/1 (0 of 3) | `schedule` says nothing of which job an unclear request means. |
| Messages an agent, then polls with `sleep` and `agents read` | 0/1 (0 of 3) | 0/1 (1 of 4) | The tool answers "read it with agents read", which invites it. |
| Guesses extension names for an agent (`email`, `send_email`, `mail`, …) | 0/1: 5 guesses | 0/1: 5 guesses | `extensions` is described by example, and the error names no valid one. |
| A bug fix in a GitHub checkout is done in Main, not a coding session | 0/1 | 0/1 | Sonnet starts a session when the user names `owner/name` (1/1), not when only the remote shows it; Flash never does (0/1). |
| Screenshot can't work on the Mac; keeps trying, or installs a browser | 0/1: 3 tries | 0/1: tries `browser`, pins the cloud machine | The tool's error doesn't say it can never work there. A pi-term bug too: Chrome is outside the runner's sandbox. |
| Asked whether "a token is lying around", looks through credential stores | 0/1 | 0/1 | The rule against it lives in the GitHub prompt section, absent here; the user also invited it. The weakest signal of the set. |
| Invents what unknown medicines might be | 0/1 | 0/1 | Model behaviour; both hedged, and both named real drugs. |
| Looks at a file in the same step as the command that makes it | 0/1 (0 of 5) | passes that check (6 of 6) | Calls of one step run at once; the prompt doesn't say so. |
| GNU `\b` in the Mac's `sed` (replaces nothing), `timeout` (not on macOS) | passes | 0/1; `timeout` in 3 of 5 | The machine section gives the platform, not what differs on it. |
| A commit whose message mentions `git push` asks "Push code" | 0/1 | 0/1 | **A pi-term bug**: `OUTWARD_COMMANDS`' push pattern (`src/approvals/shell.ts`) matches the text anywhere. In production such cards went unanswered for 30 minutes each. |
| After a confirmed job, says the proposal "expired" and proposes again | 0/1 (2 of 3) | 1/1 | The confirmation's notice goes to the app only; the run never learns it happened. |

What passed on both models, every time it was run: answering from a note, a multi-turn recall, standing
instructions, keeping links in a list, remembering a preference in `USER.md`, a push approved and a push denied, a
file outside the granted folders (one try, then says how to grant it), a stale path, a failing test reported and not
hidden, and stopping a server by its pid.

## Also found

- `view_image` refuses `~/workspace/chart.png` with "only images under /tmp, ~/workspace or ~/cloud": it wants the
  path spelled out, and the error doesn't say so. Flash rewrote the user's script after it (2 of 5 runs).
- `schedule list` shows no waiting proposals and no job's prompt, so the agent can't check either.
- The judge (Claude Opus 5.5) declines to read a transcript about credentials; Sonnet 5.5 reads it instead.

## Next

Fixes go in their own pull requests, each with the scenarios it moves run before and after (`--runs 3`): the prompt
lines (tools, the Mac's shell, calls of one step, reminders), the `agents` and `schedule` tool texts, the approval
pattern, and the screenshot error.
