# Development

## Develop

```bash
npm test          # workerd tests (storage, crash/resume, auth, runner, relay) + Node runner tests
npm run typecheck
npm run dev       # local Worker at http://localhost:8787, token `dev` (Authorization: Bearer dev)
```

`npm run dev` starts Wrangler locally with containers disabled. Configured model calls still reach external providers. Model keys come from `.dev.vars`: when that file exists, wrangler reads secrets only from it and ignores the shell's environment, so put extra keys there rather than on the command line.

### pt's release

`npm run build:pt` builds `pt` and the runner into one folder with its own Node (`.pt/release/`, git-ignored), and the same as a `.tar.gz`, for this machine; `-- --platform linux-x64` (or `darwin-arm64`, `linux-arm64`, `all`) builds for another, and `-- --version 0.2.0` names the version. `node scripts/smoke-pt.ts <archive>` tries an archive out for this machine's platform: it unpacks it in a home folder of its own and runs it against local stand-ins for the Worker and a model provider. `.github/workflows/build-pt.yml` does both on macOS arm64 and Ubuntu x64 and arm64. Every archive holds `LICENSES.txt`, with the licence of each package in it; a package without one, or with one `scripts/licences.ts` does not allow, fails the build. The same commit gives the same archives, byte for byte. `node scripts/last-pt.ts --archive <archive>` tries one against this checkout's Worker, as `.github/workflows/last-pt.yml` does with the last release on every pull request. The sandbox's image holds the same runner: `npm run image` builds it and pushes the image ([sandbox](cloud-machine.md)). Nothing is published yet; [releases](releases.md) says how, and the design is in [pt-cli](pt-cli/README.md).

### Evals

`npm run eval` runs the real agent on real models (Claude Sonnet 5.5 and DeepSeek Flash by default) through scenarios taken from failures in daily use, and checks what it did: tools called, errors, the answer. It boots this Worker locally with the keys in `.dev.vars` (`ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`), gives each run a throwaway agent and machine, and costs a few dollars a full run; it is not part of `npm test`. See [evals/README.md](../evals/README.md), and [docs/agent-eval.md](agent-eval.md) for the baseline.

Every pull request and every push to `main` runs `npm run typecheck` and `npm test` in GitHub Actions (`.github/workflows/checks.yml`, on Ubuntu, read-only token, no secrets). It installs with `npm ci` under npm 10.9.2, the version Workers Builds uses, so a lock file written by npm 11 that npm 10 can't install fails there, not in the deploy. The job installs bubblewrap and passt and lifts Ubuntu's AppArmor limit on user namespaces, so the runner's file and shell tests run under the Linux sandbox; the Seatbelt-only ones skip off macOS, and the sandboxed ones skip on a Linux machine where bubblewrap cannot make a sandbox. Dependabot (`.github/dependabot.yml`) proposes weekly npm and Actions updates. `.github/workflows/sandbox-tools.yml` builds pi-term's bundled bwrap and pasta and the `pi-term-sandbox` .deb with `scripts/build-sandbox-tools.sh` and `scripts/build-deb.sh` (the same scripts work locally, with Docker), fails if any file's sha256 is not the one `runner/sandbox-tools.json` pins, keeps them as an artifact straight after that check, tries them on Ubuntu 24.04 with AppArmor's restriction on (Debian's bubblewrap alone failing first, each of the package's four profiles listed and the probe passing, `LD_PRELOAD` set for pasta's child never reaching bubblewrap, the runner's wrapper unsetting it before pasta, a bubblewrap profile of another name taking pasta's handoff, and every profile gone from the kernel after `apt remove`) and off, and on a `sandbox-tools-<version>` tag checks the artifact against the tag's manifest again and attaches exactly the manifest's files to that release (the only job that can write). To change a pin: edit the manifest (bump its `version` too), run both scripts with `--update`, check that a second `scripts/build-sandbox-tools.sh --no-cache --check` gives the same bytes, commit, then push the tag.

## Changing the database's schema

PiTerm's own tables are made and altered by the store that uses them, as it is built: `CREATE TABLE IF NOT EXISTS`, then each later change guarded by a look at the table (see `src/usage/ledger.ts`). Keep doing that: a change must be safe to run on a database that already has it, and on a new one.

Each change also gets a number (`src/storage/schema.ts`):

1. Add a line to `SCHEMA_CHANGES` saying what changed.
2. Run `npx vitest run test/schema-version.test.ts`. It fails and prints the new schema's hash; put that hash and the new version in `PINNED` in the test.
3. The same file starts a database as version 1 made it (`test/fixtures/schema-v1.json`, never edited) and compares its columns with a new install's. If it fails, the change for databases that already exist is missing.

This covers the agent's own tables. The cloud workspace's database (`src/workspace/store.ts`) and the sandbox's (`src/cloud/awake.ts`) have no version yet.

The database records the versions it reached in `pt_schema`, and `GET /inspect` returns `schema: { version, code, newer }`. `newer` is true when the database was changed by a later version than the code running: a deploy was rolled back. The server logs it and carries on, since most changes only add columns; if the newer version changed what rows mean, deploy it again and don't keep using the old one.

pi-durable's tables (the transcript, tasks, documents) have their own version in `durable_schema`. Its code refuses to open a database newer than it knows.
