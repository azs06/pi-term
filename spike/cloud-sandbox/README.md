# Cloud sandbox spike (throwaway)

Answers the questions in `docs/cloud-sandbox.md` § Spike before the real build. Not part of pi-term: it deploys as its
own Worker, `pi-term-spike`, and is deleted (with its Artifacts namespace) once the results are in the PR.

- `Brain` stands in for `AgentDO`: SQLite, mints a 10-minute Artifacts write token, drives the container, reads the
  commit back with `repo.log()`, then revokes the token.
- `Box` is the container: clones the repo (trying three credential forms), commits a note as the user, pushes, and
  reports cold-start time.

```sh
cd spike/cloud-sandbox
npx wrangler secret put SPIKE_KEY        # any random string; the endpoint refuses requests without it
npx wrangler deploy
curl -H "x-spike-key: $KEY" https://pi-term-spike.<account>.workers.dev
# Mac side: clone with a short-lived token
npx wrangler artifacts repos issue-token notes-spike --namespace pi-term-spike --scope read --ttl 600
# cleanup
npx wrangler delete && npx wrangler artifacts repos delete notes-spike --namespace pi-term-spike
```
