/**
 * Git over HTTPS to github.com for the agent's machines, with the App's token added here so no machine ever holds it.
 *
 * A runner forwards the agent's git traffic to `/runner/github/<owner>/<repo>.git/<smart-HTTP path>`; this adds an
 * installation token and passes it on. Fetches pass through. A push may create or update any branch that is not
 * protected: never the repo's default branch, never one the branch rules name (`DEFAULT_PROTECTED`, or the list the user
 * saved for the repo in the app), and never a tag, another kind of ref, or a delete. A refused push is answered the
 * way GitHub answers one, so git prints the reason next to each branch.
 */

/** Branches the agent may not push in a repo the user has not set rules for (besides its default branch, always). */
export const DEFAULT_PROTECTED: readonly string[] = ["main", "master", "dev", "develop", "release/*"];

/** Git push security policy configurable in Settings → Git (defaults match PiTerm's original guardrails). */
export type GitPolicy = {
	/** Plain pushes to non-protected GitHub branches run without asking (default: true). */
	readonly autoGithubPush: boolean;
	/** Always protect each repository's default branch regardless of pattern lists (default: true). */
	readonly protectDefaultBranch: boolean;
	/** Allow pushing Git tags (`refs/tags/*`) through the GitHub proxy (default: false). */
	readonly allowTags: boolean;
	/** Allow deleting non-protected branches on GitHub (default: false). */
	readonly allowDeletes: boolean;
};

export const DEFAULT_GIT_POLICY: GitPolicy = {
	autoGithubPush: true,
	protectDefaultBranch: true,
	allowTags: false,
	allowDeletes: false,
};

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

