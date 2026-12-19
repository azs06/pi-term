import { type AppsEnv, errorPage, handleApps, handlePreviewApps, handlePublicApps, isPreviewAppPath, isPublicAppPath } from "../src/apps/host.ts";
import { accessConfigured, authorizeClient } from "../src/auth.ts";

/**
 * pi-term-apps: hosts the small apps the agent builds (src/apps/), on an origin of its own so an app's scripts can't
 * reach pi-term's app. Only behind Cloudflare Access (without it configured, it serves nothing), except `/p/<name>/`
 * (an app the user made public) and `/preview/<name>/<token>/` (the agent's 30-minute look at what it built).
 */
type Env = AppsEnv & { readonly ACCESS_TEAM_DOMAIN?: string; readonly ACCESS_AUD?: string };

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const { pathname } = new URL(request.url);
		// Apps the user made public (Access bypasses /p): anyone with the link, only the version they approved.
		if (isPublicAppPath(pathname)) return handlePublicApps(request, env);
		// The agent's previews (Access bypasses /preview): the browser tool can't sign in, so the unguessable link expiring is the lock.
		if (isPreviewAppPath(pathname)) return handlePreviewApps(request, env);
		if (!accessConfigured(env)) return errorPage("Apps aren't set up yet", 503, "Set up Cloudflare Access for this host first (README, Apps).");
		if ((await authorizeClient(request, env)) === undefined) return errorPage("Sign in to see your apps", 401, "This host only serves apps to you, through Cloudflare Access.");
		return handleApps(request, env);
	},
} satisfies ExportedHandler<Env>;
