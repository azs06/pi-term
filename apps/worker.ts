import { type AppsEnv, handleApps, handlePublicApps, isPublicAppPath } from "../src/apps/host.ts";
import { accessConfigured, authorizeClient } from "../src/auth.ts";

/**
 * pi-term-apps: hosts the small apps the agent builds (src/apps/), on an origin of its own so an app's scripts can't
 * reach pi-term's app. Only behind Cloudflare Access (without it configured, it serves nothing), except `/p/<name>/`:
 * an app the user made public.
 */
type Env = AppsEnv & { readonly ACCESS_TEAM_DOMAIN?: string; readonly ACCESS_AUD?: string };

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		// Apps the user made public (Access bypasses /p): anyone with the link, only the version they approved.
		if (isPublicAppPath(new URL(request.url).pathname)) return handlePublicApps(request, env);
		if (!accessConfigured(env)) return new Response("pi-term apps: set up Cloudflare Access for this host first (README, Apps)\n", { status: 503 });
		if ((await authorizeClient(request, env)) === undefined) return new Response("unauthorized\n", { status: 401 });
		return handleApps(request, env);
	},
} satisfies ExportedHandler<Env>;
