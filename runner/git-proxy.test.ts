import { execFile, spawn } from "node:child_process";
import { connect } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BranchRules, type CiRequest, type CiReview, DEFAULT_PROTECTED, gitRoute, protectedBy, proxyGit } from "../src/github/git-proxy.ts";
import { artifactsGitRoute, gitScope, proxyArtifactsGit } from "../src/artifacts/git-proxy.ts";
import { GitProxy, gitConfigEnv } from "./git-proxy.ts";

const run = promisify(execFile);

function pkt(text: string | Buffer): Buffer {
	const data = typeof text === "string" ? Buffer.from(text) : text;
	return Buffer.concat([Buffer.from((data.length + 4).toString(16).padStart(4, "0")), data]);
}
const FLUSH = Buffer.from("0000");

/** Real `git upload-pack` on a local bare repo, answering as GitHub's smart HTTP does (protocol v2 when asked). */
async function uploadPack(repo: string, request: Request, body: Buffer): Promise<Response> {
	const protocol = request.headers.get("git-protocol") ?? "";
	const advertise = request.method === "GET";
	const child = spawn("git", ["upload-pack", "--stateless-rpc", ...(advertise ? ["--advertise-refs"] : []), repo], { env: { ...process.env, GIT_PROTOCOL: protocol } });
	const out: Buffer[] = [];
	child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
	// upload-pack can exit before reading all of stdin (it never reads it for --advertise-refs); that EPIPE is expected, not a failure.
	child.stdin.on("error", (error: NodeJS.ErrnoException) => {
		if (error.code !== "EPIPE") throw error;
	});
	child.stdin.end(body);
	await new Promise((resolve) => child.on("close", resolve));
	const v2 = protocol.includes("version=2");
	const prefix = advertise && !v2 ? Buffer.concat([pkt("# service=git-upload-pack\n"), FLUSH]) : Buffer.alloc(0);
	const type = advertise ? "application/x-git-upload-pack-advertisement" : "application/x-git-upload-pack-result";
	return new Response(Buffer.concat([prefix, ...out]), { headers: { "content-type": type } });
}

/** Each repo's name and default branch on the API; me/broken's can't be read. */
const REPOS: Record<string, { full_name: string; default_branch: string }> = {
	"me/repo": { full_name: "me/repo", default_branch: "main" },
	"me/trunk": { full_name: "me/trunk", default_branch: "trunk" },
	"me/ci": { full_name: "me/ci", default_branch: "main" },
	// The API follows a rename itself, so the old name answers with the new one.
	"me/moved": { full_name: "me/ci", default_branch: "main" },
};

