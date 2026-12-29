# Release `pt`

A release of `pt` is code that runs on every machine, outside the sandbox. Only you can publish one: it is built on your machine and signed with a key that GitHub, CI and PiTerm never see. The reasons are in [pt-cli/phase-1.md](pt-cli/phase-1.md), section 4.

No release is published yet.

## Once: make the keys

1. Clone this repo into a folder the agent has no grant for, such as `~/pt-release`. Not a worktree of another checkout, whose git folder the agent may have. Use it for these commands only: whoever can write in it could change what you sign. Both commands refuse a checkout the agent may write in.
2. Run `node scripts/release-keys.ts`. It makes a main key and a spare in `~/.config/pi-term`, and asks for a passphrase for each. Keep the two public keys it prints with the passphrases.
3. Move `release-key-spare.json` to a USB stick or another machine. Keep both passphrases in your password manager. Nobody can recover one.
4. Commit `cli/release-keys.json` (the public halves) and merge it.

Start these commands with `node`, never through `npm run`: npm looks for programs in `node_modules/.bin` first, there and in every folder above, and one planted there could take your passphrase.

## Make a release

You need `gh` signed in (`gh auth login`). On `main` in that clone, with nothing changed, run:

```bash
git switch main && git pull
node scripts/release-sign.ts 0.2.0 --dry-run   # builds and shows it; GitHub is not asked
node scripts/release-sign.ts 0.2.0
```

It builds in a clean copy, uploads a draft, waits for CI to try the files on macOS and Linux, checks that the draft is still what it built, asks, and only then signs and publishes. If it stops anywhere, or you stop it, run the same command again. When the workflows on `main` changed since your commit, GitHub answers 404 until the token has their scope: `gh auth refresh -s workflow`.

Before it asks, it shows the keys the new `pt` trusts. Compare both with the ones you kept, every time, and answer no if one differs: whoever has it could sign for all your machines.

Then commit `cli/release.json` and merge it. From then on **Add machine** gives this release's install command, Settings and `pt machines` say which machines have an older version, and every pull request is tried against this release (`.github/workflows/last-pt.yml`).

Machines don't update by themselves. On each one that `pt` was installed on, run `pt update` once `cli/release.json` is merged: it reads that file from `main` on GitHub (which may lag 5 minutes), then takes the release if its signature is right. If a release turns out bad: `pt update --rollback` on the machines that have it, and publish a newer one. The cloud machine and checkouts don't use releases.

`cli/release.json` names this repo as `repo`, which is where `pt update` looks. In a fork, change it before the first release; the command refuses another repo than its own.

A version such as `0.3.0-rc.1` is published as a pre-release, and machines are not told of it. To try it: `pt update 0.3.0-rc.1`.

The tags are `pt-v<version>`. GitHub's "latest" release stays with the `deploy-*` releases, so nothing of `pt` may use "latest".

## A lost key, or its passphrase

Replace it with a release that the other key signs. For the main key:

1. Take the `main` entry out of `cli/release-keys.json`, and move the old `release-key.json` away if it is still there.
2. Run `node scripts/release-keys.ts`, which makes only the missing key. Commit and merge. The "Last released pt" check fails from here until step 3 is done if the lost key signed the last release: merge anyway.
3. Run `node scripts/release-sign.ts <version> --key <the spare's file>`.

Sign with the spare until every machine has that release: an older `pt` doesn't know the new key. For a lost spare, take out `spare` instead, and sign with the main key as usual.

With both lost, no machine can update: take both out of `cli/release-keys.json`, move the old files away, make new keys, publish with `--new-keys`, and run the install script on each machine again.

## A leaked key

If somebody may have both the file and its passphrase, do the same at once, with the other key. Until a machine has that release, its `pt` still takes what the leaked key signs. So also:

- look at the [releases](https://docs.github.com/en/repositories/releasing-projects-on-github/viewing-your-repositorys-releases-and-tags) for one you didn't make, and delete it;
- run the install script again on every machine that may have updated in between.

If only the file leaked, its passphrase still guards it (scrypt, 1 GB of memory for each try). Replace the key anyway.
