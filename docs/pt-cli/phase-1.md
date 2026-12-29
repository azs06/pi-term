# pt CLI, phase 1: decouple, package, version, update

Status: design, 2026-12-29 (Claude, reviewed by Neon). No product code yet. Phase 2 (installer, login, onboard) is [phase-2.md](phase-2.md).

## Goal

`pt` and the machine runtime become one release that runs without the repo, Node or npm on the machine. The cloud
machine runs the same runtime. A machine that falls behind is noticed, and can be updated and rolled back.

Not in phase 1: installing on a new machine, signing in, any change to routing, the new terminal UI.

## What the trials showed

Run on macOS arm64 with Node 24 and esbuild, in throwaway folders:

| Trial | Result |
|---|---|
| Plain bundle of `runner/main.ts` | Exits at once with grant.ts's usage: `isMain()` (`runner/grant.ts`) is true for every module in one file |
| Same, with that block removed and code splitting | Starts, and reports "not paired" |
| File helper from the bundle, on the bundled Node, under Seatbelt | Reads and writes a granted folder; refused an ungranted one, and its own install folder even with all of `~` granted |
| Relay (`ModelRuntime`) from the bundle | Loads in about 0.2 s, reports sign-in state. No model request was made |
| Size | 125 MB unpacked, 117 MB of it Node; 40 MB as tar.gz |

Since then (PR 2, `scripts/smoke-pt.ts`): a connection, the file helper, a command and a relayed request with a large image work
from the bundle on macOS arm64 and Linux arm64, and on Linux x64 under emulation (all but pasta, which emulation cannot run).
A ChatGPT sign-in and Bedrock work from it too; pi-ai loads both by a computed path, so the runner registers
loaders the bundle can hold. The relay never resizes an image, it passes the Worker's request on whole, so photon's WASM is left out.

**Not tried:** WSL, Intel Macs, a real Linux x64 machine.

## 1. Decouple

`runner/` imports only `src/runner/protocol.ts` from the Worker, and `cli/` only `public/app/state.js`. So the boundary
exists already; what is missing is something that keeps it.

- **Keep the folders where they are for now.** Neon proposed `packages/{protocol,runtime,cli}`. The bundle gives the
  same independence, while a move touches the image's input list (`scripts/runner-image.ts` `inputs`), `.dockerignore`,
  CI path filters, the evals and every open branch. Do it later as its own mechanical PR, if at all.
- **A test guards the boundary:** nothing under `runner/` or `cli/` imports from `src/` or `public/` except those
  two files, and the npm packages each may import are listed too. (`runner/tsconfig.json` already typechecks `cli/` without
  the Workers types.)
- **No module runs on import.** `grant.ts` and `sandbox-probe.ts` lose their `isMain()` blocks. Their command-line forms
  become small entry files until `install.sh` is gone.
- **One place knows where the code is.** A new `runner/root.ts` answers "the install folder", "the file helper" and "the
  sandbox-tools manifest" for both a checkout and a bundle. It replaces `import.meta.dirname` in `access.ts` (RUNNER_ROOT
  and the helper profile's reads), `confined-files.ts` (HELPER) and `sandbox-tools.ts`.
- **The bundle's files sit flat in one folder**, so `import.meta.dirname` means the same in every chunk.

## 2. The release

```
~/.local/share/pi-term/
  versions/0.2.0/
    pt                    entry script: runs node/bin/node on pt.js; the launcher and the service both use it
    release.json          version, commit, protocol, platform
    pt.js  runtime.js  file-helper.js  <chunks>  sandbox-tools.json
    package.json          the module type, and pi's version, which it reads there and its model catalog depends on
    node/bin/node         pinned Node, from nodejs.org, checked by sha256
  current -> versions/0.2.0
~/.local/bin/pt           launcher: runs current/pt
```

