# Setting up GitHub access for the cloud machine

When the Mac is asleep, the agent can still work on your GitHub repos from the cloud machine (phase 3 of
[cloud-sandbox.md](cloud-sandbox.md)). It clones the repo, works on a branch, and pushes that branch for you to review.
It never pushes your default branch. For that it needs a GitHub token, which you create and store yourself.

## 1. Create a fine-grained token

1. Open <https://github.com/settings/personal-access-tokens/new>. Or in GitHub: your avatar → **Settings** →
   **Developer settings** → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
2. **Token name:** `pi-term`.
3. **Expiration:** your choice (up to a year). When it expires, cloud coding stops working until you replace it
   (step 2 again).
4. **Repository access:** **All repositories**.
5. **Permissions** → **Repository permissions:**

   | Permission | Access | Why |
   |---|---|---|
   | Contents | Read and write | clone, and push the agent's branches |
   | Pull requests | Read and write | optional: lets the agent open a PR for its branch |
   | Metadata | Read-only | added by GitHub automatically |

   Leave everything else at **No access**.
6. **Generate token** and copy it. GitHub shows it only once.

## 2. Store it as a Worker secret

In your own terminal:

```sh
cd ~/code/temp/pi-term
npx wrangler secret put GITHUB_TOKEN
```

Paste the token at the prompt. Don't put it in a chat, a file, or the repo. The Worker reads it as
`env.GITHUB_TOKEN`, and the token never reaches the cloud machine itself (see below).

Check that it's there (this lists names only, never values):

```sh
npx wrangler secret list
```

To replace it later, run `npx wrangler secret put GITHUB_TOKEN` again. To remove it:
`npx wrangler secret delete GITHUB_TOKEN`. To revoke it on GitHub, open
<https://github.com/settings/personal-access-tokens> and delete the `pi-term` token.

## How your default branch stays safe

A fine-grained token can't be limited to "branches other than main". Account-wide rulesets that could enforce that
exist only for organizations; on a personal account they're set per repository, so repos created later wouldn't be
covered. pi-term enforces it itself:

- **The cloud machine never holds the token.** Its HTTPS traffic to GitHub goes through the Worker, which adds the
  token to each request.
- **The Worker refuses any push that updates a repo's default branch.** This covers every repo, including future ones.

This depends on the container trusting the certificate Cloudflare uses to intercept its HTTPS, which phase 3 checks
first. If that doesn't work, the fallback is:
- pass the token to each git command through its environment, the same way notes sync does, so it's never on disk or
  in a command line;
- add a ruleset to each existing repo with a script (`gh api`) that protects the default branch.

## Optional: protect a repo with a ruleset anyway

For repos you care most about, a ruleset is a second layer that GitHub enforces no matter what:

Repo → **Settings** → **Rules** → **Rulesets** → **New ruleset** → **New branch ruleset** →
- **Enforcement status:** Active
- **Target branches:** Add target → **Include default branch**
- **Rules:** **Restrict updates**, **Restrict deletions**, **Block force pushes**

  "Restrict updates" also blocks your own direct pushes to the default branch. Add yourself under **Bypass list** if
  you push to main yourself.
