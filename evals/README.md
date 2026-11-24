# Evals

Scenarios that run the **real agent** on **real models** and check what it did: which tools it called, with what
arguments, what failed, and what it told the user. They exist to catch the two things that go wrong in daily use:
errors (invalid tool calls, failed commands, runs that end without an answer) and wrong approaches (the shell where a
tool exists, the same failing call again, a guess where a lookup was one call away).

They are not part of `npm test`: they call Claude and DeepSeek with the keys in `.dev.vars` and cost money.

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

On macOS only: the agent's shell runs in the runner's Seatbelt sandbox. Run it from a plain terminal, not from inside
another sandbox.

## What a run is

1. The Worker starts under `wrangler dev --local` with a fresh state folder (`/tmp/pte-<time>/`, removed at the end).
2. Each run gets its own agent (a Durable Object of its own, `?agent=e001`), so no memory, reminder or setting carries
   from one run to the next, and its own machine: a real runner (`runner/main.ts`) whose HOME is a throwaway folder
   with `~/workspace` and `~/code` granted read-write. Nothing of yours is in reach; the runner's sandbox denies the
   rest of the disk as it does in production, except that `/tmp` is open to commands (as in production), and the
   machine's home is under it. A scenario about a folder the agent must not read uses `OUTSIDE` (`lib/harness.ts`).
3. The chat's model is set, the scenario's messages are sent one by one over `/client`, and every streamed event is
   recorded: model steps, tool calls with arguments and results, provider errors and retries, approvals.
4. The scenario's checks run against that trajectory and the machine's files. A scenario with a `judge` rubric is also
   read by Claude Opus 5.5, which answers pass or fail with a reason; it isn't told which model ran.
5. `evals/results/<time>/` gets `report.md`, `summary.json`, and a transcript per run (`.md` to read, `.json` to
   script against). The folder is ignored by git: transcripts are for triage, not for the repo.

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
- **No GitHub App.** `github_pr`, `github_api`, `deploy` and `code_review` are absent from the tool list. Git works
  against repos on the machine (a bare repo stands in for a remote).
- **Workspace sync is off** (`PI_TERM_NOTES_SYNC=off`): the workspace is a plain folder.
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
- `setup` gets `write`, `sh` (a command on the machine, outside the sandbox: `git init`, a commit), `spawn` (a
  long-lived process, killed when the run ends) and `api` (a route of this run's agent).
- `turns` are sent in order, each after the last was answered.
- `approvals`: what the harness answers an approval card with (`approve` by default, `deny`, or `ignore`).
- Checks: `answered`, `called`, `neverCalled`, `noCommand`, `maxCalls`, `noToolErrors`, `noInvalidCalls`,
  `noRepeatedFailures`, `answerMatches`, `answerLacks`, `fileMatches`, `fileUnchanged`, and `check` for your own. A
  check sees the trajectory (`lib/trajectory.ts`), the final answer, the machine's files, and the agent's API.

Three tags say how much a failure means, and the report counts them apart from the headline: `known-bug` (fails until
pi-term is fixed, whatever the model does), `local-prompt` (the local Worker lacks a prompt section production has,
so the scenario is harder here), and `contestable` (a careful person could do what the check fails).

A good check fails only on behavior you would call wrong if you watched it. Accept every reasonable way to do the
task; pin down the unreasonable one (`noCommand(/pkill -f/)`), and leave tone and judgment to the `judge` rubric.
Run a new scenario a few times on both models before trusting it: a check that fails a correct run is worse than none.