- Built by `npm run build:pt` for darwin-arm64, linux-x64 and linux-arm64 (glibc). Intel Macs wait until one needs it. WSL uses the Linux build.
- `pt runtime run` loads `runtime.js` only when asked, so plain `pt` stays quick to start.
- `~/.local/share/pi-term` is already read-only to the agent (`runnerData`, `runner/access.ts`), whatever is granted.
- **The launcher and the service file are not.** Checked with `AccessControl.check`: with `~` granted, the agent may
  write `~/.local/bin/pt`, `~/Library/LaunchAgents/com.pi-term.runner.plist` and the systemd unit. The service files are
  exposed that way today. All three get added to the read-only paths in PR 1, with a test that grants `~` under the real sandbox on macOS and Linux.
  Two traps there: `denyPlaceholders` creates a missing read-only path as a *folder*, so on Linux it would put a folder at
  `~/.local/bin/pt` before the install does; read-only files need a file kind, and a missing service file must not become an
  empty unit. And the launcher must stay a regular file, never a symlink, as bubblewrap cannot bind over one.
  PR 1 also denies `~/.config/pi-term` always, not only when it is the runner's state folder (Neon's point: with a custom
  `PI_TERM_HOME` the default folder, where `pt login` keeps its token, would be open). Shell startup
  files stay writable under such a grant, so `pt grant ~` should also warn (phase 2).

## 3. Versions and compatibility

Today a runner always says `0.1.0`, and nothing in the Worker compares it.

- **Version:** semver, set at build time. A checkout says `0.0.0-dev`, a build given none `0.0.0-dev+<commit>`.
- **Protocol number:** one integer beside the wire types. The hello carries it; a runner without one counts as 0. Additive
  changes keep using optional hello fields (`checks`, `readers`, `skillsSync`), as now. The number goes up only for a
  change those cannot express.
- **The Worker keeps `MIN_PROTOCOL`.** Below it, a machine stays connected but **counts as offline everywhere**: routing,
  fallback cards, relay, `claude_code`, workspace and skills sync, file browsing and captures. Only the machine list says
  **Needs update**. So a chat falls back exactly as if the machine were asleep, which a test must show for the primary.
  Closing the socket instead would make today's runners reconnect every 30 s.
- The cloud machine is the exception: below it, it is cut off and its start fails at once with the reason. Left connected, it
  would be billed for nothing, and a chat would wait out the whole start.
- New runners also learn close code 4004, "update required": log it and retry every 15 minutes.
- **Rule:** the Worker deploys on every merge and machines do not, so a Worker must work with the previous release.
  `MIN_PROTOCOL` rises only one release after the change that needs it.
- A newer `pt` on an older Worker uses only what the Worker says it supports.
- `pt` sends its version when it connects. One too old gets a clear error naming `pt update`, and is closed.
- The machine sheet and `pt machines` show each machine's version. The newest release is read from
  `cli/release.json`, committed after a release is published, so the Worker needs no new outside request.

## 4. Releases and signing

A release is code that runs on every machine, outside the sandbox. Two parties must not be able to ship one alone: the
Worker, and anyone who gets hold of the GitHub repo.

1. The owner runs `scripts/release-sign.ts` on a clean checkout of a commit on `main`. It builds the bundle **there**, from that
   commit and the lockfile, and adds each platform's Node from nodejs.org, checked against the sha256 pinned in the repo.