/** github.com as far as the tests need it: me/repo is an empty repo that accepts any push; me/source can be cloned. */
function fakeGitHub() {
	const seen: { method: string; url: string; authorization: string | null; bytes: number }[] = [];
	const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
		// Node wants `duplex` for a streamed body; the Workers runtime the proxy runs in does not.
		const request = new Request(input, { ...init, duplex: "half" } as RequestInit);
		const body = request.body ? Buffer.from(await request.arrayBuffer()) : Buffer.alloc(0);
		seen.push({ method: request.method, url: request.url, authorization: request.headers.get("authorization"), bytes: body.length });
		// A renamed repo: GitHub redirects every request to the new name.
		if (request.url.startsWith("https://github.com/me/old.git/")) {
			return new Response(null, { status: 301, headers: { location: request.url.replace("/me/old.git/", "/me/source.git/") } });
		}
		if (request.url.startsWith("https://github.com/me/hijack.git/")) return new Response(null, { status: 301, headers: { location: "https://evil.example/me/source.git/info/refs" } });
		if (request.url.startsWith("https://github.com/me/moved.git/")) {
			return new Response(null, { status: 301, headers: { location: request.url.replace("/me/moved.git/", "/me/ci.git/") } });
		}
		const repo = request.url.match(/^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/?]+)$/)?.[1];
		if (repo === "me/broken") return new Response("oops", { status: 500 });
		if (repo !== undefined && REPOS[repo] !== undefined) return Response.json(REPOS[repo]);
		if (request.url === "https://api.github.com/repos/me/ci/actions/workflows?per_page=100") return Response.json({ total_count: 1, workflows: [{ id: 1, name: "Test", path: ".github/workflows/test.yml", state: "active" }] });
		if (request.url === "https://api.github.com/graphql" && JSON.parse(body.toString()).variables.name === "ci") {
			const page = { hasNextPage: false, endCursor: null };
			return Response.json({ data: { repository: { heads: { pageInfo: page, nodes: [{ name: "main", target: { oid: "c".repeat(40), file: { oid: ciSha } } }] }, tags: { pageInfo: page, nodes: [] } } } });
		}
		if (request.url.startsWith("https://github.com/me/source.git/") && /info\/refs\?service=git-upload-pack$|\/git-upload-pack$/.test(request.url)) {
			return uploadPack(join(dir, "source.git"), request, body);
		}
		if (request.url.endsWith("/info/refs?service=git-receive-pack") && !request.url.startsWith("https://github.com/me/source.git/")) {
			const advertisement = Buffer.concat([
				pkt("# service=git-receive-pack\n"),
				FLUSH,
				// One branch for the agent to try to delete.
				pkt(`${"a".repeat(40)} refs/heads/feature/old\0report-status side-band-64k delete-refs ofs-delta agent=fake\n`),
				FLUSH,
			]);
			return new Response(advertisement, { headers: { "content-type": "application/x-git-receive-pack-advertisement" } });
		}
		if (request.url.endsWith("/git-receive-pack")) {
			const refs = [...body.toString("latin1").matchAll(/ (refs\/heads\/[^\0\n]+)/g)].map((m) => m[1]);
			const report = Buffer.concat([pkt("unpack ok\n"), ...refs.map((ref) => pkt(`ok ${ref}\n`)), FLUSH]);
			return new Response(Buffer.concat([pkt(Buffer.concat([Buffer.from([1]), report])), FLUSH]), {
				headers: { "content-type": "application/x-git-receive-pack-result" },
			});
		}
		return new Response("Repository not found.", { status: 404 });
	}) as typeof fetch;
	return { fetcher, seen };
}

let dir: string;
let proxy: GitProxy;
let github: ReturnType<typeof fakeGitHub>;
let checkedCi = new Set<string>();
let ciSha = "1".repeat(40);
let ciApproval: ((repo: string, review: CiReview) => Promise<CiRequest>) | undefined;
/** The user's own rules per repo, and the branches GitHub took. */
let saved: Record<string, string[]> = {};
const pushed: { repo: string; branches: string[] }[] = [];
const branchRules: BranchRules = { protect: (repo) => saved[repo], onPushed: async (repo, branches) => void pushed.push({ repo, branches }) };
const workerSeen: { url: string; authorization: string | undefined; run?: string }[] = [];

const ARTIFACTS_REMOTE = "https://acct.artifacts.cloudflare.net/git/pi-term/";
const artifactsSeen: { method: string; url: string; authorization: string | null }[] = [];

/** The Artifacts remotes: `source` can be cloned, and any repo accepts a push (GitHub's fake answers those). */
const artifactsRemote = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const request = new Request(input, { ...init, duplex: "half" } as RequestInit);
	artifactsSeen.push({ method: request.method, url: request.url, authorization: request.headers.get("authorization") });
	if (request.url.startsWith(`${ARTIFACTS_REMOTE}source.git/`) && /info\/refs\?service=git-upload-pack$|\/git-upload-pack$/.test(request.url)) {
		return uploadPack(join(dir, "source.git"), request, request.body ? Buffer.from(await request.arrayBuffer()) : Buffer.alloc(0));
	}
	return github.fetcher(request);
}) as typeof fetch;