/** A branch rule as a regex: `*` matches within one path segment, `**` across them. */
function globRegex(pattern: string): RegExp {
	const source = pattern
		.split("**")
		.map((part) => part.split("*").map((text) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*"))
		.join(".*");
	return new RegExp(`^${source}$`);
}

/** Why branch `name` is protected (its default branch, or the rule that names it), or undefined when the agent may push it. */
export function protectedBy(name: string, defaultBranch: string, patterns: readonly string[], protectDefaultBranch = true): string | undefined {
	if (protectDefaultBranch && name === defaultBranch) return "the default branch";
	const rule = patterns.find((pattern) => globRegex(pattern).test(name));
	return rule === undefined ? undefined : `rule ${rule}`;
}

const HEADS = "refs/heads/";
const TAGS = "refs/tags/";
const ZERO_ID = /^0+$/;

/**
 * Why the agent may not make this update, or undefined when it may. Without `rules` only what is never allowed by
 * default is checked (tags, other refs, deletes); with them, the protected branches and policy overrides too.
 */
export function refusal(
	update: RefUpdate,
	rules?: {
		readonly defaultBranch?: string;
		readonly patterns?: readonly string[];
		readonly protectDefaultBranch?: boolean;
		readonly allowTags?: boolean;
		readonly allowDeletes?: boolean;
	},
): string | undefined {
	const isHead = update.ref.startsWith(HEADS) && update.ref.length > HEADS.length;
	const isTag = update.ref.startsWith(TAGS) && update.ref.length > TAGS.length;
	if (isTag) {
		if (rules?.allowTags !== true) return "PiTerm never pushes tags or other refs";
		if (ZERO_ID.test(update.newId) && rules?.allowDeletes !== true) return "PiTerm never deletes branches";
		return undefined;
	}
	if (!isHead) return "PiTerm never pushes tags or other refs";
	const isDelete = ZERO_ID.test(update.newId);
	if (isDelete && rules?.allowDeletes !== true) return "PiTerm never deletes branches";
	const name = update.ref.slice(HEADS.length);
	const why = rules?.defaultBranch === undefined || rules?.patterns === undefined ? undefined : protectedBy(name, rules.defaultBranch, rules.patterns, rules.protectDefaultBranch ?? true);
	return why === undefined ? undefined : `PiTerm: ${name} is protected (${why}); push a new branch and open a pull request`;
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
export function rejectedPush(commands: readonly RefUpdate[], capabilities: readonly string[], reason: (command: RefUpdate) => string | undefined): Response {
	const report = concat([
		pkt("unpack ok\n"),
		...commands.map((command) => pkt(`ng ${command.ref} ${reason(command) ?? "refused with the other branches of this push"}\n`)),
		FLUSH,
	]);
	// With side-band, the report travels on band 1.
	const sideband = capabilities.includes("side-band-64k") || capabilities.includes("side-band");
	const body = sideband ? concat([pkt(concat([new Uint8Array([1]), report])), FLUSH]) : report;
	return new Response(body, { headers: { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" } });
}

/** pkt-lines' payloads, up to the end or a flush (undefined when they aren't pkt-lines). */
function pktLines(body: Uint8Array): Uint8Array[] | undefined {
	const lines: Uint8Array[] = [];
	for (let at = 0; at + 4 <= body.length; ) {
		const length = Number.parseInt(new TextDecoder("latin1").decode(body.subarray(at, at + 4)), 16);
		if (!Number.isFinite(length) || (length !== 0 && length < 4) || at + length > body.length) return undefined;
		if (length === 0) break;
		lines.push(body.subarray(at + 4, at + length));
		at += length;
	}
	return lines;
}

/** The branches a receive-pack answer reports updated (`ok refs/heads/<branch>`); GitHub answers 200 with `ng` too. */
export function acceptedBranches(answer: Uint8Array, capabilities: readonly string[]): string[] {
	const sideband = capabilities.includes("side-band-64k") || capabilities.includes("side-band");
	const lines = pktLines(answer) ?? [];
	// With side-band, the report travels on band 1, as pkt-lines of its own.
	const report = sideband ? (pktLines(concat(lines.filter((line) => line[0] === 1).map((line) => line.subarray(1)))) ?? []) : lines;
	return report
		.map((line) => new TextDecoder().decode(line).replace(/\n$/, ""))
		.filter((line) => line.startsWith(`ok ${HEADS}`))
		.map((line) => line.slice(`ok ${HEADS}`.length));
}

/** The answer to a repository approval request (src/approvals/). */
export type CiRequest = "granted" | "requested" | "pending" | "denied" | "unowned";

/**
 * What the user reviews before the agent may push to a repo with active workflows: the workflow list, and every version
 * of `.github/workflows` on its branches and tags. The App cannot change workflow files, so a pushed commit carries one
 * of those versions, and so does a pull request's base; a grant covers exactly the versions it was given.
 */
export type CiReview = {
	/** SHA-256 of the workflows' IDs, paths and states: enabling one changes it. */
	readonly workflows: string;
	/** Tree IDs of `.github/workflows`, sorted and distinct; "" stands for refs without the folder. */
	readonly trees: readonly string[];
	/** The whole review as text, for notifications. */
	readonly detail: string;
	/** The active workflows, by name; and one line per version of the folder (with the refs that have it). The app shows these. */
	readonly active: readonly string[];
	readonly versions: readonly string[];
	readonly links: readonly { readonly label: string; readonly url: string }[];
};

/** Whether a stored grant covers this review: the same workflows, and no folder version it was not given. */
export function covers(grant: { readonly workflows?: string; readonly trees?: readonly string[] } | undefined, review: Pick<CiReview, "workflows" | "trees">): boolean {
	const trees = grant?.trees;
	return grant?.workflows === review.workflows && Array.isArray(trees) && review.trees.every((tree) => trees.includes(tree));
}

/** Pages of 100 branches, and of 100 tags, read before giving up on a repo. */
const MAX_REF_PAGES = 10;

const WORKFLOW_FOLDERS = `query($owner: String!, $name: String!, $heads: String, $tags: String, $moreHeads: Boolean!, $moreTags: Boolean!) {
	repository(owner: $owner, name: $name) {
		heads: refs(refPrefix: "refs/heads/", first: 100, after: $heads) @include(if: $moreHeads) { ...Refs }
		tags: refs(refPrefix: "refs/tags/", first: 100, after: $tags) @include(if: $moreTags) { ...Refs }
	}
}
fragment Refs on RefConnection { pageInfo { hasNextPage endCursor } nodes { name target { ...Folder ... on Tag { target { ...Folder } } } } }
fragment Folder on Commit { oid file(path: ".github/workflows") { oid } }`;

type Folder = { readonly oid?: string; readonly file?: { readonly oid: string } | null };
type RefPage = { readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null }; readonly nodes: readonly { readonly name: string; readonly target: Folder & { readonly target?: Folder } }[] };

/** Each version of `.github/workflows` on the repo's branches and tags ("" for none): the refs that have it, and a commit to read it at. */
async function workflowFolders(owner: string, name: string, headers: Record<string, string>, fetcher: typeof fetch): Promise<Map<string, { refs: string[]; commit: string }> | string> {
	const folders = new Map<string, { refs: string[]; commit: string }>();
	const after = { heads: null as string | null, tags: null as string | null };
	const more = { heads: true, tags: true };
	for (let page = 0; more.heads || more.tags; page++) {
		if (page === MAX_REF_PAGES) return `it has more than ${MAX_REF_PAGES * 100} branches or tags`;
		const variables = { owner, name, heads: after.heads, tags: after.tags, moreHeads: more.heads, moreTags: more.tags };
		const response = await fetcher("https://api.github.com/graphql", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ query: WORKFLOW_FOLDERS, variables }) });
		if (!response.ok) return `HTTP ${response.status}`;
		const { data, errors = [] } = (await response.json()) as { data?: { repository?: { heads?: RefPage; tags?: RefPage } | null }; errors?: { type?: string; message?: string; path?: unknown[] }[] };
		// A ref without the folder comes back as an error on its `file`; any other error is a failure.
		const failure = errors.find((error) => !(error.type === "NOT_FOUND" && error.path?.at(-1) === "file"));
		if (failure !== undefined) return failure.message ?? "GraphQL error";
		for (const kind of ["heads", "tags"] as const) {
			if (!more[kind]) continue;
			const refs = data?.repository?.[kind];
			if (refs === undefined) return "GitHub did not list its branches and tags";
			for (const { name: ref, target } of refs.nodes) {
				// A tag of a tag, tree or blob names no commit of its own to read; a branch always does.
				const commit = target.oid !== undefined ? target : target.target;
				if (commit?.oid === undefined) continue;
				const tree = commit.file?.oid ?? "";
				const folder = folders.get(tree) ?? { refs: [], commit: commit.oid };
				folder.refs.push(ref);
				folders.set(tree, folder);
			}
			more[kind] = refs.pageInfo.hasNextPage;
			after[kind] = refs.pageInfo.endCursor;
		}
	}
	return folders;
}

async function sha256(text: string): Promise<string> {
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
	return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** What git shows the agent while a repo waits for the user, by the approval's state. */
const CI_REFUSALS: Record<Exclude<CiRequest, "granted">, (repo: string) => string> = {
	requested: (repo) => `PiTerm: ${repo} runs GitHub Actions; repository approval is required in the app. A request is waiting there now: tell the user, and retry the push after they approve. No configuration edit or deploy is needed`,
	pending: (repo) => `PiTerm: ${repo} runs GitHub Actions; repository approval is required in the app. The request is already waiting there; retry the push after the user approves it`,
	denied: (repo) => `PiTerm: the user denied agent pushes to ${repo} with its current workflows. Do not retry or work around it; ask the user what they want instead (they can clear the denial: DELETE /github-ci?repo=${repo})`,
	unowned: (repo) => `PiTerm: ${repo} runs GitHub Actions, and this push came from no chat's running command (a process left running in the background after its run ended, or a runner that needs updating), so no repository approval covers it. Push as its own command during the run instead`,
};

/**
 * Why a push to this repo must wait for the user, or undefined. A workflow that runs on the agent's branch could run
 * code the agent wrote (a test, a build script) with the workflow's token and secrets, and push to the default branch
 * from there, past this proxy. So a repo with active workflows takes pushes only once the user has checked its CI and
 * approved it in the app (or listed it in the legacy GITHUB_CI_REPOS). A repo without workflows needs no approval.
 * `cleared` holds the repos already passed (the legacy list, then this request's checks), so a redirect is checked once.
 */
export async function ciRefusal(
	route: GitRoute, token: string, cleared: Set<string>, fetcher: typeof fetch = fetch,
	approveCi?: (repo: string, review: CiReview) => Promise<CiRequest>,
): Promise<string | undefined> {
	let [owner, name] = [route.owner, route.repo];
	let repo = `${owner}/${name}`.toLowerCase();
	if (cleared.has(repo)) return undefined;
	const headers = { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "pi-term", "x-github-api-version": "2022-11-28" };
	try {
		const response = await fetcher(`https://api.github.com/repos/${owner}/${name}/actions/workflows?per_page=100`, { headers });
		if (response.status === 404) return undefined; // no such repo for the App: GitHub refuses the push itself
		if (!response.ok) return `PiTerm could not check ${repo}'s GitHub Actions (HTTP ${response.status}); the App needs Actions read access`;
		const { workflows = [], total_count = workflows.length } = (await response.json()) as { workflows?: { id: number; name: string; path: string; state: string }[]; total_count?: number };
		// A renamed or transferred repo: approvals belong to its current name, which the redirected push reaches.
		if (response.redirected) {
			const current = await fetcher(`https://api.github.com/repos/${owner}/${name}`, { headers });
			if (!current.ok) return `PiTerm could not find ${repo}'s current name (HTTP ${current.status})`;
			[owner, name] = ((await current.json()) as { full_name: string }).full_name.split("/");
			repo = `${owner}/${name}`.toLowerCase();
			if (cleared.has(repo)) return undefined;
		}
		if (total_count > workflows.length) return `PiTerm could not check all of ${repo}'s GitHub Actions; the workflow list is incomplete`;
		const active = workflows.filter((workflow) => workflow.state === "active");
		if (active.length === 0) {
			cleared.add(repo);
			return undefined;
		}
		if (approveCi === undefined) return `PiTerm: ${repo} runs GitHub Actions; the user must check its CI and list the repo in GITHUB_CI_REPOS (docs/github-app.md) first`;
		const folders = await workflowFolders(owner, name, headers, fetcher);
		if (typeof folders === "string") return `PiTerm could not read ${repo}'s workflow files (${folders}); no repository approval was requested`;
		const versions = [...folders].sort(([, a], [, b]) => b.refs.length - a.refs.length);
		const listed = versions.slice(0, 10).map(([tree, { refs }]) => `${tree === "" ? "no workflow files" : tree.slice(0, 7)} on ${refs.slice(0, 3).join(", ")}${refs.length > 3 ? ` and ${refs.length - 3} more` : ""}`);
		if (versions.length > listed.length) listed.push(`and ${versions.length - listed.length} more`);
		// Dependabot, Pages and CodeQL default setup run without a file in the repo.
		const names = active.map((w) => (w.path.startsWith("dynamic/") ? `${w.name} (GitHub-managed)` : w.name));
		const links = versions.filter(([tree]) => tree !== "").slice(0, 5)
			.map(([, { refs, commit }]) => ({ label: refs[0], url: `https://github.com/${owner}/${name}/tree/${commit}/.github/workflows` }));
		const review: CiReview = {
			// By String(), the default sort's order, which earlier reviews were hashed in
			workflows: await sha256(JSON.stringify(workflows.map(({ id, path, state }) => [id, path, state]).sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)))),
			trees: [...folders.keys()].sort(),
			detail: [
				"CI can run agent-written code with repository tokens or secrets. Review before approving.",
				`Active workflows: ${names.join(", ")}`,
				`Workflow files on branches and tags (${versions.length} version${versions.length === 1 ? "" : "s"}):`,
				...listed.map((line) => `- ${line}`),
				"The agent pushes any branch that is not protected, and push workflows run on any branch. Approve only if CI does not run on the agent's branches/PRs, or uses a read-only token and no secrets.",
				"Allows future agent pushes while every branch and tag has one of these versions. A new version asks again. Settings and secrets are not checked; revoke if those change.",
			].join("\n"),
			active: names,
			versions: listed,
			links: links.length > 0 ? links : [{ label: "Actions page", url: `https://github.com/${owner}/${name}/actions` }],
		};
		const answer = await approveCi(repo, review);
		if (answer !== "granted") return CI_REFUSALS[answer](repo);
		cleared.add(repo);
		return undefined;
	} catch (error) {
		return `PiTerm could not check ${repo}'s GitHub Actions or request an approval (${error instanceof Error ? error.message : String(error)}); retry the push`;
	}
}

/** Plain-text errors: git prints them as "remote: …" for the first request of a fetch or push. */
function textError(status: number, message: string): Response {
	return new Response(`${message}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

type Push = { readonly commands: RefUpdate[]; readonly capabilities: string[] };

/** The whole push refused: next to each branch when git asked for a report, else the first reason as plain text. */
function refusedPush(push: Push, reason: (command: RefUpdate) => string | undefined): Response {
	if (!push.capabilities.includes("report-status") && !push.capabilities.includes("report-status-v2")) {
		return textError(403, push.commands.map(reason).find((why) => why !== undefined) ?? "PiTerm refused the push");
	}
	return rejectedPush(push.commands, push.capabilities, reason);
}

/** The repo's current name and default branch, or why they could not be read (the push is refused then). */
async function repository(route: GitRoute, token: string, fetcher: typeof fetch): Promise<{ fullName: string; defaultBranch: string } | string> {
	const repo = `${route.owner}/${route.repo}`;
	const headers = { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "pi-term", "x-github-api-version": "2022-11-28" };
	try {
		const response = await fetcher(`https://api.github.com/repos/${route.owner}/${route.repo}`, { headers });
		if (response.status === 404) return `PiTerm: GitHub has no ${repo} the PiTerm GitHub App can see. Either it does not exist, or the App is not installed on it: the user can add it at https://github.com/settings/installations.`;
		if (!response.ok) return `PiTerm could not read ${repo}'s default branch (HTTP ${response.status}), so it cannot tell which branches are protected; retry the push`;
		const { full_name: fullName, default_branch: defaultBranch } = (await response.json()) as { full_name?: unknown; default_branch?: unknown };
		if (typeof fullName !== "string" || typeof defaultBranch !== "string" || defaultBranch === "") return `PiTerm could not read ${repo}'s default branch, so it cannot tell which branches are protected; retry the push`;
		return { fullName, defaultBranch };
	} catch (error) {
		return `PiTerm could not read ${repo}'s default branch (${error instanceof Error ? error.message : String(error)}); retry the push`;
	}
}

export type BranchRules = {
	/** The protected patterns the user saved for a repo (owner/name, lowercase); undefined for `defaults` / `DEFAULT_PROTECTED`. */
	readonly protect?: (repo: string) => readonly string[] | undefined;
	/** Global default protected branch patterns (falls back to `DEFAULT_PROTECTED`). */
	readonly defaults?: readonly string[];
	/** Git push security policy (falls back to `DEFAULT_GIT_POLICY`). */
	readonly policy?: Partial<GitPolicy>;
	/** GitHub took a push: the repo (owner/name, as GitHub names it) and the branches it created or updated. */
	readonly onPushed?: (repo: string, branches: string[]) => Promise<void>;
};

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
 * (`service=` on info/refs). `token` as a function gives the token for an owner's repos: a repo moved to another
 * account is followed there with that account's own (src/github/app.ts), or refused with its `error`.
 */
export async function proxyGit(
	request: Request,
	route: GitRoute,
	token: string | ((owner: string) => Promise<string | { error: string; status: number }>),
	fetcher: typeof fetch = fetch,
	/** Repos (owner/name, lowercase) whose CI the user checked, so pushes may go to them even with workflows. */
	checkedCi: ReadonlySet<string> = new Set(),
	/** Request a durable user approval, or accept an existing grant covering these workflow versions. */
	approveCi?: (repo: string, review: CiReview) => Promise<CiRequest>,
	branches: BranchRules = {},
): Promise<Response> {
	const url = new URL(request.url);
	const service = url.searchParams.get("service");
	if (route.path === "info/refs") {
		if (request.method !== "GET" || service === null || !SERVICES.has(service)) return textError(400, "PiTerm: only git's smart HTTP protocol is supported");
	} else if (request.method !== "POST") {
		return textError(405, "PiTerm: expected a POST");
	}

	const headers = new Headers();
	for (const name of FORWARDED) {
		const value = request.headers.get(name);
		if (value !== null) headers.set(name, value);
	}

	// Held in memory, not streamed: a redirect must be able to send it again.
	let body: Uint8Array<ArrayBuffer> | null = null;
	let push: Push | undefined;
	if (route.path === "git-receive-pack") {
		if (request.headers.get("content-encoding")) return textError(415, "PiTerm: compressed pushes are not supported");
		const bytes = await readAll(request.body, MAX_PUSH_BYTES);
		if (bytes === undefined) return textError(413, `PiTerm: pushes are limited to ${MAX_PUSH_BYTES / 1024 / 1024} MB`);
		const parsed = readCommands(bytes);
		if ("error" in parsed) return textError(400, `PiTerm: ${parsed.error}`);
		// Tags, other refs and deletes (honoring policy overrides), before asking GitHub anything; one bad update refuses the whole push.
		const prePolicy = { allowTags: branches.policy?.allowTags ?? DEFAULT_GIT_POLICY.allowTags, allowDeletes: branches.policy?.allowDeletes ?? DEFAULT_GIT_POLICY.allowDeletes };
		if (parsed.commands.some((command) => refusal(command, prePolicy) !== undefined)) return refusedPush(parsed, (command) => refusal(command, prePolicy));
		push = parsed;
		body = bytes;
	} else if (route.path === "git-upload-pack") {
		// git compresses larger fetch requests; they are passed on plain, so nothing depends on how the runtime treats
		// an encoded request body.
		const encoding = request.headers.get("content-encoding");
		if (encoding !== null && encoding !== "gzip") return textError(415, `PiTerm: unsupported request encoding ${encoding}`);
		const plain = encoding === "gzip" && request.body !== null ? request.body.pipeThrough(new DecompressionStream("gzip")) : request.body;
		body = (await readAll(plain, MAX_FETCH_REQUEST_BYTES)) ?? null;
		if (body === null) return textError(413, `PiTerm: fetch requests are limited to ${MAX_FETCH_REQUEST_BYTES / 1024 / 1024} MB`);
	}

	let target = route;
	let response: Response;
	let pushedTo = "";
	const cleared = new Set(checkedCi);
	for (let hops = 0; ; hops++) {
		// Check each destination, including renames/transfers, and preserve git's useful rejection message: its protected
		// branches first (the default branch is read each time, so a rule can't go stale), then its CI.
		const lent = typeof token === "string" ? token : await token(target.owner);
		if (typeof lent !== "string") return push === undefined ? textError(lent.status, `PiTerm: ${lent.error}`) : refusedPush(push, () => `PiTerm: ${lent.error}`);
		headers.set("authorization", `Basic ${btoa(`x-access-token:${lent}`)}`);
		if (push !== undefined) {
			const repo = await repository(target, lent, fetcher);
			if (typeof repo === "string") return refusedPush(push, () => repo);
			const patterns = branches.protect?.(repo.fullName.toLowerCase()) ?? branches.protect?.(`${target.owner}/${target.repo}`.toLowerCase()) ?? branches.defaults ?? DEFAULT_PROTECTED;
			const rules = {
				defaultBranch: repo.defaultBranch,
				patterns,
				protectDefaultBranch: branches.policy?.protectDefaultBranch ?? DEFAULT_GIT_POLICY.protectDefaultBranch,
				allowTags: branches.policy?.allowTags ?? DEFAULT_GIT_POLICY.allowTags,
				allowDeletes: branches.policy?.allowDeletes ?? DEFAULT_GIT_POLICY.allowDeletes,
			};
			if (push.commands.some((command) => refusal(command, rules) !== undefined)) return refusedPush(push, (command) => refusal(command, rules));
			const ci = await ciRefusal(target, lent, cleared, fetcher, approveCi);
			if (ci !== undefined) return refusedPush(push, () => ci);
			pushedTo = repo.fullName;
		}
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
			return textError(502, `PiTerm: GitHub redirected ${route.owner}/${route.repo} somewhere PiTerm does not follow${next ? ` (${next.origin}${next.pathname})` : ""}`);
		}
		target = moved;
	}
	// A 401 would make git ask for a password it cannot have (and the keychain is blocked): say what happened instead.
	if (response.status === 401 || response.status === 403 || response.status === 404) {
		return textError(
			response.status === 404 ? 404 : 403,
			`PiTerm: GitHub refused access to ${target.owner}/${target.repo} (HTTP ${response.status}). Either it does not exist, or the PiTerm GitHub App is not installed on it: the user can add it at https://github.com/settings/installations.`,
		);
	}
	// The branches GitHub took are the agent's from now on: its news about them reaches the chat (webhook.ts). The
	// answer is small, so it is read whole for its report.
	let answerBody: BodyInit | null = response.body;
	if (push !== undefined && response.status === 200 && branches.onPushed !== undefined) {
		const answer = new Uint8Array(await response.arrayBuffer());
		answerBody = answer;
		const accepted = acceptedBranches(answer, push.capabilities);
		if (accepted.length > 0) await branches.onPushed(pushedTo, accepted).catch((error: unknown) => console.error(`could not record pushed branches: ${String(error)}`));
	}
	const out = new Headers();
	// The body arrives decoded, so its encoding is not passed on.
	for (const name of ["content-type", "cache-control", "expires", "pragma"]) {
		const value = response.headers.get(name);
		if (value !== null) out.set(name, value);
	}
	return new Response(answerBody, { status: response.status, headers: out });
}
