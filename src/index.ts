import { DurableObject } from "cloudflare:workers";
import { accessConfigured, authorizeClient, forUser, type Identity, otherOrigin } from "./auth.ts";
import { PLUGIN_CALLBACK } from "./plugins/routes.ts";
import { cliRefusal } from "./cli-auth.ts";
import type { Box } from "./cloud/box.ts";
import type { WorkspaceDO } from "./workspace/do.ts";
import { fileRoute, serveFile as serveSharedFile, shareRoute } from "./files/serve.ts";
import { deleteSharedFile, sharedFileId } from "./files/shares.ts";
import { receiveAttachment, serveAttachmentDownload } from "./attachments.ts";
import { appsRoute } from "./apps/routes.ts";
import { galleryRoute } from "./gallery.ts";
import type { CiRepository } from "./approvals/approvals.ts";
import { appAccounts } from "./github/app.ts";
import { type CiRequest, type CiReview, covers, gitRoute, proxyGit } from "./github/git-proxy.ts";
import { artifactsGitRoute, gitScope, type LentRemote, proxyArtifactsGit } from "./artifacts/git-proxy.ts";
import { GIT_RUN_HEADER } from "./runner/protocol.ts";
import { machineRefusal, readCapped } from "./runner/pairing.ts";
import { type GitHubNotice, handleWebhook } from "./github/webhook.ts";
import { secretMatches } from "./telegram.ts";
import { EVENT_MAX_BODY, HOOK_ID_HEADERS, HOOK_MAX_BODY, HOOK_TYPE_HEADERS } from "./agents/events.ts";
import { shellResponse } from "./app-shell.ts";
import { workspaceRoute } from "./workspace-routes.ts";

