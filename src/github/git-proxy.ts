/**
 * Git over HTTPS to github.com for the agent's machines, with the App's token added here so no machine ever holds it.
 *
 * A runner forwards the agent's git traffic to `/runner/github/<owner>/<repo>.git/<smart-HTTP path>`; this adds an
 * installation token and passes it on. Fetches pass through. A push may only create, update, or delete branches under
 * `pi/`: the agent never touches the default branch, the user's own branches, or tags. A refused push is answered
 * the way GitHub answers one, so git prints the reason next to each branch.
 */

/** The only branches the agent may push. */
export const AGENT_BRANCH_PREFIX = "refs/heads/pi/";

/** A fetch request (wants and haves, uncompressed) larger than this is refused; it is held so a redirect can resend it. */
export const MAX_FETCH_REQUEST_BYTES = 16 * 1024 * 1024;

/** Redirects followed for one request (GitHub redirects a renamed or transferred repo). */
const MAX_REDIRECTS = 3;

/** A push larger than this is refused: it is held in memory to be checked (twice over, briefly, as it is joined). */
export const MAX_PUSH_BYTES = 32 * 1024 * 1024;

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const SERVICES = new Set(["git-upload-pack", "git-receive-pack"]);
/** Request headers git sends that GitHub needs; everything else (the runner's credential above all) stays here. */
const FORWARDED = ["accept", "content-type", "git-protocol", "user-agent"];

export type GitRoute = { readonly owner: string; readonly repo: string; readonly path: string };

