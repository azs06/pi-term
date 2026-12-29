# Release `pt`

A release of `pt` is code that runs on every machine, outside the sandbox. Only you can publish one: it is built on your machine and signed with a key that GitHub, CI and PiTerm never see. The reasons are in [pt-cli/phase-1.md](pt-cli/phase-1.md), section 4.

**Not possible yet:** the install script (`scripts/install.sh`) isn't written, and `release:sign` refuses to publish without it.

## Once: make the keys

1. Clone this repo into a folder the agent has no grant for, such as `~/pt-release`. Use it for these commands only: whoever can write in it could change what you sign. `release:sign` refuses a folder the agent may write in.
2. Run `npm run release:keys`. It makes a main key and a spare in `~/.config/pi-term`, and asks for a passphrase for each.
3. Move `release-key-spare.json` to a USB stick or another machine. Keep both passphrases in your password manager. Nobody can recover one.
4. Commit `cli/release-keys.json` (the public halves) and merge it.

## Make a release

You need `gh` signed in (`gh auth login`), on `main` in that clone, with nothing changed:

```bash
git switch main && git pull
npm run release:sign 0.2.0 -- --dry-run   # builds and shows it; GitHub is not asked
npm run release:sign 0.2.0
```

It builds in a clean copy, uploads a draft, waits for CI to try the files on macOS and Linux, checks that the draft is still what it built, asks, and only then signs and publishes. If it stops anywhere, run the same command again.

Then commit `cli/release.json` and merge it. From then on Settings and `pt machines` say which machines have an older version, and every pull request is tried against this release (`.github/workflows/last-pt.yml`).

A version such as `0.3.0-rc.1` is published as a pre-release, and machines are not told of it.

The tags are `pt-v<version>`. GitHub's "latest" release stays with the `deploy-*` releases, so nothing of `pt` may use "latest".

## A lost key, or its passphrase

Replace it with a release that the other key signs. For the main key:

1. Take the `main` entry out of `cli/release-keys.json`, and move the old `release-key.json` away if it is still there.
2. Run `npm run release:keys`, which makes only the missing key. Commit and merge. The "Last released pt" check fails from here until step 3 is done if the lost key signed the last release: merge anyway.
3. Run `npm run release:sign <version> -- --key <the spare's file>`.

Sign with the spare until every machine has that release: an older `pt` doesn't know the new key. For a lost spare, take out `spare` instead, and sign with the main key as usual.

With both lost, no machine can update: make new keys, publish, and run the install script on each machine again.

## A leaked key

If somebody may have both the file and its passphrase, do the same at once, with the other key. Until a machine has that release, its `pt` still takes what the leaked key signs. So also:

- look at the [releases](https://docs.github.com/en/repositories/releasing-projects-on-github/viewing-your-repositorys-releases-and-tags) for one you didn't make, and delete it;
- run the install script again on every machine that may have updated in between.

If only the file leaked, its passphrase still guards it (scrypt, 1 GB of memory for each try). Replace the key anyway.