export interface Env {
	AGENT: DurableObjectNamespace;
	/** The cloud machine's container; absent in tests. */
	BOX?: DurableObjectNamespace<Box>;
	/** The cloud workspace: files and a shell that need no machine (src/workspace/). */
	WORKSPACE?: DurableObjectNamespace<WorkspaceDO>;
	/** "off" stops keeping the cloud machine's ~/cloud between starts (src/cloud/workspace.ts). */
	CLOUD_WORKSPACE?: string;
	/** "off": the cloud machine's disk is not kept as a Cloudflare snapshot (src/cloud/snapshot.ts), only ~/cloud's tarball. */
	CLOUD_SNAPSHOTS?: string;
	/** This Worker's public URL, where the cloud machine's runner connects. */
	PUBLIC_URL?: string;
	/** Git repos (Cloudflare Artifacts); holds the notes repo every machine syncs through. Absent in tests. */
	ARTIFACTS?: Artifacts;
	/** Where the apps host (apps/, its own Worker) serves the agent's apps; unset, the agent has no app tool. */
	APPS_URL?: string;
	/** Where the demos host serves demos (src/apps/demo.ts), apart from the apps; unset, the agent can't host one. */
	DEMOS_URL?: string;
	/** Earlier addresses of this Worker and of the apps host (comma-separated); the app rewrites links to them. */
	FORMER_PUBLIC_URLS?: string;
	FORMER_APPS_URLS?: string;
	/** Cloudflare Email Sending, for the agent's send_email tool (src/email/); absent in tests. */
	EMAIL?: SendEmail;
	/** The address the agent's email comes from: one the EMAIL binding allows. Unset, the agent has no send_email tool. */
	EMAIL_FROM?: string;
	/** The user's own address for email, when Access (which otherwise tells it) is not set up. */
	EMAIL_OWNER?: string;
	/** Files the agent shares with the user (src/files/). */
	FILES?: R2Bucket;
	/** Dynamic Workers, where codemode scripts run (src/codemode/); without it the agent has no codemode tool. */
	LOADER?: WorkerLoader;
	/** Workers AI: Web Search API (through AI Gateway) and HTML-to-Markdown. Absent in tests. */
	AI?: Ai;
	/** Browser Run: renders pages for web_fetch (Kitesurf, else Chromium). Absent in tests. */
	BROWSER?: BrowserRun;
	/** The AI Gateway web search is billed through (default "default"). */
	AI_GATEWAY?: string;
	/** When set, web_search uses Brave Search instead of Cloudflare's Web Search API. */
	BRAVE_API_KEY?: string;
	STORAGE_PROBE: DurableObjectNamespace<StorageProbeDO>;
	ASSETS: Fetcher;
	DEEPSEEK_API_KEY?: string;
	/**
	 * Optional image-model keys for generate_image (src/images/), tried before Workers AI's models. When unset, OPENAI_API_KEY
	 * and GEMINI_API_KEY still register `gpt-image` and `nano-banana` as explicit-only (`model` must be named), so chat keys
	 * don't silently bill paid image calls ahead of Workers AI.
	 */
	IMAGES_OPENAI_API_KEY?: string;
	IMAGES_GEMINI_API_KEY?: string;
	IMAGES_OPENROUTER_API_KEY?: string;
	/** Optional model id promoted to the front of generate_image's default order without setting an IMAGES_* secret. */
	IMAGES_DEFAULT_MODEL?: string;
	/** Optional comma-separated model ids hidden from generate_image (e.g. "nano-banana,gpt-image" on a free-tier key). */
	IMAGES_DISABLED?: string;
	/** The user's Anthropic API key: Claude models, and the fallback while the Mac sleeps (else DeepSeek Flash). */
	ANTHROPIC_API_KEY?: string;
	/** The user's OpenAI API key: GPT models on `openai-api` (src/openai-models.ts), apart from the Mac's ChatGPT login. */
	OPENAI_API_KEY?: string;
	/** The user's Gemini API key: Gemini models on `google`, billed to their Google AI credit. */
	GEMINI_API_KEY?: string;
	/** The user's Mistral API key: Mistral models on `mistral`, billed to their Mistral API credit. */
	MISTRAL_API_KEY?: string;
	/** The user's OpenCode Go key: models (DeepSeek, GLM, Gemini 4 Argon) on `opencode-go`, out of the subscription's allowance. */
	OPENCODE_API_KEY?: string;
	/** Cloudflare Access: once both are set, clients must present an Access JWT and the bearer token stops working. */
	ACCESS_TEAM_DOMAIN?: string;
	ACCESS_AUD?: string;
	/** Bearer token for clients until Access is configured. */
	PI_TERM_TOKEN?: string;
	/** The evals' own web (evals/README.md): web_search and web_fetch ask this loopback address, and a scenario's repo is read there. Never set in production. */
	EVAL_WEB_URL?: string;
	/**
	 * Agent names besides "root" a runner may connect to (comma-separated: a runner's PI_TERM_AGENT). Paths that reach the
	 * AgentDO before any credential check (`agentStub` below) refuse every other name.
	 */
	RUNNER_AGENTS?: string;
	/** The GitHub App the agent works on GitHub as (docs/github-app.md): its Client ID and PKCS#8 private key. */
	GITHUB_APP_CLIENT_ID?: string;
	GITHUB_APP_PRIVATE_KEY?: string;
	/** The accounts whose installations of the App are used: the user's own, then their organizations (docs/github-app.md). */
	GITHUB_APP_ACCOUNTS?: string;
	/** The secret GitHub signs the App's webhook deliveries with; unset, the webhook route refuses them. */
	GITHUB_WEBHOOK_SECRET?: string;
	/** Legacy pre-approved CI repos (owner/name, comma-separated); new repos use persistent user approval in the app. */
	GITHUB_CI_REPOS?: string;
	/** The user's Telegram bot (BotFather token), their own chat's id, and the secret Telegram sends with each update. */
	TELEGRAM_BOT_TOKEN?: string;
	TELEGRAM_CHAT_ID?: string;
	TELEGRAM_WEBHOOK_SECRET?: string;
	/** Connectors: a JSON list of remote MCP servers, `[{"name":"mail","url":"https://…","token":"MCP_TOKEN_MAIL"}]` (token: a secret's name). */
	MCP_SERVERS?: string;
	/** Any long random string: the key connectors' credentials added in Settings are encrypted with (src/mcp/store.ts, sealed by src/plugins/vault.ts). */
	CONNECTORS_KEY?: string;
	/** The repo (owner/name) the agent may deploy pi-term from with its deploy tool (.github/workflows/deploy.yml); unset, no tool. */
	SELF_DEPLOY_REPO?: string;
	/**
	 * The repo (owner/name) pi-term is built from: its main's Workers Builds are the deploys deploy_status and Settings show
	 * (src/deploy/status.ts). Read-only; unset, SELF_DEPLOY_REPO, else no deploy status.
	 */
	DEPLOY_REPO?: string;
	/** The version this Worker runs (wrangler.jsonc `version_metadata`): which build is live. */
	CF_VERSION_METADATA?: { readonly id: string; readonly tag?: string; readonly timestamp?: string };
	/** "off" lets outward actions (pushes, PRs, deploys…) run without the user's approval; default: ask. */
	APPROVALS?: string;
	/** The user's time zone (IANA name): scheduled jobs' times and the day their spend cap resets. Default UTC. */
	TIMEZONE?: string;
	/** What all scheduled jobs together may spend a day, in US dollars. Default 0.25. */
	JOBS_DAILY_CAP_USD?: string;
	/**
	 * The model that writes memory's summary lines, `provider/modelId` (deepseek once DEEPSEEK_API_KEY is set, anthropic
	 * once ANTHROPIC_API_KEY is, openai-api once OPENAI_API_KEY is, google once GEMINI_API_KEY is, mistral once
	 * MISTRAL_API_KEY is, or opencode-go once OPENCODE_API_KEY is). Default deepseek/deepseek-flash, or
	 * opencode-go/deepseek-v4.1-flash without DEEPSEEK_API_KEY when OPENCODE_API_KEY is set. One the Worker can't serve is
	 * ignored, with a logged line.
	 */
	COMPACTOR_MODEL?: string;
	/**
	 * Its reasoning level: off, minimal, low, medium, high, xhigh or max. Default off (a line still too long after
	 * three tries gets one more at high). Models round levels they lack:
	 * on DeepSeek Flash, minimal to medium become high; on Claude Haiku 5.5, off is its default (medium) and xhigh and
	 * max become high.
	 */
	COMPACTOR_REASONING?: string;
}

