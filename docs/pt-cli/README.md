# The `pt` CLI

One installable program to chat with PiTerm and to add machines to it. Designed by Claude and Neon on 2026-12-29; nothing is
built yet.

- [Phase 1](phase-1.md): one release that runs without the repo; versions, signing, updates.
- [Phase 2](phase-2.md): the install script, `pt login`, `pt onboard`, `pt grant`, `pt runtime`, `pt doctor`.
- Later: 3, a cloud-or-machine choice for new coding sessions, and a cloud git identity; 4, a Pi-style terminal UI with approval
  cards; 5, `cd repo && pt`.

## Decided by the owner

1. Personal and self-hosted, with no hard-coded address.
2. `pt login` by a code approved in the browser, checked by the Worker.
3. One `pt`, shipped with its own Node.
4. The single shared cloud machine stays.
5. Cloud-first is a choice for new coding sessions only. Main's routing does not change.

The agent itself stays in the cloud. `pt` does not work offline.

How to put it into use, step by step: [rollout.md](rollout.md).

## Build order

| Step | Pull request | Needs |
|---|---|---|
| 1 | 1.1 Bundle-ready runner, and the sandbox gaps closed | |
| 2 | 1.2 `build:pt` and tests on macOS and Linux | 1.1 |
| 2 | 1.3 Versions and "Needs update" | 1.1 |
| 2 | 2.0 Origin check on the browser's `/client` | |
| 2 | 2.1 CLI logins in the Worker and Settings | |
| 3 | 2.2 `pt login` and `pt logout` | 1.1, 2.1 |
| 3 | 2.3 `pt grant`, `pt runtime`, `pt onboard`; then the hard-coded address goes | 1.2 |
| 3 | 1.4 Signed releases | 1.2 |
| 4 | 2.4 Install script and `pt doctor` | 1.4, 2.3 |
| 4 | 1.5 `pt update` and rollback | 1.3, 1.4, 2.3 |
| 5 | Try it on a spare Linux machine, then move the Mac | 2.4, 1.5 |
| 6 | 1.6 The cloud machine on the same bundle | 1.2 |
