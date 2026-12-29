/** A stand-in for GitHub's releases and workflow runs, over HTTP, for the tests of scripts/release-sign.ts. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { github } from "../../../scripts/github-releases.ts";

type Asset = { id: number; name: string; size: number; state: string; data: Buffer };
type Release = { id: number; tag_name: string; target_commitish: string; draft: boolean; prerelease: boolean; make_latest: string; body: string; html_url: string; assets: Asset[] };

export async function fakeGitHub() {
	const releases: Release[] = [];
	const tags = new Map<string, string>();
	const runs: { id: number; display_title: string; status: string; conclusion: string | null; html_url: string; inputs: Record<string, string> }[] = [];
	const requests: string[] = [];
	const sent: string[] = [];
	/** What a test changes: how CI ends, what happens as it runs, and which request is cut off after it took effect. */
	const set = { conclusion: "success", during: () => {}, cutAt: Infinity };
	let last = 0;
	const asset = (id: number) => releases.flatMap((release) => release.assets).find((each) => each.id === id);

	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const data = Buffer.concat(chunks);
		const url = new URL(request.url!, "http://github");
		const answer = (status: number, body?: unknown, headers = {}) => response.writeHead(status, headers).end(body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body));
		if (url.pathname.startsWith("/blob/")) {
			// An address anyone may use: the token has no business there.
			return request.headers.authorization === undefined ? answer(200, asset(Number(url.pathname.slice(6)))!.data) : answer(400);
		}
		const path = url.pathname.replace("/repos/example/pt", "");
		const what = `${request.method} ${path}`;
		requests.push(what);
		sent.push(`${request.url} ${data.toString("latin1")}`);
		const cut = requests.length === set.cutAt;
		const reply = (status: number, body?: unknown, headers = {}) => void (cut ? response.destroy() : answer(status, body, headers));
		if (request.headers.authorization !== "Bearer owner") return reply(401);
		const id = Number(/\/(\d+)/.exec(path)?.[1]);
		const release = releases.find((each) => each.id === id);
		const body = () => JSON.parse(data.toString());
		if (what === "GET /releases") return reply(200, url.searchParams.get("page") === "1" ? releases : []);
		if (what === "POST /releases") {
			const made = { ...body(), id: ++last, html_url: `https://github.example/${last}`, assets: [] };
			releases.push(made);
			return reply(201, made);
		}
		if (what === `GET /releases/${id}` && release) return reply(200, { ...release, assets: release.assets.map(({ data: _, ...each }) => each) });
		if (what === `DELETE /releases/${id}` && release) return releases.splice(releases.indexOf(release), 1), reply(204);
		if (what === `PATCH /releases/${id}` && release) {
			Object.assign(release, body());
			if (!release.draft && !tags.has(release.tag_name)) tags.set(release.tag_name, release.target_commitish);
			return reply(200, release);
		}
		if (what === `POST /releases/${id}/assets` && release) {
			const name = url.searchParams.get("name")!;
			if (release.assets.some((each) => each.name === name)) return reply(422);
			release.assets.push({ id: ++last, name, size: data.length, state: "uploaded", data });
			return reply(201, {});
		}
		if (what === `GET /releases/assets/${id}` && asset(id)) return reply(302, undefined, { location: `${base}/blob/${id}` });
		if (what === `DELETE /releases/assets/${id}` && asset(id)) {
			for (const each of releases) each.assets = each.assets.filter((one) => one.id !== id);
			return reply(204);
		}
		if (path.startsWith("/git/ref/tags/")) {
			const sha = tags.get(path.slice("/git/ref/tags/".length));
			return sha === undefined ? reply(404) : reply(200, { object: { sha } });
		}
		if (what === "POST /actions/workflows/test-pt-release.yml/dispatches") {
			const { inputs } = body();
			runs.unshift({ id: ++last, display_title: `pt ${inputs.version} ${inputs.manifest}`, status: "queued", conclusion: null, html_url: `https://github.example/run/${last}`, inputs });
			return reply(204);
		}
		if (what === "GET /actions/workflows/test-pt-release.yml/runs") {
			reply(200, { workflow_runs: runs });
			// Done the next time it is asked.
			for (const run of runs.filter((each) => each.status === "queued")) {
				set.during();
				Object.assign(run, { status: "completed", conclusion: set.conclusion });
			}
			return;
		}
		return reply(404);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return {
		releases,
		tags,
		runs,
		requests,
		sent,
		set,
		client: (repo: string) => github({ api: base, uploads: base, repo, token: "owner" }),
		close: () => (server.close(), server.closeAllConnections()),
	};
}