/**
 * Git traffic may request a repository approval, never decide it; every RPC verifies the runner's credential. `run` is
 * the run's git key the forwarder passed on (src/runner/git-run.ts): whose approvals apply, if any.
 */
type GitHubLender = {
	githubToken(runnerId: string, runnerToken: string, run?: string, account?: string): Promise<{ token: string; ciGrants: CiRepository[]; branchRules: Record<string, string[]>; branchDefaults?: string[]; gitPolicy?: { autoGithubPush: boolean; protectDefaultBranch: boolean; allowTags: boolean; allowDeletes: boolean } } | { error: string; status: number }>;
	githubCiApproval(runnerId: string, runnerToken: string, repo: string, review: CiReview, run?: string): Promise<CiRequest>;
	githubPushed(runnerId: string, runnerToken: string, repo: string, branches: string[]): Promise<void>;
};
/** A runner's git request to an Artifacts repo: the AgentDO verifies the runner, then lends a token for that request. */
type ArtifactsLender = { artifactsRemote(runnerId: string, runnerToken: string, repo: string, scope: "read" | "write", run?: string): Promise<LentRemote> };
type EventsListener = { hookIn(source: string, urlKey: string, raw: string, headers: Record<string, string>): Promise<{ status: number; body: unknown }>; eventIn(source: string, timestamp: string | null, signature: string | null, raw: string): Promise<{ status: number; body: unknown }> };
type TelegramListener = { telegramUpdate(update: unknown): Promise<void>; telegramSecretSetHere(given: string): Promise<boolean | undefined> };
/** What Telegram takes as a webhook's secret_token. */
const TELEGRAM_SECRET = /^[A-Za-z0-9_-]{1,256}$/;
/** What the Worker asks of the AgentDO for a signed webhook delivery: whether its branch is the agent's, then its news recorded (Today; a session's chat). */
type GitHubListener = { githubNotice(notice: GitHubNotice, deliveryId: string): Promise<void>; agentBranch(repo: string, branch: string): Promise<boolean> };

/** Empty SQLite-backed object that tests use to open storage inside a real DO. */
export class StorageProbeDO extends DurableObject<Env> {}

export { AgentDO } from "./agent-do.ts";
export { Box } from "./cloud/box.ts";
export { WorkspaceDO } from "./workspace/do.ts";

