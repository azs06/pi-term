# Deployment

## Deploy

For your installation, replace the checked-in hostnames, Access settings, and storage identifiers with your own. Deploy the main Worker from the checkout root. The private apps Worker and public demos Worker have separate configurations and deployment commands in the [apps guide](apps.md).

```bash
npx wrangler deploy
npx wrangler secret put DEEPSEEK_API_KEY
npx wrangler secret put OPENAI_API_KEY  # optional: GPT models on OpenAI's API
npx wrangler secret put GEMINI_API_KEY  # optional: Gemini models on Google's API
npx wrangler secret put OPENCODE_API_KEY  # optional: DeepSeek, GLM, and Gemini 4 Argon through an OpenCode Go subscription (also memory's compactor without DEEPSEEK_API_KEY)
npx wrangler secret put PI_TERM_TOKEN   # owner credential for bearer-mode requests
```

Day to day, Cloudflare Workers Builds deploys every merge to `main` (`npm ci`, then `wrangler deploy`); the [development checks](development.md) run beside it in GitHub Actions and don't gate it. `scripts/build.ts` bundles the cloud machine's live runner into the Worker's assets (`dist/_internal/cloud-runner.tgz`) on every deploy, so runner and protocol changes need no Docker image rebuild and keep Cloudflare Container disk snapshots valid; only changes to `cloud/Dockerfile` or `cloud/entrypoint.sh` require `npm run image` (Workers Builds refuses to deploy past a stale base image). The Worker's `console.warn`/`console.error` output, its only error channel, is kept in Workers Logs (`observability` in `wrangler.jsonc`; dashboard → Workers → pi-term → Logs), with request query strings redacted. The apps Worker logs the same way once it is next deployed (by hand: it isn't on Workers Builds).

## Self-deploy

The agent's `deploy` tool can deploy PiTerm itself, gated three ways: only a commit already on `main` (which you merged; the agent's own changes still arrive as pull requests), only after you approve the request in the app, and only through `.github/workflows/deploy.yml`, a manual-only workflow that checks the commit is on main again, runs typecheck and tests, then `wrangler deploy`. Its `production` environment can also require your review in GitHub. Setup: give the GitHub App **Actions: Read and write** (to start the workflow), add repo secrets `CLOUDFLARE_API_TOKEN` (Workers, Containers, R2 edit) and `CLOUDFLARE_ACCOUNT_ID`, create the `production` environment (optionally with you as reviewer), and set the wrangler var `SELF_DEPLOY_REPO = "<owner>/<repo>"`. `deploy` `status` shows main's head and recent deploys.

Deploy status, read-only: every chat with Main has `deploy_status`, and Settings' General page has a Deployment section. Both show which commit of `main` is live and its last few Workers Builds (queued, deploying, deployed, failed, with links to the build). They read the "Workers Builds: pi-term" check runs on `main` through the GitHub App, so no Cloudflare token is needed. The live build is the one whose Version ID matches the version the Worker runs (the `CF_VERSION_METADATA` binding); a deploy by hand shows as a version none of them deployed. Set the wrangler var `DEPLOY_REPO = "<owner>/<repo>"`; unlike `SELF_DEPLOY_REPO`, it starts nothing. A failed build's reason is still only in Cloudflare's dashboard.