/** `<owner>/<repo>[.git]/<info/refs | git-upload-pack | git-receive-pack>`, or undefined. */
export function gitRoute(rest: string): GitRoute | undefined {
	const match = rest.match(/^([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/);
	if (match === null) return undefined;
	const [, owner, repo, path] = match;
	if (!NAME.test(owner) || !NAME.test(repo) || repo === "." || repo === "..") return undefined;
	return { owner, repo, path };
}

export type RefUpdate = { readonly oldId: string; readonly newId: string; readonly ref: string };

/** The ref updates at the start of a receive-pack request, and the capabilities the client asked for. */
export function readCommands(body: Uint8Array): { commands: RefUpdate[]; capabilities: string[] } | { error: string } {
	const text = new TextDecoder("latin1");
	const commands: RefUpdate[] = [];
	let capabilities: string[] = [];
	for (let at = 0; ; ) {
		if (at + 4 > body.length) return { error: "the push ended before its list of branches did" };
		const length = Number.parseInt(text.decode(body.subarray(at, at + 4)), 16);
		if (!Number.isFinite(length) || (length !== 0 && length < 4)) return { error: "the push is not in git's format" };
		if (length === 0) return commands.length > 0 ? { commands, capabilities } : { error: "the push names no branches" };
		if (at + length > body.length) return { error: "the push ended before its list of branches did" };
		let line = text.decode(body.subarray(at + 4, at + length)).replace(/\n$/, "");
		at += length;
		if (line.startsWith("shallow ")) continue;
		if (line.startsWith("push-cert")) return { error: "signed pushes are not supported" };
		const nul = line.indexOf("\0");
		if (nul >= 0) {
			if (commands.length === 0) capabilities = line.slice(nul + 1).split(" ").filter(Boolean);
			line = line.slice(0, nul);
		}
		const parts = line.split(" ");
		if (parts.length !== 3 || !/^[0-9a-f]{40,64}$/.test(parts[0]) || !/^[0-9a-f]{40,64}$/.test(parts[1])) return { error: "the push is not in git's format" };
		commands.push({ oldId: parts[0], newId: parts[1], ref: parts[2] });
	}
}

/** Why the agent may not push `ref`, or undefined when it may. */
export function refusal(ref: string): string | undefined {
	if (!ref.startsWith(AGENT_BRANCH_PREFIX) || ref.length === AGENT_BRANCH_PREFIX.length) return "pi-term pushes only branches named pi/<topic>";
	return undefined;
}

function pkt(text: string | Uint8Array): Uint8Array {
	const data = typeof text === "string" ? new TextEncoder().encode(text) : text;
	const out = new Uint8Array(data.length + 4);
	out.set(new TextEncoder().encode((data.length + 4).toString(16).padStart(4, "0")));
	out.set(data, 4);
	return out;
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

const FLUSH = new TextEncoder().encode("0000");

/** A receive-pack answer that rejects every update, the way GitHub reports a rejected branch. */
export function rejectedPush(commands: readonly RefUpdate[], capabilities: readonly string[], reason: (ref: string) => string | undefined = refusal): Response {
	const report = concat([
		pkt("unpack ok\n"),
		...commands.map((command) => pkt(`ng ${command.ref} ${reason(command.ref) ?? "refused with the other branches of this push"}\n`)),
		FLUSH,
	]);
	// With side-band, the report travels on band 1.
	const sideband = capabilities.includes("side-band-64k") || capabilities.includes("side-band");
	const body = sideband ? concat([pkt(concat([new Uint8Array([1]), report])), FLUSH]) : report;
	return new Response(body, { headers: { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" } });
}

/**
 * Why a push to this repo must wait for the user, or undefined. A workflow that runs on the agent's branch could run
 * code the agent wrote (a test, a build script) with the workflow's token and secrets, and push to the default branch
 * from there, past this proxy. So a repo with active workflows takes pushes only once the user has checked its CI and
 * listed it (GITHUB_CI_REPOS; docs/github-app.md). A repo without workflows stays safe: the App cannot add one.
 */
export async function ciRefusal(route: GitRoute, token: string, checked: ReadonlySet<string>, fetcher: typeof fetch = fetch): Promise<string | undefined> {
	if (checked.has(`${route.owner}/${route.repo}`.toLowerCase())) return undefined;
	const response = await fetcher(`https://api.github.com/repos/${route.owner}/${route.repo}/actions/workflows?per_page=100`, {
		headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "pi-term", "x-github-api-version": "2022-11-28" },
	});
	if (response.status === 404) return undefined; // no such repo for the App: GitHub refuses the push itself
	if (!response.ok) return `pi-term could not check ${route.owner}/${route.repo}'s GitHub Actions (HTTP ${response.status}); the App needs Actions read access`;
	const { workflows = [] } = (await response.json()) as { workflows?: { state: string }[] };
	if (!workflows.some((workflow) => workflow.state === "active")) return undefined;
	return `pi-term: ${route.owner}/${route.repo} runs GitHub Actions; the user must check its CI and list the repo in GITHUB_CI_REPOS (docs/github-app.md) first`;
}

/** Plain-text errors: git prints them as "remote: …" for the first request of a fetch or push. */
function textError(status: number, message: string): Response {
	return new Response(`${message}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

async function readAll(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
	if (body === null) return new Uint8Array();
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return concat(chunks);
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel().catch(() => {});
			return undefined;
		}
		chunks.push(value);
	}
}

/**
 * Proxy one smart-HTTP request to github.com with `token`. `route` comes from `gitRoute`, the query is git's own
 * (`service=` on info/refs).
 */
export async function proxyGit(
	request: Request,
	route: GitRoute,
	token: string,
	fetcher: typeof fetch = fetch,
	/** Repos (owner/name, lowercase) whose CI the user checked, so pushes may go to them even with workflows. */
	checkedCi: ReadonlySet<string> = new Set(),
): Promise<Response> {
	const url = new URL(request.url);
	const service = url.searchParams.get("service");
	if (route.path === "info/refs") {
		if (request.method !== "GET" || service === null || !SERVICES.has(service)) return textError(400, "pi-term: only git's smart HTTP protocol is supported");
	} else if (request.method !== "POST") {
		return textError(405, "pi-term: expected a POST");
	}

	const headers = new Headers();
	for (const name of FORWARDED) {
		const value = request.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	headers.set("authorization", `Basic ${btoa(`x-access-token:${token}`)}`);

	// Held in memory, not streamed: a redirect must be able to send it again.
	let body: Uint8Array<ArrayBuffer> | null = null;
	if (route.path === "git-receive-pack") {
		if (request.headers.get("content-encoding")) return textError(415, "pi-term: compressed pushes are not supported");
		const bytes = await readAll(request.body, MAX_PUSH_BYTES);
		if (bytes === undefined) return textError(413, `pi-term: pushes are limited to ${MAX_PUSH_BYTES / 1024 / 1024} MB`);
		const parsed = readCommands(bytes);
		if ("error" in parsed) return textError(400, `pi-term: ${parsed.error}`);
		if (parsed.commands.some((command) => refusal(command.ref) !== undefined)) {
			if (!parsed.capabilities.includes("report-status") && !parsed.capabilities.includes("report-status-v2")) {
				return textError(403, `pi-term: ${refusal(parsed.commands.find((command) => refusal(command.ref))!.ref)}`);
			}
			return rejectedPush(parsed.commands, parsed.capabilities);
		}
		const ci = await ciRefusal(route, token, checkedCi, fetcher);
		if (ci !== undefined) {
			if (!parsed.capabilities.includes("report-status") && !parsed.capabilities.includes("report-status-v2")) return textError(403, ci);
			return rejectedPush(parsed.commands, parsed.capabilities, () => ci);
		}
		body = bytes;
	} else if (route.path === "git-upload-pack") {
		// git compresses larger fetch requests; they are passed on plain, so nothing depends on how the runtime treats
		// an encoded request body.
		const encoding = request.headers.get("content-encoding");
		if (encoding !== null && encoding !== "gzip") return textError(415, `pi-term: unsupported request encoding ${encoding}`);
		const plain = encoding === "gzip" && request.body !== null ? request.body.pipeThrough(new DecompressionStream("gzip")) : request.body;
		body = (await readAll(plain, MAX_FETCH_REQUEST_BYTES)) ?? null;
		if (body === null) return textError(413, `pi-term: fetch requests are limited to ${MAX_FETCH_REQUEST_BYTES / 1024 / 1024} MB`);
	}

	let target = route;
	let response: Response;
	for (let hops = 0; ; hops++) {
		const upstream = new URL(`https://github.com/${target.owner}/${target.repo}.git/${target.path}`);
		if (service !== null) upstream.searchParams.set("service", service);
		response = await fetcher(upstream, { method: request.method, headers, body, redirect: "manual" });
		if (![301, 302, 303, 307, 308].includes(response.status)) break;
		// Followed here, with the same request: git cannot follow it through the runner, and only the same kind of git
		// request to another repo on github.com is acceptable (a push was already checked; the body is unchanged).
		const location = response.headers.get("location");
		const next = location === null ? undefined : new URL(location, upstream);
		const moved = next?.origin === "https://github.com" ? gitRoute(next.pathname.slice(1)) : undefined;
		if (moved === undefined || moved.path !== route.path || hops === MAX_REDIRECTS) {
			return textError(502, `pi-term: GitHub redirected ${route.owner}/${route.repo} somewhere pi-term does not follow${next ? ` (${next.origin}${next.pathname})` : ""}`);
		}
		target = moved;
	}
	// A 401 would make git ask for a password it cannot have (and the keychain is blocked): say what happened instead.
	if (response.status === 401 || response.status === 403 || response.status === 404) {
		return textError(
			response.status === 404 ? 404 : 403,
			`pi-term: GitHub refused access to ${target.owner}/${target.repo} (HTTP ${response.status}). Either it does not exist, or the pi-term GitHub App is not installed on it: the user can add it at https://github.com/settings/installations.`,
		);
	}
	const out = new Headers();
	// The body arrives decoded, so its encoding is not passed on.
	for (const name of ["content-type", "cache-control", "expires", "pragma"]) {
		const value = response.headers.get(name);
		if (value !== null) out.set(name, value);
	}
	return new Response(response.body, { status: response.status, headers: out });
}