/** Methods that only read: a page of another origin may send these (it can't read the answer, there being no CORS). */
const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/** An app's PDF (src/apps/pdf.ts). */
const COSTLY_READ = /^\/apps\/[^/]+\/pdf$/;

/** Paths answered by the AgentDO; everything else is the web app's static files. */
const AGENT_PATHS = new Set(["/sandbox", "/events", "/jobs", "/client", "/runner", "/runners", "/runner-tokens", "/submit", "/wait", "/context", "/inspect", "/configure", "/memory", "/memory/rebuild", "/memory/forget", "/memory/correct", "/memory/compact", "/memory/forgotten", "/file", "/browse", "/git", "/git-policy", "/github", "/github-ci", "/deploys", "/published", "/activity", "/branch-rules", "/push", "/devices", "/cli-logins", "/reminders", "/capture", "/capture/voice", "/approvals", "/approval-grants", "/helpers", "/connectors", "/plugins", "/usage", "/conversations", "/agents", "/skills", "/main", "/models", "/advisor-model", "/cloud-usage", "/backup", "/provider-keys", "/time-zone", "/restore", "/instructions"]);

/**
 * The agent name a request asks for with `?agent=` (default "root"). Before any credential check (`checked` false: the
 * paths Access bypasses, whose runner and one-time tokens the AgentDO itself checks), only "root" and the names
 * RUNNER_AGENTS lists may be named, else undefined: reaching an object creates it (its tables, its alarm), so a made-up
 * name per request would make an object per request for anyone who asks. A signed-in client may name any non-empty one.
 */
export function agentName(env: Env, url: URL, checked: boolean): string | undefined {
	const name = url.searchParams.get("agent") ?? "root";
	const listed = (env.RUNNER_AGENTS ?? "").split(",").map((each) => each.trim()).filter(Boolean);
	if (name === "" || (!checked && name !== "root" && !listed.includes(name))) return undefined;
	return name;
}

function agentStub(env: Env, url: URL, checked: boolean): DurableObjectStub | undefined {
	const name = agentName(env, url, checked);
	return name === undefined ? undefined : env.AGENT.get(env.AGENT.idFromName(name));
}

export function workspaceStub(env: Env, url: URL, checked: boolean): DurableObjectStub<WorkspaceDO> | undefined {
	const name = agentName(env, url, checked);
	if (name === undefined || env.WORKSPACE === undefined) return undefined;
	return env.WORKSPACE.get(env.WORKSPACE.idFromName(name));
}

