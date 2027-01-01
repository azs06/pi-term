# Deployment

## Deploy

For your installation, replace the checked-in hostnames, Access settings, and storage identifiers with your own. Deploy the main Worker from the checkout root. The private apps Worker and public demos Worker have separate configurations and deployment commands in the [apps guide](apps.md).

```bash
npx wrangler deploy
npx wrangler secret put PI_TERM_TOKEN   # owner credential for bearer-mode requests
openssl rand -base64 32 | npx wrangler secret put CONNECTORS_KEY   # encrypts the keys set in Settings
```

The other keys are set in the app, stored encrypted under `CONNECTORS_KEY`, never shown again, and left out of backups. A change is used from the agent's next start, which happens once it is idle.

- **Settings → Models → API keys**: `DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` (GPT models on OpenAI's API), `GEMINI_API_KEY`, `MISTRAL_API_KEY`, `OPENCODE_API_KEY` (DeepSeek, GLM, and Gemini 4 Argon through an OpenCode Go subscription; also memory's compactor without `DEEPSEEK_API_KEY`).
- **Settings → Connectors → Keys**: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TELEGRAM_WEBHOOK_SECRET` ([Telegram](integrations.md#telegram)), `BRAVE_API_KEY` (web search), `IMAGES_OPENAI_API_KEY`, `IMAGES_GEMINI_API_KEY`, `IMAGES_OPENROUTER_API_KEY` ([image models](tools.md)).

Each can be a Worker secret of that name instead (`npx wrangler secret put DEEPSEEK_API_KEY`); a key set in Settings is used in place of it, and removing it there goes back to the Worker secret.

These stay Worker secrets or vars, set with wrangler: `PI_TERM_TOKEN` and the Access settings (they are how you sign in), `CONNECTORS_KEY` (it encrypts the rest), and the [GitHub App](github-app.md)'s (`GITHUB_APP_CLIENT_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_ACCOUNTS`, `GITHUB_WEBHOOK_SECRET`).

Day to day, Cloudflare Workers Builds deploys every merge to `main` (`npm ci`, then `wrangler deploy`); the [development checks](development.md) run beside it in GitHub Actions and don't gate it. `scripts/build.ts` bundles the sandbox's live runner into the Worker's assets (`dist/_internal/cloud-runner.tgz`) on every deploy, so runner and protocol changes need no Docker image rebuild and keep Cloudflare Container disk snapshots valid; only changes to `cloud/Dockerfile` or `cloud/entrypoint.sh` require `npm run image` (Workers Builds refuses to deploy past a stale base image). The Worker's `console.warn`/`console.error` output, its only error channel, is kept in Workers Logs (`observability` in `wrangler.jsonc`; dashboard → Workers → pi-term → Logs), with request query strings redacted. The apps Worker logs the same way once it is next deployed (by hand: it isn't on Workers Builds).

## Self-deploy

The agent's `deploy` tool can deploy PiTerm itself, gated three ways: only a commit already on `main` (which you merged; the agent's own changes still arrive as pull requests), only after you approve the request in the app, and only through `.github/workflows/deploy.yml`, a manual-only workflow that checks the commit is on main again, runs typecheck and tests, then `wrangler deploy`. Its `production` environment can also require your review in GitHub. Setup: give the GitHub App **Actions: Read and write** (to start the workflow), add repo secrets `CLOUDFLARE_API_TOKEN` (Workers, Containers, R2 edit) and `CLOUDFLARE_ACCOUNT_ID`, create the `production` environment (optionally with you as reviewer), and set the wrangler var `SELF_DEPLOY_REPO = "<owner>/<repo>"`. `deploy` `status` shows main's head and recent deploys.

Deploy status, read-only: every chat with Main has `deploy_status`, and Settings' General page has a Deployment section. Both show which commit of `main` is live and its last few Workers Builds (queued, deploying, deployed, failed, with links to the build). They read the "Workers Builds: pi-term" check runs on `main` through the GitHub App, so no Cloudflare token is needed. The live build is the one whose Version ID matches the version the Worker runs (the `CF_VERSION_METADATA` binding); a deploy by hand shows as a version none of them deployed. Set the wrangler var `DEPLOY_REPO = "<owner>/<repo>"`; unlike `SELF_DEPLOY_REPO`, it starts nothing. A failed build's reason is still only in Cloudflare's dashboard.
