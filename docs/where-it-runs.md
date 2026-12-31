# Where a chat or task runs: Auto, Machines, Sandbox

Status: being built. Reviewed by Fable on 31 Dec 2026; the live timings were checked too.

## Words

| Shown | Means | Replaces |
|---|---|---|
| **Auto** | Works in the cloud. When a step needs git, npm or the network it borrows an awake machine, else uses the sandbox. First, and the default. | "Cloud workspace", "Automatic" |
| **Machines** | The user's own devices, each by name (Mac, raspberrypi) | "Runners", "your computer" |
| **Sandbox** | The one shared cloud sandbox | "Cloud machine" |
| **Default machine** | The machine Auto borrows first; set in Settings only | "Default runner", "Primary" |

Amp's words: "Orbs are cloud sandboxes", a "runner runs on a machine you already have", and its picker says "New Orb" and groups devices under "Runners". Amp documents no automatic choice: Auto is ours.

Machines replaced Runners on 31 Dec 2026, at the owner's wish: a device isn't named as Amp names it. The sandbox is never called a machine. "Runner" is only the background program on a device (`pt runtime status`).

Internal ids, stored keys, routes and tool names (`cloud`, `cloud.workspace`, `use_machine`, `runner-tokens`) do not change.

## The picker

One component wherever a place is chosen, in this order: Auto; Machines (awake first); Sandbox.

- Auto is the agent's own setting. Set to the cloud: "Cloud first. Uses a machine or the sandbox when needed." Set to a machine (or the default one): "Mac while it's awake, else the sandbox." The server's `ChatMachine.place` and `own` say which.
- A machine: online / asleep / needs update. The version and "Make primary" move to Settings → Machines.
- Sandbox: ready / asleep / starting / restoring / last start failed. Pickable in every one of them. Not listed when the install has no sandbox, or one that keeps nothing.
- A place that can't take a coding session stays listed, disabled, with the reason and a link to Settings → Machines.
- An agent's "Where it works" has Auto (stored `"cloud"`), Default machine (stored none) and each machine. No Sandbox there: the server has no such setting, and nobody asked for one.

## Contract

`src/runner/where.ts` has `parseWhere` and `SandboxView`. `where` is `"auto"`, `"sandbox"` or `"runner:<id>"`.

- `POST /projects/:id/sessions` and the socket's `open {new:"thread"}` take `where`, checked before anything is made. Left out: as today. It is part of the retry key, as the model is. `POST /projects/:id/chats` takes it too: the chat itself runs nothing on any machine, and keeps it for the coding sessions it starts.
- `sandbox` and `runner:<id>` write a pin when the chat is made, always (today naming the only runner writes none). `auto` writes nothing.
- A coding session on Auto goes as today: the default machine if it is awake and can hold a checkout, else the sandbox.
- Refusals are `{error}` in the user's words. 400: `where` is malformed. 404: no such machine. 409: Restricted, no folder for sessions, asleep (sessions only), no sandbox. On the socket: the error frame a refused open already uses.
- `POST /conversations/:id/machine {machine}` also takes the three `where` words. Answers: 200 `{moved, machine}`; 202 `{moved, machine, starting: true}` when the sandbox is being started; 202 `{handoff: true, machine}` and 200 `{ask, machine}` as today.
- `ChatMachine` gets `sandbox?: SandboxView`, sent to the app whenever it changes. "starting" is known in memory only: after a restart it reads asleep or failed.

## Sandbox

What happened on 28 Dec: `GET /cloud-usage` shows that start as `container 0.5 s, connect 179.5 s`, exactly 180 s in all. The sandbox's runner never connected and the start timed out. "It stopped while ~/cloud was restored" was the wrong reason. Good starts take 130 to 200 s, so "about a minute" is wrong too: say "2 to 3 minutes".

`useMachine` then refuses `cloud` while `cloud-unavailable` is set, in words written for the agent, and `moveChat` passes them on.

1. The user picking Sandbox is the approval: one function lifts the refusal, pins the chat, starts the sandbox apart from the request (joining a start under way, and settling an open wake card) and answers 202. The app shows "Starting the sandbox… 2 to 3 minutes", then ready.
2. A failed start says why in one line, with Try again and Use Auto. A chat pinned to a sandbox that never came up since the pin leaves it plainly, with no hand-off.
3. The true reason of a failed start is recorded: a runner that never connected says so.
4. `cloudBusy` counts a start and a restore under way, so the 5-minute idle stop can't cut one off.
5. One automatic retry per failure, kept on the mark, never in the run that failed; at most three a day for the whole install, in a key of its own that a success doesn't clear. Counted when the start is really asked for, so callers that join one count once. Then the wake card, as today.
   Covers: a chat's or session's own run, `borrow_machine`, `cloud_machine` start. Not: jobs, scheduled checks, watch-woken runs, helpers of those, a restart after a crash. Not for a reason a retry can't fix (too old, provider account). Routing must see the same answer.
6. The saved copy: a sandbox whose restore didn't finish is never saved or snapshotted over it. Test a stop midway, and a full copy that fails twice.
7. Nothing `moveChat` answers is text written for the agent.

## Work

One branch `pi/where-it-runs`, one PR to `main`. Each agent has its own worktree and owns its files.

| Step | Agent | Work | Owns |
|---|---|---|---|
| 1 | A | "Sandbox" above, and the `machine` frame and route | `src/cloud/`; in `src/agent-do.ts` everything on machines (about 6640-10990, 12870-13000), the `/machine` route; `ChatMachine` in `src/clients.ts` |
| 1 | B | `where` on new sessions and new threads | in `src/agent-do.ts` `startSession`/`takeSession` and making a thread; `OpenTarget` in `src/clients.ts`; `src/sessions/`, `src/conversations/`. Pins through `movePref`, which it doesn't change |
| 1 | C | The picker and the chat's sheet, against this contract with fixtures | `public/app/ui/machines/`, `public/app/store/types.ts`, its styles |
| 2 | D | Picker in the project's task box and new chats; agents' "Where it works" | `public/app/ui/projects/`, `composer/`, `agents/AgentFields.tsx`, `store/` |
| 2 | E | Words the user reads everywhere else: Settings, sidebar, toasts, cards, `pt`, docs. What the agents are told keeps its words, plus one line saying what the app calls them | the rest of `public/app/`, card texts in `src/`, `cli/`, `docs/` |
| 3 | F | Independent review of the whole diff; no fixes | nothing |

Between steps the lead merges, runs every suite and tries the app locally. After step 3 the lead fixes what F found and tests both themes, on desktop and phone.

## Done when

- The picker reads Auto, Machines, Sandbox everywhere, and no screen says "cloud machine", "cloud workspace" or "primary".
- A new chat and a new coding session can each be started on Auto, a named machine or the sandbox, and run there.
- Picking a sandbox that is asleep, or whose last start failed, starts it with a message, or says plainly why not.
- Existing chats and agents keep the place they have.
- With no machine paired, everything but the Machines group works.
- Live, with the user's yes: one start of the real sandbox, and one session on each place.
