import { WORKSPACE_FOLDER } from "../runner/protocol.ts";
import { NOTES_REPO, REPO_NAME } from "./names.ts";

/**
 * Git over HTTPS to the agent's Artifacts repos for its machines, with a credential added here so no machine, and no
 * model, ever holds one. It is the GitHub forwarder's twin (src/github/git-proxy.ts): the runner sends the agent's git
 * traffic for `https://artifacts.pi-term/<repo>.git` to `/runner/artifacts/<repo>.git/<smart-HTTP path>`, the AgentDO
 * checks the runner and mints a token for that one request, and this passes it on to the repo's real remote.
 *
 * Unlike GitHub, any branch may be pushed: these are the agent's own repos. The `notes` repo is not reachable this
 * way; the runner's notes sync owns it.
 */

/** How long the token minted for one git request lasts: a clone or push is a few requests, each with its own. */
export const ARTIFACTS_GIT_TOKEN_TTL_S = 5 * 60;

/** Request headers git sends that the remote needs; everything else (the runner's credential above all) stays here. */
const FORWARDED = ["accept", "content-type", "content-encoding", "git-protocol", "user-agent"];
/** Response headers git needs back. */
const RETURNED = ["content-type", "cache-control", "expires", "pragma"];

export type ArtifactsGitRoute = { readonly repo: string; readonly path: "info/refs" | "git-upload-pack" | "git-receive-pack" };

/** `<repo>[.git]/<info/refs | git-upload-pack | git-receive-pack>`, or undefined. */
export function artifactsGitRoute(rest: string): ArtifactsGitRoute | undefined {
	const match = rest.match(/^([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/);
	if (match === null) return undefined;
	const [, repo, path] = match;
	if (!REPO_NAME.test(repo) || repo === "." || repo === "..") return undefined;
	return { repo, path: path as ArtifactsGitRoute["path"] };
}

/** A push needs write, from its first request (the ref advertisement for receive-pack) on; everything else reads. */
export function gitScope(route: ArtifactsGitRoute, search: URLSearchParams): "read" | "write" {
	return route.path === "git-receive-pack" || (route.path === "info/refs" && search.get("service") === "git-receive-pack") ? "write" : "read";
}

export type LentRemote = { remote: string; token: string } | { error: string; status: number };

/** The part of the Artifacts binding lending uses (kept structural: the runner's tests import this file too). */
type TokenMinter = {
	get(name: string): Promise<{
		info(): Promise<{ remote: string }>;
		createToken(scope: "read" | "write", ttlSeconds: number): Promise<{ plaintext: string }>;
		[Symbol.dispose]?(): void;
	}>;
};

/** The repo's remote and a token for one request, minted by the binding. The AgentDO checks the runner before this. */
export async function lendArtifactsRemote(artifacts: TokenMinter, repo: string, scope: "read" | "write"): Promise<LentRemote> {
	if (repo === NOTES_REPO) return { error: `${NOTES_REPO} syncs on its own (~/${WORKSPACE_FOLDER}); the agent's git does not reach it`, status: 403 };
	try {
		const handle = await artifacts.get(repo);
		try {
			const { remote } = await handle.info();
			const token = await handle.createToken(scope, ARTIFACTS_GIT_TOKEN_TTL_S);
			return { remote, token: token.plaintext };
		} finally {
			handle[Symbol.dispose]?.();
		}
	} catch (error) {
		if ((error as { code?: string } | undefined)?.code === "NOT_FOUND") return { error: `there is no artifact repo ${repo}`, status: 404 };
		return { error: error instanceof Error ? error.message : String(error), status: 502 };
	}
}

/** Forward one smart-HTTP request to the repo's remote with the lent token. */
export async function proxyArtifactsGit(request: Request, route: ArtifactsGitRoute, lent: { remote: string; token: string }, fetcher: typeof fetch): Promise<Response> {
	const target = new URL(`${lent.remote.replace(/\/+$/, "")}/${route.path}`);
	for (const [key, value] of new URL(request.url).searchParams) if (key !== "agent" && key !== "runner") target.searchParams.append(key, value);
	const headers = new Headers({ authorization: `Bearer ${lent.token}` });
	for (const name of FORWARDED) {
		const value = request.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	let upstream: Response;
	try {
		upstream = await fetcher(target, { method: request.method, headers, body: request.method === "POST" ? request.body : undefined, redirect: "manual" });
	} catch (error) {
		return plain(`pi-term: could not reach the artifact repo ${route.repo}: ${error instanceof Error ? error.message : String(error)}`, 502);
	}
	const out = new Headers();
	for (const name of RETURNED) {
		const value = upstream.headers.get(name);
		if (value !== null) out.set(name, value);
	}
	// Never 401: git would ask for a password (and try the keychain) instead of showing the reason. Never a redirect
	// either: the token was for this remote, not wherever it points.
	if (upstream.status >= 300 && upstream.status < 400) return plain(`pi-term: the artifact repo ${route.repo} answered with a redirect`, 502);
	return new Response(upstream.body, { status: upstream.status === 401 ? 403 : upstream.status, headers: out });
}

function plain(text: string, status: number): Response {
	return new Response(`${text}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}
