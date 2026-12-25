# Setting up GitHub access for the agent

The agent can work on your GitHub repos, on the Mac or on the cloud machine while the Mac is asleep (phase 3 of
[cloud-sandbox.md](cloud-sandbox.md)). It clones a repo, works on a new branch (named `pi/<topic>` unless you ask for
another name), pushes that branch, and opens a pull request for you to review, without asking you first: the push
waits for no approval, in the chat or in a scheduled job, and neither does `github_pr` in the main chat (a scheduled
job's run still can't open a pull request). It can push no protected branch:
not the repo's default branch, not `main`, `master`, `dev`, `develop` or `release/*` (or the patterns you set for the
repo), and never tags or deletes.

It does this as a **GitHub App** that you create and install on your account, not with a personal access token:

- **Its work shows as its own.** Pushes and pull requests appear as `pi-term-…[bot]`, not as you, so you can tell its
  work apart and review and approve its pull requests like anyone else's (GitHub won't let you approve your own).
- **Tokens last one hour.** The Worker holds the App's private key and creates a fresh token when it needs one. A leaked
  token stops working within the hour, and there is nothing to renew.
- **You choose the repos, and can change them any time,** from the App's installation page. "All repositories" also
  covers repos you create later.
- **Your organizations' repos too,** once you name the accounts to use; see
  [Repos in an organization](#repos-in-an-organization).
- **It hears about its own work.** The App's webhook tells PiTerm when CI fails on the agent's branch, or when you
  review or merge its pull request; see [Webhooks](#webhooks).

## 1. Create the App

1. Open <https://github.com/settings/apps/new>. Or in GitHub: your avatar → **Settings** → **Developer settings** →
   **GitHub Apps** → **New GitHub App**.
2. **GitHub App name:** `pi-term-<your username>`. Names are unique across GitHub, so plain `pi-term` is likely taken.
3. **Homepage URL:** your repo, e.g. `https://github.com/<you>/pi-term`. GitHub requires one; nothing uses it.
   **Callback URL**, **Setup URL**, **Request user authorization (OAuth) during installation**, and **Enable Device
   Flow:** leave empty or unticked. They are for apps that act as a signed-in user; this one acts only as itself.
4. **Webhook:** untick **Active** for now (leave the URL empty); [Webhooks](#webhooks) turns it on once the Worker is
   ready.
5. **Permissions** → **Repository permissions:**

   | Permission | Access | Why |
   |---|---|---|
   | Contents | Read and write | clone, and push the agent's branches |
   | Pull requests | Read and write | open and update a pull request for its branch, and comment on pull requests (`github_comment`, after your approval) |
   | Issues | Read and write (optional) | comment on issues too; without it, `github_comment` works on pull requests only |
   | Checks | Read-only | see whether CI passed on its branch |
   | Actions | Read-only | read CI logs when a run fails |
   | Metadata | Read-only | added by GitHub automatically |

   Leave everything else at **No access**, including **Workflows**: without it the agent can't add or change files
   under `.github/workflows/`. That alone doesn't make CI safe: an existing workflow can still run code the agent wrote
   (tests, build scripts). See [Repos with GitHub Actions](#repos-with-github-actions).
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

Don't put the key in a chat, the repo, or `~/workspace`. Check that both secrets are there (this lists names only, never
values):

```sh
npx wrangler secret list
```

## Repos in an organization

The App can also work on repos of organizations you belong to. An App that an organization can install is one that
**anyone** on GitHub can install, so PiTerm uses only the accounts you name, and never looks at any other
installation: no token is made for it, and its webhook deliveries are dropped.

Do the steps in this order. Opening the App to other accounts before naming yours would let a stranger's install stop
GitHub access altogether (with no accounts named, PiTerm expects exactly one installation).

1. **Name the accounts**, each as `login:id`, your own first, then each organization, separated by commas. The id is
   the account's number, which stays the same if the account is renamed (a login given up can be taken by someone
   else; its id can't):

   ```sh
   gh api users/your-username --jq .id      # e.g. 1234567
   gh api users/your-org --jq .id           # e.g. 7654321 (the same command works for an organization)
   npx wrangler secret put GITHUB_APP_ACCOUNTS     # your-username:1234567,your-org:7654321
   ```

   Your own account comes first because its installation also reads repos that belong to neither (someone else's
   public repo). Before going on, check that `GET /github` answers with `"named"` listing every account you typed.
   `"missing"` lists the organization for now, since the App isn't installed there yet. A value PiTerm can't read
   (a bare login, a URL) turns GitHub access off and says why, rather than being taken as "none named".
2. **Open the App to other accounts:** GitHub → **Settings** → **Developer settings** → **GitHub Apps** → **Edit** next
   to the App → **Advanced** → under "Danger zone", **Make public**. ("Public" here means others can install it; it
   shows no one your repos or your key. GitHub won't make it private again while it is installed on another account.)
3. **Install it on the organization:** the App's page → **Install App** → **Install** next to the organization, and
   choose its repos. An owner of the organization can install it on any of its repos. If you only administer some
   repos there, you can install it on those yourself, unless the organization's policy sends such requests to its
   owners to approve. Change the repos later under the organization's **Settings** → **GitHub Apps** → **Configure**.

Within about five minutes the organization's repos appear in the app's repo picker, and `GET /github` lists each
account with how many repos it reaches, with `"missing"` empty. Everything else works as for your own repos: pushes
go through the same branch check, a repo with GitHub Actions asks for the same approval, and webhooks need nothing
more (the App's one webhook covers every installation).

**While the App is public, keep `GITHUB_APP_ACCOUNTS` set.** Deleting the secret goes back to "the App's one
installation": if yours were ever the one removed, a stranger's would be the one left. To go back, make the App
private first (uninstall it from the organization, then **Advanced** → **Make private**), and only then delete the
secret.

To stop using an organization, uninstall the App there, or take it out of `GITHUB_APP_ACCOUNTS`. A named account the
App isn't installed on is refused, never read as another: `GET /github` shows it under `"missing"`.

A search through the API (`github_api` with a `/search/…` path) runs as the installation of the account its query names
first (`repo:owner/name`, `org:` or `user:`), and as your own account's when it names none: such a search finds no private
repo of an organization.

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
wouldn't be covered. PiTerm enforces it itself, and the token never leaves the Worker:

- **No machine holds a token.** The runner (on the Mac and on the cloud machine) listens on `127.0.0.1` and points git
  in the agent's shell at it, so `https://github.com/…` (and `git@github.com:…`) URLs go there. It forwards each request
  to the Worker with the runner's own credential. The Worker adds an hour-long installation token and passes the request
  on to github.com, following GitHub's own redirects (a renamed repo) only to the same kind of git request on github.com.
  Each request must carry a random path prefix that only the agent's environment knows, so other
  local programs can't use the port.
- **A repo with GitHub Actions takes no pushes until you've checked its CI** (see below).
- **The Worker reads every push before passing it on.** If any update in it is a tag (or another kind of ref), a
  delete, or a protected branch, nothing reaches GitHub, and git prints the reason next to each branch, e.g.
  `[remote rejected] main -> main (PiTerm: main is protected (the default branch); push a new branch and open a pull
  request)`. A branch is protected when it is the repo's default branch, which the Worker reads from GitHub for every
  push (a push is refused if it can't), or when it matches the repo's patterns: `main`, `master`, `dev`, `develop`,
  `release/*` by default, or the list you saved for the repo in the app (Settings → Approvals → Protected branches,
  or `PUT /branch-rules`). In a pattern `*` matches within one part of a name and `**` across `/`. This covers every
  repo, including future ones. Pushes over 32 MB are refused (the Worker holds a push in memory to check it).
- **No approval, because of the above.** A plain `git push` that git sends to the runner's forwarder (asked on the
  machine before it runs, after every URL rewrite) goes through the Worker, so the agent may run it without asking you;
  one your own git config rewrites straight to GitHub, a push to any other remote, a force push, or one the approval
  check can't read still asks ([Approvals](approvals.md)).
- **API access goes through two tools that run in the Worker:** `github_pr` opens a pull request from a branch the
  agent pushed, and `github_api` only reads (GET). Nothing lets the agent merge, edit files through the API, or change
  settings.

Commits keep your name, as on the Mac: on the cloud machine they use the git identity your Mac reports. The push and the
pull request show as the App.

## Repos with GitHub Actions

A workflow that runs on a branch the agent pushed or its pull request runs code the agent wrote: tests, build scripts,
`package.json` scripts. If that workflow has a token that can write to the repo, or your secrets, the agent's code could
push to your default branch from inside CI, past PiTerm's check, or send the secrets elsewhere.

**The first push to an unreviewed repo with active workflows asks for a repository approval in the app.** The push is
refused while you review; git says `repository approval is required in the app`. The card lists active workflows
(including GitHub-managed ones such as Dependabot, Pages and CodeQL default setup, which have no file in the repo) and
each version of `.github/workflows` on the repo's branches and tags, with a link to read each version at a commit
that has it. Approve or deny it with the existing buttons (and notifications). After approval, tell the agent to retry
the push: the decision takes effect immediately, with no configuration edit or deployment. Repeated pushes share one
pending card. After a denial, git tells the agent you denied it, and the same workflows don't ask again for a day
(`DELETE /github-ci?repo=owner/name` clears it sooner). Pending cards expire after 30 minutes; the app then says so,
and a later push asks again. Repos without active workflows need nothing: the App can't add one.
A repo is safe to approve when either:

- **no workflow runs on the agent's branches or pull requests.** Look at each workflow's `on:`. `push` limited to your
  default branch or to tags, `release`, `schedule`, and `workflow_dispatch` don't run on the agent's push or PR. The
  self-deploy tool can request a manual deployment, but only after your approval and only for a commit on main.
  `pull_request`, `pull_request_target` that checks
  out the PR's code, and `push` without a branch filter (or one that matches any branch the agent may push, which is
  any unprotected one) run the agent's code. Or:
- **those workflows run with a read-only token and no secrets.**
  - **Token:** repo → **Settings** → **Actions** → **General** → **Workflow permissions** must be **Read repository
    contents and packages permissions**, and no such workflow may ask for more in its own `permissions:` (e.g.
    `contents: write`).
  - **Secrets:** the workflow uses no `secrets.…` other than `GITHUB_TOKEN`. Otherwise, move those secrets into an
    **Environment** with **Required reviewers**, so a run that uses them waits for you.

With a write token, the agent's code could push to your default branch from inside CI. A ruleset protecting the
default branch (below) would stop that, but rulesets need a public repo or GitHub Pro.

Repository approvals are stored in the agent's Durable Object, survive restarts, and cover only that repo, its workflow
list (IDs, paths, states), and the versions of `.github/workflows` it had on its branches and tags when you approved.
Every branch and tag counts, not only the default branch: the agent can start a branch from any of them, and a
push runs the workflows of the commit pushed. The App has no Workflows permission, so GitHub refuses a push that
changes workflow files, and that commit carries one of the versions already in the repo: the review relies on that. A push goes through while every branch and tag has one of the approved versions
(deleting a branch never asks); a new version, or enabling a workflow, asks again, and approving that replaces the
grant, so a version you didn't approve last time asks again too. A newer pending review replaces an older one. Repos
with more than 1,000 branches or tags can't be checked; list them in `GITHUB_CI_REPOS` instead. GitHub API failures or incomplete workflow lists block pushes without asking
you to approve unchecked CI. Redirects to renamed/transferred repositories are checked too. Only client-authenticated
requests can decide an approval: a runner can request one but cannot approve itself. `APPROVALS = "off"` disables
per-action approvals, **not** this repository review.

The review does **not** cover repository settings, token defaults, secrets, external reusable workflow changes, or
workflow versions that exist only on other refs (such as a fork's pull request head).
Check again and revoke the grant if those change. `GET /github-ci` lists runtime grants;
`DELETE /github-ci?repo=owner/name` revokes one (both use the normal client auth and optional `?agent=` selection).
Revocation also clears that repo's pending/denied reviews so a later push can ask again. This review applies even
though plain pushes to GitHub no longer ask: repository approval authorizes the CI risk, not every outward action.

Existing entries in `GITHUB_CI_REPOS` remain trusted for compatibility; they bypass fingerprint checks and are not
runtime grants. To revoke those, remove the entry and deploy. **New repos do not need entries here**:

```jsonc
"GITHUB_CI_REPOS": "you/site,you/tools"
```

Check again before changing workflows, settings or secrets in a legacy-listed repo.

## Protect a repo with a ruleset

A second layer that GitHub enforces no matter what, including against CI's own token. Rulesets need a public repo or
GitHub Pro:

Repo → **Settings** → **Rules** → **Rulesets** → **New ruleset** → **New branch ruleset** →
- **Enforcement status:** Active
- **Target branches:** Add target → **Include default branch**
- **Rules:** **Restrict updates**, **Restrict deletions**, **Block force pushes**

  "Restrict updates" also blocks your own direct pushes to the default branch. Add yourself under **Bypass list** if
  you push to main yourself. Don't add the App or GitHub Actions.

## Webhooks

The App's webhook tells PiTerm about the agent's own work: a branch counts as the agent's when GitHub took it from its
push through PiTerm (the branches GitHub reported `ok`, remembered for 30 days), it is the head of a pull request it opened,
or it is a coding session's. A `pi/` name alone doesn't count: another tool on your machine may push one. Each event is
recorded on **Today** (Recent; Needs attention while a PR's checks fail or changes are requested) and, for a coding
session's branch, becomes a card in that session's chat. Main's chat gets no card; Main reads the events with its
`activity` tool. Failing CI and requested changes are pushed, merges are not. Nothing starts a turn, so you decide what
happens next ("fix it"):

| Event | Card |
|---|---|
| **Workflow run** | A GitHub Actions workflow failed on one of the agent's branches, or passes again after failing |
| **Check run** | The same for other CI (Vercel, Cloudflare Pages…); Actions jobs are skipped here, since a workflow run covers them |
| **Pull request review** | Someone approved, requested changes on, or commented on the agent's pull request |
| **Pull request** | The agent's pull request was merged or closed |

The same deliveries keep the sidebar's Projects current: each pull request the agent opened, with its CI, review, and
whether it was merged. New commits on its pull request (**Pull request**, `synchronize`) clear the CI shown there
until the next results, without a card; a reopened one shows as open again.

Everything else, including any event on your own branches, is answered and dropped. A card's names and quoted words
come from GitHub, so the app shows them as plain text, and memory marks them as not yours.

The route, `https://pi.soikat.dev/github/webhook`, skips Cloudflare Access (GitHub can't log in), so the
Worker checks each delivery's `X-Hub-Signature-256` against the webhook secret and refuses the rest. Without the secret
it refuses every delivery.

1. **Secret:** make one and store it in the Worker:

   ```sh
   secret=$(openssl rand -hex 32)
   printf %s "$secret" | npx wrangler secret put GITHUB_WEBHOOK_SECRET
   echo "$secret"
   ```

   Keep the printed value for the next step only; don't save it anywhere else.
2. **Access:** add a bypass application for the path `pi.soikat.dev/github/webhook`, like the ones for
   `/runner` and `/s`. Without it GitHub gets the Access login page.
3. **The App:** its page → **General** → **Webhook**: tick **Active**, **Webhook URL** as above, **Secret** the value
   from step 1. **Save changes.** Then **Permissions & events** → **Subscribe to events**: **Check run**, **Workflow
   run**, **Pull request**, **Pull request review**. **Save changes.** No permission changes, so the installation
   needn't approve anything.
4. **Check:** the App's **Advanced** tab lists **Recent Deliveries**. The first is a `ping`, answered `pong`. Any
   delivery can be sent again with **Redeliver**; a redelivery never posts a second card.

To rotate the secret, repeat steps 1 and 3. To stop the cards, untick **Active**.
