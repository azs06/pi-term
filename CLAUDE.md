# pi-term

## Deployment

pi-term is three Workers. Only the first deploys on its own.

| Worker | Config | Deploys |
|---|---|---|
| `pi-term` (the brain, `pi.soikat.dev`) | `wrangler.jsonc` | Automatically: Cloudflare Workers Builds, connected to GitHub `azs06/pi-term`, deploys every merge to `main`. |
| `pi-term-apps` (hosted apps, `pi-artifacts.soikat.dev`) | `apps/wrangler.jsonc` | By hand. |
| `pi-term-demos` (demos, `pi-term-demos.atik-aiub.workers.dev`) | `apps/demos.wrangler.jsonc` | By hand. Same code as `pi-term-apps`, with `ROLE=demos`. |

- **Don't change pi-term's GitHub deploy.** Its Workers Build is connected to GitHub. Don't reconnect it, and don't add a "New GitHub connection" or reinstall the GitHub app in the Cloudflare dashboard.
- **Keep the two hosting Workers manual.** That's the owner's choice. Don't connect them to Workers Builds, and don't suggest GitHub Actions deploys.
- **Redeploy both hosting Workers after a merge to `main` that touches `apps/`, `src/apps/`, `src/auth.ts` or `src/files/`:**

  ```bash
  npx wrangler deploy -c apps/wrangler.jsonc
  npx wrangler deploy -c apps/demos.wrangler.jsonc
  ```

  They share code, so deploy both, never just one. Deploy from an up-to-date `main` checkout.
- **To see whether pi-term deployed,** check the "Workers Builds: pi-term" check run on the merge commit: `gh api repos/azs06/pi-term/commits/<sha>/check-runs`. New code can take a few minutes to go live after the build finishes; poll a route only the new code has before live checks.
- **After changing `cloud/Dockerfile` or `cloud/entrypoint.sh` (the base image),** run `npm run image` and commit `wrangler.jsonc` and `cloud/runner-image.json`. Workers Builds fails on purpose when the base image is stale. Changes to `runner/`, `src/runner/protocol.ts`, or runner npm packages need **no** image rebuild: `scripts/build.ts` bundles the live runner into the Worker's assets and `cloud/entrypoint.sh` fetches and verifies it on start.