/** The Worker's side: checks the runner's credential, then the real proxy with the App's token (or an Artifacts one). */
const worker = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const request = new Request(input, init);
	const url = new URL(request.url);
	workerSeen.push({ url: request.url, authorization: request.headers.get("authorization") ?? undefined, run: request.headers.get("x-pi-term-run") ?? undefined });
	if (request.headers.get("authorization") !== "Bearer runner-token") return new Response("unauthorized runner", { status: 403 });
	if (url.pathname.startsWith("/runner/artifacts/")) {
		const route = artifactsGitRoute(url.pathname.slice("/runner/artifacts/".length));
		if (route === undefined) return new Response("not a repo", { status: 404 });
		return proxyArtifactsGit(request, route, { remote: `${ARTIFACTS_REMOTE}${route.repo}.git`, token: `art_${gitScope(route, url.searchParams)}` }, artifactsRemote);
	}
	const route = gitRoute(url.pathname.slice("/runner/github/".length));
	if (route === undefined) return new Response("not a repo", { status: 404 });
	return proxyGit(request, route, "ghs_app", github.fetcher, checkedCi, ciApproval, branchRules);
}) as typeof fetch;

function git(args: string[], cwd = join(dir, "repo"), runKey?: string) {
	return run("git", args, {
		cwd,
		env: { ...process.env, ...gitConfigEnv(proxy.base, runKey), GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
	});
}

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pi-term-git-proxy-"));
	github = fakeGitHub();
	proxy = new GitProxy("https://worker.example", { agent: "root", runner: "mac" }, () => ({ authorization: "Bearer runner-token" }), () => {}, worker);
	await proxy.start();
	await run("git", ["init", "-q", "-b", "main", join(dir, "repo")]);
	writeFileSync(join(dir, "repo", "a.txt"), "hello\n");
	await git(["add", "a.txt"]);
	await git(["commit", "-q", "-m", "first"]);
	await git(["branch", "pi/fix"]);
	await git(["tag", "v1"]);
	await run("git", ["clone", "-q", "--bare", join(dir, "repo"), join(dir, "source.git")]);
});

