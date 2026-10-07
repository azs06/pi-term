import { DurableObject } from "cloudflare:workers";
import { accessConfigured, authorizeClient } from "./auth.ts";
import type { Box } from "./cloud/box.ts";
import { fileRoute, serveFile as serveSharedFile, shareRoute } from "./files/serve.ts";

export interface Env {
	AGENT: DurableObjectNamespace;
	/** The cloud machine's container; absent in tests. */
	BOX?: DurableObjectNamespace<Box>;
	/** This Worker's public URL, where the cloud machine's runner connects. */
	PUBLIC_URL?: string;
	/** Git repos (Cloudflare Artifacts); holds the notes repo every machine syncs through. Absent in tests. */
	ARTIFACTS?: Artifacts;
	/** Files the agent shares with the user (src/files/). */
	FILES?: R2Bucket;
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
	/** Cloudflare Access: once both are set, clients must present an Access JWT and the bearer token stops working. */
	ACCESS_TEAM_DOMAIN?: string;
	ACCESS_AUD?: string;
	/** Bearer token for clients until Access is configured. */
	PI_TERM_TOKEN?: string;
}

/** Empty SQLite-backed object that tests use to open storage inside a real DO. */
export class StorageProbeDO extends DurableObject<Env> {}

export { AgentDO } from "./agent-do.ts";
export { Box } from "./cloud/box.ts";

/** Paths answered by the AgentDO; everything else is the web app's static files. */
const AGENT_PATHS = new Set(["/client", "/runner", "/runners", "/runner-tokens", "/submit", "/wait", "/context", "/inspect", "/configure", "/memory", "/memory/rebuild", "/file", "/git"]);

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const agent = () => env.AGENT.get(env.AGENT.idFromName(url.searchParams.get("agent") ?? "root")).fetch(request);

		// Runners authenticate with their own per-runner token, checked by the AgentDO (Access bypasses this path); a
		// file upload carries a one-time token the AgentDO checks.
		if (url.pathname === "/runner" || url.pathname.startsWith("/runner/upload/")) return agent();

		// A file the user made public: anyone with the link (Access bypasses /s).
		if (url.pathname.startsWith("/s/")) {
			const route = fileRoute(url.pathname, "/s/");
			if (route === undefined || env.FILES === undefined) return new Response("not found", { status: 404 });
			return serveSharedFile(request, env.FILES, route.id, route.name, "public");
		}

		// Before Access is configured, browsers cannot send the bearer token with a page load, so the app's static
		// files (code, no data) are public then; every data path still needs the token. Under Access, everything does.
		const isData = AGENT_PATHS.has(url.pathname) || url.pathname === "/whoami" || url.pathname.startsWith("/files/") || url.pathname.startsWith("/share/");
		if (!isData && !accessConfigured(env)) return env.ASSETS.fetch(request);

		const identity = await authorizeClient(request, env);
		if (identity === undefined) return new Response("unauthorized", { status: 401 });
		if (url.pathname === "/whoami") return Response.json({ identity, access: accessConfigured(env) });
		if (AGENT_PATHS.has(url.pathname)) return agent();
		if (url.pathname.startsWith("/files/")) {
			const route = fileRoute(url.pathname, "/files/");
			if (route === undefined || env.FILES === undefined) return new Response("not found", { status: 404 });
			return serveSharedFile(request, env.FILES, route.id, route.name, "private");
		}
		if (url.pathname.startsWith("/share/")) {
			if (env.FILES === undefined) return Response.json({ error: "file sharing is not configured" }, { status: 404 });
			return shareRoute(request, env.FILES, env.PUBLIC_URL ?? url.origin, url.pathname.slice("/share/".length));
		}
		return env.ASSETS.fetch(request);
	},
} satisfies ExportedHandler<Env>;
