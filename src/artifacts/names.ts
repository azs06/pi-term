/** Names shared by the `artifact` tool (repos.ts) and the git forwarder (git-proxy.ts), free of Workers types. */

/** The repo the runners' notes sync owns: the agent may read it with the tool, but neither delete it nor push to it. */
export const NOTES_REPO = "notes";
/** Repo names the binding accepts (its INVALID_REPO_NAME rule), checked here so the model gets a clear sentence. */
export const REPO_NAME = /^[A-Za-z0-9._-]{1,64}$/;
/** The repos' git address as the agent's machines and its cloud workspace know it; forwarders add the credential. */
export const ARTIFACTS_GIT_BASE = "https://artifacts.pi-term/";
