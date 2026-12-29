# Rolling out `pt`

How to go from runners that start from a checkout to an installed, signed `pt`, one step at a time. Each stage says what to check before the next, and how to go back. You can stop after any of them: old and new runners work side by side.

`pi.example.com` stands for your PiTerm's address.

| Stage | What changes | Who notices | Way back |
|---|---|---|---|
| 1. Deploy | The Worker and the cloud machine | Nobody, if it goes well | Revert the merge |
| 2. Open `/cli` | `pt login` works | Nobody | Delete one Access app |
| 3. Make the keys | You can sign releases | Nobody | Not needed |
| 4. Trial release | One machine has `pt` | That machine | Uninstall it |
| 5. First release | Add machine offers `pt` | New machines | Set the version back to `null` |
| 6. Move your main machine | Its runner is `pt`'s | It is offline for some seconds | `./runner/install.sh` |

Leave a day or two of normal use between stages 4, 5 and 6.

## 1. Deploy

1. Merge. Workers Builds deploys PiTerm. Check it: `gh api repos/<owner>/pi-term/commits/<sha>/check-runs`.
2. The two hosting Workers don't deploy by themselves. From an up-to-date `main`:

   ```bash
   npx wrangler deploy -c apps/wrangler.jsonc
   npx wrangler deploy -c apps/demos.wrangler.jsonc
   ```

**Check:**
- The app opens, a chat answers, and your machines are online. They are still on the old runner, and need nothing.
- An app or demo you published opens.
- Move a test chat to the cloud machine and have it run `node --version`. The cloud machine gets the new image the next time it starts. Its version in the machine sheet then begins with `0.0.0-dev+image.`.

**Way back:** revert the merge on GitHub. That brings the old Worker and the old cloud image back. Deploy both hosting Workers again too.

## 2. Open `/cli`

Skip this if Cloudflare Access isn't in front of your PiTerm. Otherwise `pt login` can't get past it yet. Run the setup again; it keeps what is there and adds the one app that is missing:

```bash
PI_TERM_HOST=pi.example.com ALLOW_EMAIL=<the address you sign in with> node scripts/setup-access.ts
```

`ALLOW_EMAIL` must be the address that signs in today: the script changes the rule to what you give it.

**Check:**
- `curl -si https://pi.example.com/cli/whoami | head -1` says `401`. A redirect means that Access still stands in front.
- `curl -si https://pi.example.com/whoami | head -1` still redirects or refuses. Only `/cli` may be open.
- From the checkout: `npm run pt -- login https://pi.example.com`, enter the code in Settings → Devices, then `npm run pt -- send "hello"`. This tries the login for real, with nothing installed.

**Way back:** delete the app "pi-term CLI logins" in Zero Trust → Access. Revoke logins in Settings → Devices.

## 3. Make the keys

Follow [Release `pt`](../releases.md#once-make-the-keys). Only you can do this, in a clone that the agent has no grant for. Never tell the agent a passphrase.

**Check:**
- `cli/release-keys.json` on `main` has two keys, and they are the ones you wrote down.
- The spare key's file is off this machine.
- Both passphrases are in your password manager.

## 4. Trial release, on one machine

Publish a pre-release first. No machine is told of it, and Add machine doesn't offer it.

```bash
node scripts/release-sign.ts 0.2.0-rc.1 --dry-run
node scripts/release-sign.ts 0.2.0-rc.1
```

Pick a machine you can do without for a while, not your main one. On it:

```bash
curl -fsSL https://github.com/<owner>/pi-term/releases/download/pt-v0.2.0-rc.1/install.sh | sh
pt onboard https://pi.example.com --grant ~/code
pt login https://pi.example.com
pt doctor
```

**Check:**
- `pt doctor` shows no problem.
- The agent can run a command there, in the folder you granted, and can't read `~/.ssh`.
- After a reboot the machine is online again by itself. On Linux that needs lingering, which `pt doctor` checks.
- Publish `0.2.0-rc.2` and run `pt update 0.2.0-rc.2`, then `pt update --rollback`. Updates have to work before you depend on them.

**Way back,** on that machine:

```bash
pt runtime uninstall
pt logout
rm -r ~/.local/share/pi-term ~/.local/bin/pt ~/.config/pi-term
```

The last line also deletes the machine's pairing and grants. Leave out `~/.config/pi-term` if a checkout's runner is to go on there. Then remove the machine in Settings → Machines.

## 5. First release

```bash
node scripts/release-sign.ts 0.2.0
```

Then commit `cli/release.json` and merge it. From now on Add machine gives the install command, and every pull request is tried against this release.

**Check:**
- The trial machine: `pt update` takes it from the pre-release to `0.2.0`.
- Settings → Machines → Add machine shows the install command.

**Way back:** for a bad release, `pt update --rollback` on the machines that have it, and publish a newer one. To stop offering `pt` at all, set `version` in `cli/release.json` back to `null`.

## 6. Move your main machine

It keeps its name, pairing, grants and synced workspace. The old service file is kept beside the new one as `.bak`, and if the new runner doesn't start, the old service comes back.

Pick a quiet moment: this step does **not** wait for work in progress, and stops what the agent is running on this machine.

```bash
curl -fsSL https://github.com/<owner>/pi-term/releases/download/pt-v0.2.0/install.sh | sh
command -v pt         # must say ~/.local/bin/pt: Homebrew's tcl-tk has a "pt" too
pt doctor             # says that the service runs from the checkout
pt runtime install    # switches it over
pt doctor
```

**Check:**
- The machine is online in PiTerm under the same name, with version `0.2.0`.
- The agent can use the same folders, and finds the programs it used before (`node`, `git`, `gh`).
- The models you relay from this machine still answer.
- A change in `~/workspace` still syncs.
- On macOS, allow access if it asks again for Documents, Desktop or Downloads. It may, as Node now runs from another place.

**Way back:** `./runner/install.sh` in the checkout. So keep the checkout, on `main`, until you have used `pt` for a week or two.

Then move the other machines that run from a checkout the same way.

## Afterwards

- **Update** each machine with `pt update` after a release. It waits up to 2 minutes for running work, and goes back by itself if the new runner doesn't come up. Update the least important machine first.
- **The cloud machine** doesn't use releases: it changes with each deploy that has a new image.
- **A Worker change that needs a newer `pt`:** publish the release first, update the machines, and only then raise the minimum in `src/runner/versions.ts`.
- **`runner/install.sh` stays** until no machine runs from a checkout.

## Not tried yet

These have only run in tests, or not at all. Look closely the first time:

- `pt login` through the real Cloudflare Access (stage 2).
- A real download from GitHub, and signing against the real GitHub (stage 4).
- The real launchd on a Mac (stage 6). On a real Linux machine, everything from install to rollback worked against a local Worker.
- WSL, and Ubuntu where AppArmor limits the sandbox. Use another machine for stage 4.
