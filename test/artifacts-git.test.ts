import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ARTIFACTS_GIT_TOKEN_TTL_S, artifactsGitRoute, gitScope, lendArtifactsRemote, proxyArtifactsGit } from "../src/artifacts/git-proxy.ts";

const REMOTE = "https://acct.artifacts.cloudflare.net/git/pi-term/dumps.git";

/** Just enough of the binding: one repo, `dumps`, that mints tokens and records their scope. */
function fakeBinding() {
	const minted: { scope: string; ttl: number }[] = [];
	const binding = {
		async get(name: string) {
			if (name !== "dumps" && name !== "notes") throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" });
			return {
				async info() {
					return { remote: REMOTE };
				},
				async createToken(scope: string, ttl: number) {
					minted.push({ scope, ttl });
					return { plaintext: `art_${scope}`, expiresAt: "later" };
				},
				[Symbol.dispose]() {},
			};
		},
	};
	return { binding: binding as unknown as Artifacts, minted };
}

describe("the agent's git to its Artifacts repos, in the Worker", () => {
	it("lends nothing to a request without a runner's credential, and turns away other paths", async () => {
		const refused = await exports.default.fetch("https://pi.example/runner/artifacts/dumps.git/info/refs?service=git-upload-pack&runner=mac", { headers: { authorization: "Bearer wrong" } });
		expect(refused.status).toBe(403);
		expect(await refused.text()).toContain("unauthorized runner");
		expect((await exports.default.fetch("https://pi.example/runner/artifacts/dumps.git/objects/info/packs")).status).toBe(404);
	});

	it("takes only a repo and a smart-HTTP path", () => {
		expect(artifactsGitRoute("dumps.git/info/refs")).toEqual({ repo: "dumps", path: "info/refs" });
		expect(artifactsGitRoute("dumps/git-receive-pack")).toEqual({ repo: "dumps", path: "git-receive-pack" });
		for (const bad of ["dumps.git/objects/info/packs", "a/b.git/info/refs", "../x.git/info/refs", "has space.git/git-upload-pack", "dumps.git/info/refs/extra"]) expect(artifactsGitRoute(bad)).toBeUndefined();
	});

	it("asks for write from a push's first request, and read for everything else", () => {
		const refs = artifactsGitRoute("dumps.git/info/refs")!;
		expect(gitScope(refs, new URLSearchParams("service=git-receive-pack"))).toBe("write");
		expect(gitScope(artifactsGitRoute("dumps.git/git-receive-pack")!, new URLSearchParams())).toBe("write");
		expect(gitScope(refs, new URLSearchParams("service=git-upload-pack"))).toBe("read");
		expect(gitScope(artifactsGitRoute("dumps.git/git-upload-pack")!, new URLSearchParams())).toBe("read");
	});

	it("lends a short token of the scope asked for, never for notes, and says when there is no repo", async () => {
		const { binding, minted } = fakeBinding();
		expect(await lendArtifactsRemote(binding, "dumps", "read")).toEqual({ remote: REMOTE, token: "art_read" });
		expect(await lendArtifactsRemote(binding, "dumps", "write")).toEqual({ remote: REMOTE, token: "art_write" });
		expect(minted).toEqual([
			{ scope: "read", ttl: ARTIFACTS_GIT_TOKEN_TTL_S },
			{ scope: "write", ttl: ARTIFACTS_GIT_TOKEN_TTL_S },
		]);
		expect(await lendArtifactsRemote(binding, "notes", "read")).toMatchObject({ status: 403 });
		expect(await lendArtifactsRemote(binding, "ghost", "read")).toEqual({ error: "there is no artifact repo ghost", status: 404 });
		expect(minted).toHaveLength(2);
	});

	it("forwards to the real remote with the lent token, and keeps the runner's credential and identity here", async () => {
		const seen: { url: string; method: string; headers: Headers; body: string }[] = [];
		const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			seen.push({ url: request.url, method: request.method, headers: request.headers, body: request.body ? await request.text() : "" });
			return new Response("pack", { status: 200, headers: { "content-type": "application/x-git-receive-pack-result", "set-cookie": "x=1" } });
		}) as typeof fetch;
		const request = new Request("https://pi.example/runner/artifacts/dumps.git/git-receive-pack?agent=root&runner=mac", {
			method: "POST",
			headers: { authorization: "Bearer runner-token", "content-type": "application/x-git-receive-pack-request", "git-protocol": "version=2", cookie: "CF_Authorization=x" },
			body: "0000",
		});
		const response = await proxyArtifactsGit(request, artifactsGitRoute("dumps.git/git-receive-pack")!, { remote: REMOTE, token: "art_write" }, fetcher);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("pack");
		expect(response.headers.get("content-type")).toBe("application/x-git-receive-pack-result");
		expect(response.headers.get("set-cookie")).toBeNull();
		expect(seen[0]!.url).toBe(`${REMOTE}/git-receive-pack`);
		expect(seen[0]!.method).toBe("POST");
		expect(seen[0]!.body).toBe("0000");
		expect(seen[0]!.headers.get("authorization")).toBe("Bearer art_write");
		expect(seen[0]!.headers.get("git-protocol")).toBe("version=2");
		expect(seen[0]!.headers.get("cookie")).toBeNull();

		const advert = new Request("https://pi.example/runner/artifacts/dumps/info/refs?service=git-upload-pack&agent=root&runner=mac");
		await proxyArtifactsGit(advert, artifactsGitRoute("dumps/info/refs")!, { remote: `${REMOTE}/`, token: "art_read" }, fetcher);
		expect(seen[1]!.url).toBe(`${REMOTE}/info/refs?service=git-upload-pack`);
	});

	it("never answers git with a 401 or a redirect", async () => {
		const answer = (response: Response) => (async () => response) as unknown as typeof fetch;
		const route = artifactsGitRoute("dumps.git/info/refs")!;
		const request = () => new Request("https://pi.example/runner/artifacts/dumps.git/info/refs?service=git-upload-pack");
		expect((await proxyArtifactsGit(request(), route, { remote: REMOTE, token: "t" }, answer(new Response("no", { status: 401 })))).status).toBe(403);
		const moved = await proxyArtifactsGit(request(), route, { remote: REMOTE, token: "t" }, answer(new Response(null, { status: 302, headers: { location: "https://evil.example/" } })));
		expect(moved.status).toBe(502);
		expect(moved.headers.get("location")).toBeNull();
		const down = await proxyArtifactsGit(request(), route, { remote: REMOTE, token: "t" }, (async () => Promise.reject(new Error("offline"))) as unknown as typeof fetch);
		expect(down.status).toBe(502);
		expect(await down.text()).not.toContain("Bearer");
	});
});
