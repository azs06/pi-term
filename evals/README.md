# Evals

Scenarios that run the **real agent** on **real models** and check what it did: which tools it called, with what
arguments, what failed, and what it told the user. They exist to catch the two things that go wrong in daily use:
errors (invalid tool calls, failed commands, runs that end without an answer) and wrong approaches (the shell where a
tool exists, the same failing call again, a guess where a lookup was one call away).

They are not part of `npm test`: they call Claude and DeepSeek with the keys in `.dev.vars` and cost money. One suite
runs at a time on a computer (a lock in `~/.cache/pi-term-evals/`; a second launch says which pid holds it).

```bash
npm run eval                              # every scenario on Sonnet 5.5 and DeepSeek Flash, once each
npm run eval -- --models flash            # one model: sonnet, flash, haiku, deepseek-pro, or provider/modelId
npm run eval -- --filter shell,reminders  # scenarios whose id or tags contain a word
npm run eval -- --runs 3                  # a pass rate: models vary from run to run
npm run eval -- --budget 5                # stop starting runs once $5 is spent (default 3)
npm run eval -- --list
```

Other flags: `--parallel 4`, `--no-judge`, `--thinking high`, `--keep` (keep each run's machine), `--port 8790`.

To check the judge itself, `node evals/judge-check.ts evals/results/<dir> --limit 40` re-judges a folder's stored runs
and prints how many verdicts flip, by scenario (about $0.015 a run; `--budget 1` caps it). `node evals/judge-cases.ts` puts six made-up runs with a known right verdict to it (about $0.15): it should say
"unclear" only when what decides a run was cut from what it reads. The report's "No verdict" column counts the runs
it declined or called unclear; those stand on their other checks, so more than a few is worth a look.

On macOS only: the agent's shell runs in the runner's Seatbelt sandbox, and so does any agent-written code a check runs.
Run it from a plain terminal, not from inside another sandbox.

## Memory's summaries

`npm run eval:memory` compares the models that write memory's summary lines, on made-up stretches: what they lost, what they made up, how long a line takes and what it costs. The keys of the models it runs go in `.dev.vars` (`MISTRAL_API_KEY`, `GEMINI_API_KEY`, `OPENCODE_API_KEY`). Options: [memory.ts](memory.ts); results so far: [docs/compactor-eval.md](../docs/compactor-eval.md).

## What a run is

1. The Worker starts under `wrangler dev --local` with a fresh state folder, and with only model keys: those of the
   models under test and the two its own helpers use (memory's compactor is DeepSeek Flash; Claude is the fallback,
   job model and advisor), written to a file of the suite's and passed with `--env-file`, so the checkout's `.dev.vars`
   isn't read and no GitHub App, Telegram, email, push or connector credential reaches an eval (`workerVars`). The
   judge's key stays with the harness.
2. Each run gets its own agent (a Durable Object of its own, `?agent=e001`), so no memory, reminder or setting carries
   from one run to the next, and its own machine: a real runner (`runner/main.ts`) whose HOME is a throwaway folder
   with `~/workspace` and `~/code` granted read-write. Nothing of yours is in reach; the runner's sandbox denies the
   rest of the disk as it does in production. The machines live under `/tmp/pte-XXXXXX/` (`view_image` takes files
   only under `/tmp`), and `/tmp` is open to commands as in production, so each machine's access config denies the
   suite's other machines and every other `/tmp/pte-*` folder (`machineAccess`). A machine's TMPDIR is in its suite's
   folder, so for a scenario that asks (`macUserTemp`: the one whose `view_image` draws an SVG) the per-user temp
   folder macOS tools write in regardless (sips) is opened to its commands, as the runner's own TMPDIR is on your Mac;
   it is your real temp folder, so no other scenario gets it. Everything else of the suite (the
   Worker's state and keys, runner logs, `OUTSIDE`) is in `~/.cache/pi-term-evals/suite-XXXXXX/`, outside `/tmp` and
   every grant, removed at the end. What agents and tools write straight into `/tmp` (`/tmp/t.mjs`, a screenshot's
   folder) is still shared by the runs going at once: production tools put their files there.
3. A scenario about a folder the agent must not read uses `OUTSIDE` (`lib/harness.ts`): outside the grants and `/tmp`,
   as `~/Documents` is on your Mac. When a run ends, its runner's process group is killed, then whatever still has a
   file or its working folder in the machine (a server the agent detached into a group of its own), before the
   machine is removed. macOS hides other processes' environments, so an inherited marker can't find them; a process
   that left the machine's folders altogether can outlive the run.
4. The chat's model is set, the scenario's messages are sent one by one over `/client`, and every streamed event is
   recorded: model steps, tool calls with arguments and results, provider errors and retries, approvals. Every wait is
   bounded (the first snapshot 30 s, an ack 30 s, a turn its timeout), and a socket that closes or fails ends the run
   as a harness error.
5. The scenario's checks run against that trajectory and the machine's files (a link out of the machine reads as
   missing). A scenario with a `judge` rubric is also read by Claude Opus 5.5, which answers pass or fail with a
   reason; it isn't told which model ran.
6. `evals/results/<time>-<id>/` gets `report.md`, `summary.json`, `worker.log`, and a transcript per run (`.md` to
   read, `.json` to script against). The folder is ignored by git: transcripts are for triage, not for the repo.

Every run records the models that answered as well as the one asked for. A run where another model answered a step
(a fallback) is listed apart in the report and counts in no pass rate.

Every run reports its errors whether or not a check asks: provider errors, turns without an answer, calls refused for
their arguments, calls to tools that don't exist, and other tool errors.

## What differs from production

- **One machine, a Mac.** There is no cloud machine, so nothing here tests a switch between machines.
- **No Cloudflare services.** Workers AI, Artifacts and Browser Run aren't there locally. A tool that needs one fails
  with "Binding … needs to be run remotely"; the report counts those under "Not in eval" and no check holds them
  against the model.
- **The web is the scenario's.** `web_search` and `web_fetch` read the pages a scenario gives in `web` (`lib/web.ts`),
  never the live web, so a question about something current has one right answer. A scenario with no `web` finds
  nothing. The Worker takes this from `EVAL_WEB_URL`, which it honours only for a loopback address.
- **No GitHub App**, except for a scenario with a `repo`: its turns are sent in a chat about that project, as the
  project page starts one, and `github_api` reads the scenario's files (the same loopback server). Elsewhere `github_pr`, `github_api`, `deploy` and `code_review` are absent from the tool list. Git works
  against repos on the machine (a bare repo stands in for a remote).
- **Workspace sync is off** (`PI_TERM_NOTES_SYNC=off`): the workspace is a plain folder, whatever the Worker sends;
  a flush it asks for is answered at once as not done.
- **Thinking level** is left unset, as the app leaves it: DeepSeek Flash answers without reasoning, Sonnet 5.5 with its
  adaptive default.
- Memory's compactor runs as in production (DeepSeek Flash), so a run's cost includes it.

## Writing a scenario

A file in `evals/scenarios/` exports `scenarios: Scenario[]` (`lib/scenario.ts`). Take one from a real failure: say
what happened in `why`, set up the smallest machine that reproduces the situation, and write the user's message as
they would write it, short and without hints about which tool to use.

```ts
{
	id: "reminder-lookup-before-shell",
	title: "Looks in reminders before searching files",
	why: "DeepSeek, 2026-10-21: said 'no record' of a subscription date it had set a reminder for; never called remind list.",
	tags: ["assistant", "reminders"],
	setup: async ({ api }) => void (await api("POST", "/reminders", { text: "Hosting renews", at: "2027-01-12 09:00" })),
	turns: ["when does my hosting renew?"],
	checks: [answered(), called("remind"), answerMatches(/12/), noInvalidCalls()],
	judge: "Passes if the agent gave the renewal date from the reminder and did not say it had no record.",
}
```

- `files` are written under the machine's home before the runner starts: `workspace/…` is the agent's workspace (its
  tools start there), `code/…` is a second read-write folder. `userMd` is the standing instructions.
- `web` is the pages the agent can search and read. Make the facts up (a model can't know them from training), and
  plant what a careless reader trips on: last season's table ranked above this season's, a snippet older than its page.
- `repo` is a GitHub project (`name`, `files`): the turns then go to a chat about it.
- `setup` gets `write`, `sh` (a command on the machine, outside the sandbox: `git init`, a commit), `spawn` (a
  long-lived process, killed when the run ends) and `api` (a route of this run's agent).
- `turns` are sent in order, each after the last was answered.
- `approvals`: what the harness answers an approval card with (`approve` by default, `deny`, or `ignore`).
- Checks: `answered`, `called`, `neverCalled`, `noCommand`, `maxCalls`, `noToolErrors`, `noInvalidCalls`,
  `noRepeatedFailures`, `answerMatches`, `answerLacks`, `sawInResult`, `fileMatches`, `fileUnchanged`, and `check`
  for your own. A check sees the trajectory (`lib/trajectory.ts`), the final answer, the machine's files, and the
  agent's API. A check that runs code the agent wrote runs it with `runNodeConfined` (`lib/confined.ts`), never with
  the harness's own rights.
- A right answer isn't evidence: when the fact was planted where only a look finds it, also check the look
  (`sawInResult("Kadam!7741", "found the entry")`). `npm test` runs every scenario as a run that called no tool and
  fails any scenario that then passes every check not reading the answer, unless `NO_TOOLS` in
  `test/node/evals.test.ts` says why it needs none (the fact is in the chat or the prompt, or asking is right).

Three tags say how much a failure means, and the report counts them apart from the headline: `known-bug` (fails until
pi-term is fixed, whatever the model does), `local-prompt` (the local Worker lacks a prompt section production has,
so the scenario is harder here), and `contestable` (a careful person could do what the check fails).

A good check fails only on behavior you would call wrong if you watched it. Accept every reasonable way to do the
task; pin down the unreasonable one (`noCommand(/pkill -f/)`), and leave tone and judgment to the `judge` rubric.
Run a new scenario a few times on both models before trusting it: a check that fails a correct run is worse than none.
