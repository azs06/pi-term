import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gitRoute, proxyGit } from "../src/github/git-proxy.ts";
import { GitProxy, gitConfigEnv } from "./git-proxy.ts";

const run = promisify(execFile);

function pkt(text: string | Buffer): Buffer {
	const data = typeof text === "string" ? Buffer.from(text) : text;
	return Buffer.concat([Buffer.from((data.length + 4).toString(16).padStart(4, "0")), data]);
}
const FLUSH = Buffer.from("0000");

/** github.com as far as a push needs it: an empty repo that accepts whatever reaches it. */
function fakeGitHub() {
	const seen: { method: string; url: string; authorization: string | null; bytes: number }[] = [];
	const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const body = request.body ? Buffer.from(await request.arrayBuffer()) : Buffer.alloc(0);
		seen.push({ method: request.method, url: request.url, authorization: request.headers.get("authorization"), bytes: body.length });
		if (request.url.endsWith("/info/refs?service=git-receive-pack")) {
			const advertisement = Buffer.concat([
				pkt("# service=git-receive-pack\n"),
				FLUSH,
				pkt(`${"0".repeat(40)} capabilities^{}\0report-status side-band-64k delete-refs ofs-delta agent=fake\n`),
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
const workerSeen: { url: string; authorization: string | undefined }[] = [];

/** The Worker's side: checks the runner's credential, then the real proxy with the App's token. */
const worker = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const request = new Request(input, init);
	const url = new URL(request.url);
	workerSeen.push({ url: request.url, authorization: request.headers.get("authorization") ?? undefined });
	if (request.headers.get("authorization") !== "Bearer runner-token") return new Response("unauthorized runner", { status: 403 });
	const route = gitRoute(url.pathname.slice("/runner/github/".length));
	if (route === undefined) return new Response("not a repo", { status: 404 });
	return proxyGit(request, route, "ghs_app", github.fetcher);
}) as typeof fetch;

function git(args: string[], cwd = join(dir, "repo")) {
	return run("git", args, {
		cwd,
		env: { ...process.env, ...gitConfigEnv(proxy.base), GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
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
});

afterAll(() => {
	proxy.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("the agent's git through the runner and the Worker", () => {
	it("pushes a pi/ branch with the App's token, which the machine never sees", async () => {
		github.seen.length = 0;
		await git(["push", "https://github.com/me/repo.git", "pi/fix"]);
		const post = github.seen.find((request) => request.method === "POST");
		expect(post?.url).toBe("https://github.com/me/repo.git/git-receive-pack");
		expect(post?.authorization).toBe(`Basic ${btoa("x-access-token:ghs_app")}`);
		expect(post?.bytes).toBeGreaterThan(100); // the pack went through
		expect(workerSeen.every((request) => request.authorization === "Bearer runner-token")).toBe(true);
		expect(workerSeen.at(-1)?.url).toContain("agent=root");
		expect(workerSeen.at(-1)?.url).toContain("runner=mac");
	});

	it("rejects the default branch and tags, and git says why next to each", async () => {
		github.seen.length = 0;
		const push = git(["push", "https://github.com/me/repo.git", "main", "pi/fix:refs/tags/v1"]);
		await expect(push).rejects.toMatchObject({ stderr: expect.stringContaining("[remote rejected] main -> main (pi-term pushes only branches named pi/<topic>)") });
		await expect(push).rejects.toMatchObject({ stderr: expect.stringContaining("pi/fix -> v1 (pi-term pushes only branches named pi/<topic>)") });
		expect(github.seen.some((request) => request.method === "POST")).toBe(false);
	});

	it("refuses a mixed push whole, so a pi/ branch cannot carry a main update along", async () => {
		github.seen.length = 0;
		const push = git(["push", "https://github.com/me/repo.git", "main", "pi/fix"]);
		await expect(push).rejects.toMatchObject({ stderr: expect.stringContaining("pi/fix -> pi/fix (refused with the other branches of this push)") });
		expect(github.seen.some((request) => request.method === "POST")).toBe(false);
	});

	it("routes ssh-style GitHub URLs the same way (the agent has no SSH key)", async () => {
		github.seen.length = 0;
		await git(["push", "git@github.com:me/repo.git", "pi/fix"]);
		expect(github.seen.some((request) => request.url === "https://github.com/me/repo.git/git-receive-pack")).toBe(true);
	});

	it("shows GitHub's refusal instead of asking for a password", async () => {
		const clone = git(["clone", "https://github.com/me/missing.git", join(dir, "missing")], dir);
		await expect(clone).rejects.toMatchObject({ stderr: expect.stringContaining("the pi-term GitHub App is not installed on it") });
	});

	it("answers nothing without the secret prefix", async () => {
		const port = new URL(proxy.base).port;
		const response = await fetch(`http://127.0.0.1:${port}/wrong/me/repo.git/info/refs?service=git-upload-pack`);
		expect(response.status).toBe(404);
		expect(workerSeen.at(-1)?.url).not.toContain("/wrong/");
	});
});
