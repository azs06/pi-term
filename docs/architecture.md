# Architecture

<picture>
  <source srcset="../.github/assets/architecture-dark.png" media="(prefers-color-scheme: dark)">
  <source srcset="../.github/assets/architecture-light.png" media="(prefers-color-scheme: light)">
  <img src="../.github/assets/architecture-light.png" alt="PiTerm architecture" width="100%">
</picture>

## Layout

- `src/index.ts`: Worker entry. Checks the bearer token and routes to the `AgentDO` named by `?agent=` (default `root`). The runner paths, which reach it before any credential check, take only `root` or a name the `RUNNER_AGENTS` var lists (comma-separated); any other name, or an empty one, is a 404. So an agent a signed-in client reaches under another name needs that name in `RUNNER_AGENTS` too: without it, its runners, its cloud machine, and its saved ~/cloud and project file links can't reach it.
- `src/agent-do.ts`: `AgentDO`. Opens the harness on DO SQLite and uses alarms to keep runs alive and resume them after eviction.
- `src/storage/do-sqlite.ts`: the `SqliteDatabase` adapter over `ctx.storage`. It passes pi-durable's storage conformance suite.
- `src/runner/protocol.ts`: the runner wire protocol (JSON frames over one WebSocket), shared by both sides.
- `src/runner/remote-env.ts`: `RemoteExecutionEnv` (an `ExecutionEnv` whose files and processes live on the runner) and `RunnerLink` (call correlation, plus a liveness watchdog that fails in-flight calls when the Mac goes silent).
- `src/runner/relay-provider.ts`: a pi-ai provider whose requests stream through the runner.
- `src/contracts/`: task contracts ([task-contracts.md](task-contracts.md)): a multi-step request's record, and the hooks that carry it on until it is done.
- `src/jobs/`: scheduled jobs: their schedules (`schedule.ts`), the free check before a run (`gate.ts`), runs and reports (`jobs.ts`), and the agent's tools (`extension.ts`).
- `runner/`: the Mac side. `main.ts` (connection, heartbeat, reconnect, single-instance lock), `server.ts` (serves calls with `NodeExecutionEnv` and model requests with pi's `ModelRuntime`), `access.ts` (which folders the agent may use, and the shell sandbox), and `install.sh`/`uninstall.sh` (launchd).


## From the pi coding agent

`extensions/pi/pi-term.ts` links a local pi session with the always-on agent. Install: `ln -s "$(git rev-parse --show-toplevel)/extensions/pi/pi-term.ts" ~/.pi/agent/extensions/pi-term.ts`. Then in pi: `/pt send <message>` asks PiTerm; `/pt note <text>` saves to `workspace/inbox.md`; `/pt handoff [goal]` writes a handoff note from the session (you edit it first) and hands it to PiTerm to carry on, from your phone for instance, and to remember; `/pt pull [n]` brings PiTerm's last n memory lines into the session. Auth is the `pt` CLI's, and so is the address: set `PI_TERM_URL` to your Worker in the shell pi runs in (there is no default, and each command says so until it is set).