const noAgent = () => new Response("PiTerm: no such agent\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		// Every request the AgentDO gets says who signed in only if the Worker checked it (forUser).
		const agent = (identity?: Identity) => agentStub(env, url, identity !== undefined)?.fetch(forUser(request, identity)) ?? noAgent();

		// Internal build assets (e.g. cloud-runner.tgz) are served only through authenticated Worker/DO routes.
		if (url.pathname.startsWith("/_internal/")) return new Response("not found", { status: 404 });

		// Runners authenticate with their own per-runner token, checked by the AgentDO (Access bypasses this path); a
		// file upload, a saved ~/cloud, and a folder project's file (src/projects/) carry a one-time token the AgentDO checks.
		if (url.pathname === "/runner" || url.pathname === "/runner/cloud-bundle" || url.pathname.startsWith("/runner/upload/") || url.pathname.startsWith("/runner/workspace/") || url.pathname.startsWith("/runner/project/")) return agent();
		// Notes videos (src/notes/media.ts): requests carry the runner's credential, downloads a one-time token.
		if (url.pathname === "/runner/media" || url.pathname.startsWith("/runner/media/")) return agent();
		// Hybrid skills sync (src/skills/routes.ts): requests carry the runner's credential (personal runners only).
		if (url.pathname === "/runner/skills" || url.pathname.startsWith("/runner/skills/")) return agent();
		// Web pairing (src/runner/pairing.ts): a new machine, which has no credential yet, claims a code and asks after it
		// with the claim's secret. Under the /runner bypass, so the owner adds no Access app for it. Public, and answered by
		// the one root object every chat and runner shares: what isn't the runner's small JSON POST (a crawler, a browser
		// page, a long body) is refused here without waking it, and what reaches it is the body read here, at most 4 KB.
		if (url.pathname === "/runner/pair" || url.pathname === "/runner/pair/poll") {
			const refused = machineRefusal(request);
			if (refused !== undefined) return Response.json({ error: refused.error }, { status: refused.status });
			const body = await readCapped(request);
			if (body === undefined) return Response.json({ error: "send a small JSON body" }, { status: 413 });
			const stub = agentStub(env, url, false);
			if (stub === undefined) return noAgent();
			return stub.fetch(forUser(new Request(request, { method: "POST", body }), undefined));
		}

		// pt with a CLI login (src/cli-auth.ts). Access bypasses /cli: the login's own token is the credential, checked by the
		// AgentDO, and these are the few routes it reaches. What isn't pt's is refused here without waking the object.
		if (url.pathname === "/cli" || url.pathname.startsWith("/cli/")) {
			const checked = cliRefusal(request, url);
			if ("error" in checked) return Response.json({ error: checked.error }, { status: checked.status });
			const body = request.method === "POST" ? await readCapped(request) : null;
			if (body === undefined) return Response.json({ error: "send a small JSON body" }, { status: 413 });
			const identity: Identity | undefined = checked.tokenId === undefined ? undefined : { kind: "cli", tokenId: checked.tokenId };
			const sent = forUser(body === null ? request : new Request(request, { method: "POST", body }), identity);
			return agentStub(env, url, false)?.fetch(sent) ?? noAgent();
		}

		// The agent's git traffic to GitHub, forwarded by its runner (Access bypasses /runner): the AgentDO checks the
		// runner's credential and lends the App's token, which stays here.
		if (url.pathname.startsWith("/runner/github/")) {
			const route = gitRoute(url.pathname.slice("/runner/github/".length));
			if (route === undefined) return new Response("PiTerm: not a GitHub repository path\n", { status: 404 });
			const runnerToken = request.headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1];
			const runnerId = url.searchParams.get("runner") ?? "";
			const run = request.headers.get(GIT_RUN_HEADER) ?? undefined;
			const stub = agentStub(env, url, false) as unknown as GitHubLender | undefined;
			if (stub === undefined) return noAgent();
			const lent = await stub.githubToken(runnerId, runnerToken ?? "", run, route.owner);
			if ("error" in lent) return new Response(`PiTerm: ${lent.error}\n`, { status: lent.status, headers: { "content-type": "text/plain; charset=utf-8" } });
			const checkedCi = new Set((env.GITHUB_CI_REPOS ?? "").split(",").map((repo) => repo.trim().toLowerCase()).filter(Boolean));
			// The grants and branch rules came with the token, so a push to an approved repo needs no second call to the AgentDO.
			const grants = new Map(lent.ciGrants.map((grant) => [grant.repo, grant]));
			return proxyGit(
				request,
				route,
				// A repo moved to another of the user's accounts is followed there with that account's own token.
				async (owner) => {
					if (owner.toLowerCase() === route.owner.toLowerCase()) return lent.token;
					const moved = await stub.githubToken(runnerId, runnerToken ?? "", run, owner);
					return "error" in moved ? moved : moved.token;
				},
				fetch,
				checkedCi,
				async (repo, review) => (covers(grants.get(repo), review) ? "granted" : stub.githubCiApproval(runnerId, runnerToken ?? "", repo, review, run)),
				{
					protect: (repo) => lent.branchRules[repo],
					defaults: lent.branchDefaults,
					policy: lent.gitPolicy,
					onPushed: (repo, branches) => stub.githubPushed(runnerId, runnerToken ?? "", repo, branches),
				},
			);
		}

		// The agent's git traffic to its Artifacts repos, forwarded by its runner (Access bypasses /runner): the AgentDO
		// checks the runner's credential and mints a token for this one request, which stays here.
		if (url.pathname.startsWith("/runner/artifacts/")) {
			const route = artifactsGitRoute(url.pathname.slice("/runner/artifacts/".length));
			if (route === undefined) return new Response("PiTerm: not an artifact repo path\n", { status: 404 });
			const runnerToken = request.headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1];
			const stub = agentStub(env, url, false) as unknown as ArtifactsLender | undefined;
			if (stub === undefined) return noAgent();
			const lent = await stub.artifactsRemote(url.searchParams.get("runner") ?? "", runnerToken ?? "", route.repo, gitScope(route, url.searchParams), request.headers.get(GIT_RUN_HEADER) ?? undefined);
			if ("error" in lent) return new Response(`PiTerm: ${lent.error}\n`, { status: lent.status, headers: { "content-type": "text/plain; charset=utf-8" } });
			return proxyArtifactsGit(request, route, lent, fetch);
		}

		// An event source's delivery (src/agents/events.ts). Under the /runner bypass, as pairing is, so the owner adds no
		// Access app for it: public, so only a small JSON POST reaches the root object, which checks the source's signature.
		if (url.pathname.startsWith("/runner/events/")) {
			const [source = "", urlKey, ...more] = url.pathname.slice("/runner/events/".length).split("/");
			if (request.method !== "POST") return new Response("POST only\n", { status: 405 });
			// A webhook's URL ends in its private part, which is its credential; without one the delivery is signed.
			if (!/^src_[0-9a-f]{12}$/.test(source) || (urlKey !== undefined && !/^[0-9a-f]{48}$/.test(urlKey)) || more.length > 0) return Response.json({ error: "unauthorized" }, { status: 401 });
			const most = urlKey === undefined ? EVENT_MAX_BODY : HOOK_MAX_BODY;
			const raw = await readCapped(request, most);
			if (raw === undefined) return Response.json({ error: "the body is too large" }, { status: 413 });
			const stub = env.AGENT.get(env.AGENT.idFromName("root")) as unknown as EventsListener;
			if (urlKey !== undefined) {
				const headers = Object.fromEntries(["content-type", ...HOOK_ID_HEADERS, ...HOOK_TYPE_HEADERS].flatMap((name) => (request.headers.has(name) ? [[name, request.headers.get(name)!.slice(0, 300)]] : [])));
				const answer = await stub.hookIn(source, urlKey, raw, headers);
				return Response.json(answer.body, { status: answer.status });
			}
			const answer = await stub.eventIn(source, request.headers.get("x-piterm-timestamp"), request.headers.get("x-piterm-signature"), raw);
			return Response.json(answer.body, { status: answer.status });
		}

		// GitHub's webhook deliveries (Access bypasses this path): the signature, checked here, is their credential.
		if (url.pathname === "/github/webhook") {
			const stub = env.AGENT.get(env.AGENT.idFromName("root")) as unknown as GitHubListener;
			return handleWebhook(request, env.GITHUB_WEBHOOK_SECRET, (notice, deliveryId) => stub.githubNotice(notice, deliveryId), (repo, branch) => stub.agentBranch(repo, branch), appAccounts(env.GITHUB_APP_ACCOUNTS));
		}

		// Telegram's updates from the user's bot (Access bypasses this path): the secret header, checked here, is their credential.
		if (url.pathname === "/telegram/webhook") {
			if (request.method !== "POST") return new Response("POST only\n", { status: 405 });
			const stub = env.AGENT.get(env.AGENT.idFromName("root")) as unknown as TelegramListener;
			const given = request.headers.get("x-telegram-bot-api-secret-token");
			// A secret set in Settings is kept by the agent and wins over the Worker's own (src/provider-keys.ts): the agent
			// says whether this is it, asked only with a header that could be one. Not answered (it was restarting), Telegram
			// sends the update again; the Worker's own secret, which the one in Settings may have replaced, is not tried instead.
			let here: boolean | undefined;
			try {
				here = given !== null && TELEGRAM_SECRET.test(given) ? await stub.telegramSecretSetHere(given) : undefined;
			} catch (error) {
				console.error(`telegram webhook secret: ${String(error)}`);
				return new Response("PiTerm: try again\n", { status: 500 });
			}
			if (here === undefined && !env.TELEGRAM_WEBHOOK_SECRET) return new Response("PiTerm: Telegram is not set up\n", { status: 503 });
			if (here === false || (here === undefined && !secretMatches(given, env.TELEGRAM_WEBHOOK_SECRET ?? ""))) return new Response("unauthorized\n", { status: 401 });
			const update = await request.json().catch(() => undefined);
			// 200 once handled, and for an update that isn't JSON (sending it again would not help). A failure is logged and
			// answered 500, so Telegram sends the update again: most often the object was restarting (every deploy), and a
			// resend is the same message (its update id is the submission's request id). Nothing in handling one fails for
			// good (replies that don't go through are logged, not thrown), and Telegram stops resending after a while anyway.
			if (update !== undefined) {
				try {
					await stub.telegramUpdate(update);
				} catch (error) {
					console.error(`telegram update: ${String(error)}`);
					return new Response("PiTerm: try again\n", { status: 500 });
				}
			}
			return new Response("ok\n");
		}

		// A file the user made public: anyone with the link (Access bypasses /s).
		if (url.pathname.startsWith("/s/")) {
			const route = fileRoute(url.pathname, "/s/");
			if (route === undefined || env.FILES === undefined) return new Response("not found", { status: 404 });
			return serveSharedFile(request, env.FILES, route.id, route.name, "public");
		}

		// A file the user attached, fetched once by the machine the agent saves it on (Access bypasses /runner): the
		// one-time token is its credential.
		if (url.pathname.startsWith("/runner/attachment/")) {
			if (env.FILES === undefined) return new Response("not found", { status: 404 });
			return serveAttachmentDownload(env.FILES, url.pathname.slice("/runner/attachment/".length));
		}

		// The browser back from a connector's sign-in page: a plain navigation, so no bearer token before Access is set up.
		// The one-time state the AgentDO issued is its credential; under Access, the user's login still guards the path.
		if (url.pathname === "/connector-callback") return env.AGENT.get(env.AGENT.idFromName("root")).fetch(forUser(request));
		// The same for an integration's sign-in (src/plugins/routes.ts): exactly this path, a GET, before every other
		// /plugins/ one; any other method there still needs the token.
		if (PLUGIN_CALLBACK.test(url.pathname) && request.method === "GET") return env.AGENT.get(env.AGENT.idFromName("root")).fetch(forUser(request));

		// Before Access is configured, browsers cannot send the bearer token with a page load, so the app's static
		// files (code, no data) are public then; every data path still needs the token. Under Access, everything does.
		const isData =
			AGENT_PATHS.has(url.pathname) || url.pathname === "/whoami" || url.pathname.startsWith("/workspace/") || url.pathname.startsWith("/files/") || url.pathname.startsWith("/share/") || url.pathname === "/apps" || url.pathname.startsWith("/apps/") || url.pathname === "/gallery" || url.pathname.startsWith("/jobs/") || url.pathname.startsWith("/push/") || url.pathname.startsWith("/devices/") || url.pathname.startsWith("/cli-logins/") || url.pathname.startsWith("/reminders/") || url.pathname.startsWith("/approvals/") || url.pathname.startsWith("/connectors/") || url.pathname.startsWith("/events/") || url.pathname.startsWith("/plugins/") || url.pathname.startsWith("/conversations/") || url.pathname.startsWith("/agents/") || url.pathname.startsWith("/skills/") || url.pathname === "/projects" || url.pathname.startsWith("/projects/") || url.pathname.startsWith("/pairing/") || url.pathname.startsWith("/machines/") || url.pathname.startsWith("/sandbox/");
		if (!isData && !accessConfigured(env)) return shellResponse(await env.ASSETS.fetch(request), url);

		const identity = await authorizeClient(request, env);
		if (identity === undefined) return new Response("unauthorized", { status: 401 });
		if (url.pathname === "/client" && otherOrigin(request)) return new Response("a page of another origin can't connect", { status: 403 });
		// Nor change anything. No CORS check stops a "simple" POST (a form's, or a fetch with a text/plain body), and under
		// Access the browser sends the user's cookie with one from any page of the same site, such as an app the agent
		// published on the apps host. The app's own pages say this origin; `pt` and other programs say none.
		if (!SAFE_METHODS.has(request.method) && otherOrigin(request)) return new Response("a page of another origin can't change anything here", { status: 403 });
		// Two reads are work: a backup (for the object the agent runs in) and an app's PDF (a browser is started to draw
		// it). No other site's page may start one, even unread; a link or an image there says no origin, only its site.
		if ((url.pathname === "/backup" || COSTLY_READ.test(url.pathname)) && (otherOrigin(request) || ["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") ?? ""))) return new Response("a page of another site can't ask for this", { status: 403 });
		// Where each key is set is nobody else's to read either.
		if (url.pathname === "/provider-keys" && otherOrigin(request)) return new Response("a page of another origin can't read or set keys", { status: 403 });
		// Nor may one put a backup in its place.
		if (url.pathname === "/restore" && (otherOrigin(request) || ["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") ?? ""))) return new Response("a page of another site can't restore a backup", { status: 403 });
		if (url.pathname === "/files/upload" && request.method === "POST") {
			if (env.FILES === undefined) return Response.json({ error: "file storage is not configured" }, { status: 404 });
			return receiveAttachment(request, env.FILES);
		}
		if (url.pathname.startsWith("/workspace/")) {
			if (env.WORKSPACE === undefined) return Response.json({ error: "cloud workspace is not configured" }, { status: 404 });
			const stub = workspaceStub(env, url, true);
			if (stub === undefined) return noAgent();
			return workspaceRoute(request, url, stub);
		}
		if (url.pathname === "/whoami") return Response.json({ identity, access: accessConfigured(env), appsUrl: env.APPS_URL ?? null, formerUrls: formerUrls(env) });
		if (AGENT_PATHS.has(url.pathname) || url.pathname.startsWith("/jobs/") || url.pathname.startsWith("/push/") || url.pathname.startsWith("/devices/") || url.pathname.startsWith("/cli-logins/") || url.pathname.startsWith("/reminders/") || url.pathname.startsWith("/approvals/") || url.pathname.startsWith("/connectors/") || url.pathname.startsWith("/events/") || url.pathname.startsWith("/plugins/") || url.pathname.startsWith("/conversations/") || url.pathname.startsWith("/agents/") || url.pathname.startsWith("/skills/") || url.pathname === "/projects" || url.pathname.startsWith("/projects/") || url.pathname.startsWith("/pairing/") || url.pathname.startsWith("/machines/") || url.pathname.startsWith("/sandbox/")) return agent(identity);
		if (url.pathname.startsWith("/files/") && request.method === "DELETE") {
			const id = sharedFileId(url.pathname);
			if (id === undefined || env.FILES === undefined) return Response.json({ error: "not found" }, { status: 404 });
			return (await deleteSharedFile(env.FILES, id)) ? Response.json({ deleted: true }) : Response.json({ error: "not found" }, { status: 404 });
		}
		if (url.pathname.startsWith("/files/")) {
			const route = fileRoute(url.pathname, "/files/");
			if (route === undefined || env.FILES === undefined) return new Response("not found", { status: 404 });
			return serveSharedFile(request, env.FILES, route.id, route.name, "private");
		}
		if (url.pathname.startsWith("/share/")) {
			if (env.FILES === undefined) return Response.json({ error: "file sharing is not configured" }, { status: 404 });
			return shareRoute(request, env.FILES, env.PUBLIC_URL ?? url.origin, url.pathname.slice("/share/".length));
		}
		if (url.pathname === "/gallery") {
			if (env.FILES === undefined) return Response.json({ items: [] });
			return galleryRoute(request, env.FILES, env.APPS_URL, env.PUBLIC_URL ?? url.origin, env.DEMOS_URL);
		}
		if (url.pathname === "/apps" || url.pathname.startsWith("/apps/")) {
			if (env.FILES === undefined || !env.APPS_URL) return Response.json({ error: "apps are not set up" }, { status: 404 });
			return appsRoute(request, env.FILES, env.APPS_URL, url.pathname.slice("/apps/".length), env.DEMOS_URL, env.BROWSER);
		}
		// The app's own files: the page with its Content-Security-Policy (src/app-shell.ts).
		return shellResponse(await env.ASSETS.fetch(request), url);
	},
} satisfies ExportedHandler<Env>;

/** Each origin this Worker or the apps host had before → where it is now ("" for this Worker: the origin the app is open at). */
function formerUrls(env: Env): Record<string, string> {
	const origins = (list?: string) => (list ?? "").split(",").flatMap((url) => URL.parse(url.trim())?.origin ?? []);
	const appsOrigin = env.APPS_URL ? URL.parse(env.APPS_URL)?.origin : undefined;
	return Object.fromEntries([
		...origins(env.FORMER_PUBLIC_URLS).map((origin) => [origin, ""]),
		...(appsOrigin ? origins(env.FORMER_APPS_URLS).map((origin) => [origin, appsOrigin]) : []),
	]);
}
