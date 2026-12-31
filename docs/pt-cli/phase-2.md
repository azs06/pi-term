# Phase 2: Installer, `pt login`, Onboarding, Grants, Runtime & Doctor

Design for the standalone `pt` machine-onboarding and CLI-auth layer, building on Phase 1's bundled JS + Node distribution. No product code yet.

## 1. Shared contract & handoffs with Phase 1
The shared layout (`~/.local/share/pi-term/versions/<version>/`, `current` symlink, `~/.local/bin/pt` regular-file launcher, state in `~/.config/pi-term`, service running `current/pt runtime run`) works as agreed:
- Phase 1 PR 1 owns the sandbox hardening in `runner/access.ts` (`~/.local/bin/pt`, launchd plist, and systemd unit in `readOnly`; `~/.config/pi-term` always in `builtInDeny`) so there is one cloud image rebuild. Note: `~/.local/bin/pt` **must be a regular file, never a symlink**, so Linux `bwrap` can `--ro-bind` it (`runner/access.ts:790-799`).
- Both `~/.local/bin/pt` and the `launchd`/`systemd` service exec `current/pt`, so `pt update` only swaps `current` and restarts the service.

## 2. Install script (`scripts/install.sh`)
Only the thin pre-Node bootstrap stays in POSIX `sh` (~100 lines, generated/stamped by Phase 1's `scripts/release-sign.ts` with the release version and per-platform archive SHA-256s embedded inside it):
- **Platform gate**: macOS `arm64` and Linux `x64`/`arm64` (leave `darwin-x64` out until a machine needs it). Reject WSL 1 early (`/proc/version` matches `Microsoft` without `WSL2` and `/run/WSL` absent); refuse unsupported OS/arch clearly.
- **No-symlink guard**: port `folders_are_real` (`runner/install.sh:296-304`) for `~/.local`, `~/.local/share`, `~/.local/share/pi-term`, `~/.local/bin` (refuse if any is a symlink or non-directory; create `0755`).
- **Download, verify, stage**: fetch the platform tarball for the pinned version into `~/.local/share/pi-term/.staging.<pid>` (cleaned on `EXIT`/`INT`/`TERM`), verify SHA-256 against the hash embedded in `install.sh` (the one thing first install trusts over HTTPS from GitHub; subsequent `pt update` verifies Ed25519), and smoke-test `<staged>/pt --version`.
- **Atomic swap**: move into `~/.local/share/pi-term/versions/<version>/`, atomically replace `current` via temp symlink + `rename(2)` using the staged Node (`runner/install.sh:290-292`), and write `~/.local/bin/pt` as a regular `0755` script execing `~/.local/share/pi-term/current/pt "$@"`.
- **PATH & `pt` collision check**: inspect `PATH` and `command -v pt`. On macOS, Homebrew `tcl-tk` installs `/opt/homebrew/bin/pt` (per brief). Warn explicitly whenever `~/.local/bin` is absent from `PATH` or appears *after* another `pt`, and print the exact shell rc line (`export PATH="$HOME/.local/bin:$PATH"` *after* `brew shellenv`). Never silently edit dotfiles.
- **Scope boundary**: does **not** login, pair, or install a service; prints `pt login <your-url>` and `pt onboard <your-url>`.

**As built (PR 2.4):**

- It has about 250 lines. A third is one program for the staged Node, which does all that must be exact: ordering versions, comparing trees, and each rename.
- **The same version again** is downloaded, checked and compared. If the copy there is the same, it stays. If not, it is left as it is, since a runner may run from it, and the new one goes to `versions/<version>.2`.
- **An older version** is refused without `--downgrade`. Old versions are left for `pt update` to remove.
- **Root is refused:** the runner would run the agent's commands as root, and under sudo the files would not be yours. So are musl, 32-bit systems and Intel Macs; a shell under Rosetta on Apple silicon is not.
- **A `~/.local/bin/pt` that isn't pt's**, or was changed, stops it before the download. pt's own is written before `current` switches, so nothing can fail after that, and is made in the staging folder: commands may write in `~/.local/bin`, and could put a symlink in its way.
- WSL 1 is told by the kernel's version alone, as in `runner/platform.ts`, without `/run/WSL`.
- `cli/release.json` also has the repo that published the release. Add machine makes the install command from it (`cli/release-address.ts`), so a fork's PiTerm points at the fork's release.

## 3. `pt login` and `pt logout`

### 3.1 How CLI tokens pass Cloudflare Access (and browser/CSRF safety)
Cloudflare Access guards the whole hostname (`scripts/setup-access.ts:156-167`), with path-scoped bypass apps for `/runner` and `/s` (`scripts/setup-access.ts:171-184`).
- **Add one Access bypass app for `${hostname}/cli`** in `scripts/setup-access.ts` (reusing the `pi-term runners bypass` policy; *not verified against live Cloudflare Zero Trust Free plan app-count limits—verify during implementation*).
- **Zero impact on browser WebSockets & CSRF**:
  - Browser clients keep using `/client` and root API routes, 100% behind Cloudflare Access (`SameSite=Lax; HttpOnly`, `scripts/setup-access.ts:163-164`). Adding a same-origin `Origin` check on browser `/client` WS upgrades (`src/agent-do.ts:2736-2741`) to block CSWSH from sibling subdomains (`pi-artifacts.*`) ships in **its own small PR** so today's browser app changes independently.
  - Every `/cli/*` route **ignores cookies**, **never accepts `Sec-WebSocket-Protocol: bearer.*`** (`src/auth.ts:103`) or query-string tokens, and **rejects any request carrying an `Origin` header or a `Sec-Fetch-Site` value other than `none`** (a *missing* `Origin` and *missing* `Sec-Fetch-Site` pass, which is what Node 24's `fetch` and `WebSocket` send). Checked in `src/index.ts` before waking the DO. Browsers cannot reach `/cli/*` or `/cli/client`.
  - Browser approval/revocation endpoints (`/cli-logins/check`, `/cli-logins/approve`, `/cli-logins/refuse`, `GET/DELETE /cli-logins*`) stay **outside `/cli/*`**, behind Cloudflare Access, and enforce `crossSiteRefusal(request)` (`src/runner/pairing.ts:116-122`).
- **Pre-Access / no-bypass fallback**: when `!accessConfigured(env)`, `/cli/*` works identically. If Access is configured without the `/cli` bypass, `pt login` detects the 302/HTML Access redirect (as `runner/pair.ts:127-129` does for `/runner`) and tells the user to re-run `scripts/setup-access.ts`.

### 3.2 Claim flow
Mirrors web pairing (`src/runner/pairing.ts:14-31`, `src/agent-do.ts:5796-5843`) using a separate `CliLogins` store (`cli-claim:` prefix, `cli-misses` key) so login and pairing floods cannot starve each other:
1. `pt login [url] [--label <name>] [--force]`: resolves URL from arg → `cli.json` → `runner.json` → `PI_TERM_URL`; refuses if none (no `DEFAULT_URL`). Ensures `~/.config/pi-term/device-id` exists (`cli/pt.ts:88-104`). Refuses if already logged in unless `--force`.
2. `POST <url>/cli/login` (JSON ≤ 4 KB, `machineRefusal`, `agentStub(env, url, false)` so only `root` / `RUNNER_AGENTS` are reachable, matching `src/index.ts:174-179`): `{ host, os, deviceId, label }`.
3. `AgentDO` creates an 8-char Crockford base32 code (`ABCD-2345`, 40 bits), 256-bit secret `ptlc_<64 hex>` (stored as SHA-256 only), `expiresIn: 600` (10 min), `interval: 5` (5s), recording `CF-Connecting-IP` and `CF-IPCountry`.
4. `pt` prints the code and `<url>/#settings → Devices → Sign in CLI`, then polls `POST <url>/cli/login/poll { code, secret }` every 5s.
5. In the browser (behind Access), the user enters the code (`POST /cli-logins/check`), sees `host`, `os`, requesting IP/country beside their own, and an explicit warning (*"This CLI can chat and approve agent requests"*), then clicks Approve (`POST /cli-logins/approve { code, label? }`) or Not mine (`POST /cli-logins/refuse`).
6. On the next poll, `AgentDO` deletes the claim atomically, mints a CLI token once, registers/touches the device in `Devices` (`src/push/devices.ts:62-69`), and returns `{ status: "approved", tokenId, token, expiresAt, label }`.
7. `pt` writes `~/.config/pi-term/cli.json` (`{ url, agent?, tokenId, label, createdAt, expiresAt }`) and `~/.config/pi-term/cli-token` (`ptc_...`), both `0600` via atomic temp+rename.

### 3.3 Token format, route & socket scope, storage, expiry, revocation, rate limits
- **Format**: `ptc_<16-hex-id>.<64-hex-secret>` (distinct from `ptr_` in `src/runner/tokens.ts:46` and `ptp_` in `src/runner/pairing.ts:207`). `src/index.ts` rejects malformed `Authorization: Bearer` headers (`401`) *before* waking `AgentDO`. `AgentDO` does an O(1) KV lookup on `cli-token:<id>` and `crypto.subtle.timingSafeEqual` against `sha256(secret)`.
- **Identity & fail-closed HTTP route allowlist** (answering brief Q2 — *a stolen CLI token MUST NOT pair machines, mint runner tokens, or approve other logins*):
  - Extend `Identity` (`src/auth.ts:16`) with `{ readonly kind: "cli"; readonly tokenId: string; readonly deviceId: string }`, passed to `AgentDO` via Worker-stripped internal headers (as `forUser` strips `x-pi-user-email`, `src/auth.ts:138-145`).
  - **Minimal initial `/cli/*` allowlist** (only what `cli/pt.ts` calls today plus approvals, whoami, and logout; new routes are added with their feature + a scope test):
    - `GET /cli/client` (WS), `GET /cli/whoami`, `POST /cli/logout`, `GET /cli/agents`, `GET /cli/runners`, `GET /cli/conversations/:id/machine`, `POST /cli/conversations/:id/machine`, `GET /cli/approvals`, `POST /cli/approvals/:id` (with `always: true` refused for `identity.kind === "cli"`—see §8).
  - **Hard-refused (`404` on `/cli/*` AND `403` in `AgentDO` for `identity.kind === "cli"`)**: `/pairing/*`, `/runner-tokens`, `/cli-logins/*`, `/machines/:id/folders` (`src/agent-do.ts:5734`), `/connectors/*`, `/plugins/*`, `/sandbox/*`, `/git-policy`, `/branch-rules`, `/github-ci`, `/devices` DELETE, and every other unmounted route.
  - Admin commands (`pt pair`, `pt runner-token`, `pt revoke-runner`, `pt machines primary`, `cli/pt.ts:520-574`) continue to require Access (`cloudflared` / service token) or pre-Access bearer token; with only a `ptc_` token they print a message pointing to `<url>/#settings`.
- **Fail-closed WebSocket message allowlist** (`src/clients.ts:64-100`):
  - A `/cli/client` socket stores `authKind: "cli"` and `cliTokenId` in its hibernatable WebSocket attachment (`serializeAttachment`) so scope and revocation survive DO hibernation.
  - **Allowlisted incoming frames** (matching `cli/pt.ts` today + retry/seen): `submit`, `abort`, `retry`, `status`, `presence`, `configure`, `open`, `end`, `keep`, `seen` (plus `ping`).
  - **Refused by default** (returns an `error` frame): `create-agent`, `draft`, `react`, `ticker_stop`, and any unknown message type. Future TUI phases add frame types explicitly with tests.
- **Client storage & precedence**: `cli-token` (`0600`) lives only in `~/.config/pi-term/cli-token`—**never in macOS Keychain** (see §4). Auth order in `pt`: (1) `CF_ACCESS_CLIENT_ID`/`SECRET` env → root paths; (2) `~/.config/pi-term/cli-token` → `/cli/*`; (3) `access-service-token.json` → root; (4) `cloudflared` → root; (5) legacy `token` → root. Once a machine uses `pt login`, it **no longer needs `access-service-token.json`** (which is stronger and unscoped); `pt doctor` notes if both exist and suggests removing the service token on day-to-day machines.
- **Expiry & cap**: 90-day sliding idle expiry, 365-day hard max, swept by DO alarm (`lastUsedAt` written at most once per 5 min, matching `src/push/devices.ts:12`). Cap at 20 active CLI tokens (`MAX_CLI_TOKENS = 20`).
- **Revocation & `pt logout`**:
  - `pt logout [--local]`: calls `POST /cli/logout` (revokes *only* the presenting `tokenId`), closes its open WS connections, and always deletes `~/.config/pi-term/cli-token` (keeping `url` in `cli.json` without `tokenId`).
  - Browser Settings → Devices: `DELETE /cli-logins/<tokenId>` (and `DELETE /devices/<deviceId>`) deletes `cli-token:<id>` and immediately closes every hibernatable `/client` WS whose attachment carries that `cliTokenId` (also re-checked in `reattach()`).
- **As built (PR 2.1; the contract is in docs/clients.md):** a new code is never refused: when 100 wait, the oldest of the most crowded network and address makes way, since a cap that refuses would let a stranger keep the owner out. Wrong tokens are counted in memory, after the token is checked, so a good one is never limited. The identity header carries only the token id; the AgentDO reads the device from the login. Yes to a repository's CI and a message confirming a proposed schedule or forget are refused like `always: true`: they last too. A socket opened with a login that has ended is accepted and closed with 4012, since Node's WebSocket shows no HTTP status.
- **As built (PR 2.2):** `cli-token` holds the token and, on its next line, the address that gave it, which alone decides where it is sent; `cli.json` is information, and has no `agent` (pt knows only `root`). `--yes` is there for a Restricted machine without a terminal. `runner.json` now notes a machine paired as Restricted; for one paired before that, or changed in Settings, pt asks PiTerm once the login is approved and before it is kept. The variables, `access-service-token.json` and `token` go only where `PI_TERM_URL` points, as they name no address. Ctrl-C while pt holds a login it has not kept, or is ending one, ends that login or says that it stands. pt still exits when a connection is lost, as it always has; the login is there for the next run.
- **Rate limits (as first designed)**: claim side matches `PAIR_LIMITS` (`live: 20`, `perNetwork: 5` by `addressPrefix` IPv4 `/24` or IPv6 `/48`, 10 misses / 10 min, 5s poll throttle, `src/runner/pairing.ts:19-21,178-195`). Auth side: 30 bad `ptc_` attempts per `addressPrefix` per 10 min → `429`.

## 4. Threat model: keeping `cli-token` from the agent (brief Q1 & Q3)
- **What a stolen `ptc_` token can still do**: route and WS allowlists prevent *lasting escalation* (pairing machines, minting runner tokens, approving other logins, editing folder grants, creating persistent agents, altering git/connector policies), **not active abuse while valid**—a thief holding `cli-token` can still drive Main via `submit` and approve the resulting approval card via `POST /cli/approvals/:id`. That is why expiry, instant WS-dropping revocation, and browser-only `always: true` matter.
- **Unsandboxed local agents (explicit limit)**: agents run directly in the user's own terminal outside PiTerm's sandbox (e.g. local Claude Code, Codex, or Antigravity) run as the OS user and *can* read `~/.config/pi-term/cli-token` (just as they can already read the stronger `access-service-token.json` today). Sandbox tests do not cover unsandboxed host processes; replacing `access-service-token.json` with a scoped `cli-token` strictly lowers that exposure.
- **macOS (`sandbox-exec`)**: `builtInDeny` blocks `stateDir` + `~/.config/pi-term` with final `(deny file-read* file-write* ...)` (`runner/access.ts:581-582`), beating `~` grants and `toolWritePaths` (`runner/access.ts:380-387`). `file-helper` runs its own Seatbelt profile (`runner/access.ts:1863`). **`cli-token` is never stored in macOS Keychain**, so `"keychain": true` for `claude_code` (`runner/access.ts:389-395,563-566`) cannot expose it via `/usr/bin/security`. Phase 1 PR 1 adds `~/.local/bin/pt` and the plist to `readOnly`.
- **Linux & WSL 2 (`bwrap` + `pasta`)**: `bwrapArgs` never mounts denied paths (`runner/access.ts:744`), masks denied subpaths inside writable mounts (`runner/access.ts:703-707`), isolates network/abstract sockets, and on WSL blocks ungranted Windows drives (`wslDeny`) and strips Windows PATH entries (`withoutWindowsPath`).
- **Restricted machines**: `pt onboard` does **not** require `pt login`, so a Restricted machine normally holds **no `cli-token` at all**. Running `pt login` on a machine with a Restricted runner paired prints an explicit warning that a CLI token can approve agent actions; if the user proceeds, the same sandbox rules isolate it from tools.
- **`claude_code` runs**: `claude_code` runs through the runner's `exec` under the same Seatbelt/`bwrap` sandbox and `scrubbedEnv` (`src/claude-code/extension.ts:15-24`, `runner/access.ts:1552-1556`, `runner/claude-code.ts:31-36`). Because `cli-token` is never in Keychain, `~/.claude`, or env, `claude_code` cannot read it or invoke `pt` inside the sandbox to self-approve.
- **One approval vs. two for `login` + `onboard` (brief Q3)**: **Must be two separate approvals.** CLI tokens grant human chat + approval power; runner tokens grant machine execution (`Personal` or `Restricted`). Combining them risks granting CLI approval power to a `Restricted` machine, muddies the browser consent screen, and adds partial-failure mint states to save ~15 seconds once per machine. `pt onboard` reuses the URL from `cli.json` (and vice versa) and prints the next command at the end.

## 5. `pt onboard`, `pt grant`, `pt runtime`, `pt doctor`

### `pt onboard [url]`
Flags: `--grant <path>`, `--grant-read <path>`, `--browser` / `--no-browser` (macOS), `--sandbox-tools=auto|system|bundled` (Linux/WSL), `--no-service`, `--re-pair`.
1. **Preflight before pairing** (keeps `runner/install.sh:104-106` invariant): OS/WSL 1 check, `systemd --user` check on Linux/WSL (unless `--no-service`), `folders_are_real`, URL resolution (no default).
2. **Pair**: if `runner-token` + `runner.json` absent (or `--re-pair` after confirming removal), run `runner/pair.ts` (`POST /runner/pair` → code → poll → write `runner.json` then `runner-token` `0600`). Re-running on an already-paired machine skips pairing and re-applies grants/service idempotently.
3. **Access & grants**: create default `access.jsonc` (`~/workspace` read-write, `0600`) if missing; run `applyGrants` for `--grant`/`--grant-read`; on fresh TTY install with no grant flags, offer the optional coding-sessions folder prompt (`runner/install.sh:254-264`).
4. **Platform setup**: macOS optional `chrome-headless-shell` (`--browser` / TTY prompt); Linux/WSL sandbox probe + bundled `bwrap`/`pasta` download or AppArmor `pi-term-sandbox.deb` instructions (prints the `sudo` command, never runs `sudo`, matching `runner/install.sh:574-621`).
5. **Service install & liveness check**: unless `--no-service`, run `pt runtime install`, wait up to 10s for `~/.config/pi-term/runner.sock`, report status + next step (`pt login` if not signed in).

### `pt grant`
Thin CLI over `runner/grant.ts` (preserving JSONC comments, `policyFrom` validation, atomic `0600` writes, instant hot-reload):
- `pt grant` / `pt grant list` — show granted folders, modes, notes, and any policy error.
- `pt grant add <path> [--read] [--note <text>]` (shorthand: `pt grant <path>`) — resolves relative paths (`.` → `~/...` or absolute) before `applyGrants`; passes `~/.local/share/pi-term` as the protected runtime root (`runner/grant.ts:288`). **Warns explicitly on `pt grant ~`** (or `/`) that shell startup files (`~/.zshrc`, `~/.bashrc`) remain writable under such a broad grant.
- `pt grant remove <path>` (alias `rm`) — calls `removeGrant`.

### `pt runtime <cmd>`
- `run` — foreground runner (`runner/main.ts` body, using `runner.json` + `runner-token`; exit `78` if unpaired).
- `install` — first saves the URL and id from any existing plist/unit into `runner.json` (preserving legacy Mac setups before `DEFAULT_URL` is removed, matching Phase 1 §7), then writes `launchd` plist (`~/Library/LaunchAgents/com.pi-term.runner.plist`) or `systemd` user unit (`~/.config/systemd/user/pi-term-runner.service`) executing `~/.local/share/pi-term/current/pt runtime run` (no repo path, no pinned version; preserves captured `PATH` on macOS and strips Windows folders on WSL; `HOME`; `runner.json` supplies URL/id). Handles macOS `~/notes` → `~/workspace` migration (`runner/install.sh:221-237`), `loginctl enable-linger`, and WSL idle-timeout advice (`runner/install.sh:717-740`).
- `uninstall` — mirrors `runner/uninstall.sh:1-40` (stops/removes service + browser/sandbox-tools; keeps `~/.config/pi-term` state).
- `start` / `stop` / `restart` — `launchctl` (with `bootout` wait loop, `runner/install.sh:209-217`) / `systemctl --user`.
- `status` — service state, `runner.sock` probe, `runner.json` identity, access summary, and online status via `/cli/runners` if logged in.
- `logs [-f] [-n <N>]` — `~/Library/Logs/pi-term-runner.log` on macOS; `journalctl --user -u pi-term-runner` on Linux/WSL.
- `browser install|remove` (macOS) / `sandbox [auto|system|bundled]` (Linux/WSL).

**As built (PR 2.3a: `pt grant`, `pt runtime`; how they behave is in docs/runner.md):**
- The runner tells whoever connects to `runner.sock` its pid, version, folder and whether it is connected (`runner/status.ts`), and `pt runtime` goes by that before launchd or systemd. This is the status request of phase 1, section 5; drain and stop are still to come.
- `PI_TERM_HOME` can't be in `runner.json`, which is inside it. It stays in the service file, where `pt` finds it when the variable isn't set.
- `runner.json` always gets the address, also the default one, so `DEFAULT_URL` can go for every machine this installed.
- `~/.local/share/pi-term` is not passed to `applyGrants` as the runtime's folder: the policy keeps it read-only already. What is passed is the checkout an old service still runs from, which a released `pt` would otherwise let a grant cover.
- `pt runtime` refuses a `HOME` that isn't the user's: launchd and systemd, and its journal, go by the user.
- Whatever the policy finds by a name is held against commands: grants, `toolWritePaths` and the temp folders can't be swapped for a symlink, and at every load a link that commands could have made, now or under an earlier policy, isn't followed out of what they were given (docs/runner.md). `sandbox/reaches.json` in the state folder keeps where they could write.
- `runner.json` is written only as the service is replaced, and put back if that fails.
- `pt runtime uninstall` removes the screenshot browser, bubblewrap and pasta, as `runner/uninstall.sh` does, and keeps the answers, by which `install` brings them back. The `pi-term-sandbox` package stays, and it says so.

**As built (PR 2.3b: `pt onboard`, `pt runtime browser` and `sandbox`, no default address):**
- The questions, the grants' checks and the Linux sandbox come before pairing, not after it as in steps 3 and 4: a machine that must be paired but has no bubblewrap that works is refused before a code is shown. One that is paired already is only warned, as is one without pasta.
- `--re-pair` removes nothing first. The new pairing is written to `pairing.json` and moved from there into `runner.json` and `runner-token`; a run stopped between the two is ended by the next, or by the runner as it starts, also where the files couldn't be written. An answer that was lost may have ended the old pairing too, when it was approved as the same machine, and `pt` says so. If the files changed while it waited for the approval, they stay.
- Until its service is replaced, it still names the machine that was. A `runner.json` paired after the service file was written wins over it, so an interrupted `--re-pair` can go on. If the new service then doesn't start, an old one that names another machine is put back with its age, but not started: PiTerm would refuse it. `--re-pair --no-service` over an `install.sh` service is refused, as that file names the machine itself.
- After Ctrl-C an answer that is on its way is waited for, for 5 seconds: the credential is given out once.
- An Access service token goes only to the address saved with it in `access-service-token.json`, from every `pt` command and the runner. `setup-access.ts` saves the address. An older file has none: it goes where `PI_TERM_URL` points, and `pt` adds the address of the service that is replaced, or `PI_TERM_URL`'s if that is the PiTerm this machine is for.
- A paired machine without a saved address never takes the login's, which may be another PiTerm's.
- `tools-changed` in the state folder is as old as the last change to the browser or the sandbox tools. A runner that started before it, or before its credential was last written, is started again, whichever run made the change.
- `runner/main.ts --pair` takes https only, but for this machine's own addresses, as `pt` does. The runner itself still connects to a plain http address it was given, as a `wrangler dev` elsewhere on the network has one.
- The state folder may be reached through a symlink only if commands could not have made it, by the grants there now or before (`plantedOn` in `runner/access.ts`). pt's data folder through none.
- `DEFAULT_URL` is gone, and `test/node/no-default-address.test.ts` fails if this deployment's address is in shipped code again. `install.sh` finds the address in the service it replaces; the cloud machine gets it from the Worker (`src/cloud/box.ts`).
- `install.sh` stays, for checkouts. To delete it and `uninstall.sh`: a published release with its installer (PR 2.4), the Macs and Linux machines that run from a checkout moved to it, and Settings → Machines → Add machine telling new ones to use it.

**Changed by [folder access](../folder-access.md):** `pt grant` takes several folders, and its list says what each is for; `pt onboard` asks where the code is, and opens `~/pi-term-sessions` by itself, as `pt update` does once.

### `pt doctor`
Read-only checks (exit 0 healthy, 1 on blocking errors): (1) install layout & `folders_are_real`; (2) `PATH` & `pt` shadowing (flags `/opt/homebrew/bin/pt`); (3) `cli.json`/`cli-token` perms, `/cli/whoami`, Access `/cli` bypass check, token expiry, info note if obsolete `access-service-token.json` still sits alongside `cli-token`; (4) `runner.json`/`runner-token` perms, service unit pointing at `current/pt`, `runner.sock` live, `loginctl` linger (Linux), WSL 2 systemd/idle warnings; (5) `access.jsonc` parse, `~/workspace` grant, WSL `windowsDriveWarnings`, real sandbox probe (`sandbox-exec` / `bwrap`+`pasta`+AppArmor); (6) optional screenshot browser, `pi` relay & `claude_code` status.

**As built (PR 2.4):**

- Lines start with `ok`, `note`, `warning` or `problem`; only a problem exits 1. A broken part doesn't stop the others. Network steps end after 10 seconds, programs after 4, the sandbox's trial after 25.
- What it says of the runner, the grants and the sandbox comes from the code of `pt runtime status`, `pt onboard` and the runner. The sandbox is tried in a process of its own, with pi-term's copies where they were downloaded to, since the runner makes a second copy to run and a check writes nothing. The one thing written is a temporary file while pasta is tried.
- The model sign-ins and `claude_code` are those the running runner last found, which it now tells at its socket. Asking `pi` or `claude` could renew a login.
- A runner that has just started gets 6 seconds to connect. One that doesn't answer is a problem only when PiTerm lists the machine as offline too, which takes a login.
- It ends by running `/bin/sh` in its own place: `process.exit` waits for a name lookup, up to a minute where no name server answers.
- It never runs `cloudflared`, and says that this wasn't checked.
- The runner's credential isn't tried: only the runner may connect with it. Whether PiTerm knows the machine comes from `/cli/runners`, with a login.

## 6. What moves out of `runner/install.sh` vs. stays
- **Moves to TS in `pt`**: all platform/WSL/systemd checks (`runner/install.sh:91-179`), pairing (`181-206`), `~/notes` migration (`221-237`), `access.jsonc` creation & prompts (`240-269`), macOS screenshot browser downloader (`271-411`), Linux/WSL `bwrap`/`pasta`/AppArmor `.deb` flow (`413-687`), service generation & lifecycle (`689-773` + `runner/uninstall.sh`).
- **Stays in shell**: only the ~100-line bootstrap `scripts/install.sh` (§2). `runner/install.sh` and `runner/uninstall.sh` become deprecated shims (or removed after Phase 1 migrates the existing Mac).

## 7. Tests & PR breakdown
- **Security & sandbox tests (proving brief Q1 & Q2)**:
  - `runner/access.test.ts` & `runner/bwrap.test.ts`: **real OS sandbox canary tests** (`sandbox-exec` on macOS with `~` RW + `keychain: true`; `bwrap` on Linux/WSL with `~` RW) verifying `~/.config/pi-term/cli-token` cannot be read directly, via symlink, via `file-helper`, or via child `pt` inside the sandbox (including with custom `PI_TERM_HOME`), and `scrubbedEnv` strips `PI_TERM_CLI_TOKEN` / `CF_ACCESS_*`. (Launcher/service `readOnly` tests live in Phase 1 PR 1.)
  - `test/cli-auth.test.ts` (workerd): full `CliLogins` claim/poll/check/approve/refuse threat model (mirroring `test/machines-pairing.test.ts`), `ptc_` verification, expiry, revocation immediately dropping open `/client` WS, rate limits, `Origin`/`Sec-Fetch-Site` rejection on `/cli/*` (and missing headers passing), **HTTP route scope matrix** (`403`/`404` on admin/unmounted routes; `always: true` rejected on `/cli/approvals/:id`), and **WS message allowlist test** proving `create-agent` / `draft` / unknown frames are rejected on a `/cli/client` socket both before and after DO hibernation (`reattach()`).
- **CLI & installer tests (Node)**: `pt login`/`logout` mock-server tests; `pt onboard` (mocked platform + pairing + service writer); `pt grant` relative-path + `~` warning + protected-root tests; `pt runtime` plist/systemd generation, legacy URL migration, and quoting (porting `runner/install.test.ts`); `pt doctor` shadowed-`pt` / broken-bypass / AppArmor cases; shell smoke test of `scripts/install.sh` against a local `file://` fixture bundle.
- **PR breakdown**:
  - **PR 2.0 (Browser WS Origin hardening)**: standalone PR adding same-origin `Origin` check on browser `/client` WS upgrades (`src/agent-do.ts:2736-2741`) with browser/PWA tests.
  - **PR 2.1 (Server CLI auth + Access bypass)**: `src/cli-auth.ts` (`CliLogins` + `CliTokens`), minimal `/cli/*` allowlist + `identity.kind === "cli"` enforcement in `src/index.ts`/`src/agent-do.ts`, WS attachment scope + revocation in `src/clients.ts`, `/cli` bypass in `scripts/setup-access.ts`, browser Settings → Devices UI for approving/revoking CLI logins, `test/cli-auth.test.ts`.
  - **PR 2.2 (`pt login`/`logout` + `cli-token` canary tests)**: `cli/` `pt login`/`logout` + `/cli/*` transport + `cli-token` real-sandbox canary tests (depends on Phase 1 PR 1's sandbox hardening).
  - **PR 2.3 (`pt grant`, `pt runtime`, `pt onboard`, then remove `DEFAULT_URL`)**: port `runner/install.sh` + `uninstall.sh` into TS, legacy plist/unit URL capture into `runner.json`, then remove `runner/pair.ts:17` `DEFAULT_URL` safely.
  - **PR 2.4 (`scripts/install.sh` + `pt doctor` + docs)**: bootstrap installer consuming Phase 1 PR 4's stamped hashes, `pt doctor`, update `docs/auth.md`, `docs/clients.md`, `docs/runner.md`.

## 8. Open decisions
1. **CLI token lifetime**: Recommend **90-day sliding idle expiry / 365-day hard max** (alternative: 30-day fixed, or non-expiring until revoked).
2. **`always: true` on `POST /cli/approvals/:id`**: Recommend **browser-only** (CLI can approve/deny one-off cards, not create persistent grants).
3. **macOS `chrome-headless-shell` download in TS**: Recommend replacing `@puppeteer/browsers` + `npm ci` (`runner/install.sh:314-322`) with direct fetch of Chrome-for-Testing JSON/zip + pinned SHA-256 in TS (zero `npm` dependency at runtime).
4. **Combined `pt onboard --login` shortcut**: Recommend **do not add** (keep two separate browser approvals as argued in §4).