2. It uploads the three archives and `manifest.json` (version, protocol, commit, each file's name, size and sha256) to a
   draft release. CI downloads and smoke-tests each on its own platform.
3. Once CI passes, it signs the manifest it made in step 1 with an Ed25519 key, uploads the signature and publishes.
4. `pt` holds the public key and refuses an unsigned or altered manifest, a file that does not match, or an older version
   than the one installed (except by `pt update --rollback`).

**Why the build is local.** My first draft had CI build and the owner sign CI's hashes. Neon pointed out that this protects
nothing: a hacked repo would build the backdoor, and hashes do not show it. CI now only tests.

- The private key is passphrase-protected (scrypt) and stays off GitHub, in `~/.config/pi-term`. PiTerm's agent cannot read
  it there. Agents run directly in the user's terminal can, so the passphrase matters.
- `pt` ships with a spare public key. It covers a *lost* key. For a *leaked* one, publish a release signed by the spare that
  drops the old key, and re-run the installer on any machine that may have updated in between.
- **First install:** no `pt` is there yet to check a signature. So `release-sign.ts` also writes the release's `install.sh` with the
  version and each archive's sha256 inside it. The script checks what it downloads against those. It is then the one thing a
  first install trusts, over HTTPS from GitHub.
- Release immutability is off for the repo today. Turning it on is worthwhile, but it is not a replacement for signing.

**As built (PR 1.4;** [releases.md](../releases.md) is the owner's guide**):**

- **Tags** are `pt-v<version>`, published with `make_latest: false`: GitHub's "latest" belongs to the `deploy-*` releases, and nothing here relies on it.
- **The manifest** (`cli/releases.ts`) has one spelling, and `pt` refuses any other, though it is signed. A new field therefore needs a new way for old versions to update. The signature is `manifest.json.sig`. `install.sh` is not in the manifest.
- **An equal version** is refused too, as "already installed".
- **The clean copy** is a clone in the state folder, not the temp folder, which commands share. Packages come from the lock file with `--ignore-scripts`: the build needs none of their install scripts, and gives the same bytes without. Every package must have a hash there and come from npm's registry. The command that signs loads no npm package itself.
- **The commands are run with `node`, not `npm run`.** npm puts the `node_modules/.bin` of the checkout and of every folder above it first on the PATH, and takes even `sh` from there.
- **The checkout must be out of the agent's reach**, with its git folder, or the Worker could change the command that signs. Both commands refuse any other.
- **A release must contain the last one's commit**, or an old checkout could bring back a fixed hole or a dropped key. All keys the new `pt` trusts are shown before the question, each time: what the last release had is only GitHub's word, so a list of changes alone could hide one.
- **CI holds no token for the draft.** One that can read a draft can also change releases and push code. `release-sign.ts` passes in each file's temporary address instead, so a compromised run can only lie about the result.
- **A signing key must be known to the last release as well as to the new one**, or no machine would take it. After both keys were lost, `--new-keys` signs all the same, and each machine needs the install script again.
- **A pre-release** is not written to `cli/release.json`.
- **`install.sh`:** only the stamping is here (`scripts/install-template.ts` has the contract). The script came with PR 2.4.
- **Licences** are in the archive's `LICENSES.txt`. Code that a package copied into itself shows only in the licence files that package has, at its top or beside that code. jiti, which holds Babel without its licence, is left out: only pi's extensions need it, and the runner has none. bubblewrap and pasta are not in the archive.
- **Repeatable:** the same commit gave the same archives, byte for byte, in two folders on macOS arm64, on Linux arm64, and on Linux x64 under emulation, all with Node 24.24.0. Another Node version may compress them differently; the tar inside stays the same.
- **The keys are in `pt` only once something in it imports `cli/releases.ts`**, which `pt update` (PR 1.5) was the first to do.

## 5. Updating

`pt update` is manual at first. `pt` and Settings only say that a new version exists.

1. Take a lock. Fetch and verify the manifest, then the archive, into a staging folder beside `versions`.
2. Run the new version's self-check from staging: it starts, the helper runs in the sandbox, `access.jsonc` parses.
3. With a runtime running, ask it to drain. It stays connected, refuses new work with "restarting for an update", and waits
   for tool calls, relayed model streams and workspace or skills syncs. After 2 minutes, stop and say what is still running
   (a `claude_code` run can take two hours); `--now` skips the wait.
4. Move the version in, switch `current` with one rename, restart the service.
5. The runtime must answer on the local socket within 30 s with a **new process id and the new version**. If not, switch back
   and restart. Being offline is not a failure: it only has to start, not to connect.
6. Keep the last two versions. Never delete one a process still runs from: its sandbox profile names that folder.

With no runtime on the machine (only `pt login`), steps 3 to 5 are skipped. With one started by hand, `pt update` drains it,
switches, and asks the user to start it again.

`pt update --rollback` switches to the previous version without the network. If the current version cannot start at all, that
command cannot either; the docs give the one-line fix: `ln -sfn versions/<previous> ~/.local/share/pi-term/current`.
`pt update --check` changes nothing.

**The local socket.** `runner.sock` is a lock (`runner/main.ts` `acquireLock`) that also tells whoever connects the runner's status
(`runner/status.ts`, since PR 2.3). It gains two requests: drain and stop. They need a secret made at each start and kept in the state folder,
which the agent cannot read: Seatbelt starts from "allow", so a file rule alone may not stop a command from *connecting*. PR 5
tests that too. It must never be a TCP port, which commands on a Mac may be able to reach.

**As built (PR 1.5;** `cli/update.ts`, `cli/versions.ts`, `runner/status.ts`**):**

- **The newest version** is read from `cli/release.json` on the repo's `main` (raw.githubusercontent.com): the file PiTerm goes by, no login, one small request. GitHub's API allows 60 requests an hour without a login and lists the `deploy-*` releases too. PiTerm's own answer would need a login, and most machines have none. Whatever the file says, only a signed manifest of the version it names, newer than the installed one, is taken: a wrong or old answer can only hide an update. `repo` in `cli/release.json` says whose; it is there before the first release now, and `release-sign.ts` refuses a wrong one.
- **The lock** is SQLite's on `~/.config/pi-term/update.lock` (`node:sqlite`): a lock of the kernel's, which ends with its process. Node has no other. It is in the state folder because a command that can read the file could hold it. `install.sh` takes it while it puts its version in place.
- **The self-check** is `pt update --self-check`, run by the new version from staging: `access.jsonc`, the bubblewrap and pasta it would use, and the file helper in the real sandbox, with a scratch state folder. If it finds something, the installed version is asked the same: only what is worse counts, so a machine whose sandbox is broken already can still be updated. On Linux it also downloads the sandbox tools the new version pins, beside the old ones, where the machine uses pi-term's.
- **Drain and stop** are one line on `runner.sock`: `<secret> drain` or `<secret> stop`. The secret is in `runner-secret` (0600, new at each start). On a Mac a command can connect, but can't read it; on Linux the socket isn't there for it. Anybody else is told the status and cut off within a second. A drain is held by its connection, and for 5 minutes at most, so a pt that is killed or suspended can't leave it. File reads that began go on; everything new is refused with words that say to try again in a minute, and a model request goes on to the next machine or the cloud. Meanwhile the runner offers no models (the `relay` frame there was already), so the Worker holds an agent's run that waits for this machine, as while it is offline. A check of the sign-ins is waited for too: it may be renewing one. A runner that is there but can't be asked is not restarted without `--now`: on macOS a command can fill the queue of its socket. A runner that is asked to stop ends its commands first.
- **The restart** is one command, `launchctl kickstart -k` or `systemctl restart`, not a stop and a start: a pt killed in between would leave the machine without its runner until the next login. Only where launchd refuses it does the longer way follow. The service's file is not written.
- **`versions.json`** notes which version was in use before which, written before the switch, by `install.sh` too. So a rollback goes to what was in use before, also after a failed update. It also notes an update whose runner hasn't been seen up yet: the next `pt update` ends that first, going back to what ran until then if it fails, and then looks for a release. Versions that were rolled back are only installed again when they are named. Where `install.sh` replaced a changed copy (`<version>.2`), what was in use before that copy counts.
- **Before the switch** the new files are flushed to disk and the link back is made, so neither a power cut nor a full disk can leave `current` broken.
- **`PROTOCOL` stays 1**, and `minProtocol` 0: nothing was added between Worker and runner. A refused call is an ordinary failed call, which every Worker knows. A runner from before this can't be drained; `pt update` says so and restarts it.
- **Whose runner it is:** the service's when launchd or systemd name its process, also if the user changed the service's file; else one started by hand, as on WSL with systemd off. One that had ended because the machine isn't paired (exit 0 or 78) is not waited for, and says nothing against the new version.
- **Not done:** an agent's own run that is under way when the runner is drained, and then needs a model that only this machine relays, ends as when the machine goes to sleep. On macOS a command that `--now` didn't wait for goes on after the service's restart, as after any end of the runner but the stop request. A runner that came up and fails a minute later isn't noticed; `pt doctor` names `--rollback` then. After a SIGKILL between the switch and the check, nobody takes a broken version back until `pt update` runs again.

## 6. The cloud machine

The image copies the same bundle in place of `runner/` and the `npm ci` step, and keeps its own Node 24. The entry point,
`shell: "container"` and the `agent` user stay as they are. `npm run image` builds the bundle first. Its input hash must then come
from the files esbuild says it used, plus the build script: today's list reads only the top level of `runner/`. The bundle is
built on a Mac for Linux, so it must hold no native module. This also changes the public image that Fly and E2B use, so it goes last, and
a live start is checked on Cloudflare before merging.

**As built (PR 1.6;** `scripts/runner-image.ts`**):**

- **Without `pt`.** The image holds `runtime.js`, `file-helper.js` and what they load, from the same `buildBundle` as a release. `pt` would need the Node that a release brings, and nobody runs it there. With it, every change to `cli/` or to the web app's `state.js` would need a new image before a deploy.
- **What Docker gets** is a folder made for it, `.pt/image`: the Dockerfile, the entry point and `pi-term/`. There is no `.dockerignore` any more. File modes are set there, so the checkout's umask doesn't matter: root owns the code, and the agent's user can only read it.
- **The hash is of that folder,** not of the source files that esbuild names. Those leave out what else decides the result: `package.json` files, `tsconfig.json`, licence texts, esbuild itself. Hashing the result misses none of them, and the image isn't stale for a comment. It takes a second or two, with no Docker and no network. The arguments of `docker build` and the form of the version count too.
- **Mac and Linux must build the same bytes.** So the build refuses a package that isn't the version in `package-lock.json`, a package's own copy of another that isn't installed (run `npm ci` for both), and one made for some platforms only. A `.node` file fails the build, as in a release.
- **Its version** is `0.0.0-dev+image.<first 16 digits of the hash>`, and its protocol number is the same as everywhere. PiTerm shows the version in the machine sheet and in `pt machines`, never compares it with a release, and never asks for `pt update` there. It holds no commit, as each commit would then make another image.
- **Fly.io, E2B and snapshots** start `/usr/local/bin/pi-term-entrypoint`, which is where it was. A snapshot holds the code of its own image, and is only used with that image. Nothing changed in the Worker or the protocol, so an old image works with the new Worker, and the other way round.

## 7. Moving the existing Mac

Done once phase 2 has `pt runtime install`, and only when the user says so, since it restarts the live runner.

- **Its identity stays:** the state folder is not moved, so the token, `access.jsonc`, notes state and the id `mac` carry
  over. The service keeps the label `com.pi-term.runner`, so the old and new can never both run.
- **Its address must be saved first.** `pair.ts` leaves the URL out of `runner.json` when it equals `DEFAULT_URL`, and a
  Mac paired by `pt runner-token` has no `runner.json` at all. Removing the default would cut such machines off. So before
  it goes, the installer writes the URL and id from the existing plist or unit into `runner.json`. With neither, the
  runtime stops and names the command to run.
- The plist's captured `PATH` is kept, since the agent's commands depend on it.
- **Going back:** the old plist is kept as `.bak`; the checkout still works with `npm run runner`.
- macOS may ask again for access to folders such as Documents, as Node's path changes with each version. Not verified.

## 8. Tests

- Boundary test, and a bundle test that starts every entry and runs the file helper under the real sandbox. Its folders
  must sit outside `/tmp`, which the policy shares on purpose; my first trial passed files it should not have.
- CI runs the bundle on macOS arm64, Ubuntu x64 and arm64, with Node removed from `PATH`. Ubuntu also runs the
  bubblewrap and pasta probes.
- A Worker test for each side of `MIN_PROTOCOL`, and for a runner with no protocol number.
- **The last released `pt` against the new Worker,** on every pull request: CI downloads the release `cli/release.json` names,
  connects its runtime to the Worker built from the branch, and runs a command, a file read and write, and a chat message from
  `pt`. A failure means the change breaks machines in use: keep the old way too, or raise `MIN_PROTOCOL` on purpose. It starts
  with the first release (PR 4).
- Update tests against a local release folder: bad signature, wrong hash, older version, failed self-check, a runtime that
  does not start, an interruption at each step, a call in flight.

## 9. Pull requests

Each targets `main` and ships alone.

1. **Bundle-ready runner:** `root.ts`, no `isMain()`, boundary test, launcher and service files read-only, `~/.config/pi-term` always denied. Needs `npm run image`.
2. **`npm run build:pt`** and the CI smoke tests. Settles Linux, a real relayed request with an image (photon), and that no
   native module of `pi-tui` gets in. Needs `npm run image` too (`package.json` and `runner/` are the image's inputs); one
   run after both is enough if it ships with PR 1.
3. **Versions:** protocol number, `MIN_PROTOCOL`, version in the machine sheet and `pt machines`. Needs `npm run image`.
4. **Releases:** manifest, signing, the release workflow. Also the check of the last released `pt` against each new Worker.
5. **`pt update`**, rollback, the local socket.
6. **Cloud image from the bundle.** Needs `npm run image` and a live check.

PRs 1 and 2 are enough for phase 2 to start; `pt login` does not wait for 4 or 5. The install script needs 4. The Mac moves after phase 2.

## Open decision

**Who signs?** Recommended: the owner, on their Mac, with a passphrase, as above. The other way is to build and sign in CI: no
command to run, but then the GitHub repo alone can ship code to every machine.
