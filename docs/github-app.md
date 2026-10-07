# Setting up GitHub access for the agent

The agent can work on your GitHub repos, on the Mac or on the cloud machine while the Mac is asleep (phase 3 of
[cloud-sandbox.md](cloud-sandbox.md)). It clones a repo, works on a branch named `pi/<topic>`, pushes that branch, and
opens a pull request for you to review. It can push no other branch: not your default branch, not your own branches,
not tags.

It does this as a **GitHub App** that you create and install on your account, not with a personal access token:

- **Its work shows as its own.** Pushes and pull requests appear as `pi-term-…[bot]`, not as you, so you can tell its
  work apart and review and approve its pull requests like anyone else's (GitHub won't let you approve your own).
- **Tokens last one hour.** The Worker holds the App's private key and creates a fresh token when it needs one. A leaked
  token stops working within the hour, and there is nothing to renew.
- **You choose the repos, and can change them any time,** from the App's installation page. "All repositories" also
  covers repos you create later.
- **It can hear about events later.** An App can send webhooks (a CI run failed, a review comment arrived), which the
  agent will need to fix CI or answer reviews by itself. That is off for now; see the last section.

## 1. Create the App

1. Open <https://github.com/settings/apps/new>. Or in GitHub: your avatar → **Settings** → **Developer settings** →
   **GitHub Apps** → **New GitHub App**.
2. **GitHub App name:** `pi-term-<your username>`. Names are unique across GitHub, so plain `pi-term` is likely taken.
3. **Homepage URL:** your repo, e.g. `https://github.com/<you>/pi-term`. GitHub requires one; nothing uses it.
   **Callback URL**, **Setup URL**, **Request user authorization (OAuth) during installation**, and **Enable Device
   Flow:** leave empty or unticked. They are for apps that act as a signed-in user; this one acts only as itself.
4. **Webhook:** untick **Active**. (Leave the URL empty.)
5. **Permissions** → **Repository permissions:**

   | Permission | Access | Why |
   |---|---|---|
   | Contents | Read and write | clone, and push the agent's branches |
   | Pull requests | Read and write | open and update a pull request for its branch |
   | Checks | Read-only | see whether CI passed on its branch |
   | Actions | Read-only | read CI logs when a run fails |
   | Metadata | Read-only | added by GitHub automatically |

   Leave everything else at **No access**, including **Workflows**: without it the agent can't change files under
   `.github/workflows/`, so it can't change what your CI runs or which secrets it sees.
6. **Where can this GitHub App be installed?** **Only on this account.**
7. **Create GitHub App.**
8. On the App's page, copy the **Client ID** (it starts with `Iv`). It isn't secret, but you'll store it next to the key.
9. Scroll to **Private keys** → **Generate a private key**. Your browser downloads a `.pem` file. GitHub keeps only the
   public half, so this file is the only copy.

## 2. Install it on your account

1. On the App's page, open **Install App** in the left sidebar and click **Install** next to your account.
2. Choose **All repositories**, or **Only select repositories** and pick them. You can change this later at
   <https://github.com/settings/installations> → the App → **Configure**.

The Worker finds the installation by itself; you don't need its ID.

## 3. Store the key and Client ID as Worker secrets

In your own terminal:

```sh
cd ~/code/temp/pi-term

# GitHub's key is PKCS#1; the Worker's crypto API needs PKCS#8. This only rewraps the same key.
openssl pkcs8 -topk8 -nocrypt -in ~/Downloads/pi-term-*.private-key.pem -out ~/Downloads/pi-term-app.pem

npx wrangler secret put GITHUB_APP_PRIVATE_KEY < ~/Downloads/pi-term-app.pem
npx wrangler secret put GITHUB_APP_CLIENT_ID     # paste the Client ID at the prompt

# Delete both key files once the secret is stored.
rm ~/Downloads/pi-term-*.private-key.pem ~/Downloads/pi-term-app.pem
```

Don't put the key in a chat, the repo, or `~/notes`. Check that both secrets are there (this lists names only, never
values):

```sh
npx wrangler secret list
```

## Replacing or revoking access

- **Replace the key:** generate a new private key on the App's page, repeat step 3, then delete the old key on the same
  page. Deleting a key stops new tokens from being made with it; tokens already made keep working until their hour ends.
- **Pause the agent's GitHub access:** <https://github.com/settings/installations> → the App → **Suspend**. This blocks
  its tokens at once, and **Unsuspend** brings them back.
- **Remove it for good:** uninstall the App there, then delete it under **Developer settings** → **GitHub Apps**, and run
  `npx wrangler secret delete GITHUB_APP_PRIVATE_KEY` and `npx wrangler secret delete GITHUB_APP_CLIENT_ID`.

## How your branches stay safe

No GitHub permission can mean "push only these branches", for an App or a token. Account-wide rulesets that could
enforce it exist only for organizations; on a personal account they are set per repository, so repos created later
wouldn't be covered. pi-term enforces it itself, and the token never leaves the Worker:

- **No machine holds a token.** The runner (on the Mac and on the cloud machine) listens on `127.0.0.1` and points git
  in the agent's shell at it, so `https://github.com/…` (and `git@github.com:…`) URLs go there. It forwards each request
  to the Worker with the runner's own credential. The Worker adds an hour-long installation token and passes the request
  on to github.com. Each request must carry a random path prefix that only the agent's environment knows, so other
  local programs can't use the port.
- **The Worker reads every push before passing it on.** If any branch in it is outside `pi/`, nothing reaches GitHub,
  and git prints `[remote rejected] main -> main (pi-term pushes only branches named pi/<topic>)`. This covers every
  repo, including future ones. Pushes over 32 MB are refused (the Worker holds a push in memory to check it).
- **API access goes through two tools that run in the Worker:** `github_pr` opens a pull request from a `pi/` branch,
  and `github_api` only reads (GET). Nothing lets the agent merge, edit files through the API, or change settings.

Commits keep your name, as on the Mac: on the cloud machine they use the git identity your Mac reports. The push and the
pull request show as the App.

## Optional: protect a repo with a ruleset anyway

For repos you care most about, a ruleset is a second layer that GitHub enforces no matter what:

Repo → **Settings** → **Rules** → **Rulesets** → **New ruleset** → **New branch ruleset** →
- **Enforcement status:** Active
- **Target branches:** Add target → **Include default branch**
- **Rules:** **Restrict updates**, **Restrict deletions**, **Block force pushes**

  "Restrict updates" also blocks your own direct pushes to the default branch. Add yourself under **Bypass list** if
  you push to main yourself. Don't add the App.

## Later: webhooks

To have the agent react when CI fails or a review comment arrives, the App's webhook will point at
`https://pi-term.atik-aiub.workers.dev/github/webhook` with a webhook secret, subscribed to **Check run**, **Pull request
review**, and **Pull request review comment**. That route will skip Cloudflare Access (GitHub can't log in), so the
Worker will check each delivery's signature itself, and the payload will reach the agent marked as untrusted text. This
guide will say when to turn it on.