afterAll(() => {
	proxy.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("protected branches", () => {
	it("protects the default branch and what a rule names: * within one part of a name, ** across /", () => {
		expect(protectedBy("trunk", "trunk", [])).toBe("the default branch");
		expect(protectedBy("main", "trunk", DEFAULT_PROTECTED)).toBe("rule main");
		expect(protectedBy("release/1.2", "main", DEFAULT_PROTECTED)).toBe("rule release/*");
		expect(protectedBy("release/1.2/hotfix", "main", DEFAULT_PROTECTED)).toBeUndefined();
		expect(protectedBy("release/1.2/hotfix", "main", ["release/**"])).toBe("rule release/**");
		expect(protectedBy("team/a/release", "main", ["**/release"])).toBe("rule **/release");
		expect(protectedBy("v1.2", "main", ["v*"])).toBe("rule v*");
		expect(protectedBy("v1x2", "main", ["v1.2"])).toBeUndefined(); // a dot is a dot
		expect(protectedBy("mainline", "trunk", DEFAULT_PROTECTED)).toBeUndefined();
		expect(protectedBy("pi/fix", "main", DEFAULT_PROTECTED)).toBeUndefined();
	});
});

describe("the agent's git to its Artifacts repos, through the runner and the Worker", () => {
	it("clones with a read token and pushes any branch with a write one, which the machine never sees", async () => {
		artifactsSeen.length = 0;
		await git(["clone", "-q", "https://artifacts.pi-term/source.git", join(dir, "art-clone")], dir);
		expect((await git(["log", "--format=%s"], join(dir, "art-clone"))).stdout.trim()).toBe("first");
		// The clone keeps the pi-term URL, not the forwarder's port and prefix or the real remote.
		expect((await git(["config", "remote.origin.url"], join(dir, "art-clone"))).stdout.trim()).toBe("https://artifacts.pi-term/source.git");
		expect(artifactsSeen.length).toBeGreaterThan(0);
		expect(artifactsSeen.every((request) => request.authorization === "Bearer art_read")).toBe(true);

		artifactsSeen.length = 0;
		await git(["push", "https://artifacts.pi-term/dumps.git", "main"]);
		const post = artifactsSeen.find((request) => request.method === "POST");
		expect(post?.url).toBe(`${ARTIFACTS_REMOTE}dumps.git/git-receive-pack`);
		expect(artifactsSeen.every((request) => request.authorization === "Bearer art_write")).toBe(true);
		expect(workerSeen.at(-1)?.url).toContain("/runner/artifacts/dumps.git/git-receive-pack");
	});
});

describe("the run's git key", () => {
	const key = `1.${"ab".repeat(16)}`;
	it("reaches the Worker on every request of a command that carries it, and on none of one that doesn't", async () => {
		workerSeen.length = 0;
		await git(["push", "https://github.com/me/repo.git", "pi/fix"], join(dir, "repo"), key);
		await git(["push", "https://artifacts.pi-term/dumps.git", "main"], join(dir, "repo"), key);
		expect(workerSeen.length).toBeGreaterThan(2);
		expect(workerSeen.every((request) => request.run === key)).toBe(true);
		workerSeen.length = 0;
		await git(["push", "https://github.com/me/repo.git", "pi/fix"]);
		expect(workerSeen.length).toBeGreaterThan(0);
		expect(workerSeen.every((request) => request.run === undefined)).toBe(true);
	});

	it("is a header for the forwarder only, after the rewrite the push probe reads first; anything but a key is left out", () => {
		const env = gitConfigEnv("http://127.0.0.1:9/s/", key);
		expect(env.GIT_CONFIG_KEY_0).toBe("url.http://127.0.0.1:9/s/.insteadOf");
		expect(env.GIT_CONFIG_KEY_4).toBe("http.http://127.0.0.1:9/s/.extraHeader");
		expect(env.GIT_CONFIG_VALUE_4).toBe(`x-pi-term-run: ${key}`);
		expect(gitConfigEnv("http://127.0.0.1:9/s/", `${key}\nx-other: 1`)).toEqual(gitConfigEnv("http://127.0.0.1:9/s/"));
	});
});

describe("the agent's git through the runner and the Worker", () => {
	it("pushes a pi/ branch with the App's token, which the machine never sees", async () => {
		github.seen.length = 0;
		pushed.length = 0;
		await git(["push", "https://github.com/me/repo.git", "pi/fix"]);
		expect(pushed).toEqual([{ repo: "me/repo", branches: ["pi/fix"] }]);
		const post = github.seen.find((request) => request.method === "POST");
		expect(post?.url).toBe("https://github.com/me/repo.git/git-receive-pack");
		expect(post?.authorization).toBe(`Basic ${btoa("x-access-token:ghs_app")}`);
		expect(post?.bytes).toBeGreaterThan(100); // the pack went through
		expect(workerSeen.every((request) => request.authorization === "Bearer runner-token")).toBe(true);
		expect(workerSeen.at(-1)?.url).toContain("agent=root");
		expect(workerSeen.at(-1)?.url).toContain("runner=mac");
	});

	it("pushes a branch of any name that isn't protected, and says which it pushed", async () => {
		pushed.length = 0;
		await git(["push", "https://github.com/me/repo.git", "pi/fix:feature/login"]);
		expect(github.seen.some((request) => request.method === "POST" && request.url === "https://github.com/me/repo.git/git-receive-pack")).toBe(true);
		expect(pushed).toEqual([{ repo: "me/repo", branches: ["feature/login"] }]);
	});

	const refused = async (args: string[], ...reasons: string[]) => {
		github.seen.length = 0;
		pushed.length = 0;
		const push = git(["push", ...args]);
		for (const reason of reasons) await expect(push).rejects.toMatchObject({ stderr: expect.stringContaining(reason) });
		expect(github.seen.some((request) => request.method === "POST")).toBe(false);
		expect(pushed).toEqual([]);
	};

	it("rejects the default protected branches, and git says why next to each", async () => {
		await refused(
			["https://github.com/me/repo.git", "main", "pi/fix:dev", "pi/fix:master", "pi/fix:develop", "pi/fix:release/2.0"],
			"[remote rejected] main -> main (PiTerm: main is protected (the default branch); push a new branch and open a pull request)",
			"pi/fix -> dev (PiTerm: dev is protected (rule dev); push a new branch and open a pull request)",
			"pi/fix -> master (PiTerm: master is protected (rule master)",
			"pi/fix -> develop (PiTerm: develop is protected (rule develop)",
			"pi/fix -> release/2.0 (PiTerm: release/2.0 is protected (rule release/*)",
		);
	});

	it("rejects the repo's own default branch even when no rule names it", async () => {
		await refused(["https://github.com/me/trunk.git", "pi/fix:trunk"], "pi/fix -> trunk (PiTerm: trunk is protected (the default branch)");
	});

	it("uses a repo's own rules instead of the defaults, never leaving its default branch unprotected", async () => {
		saved = { "me/trunk": ["main", "hotfix/**"] };
		try {
			pushed.length = 0;
			await git(["push", "https://github.com/me/trunk.git", "pi/fix:dev"]);
			expect(pushed).toEqual([{ repo: "me/trunk", branches: ["dev"] }]);
			await refused(["https://github.com/me/trunk.git", "pi/fix:trunk"], "trunk is protected (the default branch)");
			await refused(["https://github.com/me/trunk.git", "pi/fix:hotfix/a/b"], "hotfix/a/b is protected (rule hotfix/**)");
		} finally {
			saved = {};
		}
	});

	it("never pushes tags or deletes branches", async () => {
		await refused(["https://github.com/me/repo.git", "v1"], "v1 -> v1 (PiTerm never pushes tags or other refs)");
		await refused(["https://github.com/me/repo.git", ":feature/old"], "feature/old (PiTerm never deletes branches)");
	});

	it("refuses a mixed push whole, so a branch cannot carry a main update along", async () => {
		await refused(["https://github.com/me/repo.git", "main", "pi/fix"], "pi/fix -> pi/fix (refused with the other branches of this push)");
	});

	it("refuses a push when it can't read the repo's default branch", async () => {
		await refused(["https://github.com/me/broken.git", "pi/fix"], "PiTerm could not read me/broken's default branch (HTTP 500)");
	});

	it("routes ssh-style GitHub URLs the same way (the agent has no SSH key)", async () => {
		github.seen.length = 0;
		await git(["push", "git@github.com:me/repo.git", "pi/fix"]);
		expect(github.seen.some((request) => request.url === "https://github.com/me/repo.git/git-receive-pack")).toBe(true);
	});

	it("clones and fetches with the App's token (protocol v2 and v0)", async () => {
		github.seen.length = 0;
		await git(["clone", "-q", "https://github.com/me/source", join(dir, "clone")], dir);
		expect((await git(["log", "--format=%s"], join(dir, "clone"))).stdout.trim()).toBe("first");
		const posts = github.seen.filter((request) => request.method === "POST");
		expect(posts.length).toBeGreaterThan(0);
		expect(posts.every((request) => request.authorization === `Basic ${btoa("x-access-token:ghs_app")}`)).toBe(true);
		// The repo keeps GitHub's own URL, not the forwarder's port and prefix, which change when the runner restarts.
		expect((await git(["config", "remote.origin.url"], join(dir, "clone"))).stdout.trim()).toBe("https://github.com/me/source");
		await run("git", ["-c", "protocol.version=0", "fetch", "-q"], { cwd: join(dir, "clone"), env: { ...process.env, ...gitConfigEnv(proxy.base) } });
	});

	it("follows GitHub's redirect for a renamed repo, but only to a git path on github.com", async () => {
		await git(["clone", "-q", "https://github.com/me/old", join(dir, "renamed")], dir);
		expect((await git(["log", "--format=%s"], join(dir, "renamed"))).stdout.trim()).toBe("first");
		const hijack = git(["clone", "https://github.com/me/hijack", join(dir, "hijack")], dir);
		await expect(hijack).rejects.toMatchObject({ stderr: expect.stringContaining("somewhere PiTerm does not follow (https://evil.example") });
		expect(github.seen.some((request) => request.url.startsWith("https://evil.example"))).toBe(false);
	});

	it("takes pushes to a repo with GitHub Actions only once the user has checked its CI", async () => {
		github.seen.length = 0;
		const push = git(["push", "https://github.com/me/ci.git", "pi/fix"]);
		await expect(push).rejects.toMatchObject({ stderr: expect.stringContaining("me/ci runs GitHub Actions; the user must check its CI") });
		expect(github.seen.some((request) => request.method === "POST")).toBe(false);
		checkedCi = new Set(["me/ci"]);
		try {
			await git(["push", "https://github.com/me/ci.git", "pi/fix"]);
			expect(github.seen.some((request) => request.url === "https://github.com/me/ci.git/git-receive-pack")).toBe(true);
		} finally {
			checkedCi = new Set();
		}
	});

	it("lets real git retry after repository approval, but not after a workflow change or unchecked transfer", async () => {
		let reviewed: string | undefined;
		let approved: string | undefined;
		ciApproval = async (_repo, review) => {
			reviewed = review.trees.join();
			return approved === reviewed ? "granted" : "requested";
		};
		try {
			await expect(git(["push", "https://github.com/me/ci.git", "pi/fix"])).rejects.toMatchObject({ stderr: expect.stringContaining("repository approval is required in the app") });
			approved = reviewed;
			await git(["push", "https://github.com/me/ci.git", "pi/fix"]);
			ciSha = "2".repeat(40);
			await expect(git(["push", "https://github.com/me/ci.git", "pi/fix"])).rejects.toMatchObject({ stderr: expect.stringContaining("repository approval is required") });
			github.seen.length = 0;
			checkedCi = new Set(["me/moved"]);
			await expect(git(["push", "https://github.com/me/moved.git", "pi/fix"])).rejects.toMatchObject({ stderr: expect.stringContaining("repository approval is required") });
			expect(github.seen.some((r) => r.method === "POST" && r.url === "https://github.com/me/ci.git/git-receive-pack")).toBe(false);
		} finally {
			ciApproval = undefined;
			checkedCi = new Set();
			ciSha = "1".repeat(40);
		}
	});

	it("shows GitHub's refusal instead of asking for a password", async () => {
		const clone = git(["clone", "https://github.com/me/missing.git", join(dir, "missing")], dir);
		await expect(clone).rejects.toMatchObject({ stderr: expect.stringContaining("the PiTerm GitHub App is not installed on it") });
	});

	it("passes a compressed fetch request on uncompressed", async () => {
		let received: { body: string; encoding: string | null } | undefined;
		const echo = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, { ...init, duplex: "half" } as RequestInit);
			received = { body: await request.text(), encoding: request.headers.get("content-encoding") };
			return new Response("ok", { headers: { "content-type": "application/x-git-upload-pack-result" } });
		}) as typeof fetch;
		const gzipped = await new Response(new Blob(["0032want abc\n"]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
		const request = new Request("https://worker.example/runner/github/me/source.git/git-upload-pack", { method: "POST", headers: { "content-encoding": "gzip" }, body: gzipped });
		const response = await proxyGit(request, gitRoute("me/source.git/git-upload-pack")!, "ghs_app", echo);
		expect(response.status).toBe(200);
		expect(received).toEqual({ body: "0032want abc\n", encoding: null });
	});

	it("survives a request git would never send", async () => {
		const port = Number(new URL(proxy.base).port);
		const answer = await new Promise<string>((resolve) => {
			const socket = connect(port, "127.0.0.1", () => socket.end("GET http://[ HTTP/1.1\r\nHost: x\r\n\r\n"));
			let text = "";
			socket.on("data", (chunk) => (text += chunk));
			socket.on("close", () => resolve(text));
		});
		expect(answer).toMatch(/^HTTP\/1\.1 400/);
		// Still serving.
		expect((await fetch(`http://127.0.0.1:${port}/wrong/x`)).status).toBe(404);
	});

	it("answers nothing without the secret prefix", async () => {
		const port = new URL(proxy.base).port;
		const response = await fetch(`http://127.0.0.1:${port}/wrong/me/repo.git/info/refs?service=git-upload-pack`);
		expect(response.status).toBe(404);
		expect(workerSeen.at(-1)?.url).not.toContain("/wrong/");
	});
});
