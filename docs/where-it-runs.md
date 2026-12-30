# Where a chat or task runs: Auto, Runners, Sandbox

Status: plan, not built.

## Words

| Shown | Means | Replaces |
|---|---|---|
| **Auto** | Works in the cloud. When a step needs git, npm or the network it borrows an awake runner, else uses the sandbox. First, and the default. | "Cloud workspace", "Automatic" |
| **Runners** | The user's own devices, each by name (Mac, raspberrypi) | "Machines", "your computer" |
| **Sandbox** | The one shared cloud sandbox | "Cloud machine" |
| **Default runner** | The runner Auto borrows first; set in Settings only | "Primary" |

Amp's words: "Orbs are cloud sandboxes", a "runner runs on a machine you already have", and its picker says "New Orb" and groups devices under "Runners". Amp documents no automatic choice: Auto is ours.

Internal ids, stored keys, routes and tool names (`cloud`, `cloud.workspace`, `use_machine`, `runner-tokens`) do not change.

## The picker

One component wherever a place is chosen, in this order: Auto; Runners (awake first); Sandbox.

- Auto: "Cloud first. Uses a runner or the sandbox when needed."
- A runner: online / asleep / needs update. The version and "Make primary" move to Settings → Runners.
- Sandbox: ready / asleep, starts in about a minute / starting / last start failed. Always pickable.
- A place that can't take a coding session stays listed, disabled, with the reason and a link to fix it.

## Contract (fixed before the agents start)

`where`: `"auto"`, `"sandbox"` or `"runner:<id>"`. Left out, it means what happens today.

- `POST /projects/:id/sessions`, `POST /projects/:id/chats` and the socket's `open {new:"thread"}` take `where`, checked before anything is made. It is part of the retry key, as the model is.
- For a coding session Auto is the default runner if it is awake and can hold a checkout, else the sandbox (the cloud's git can't reach GitHub).
- `POST /conversations/:id/machine` takes the same words besides today's ids.
- Sandbox state in the app: `{state: "ready"|"asleep"|"starting"|"failed", at?, reason?}`, sent when it changes.

## Sandbox error

`useMachine` refuses `cloud` while `cloud-unavailable` is set, and hands the user a message written for the agent. The mark is lifted only by a wake, which only the agent (a card) or Settings can ask for.

- The user picking Sandbox is the approval: move the chat, start the sandbox, show "Starting the sandbox…", then ready.
- A failed start says why in one line, with Try again and Use Auto. The message the user sent is kept.
- When Auto needs a sandbox whose last start failed, it tries once more by itself, at most three times a day across all chats; after that it asks on the wake card, as today. A sandbox nothing uses still stops after 5 minutes. (The user's decision, 31 Dec 2026: cost is the concern.)
- No text written for the agent (tool names, "call …") may reach the app from `moveChat`.
- Find why the restore stopped (28 Dec 02:37, "it stopped while ~/cloud was restored"), and test a stop midway. The saved copy must never be overwritten by a sandbox whose restore didn't finish.

## Work

One branch `pi/where-it-runs`, one PR to `main`. Each agent has its own worktree and owns its files.

| Step | Agent | Work | Owns |
|---|---|---|---|
| 1 | A | Sandbox: wake on pick, states, the restore failure | `moveChat`, `useMachine`, wake and start code in `src/agent-do.ts`; `src/cloud/` |
| 1 | B | `where` on new sessions and chats | `startSession`, project and chat routes in `src/agent-do.ts`; `src/clients.ts`, `src/sessions/`, `src/projects/` |
| 1 | C | The picker and the chat's sheet, against the contract with fixtures | `public/app/ui/machines/`, its styles |
| 2 | D | Picker in the project's task box, new chats, agents' "Where it works" | `public/app/ui/projects/`, `composer/`, `agents/AgentFields.tsx`, `store/` |
| 2 | E | Words everywhere else: Settings, sidebar, toasts, what the agents are told, `pt`, docs | the rest of `public/app/`, prompt text in `src/`, `cli/`, `docs/` |
| 3 | F | Independent review of the whole diff; no fixes | nothing |

Between steps the lead merges, runs every suite and tries the app locally. After step 3 the lead fixes what F found and tests both themes, on desktop and phone.

## Done when

- The picker reads Auto, Runners, Sandbox everywhere, and no screen says "cloud machine", "cloud workspace" or "primary".
- A new chat and a new coding session can each be started on Auto, a named runner or the sandbox, and run there.
- Picking a sandbox that is asleep, or whose last start failed, starts it with a message, or says plainly why not.
- Existing chats and agents keep the place they have.
- With no runner paired, everything but the Runners group works.
- Live, with the user's yes: one start of the real sandbox, and one session on each place.
