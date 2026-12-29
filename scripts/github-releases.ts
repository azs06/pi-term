/**
 * What release-sign.ts asks of GitHub, about one repository. Nothing it answers is trusted: it holds what was uploaded,
 * and is compared with that.
 */
import { type IncomingMessage, request as http } from "node:http";
import { request as https } from "node:https";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { reasonOf } from "../runner/pair.ts";

/** How long an upload may stand still. */
const IDLE_MS = 5 * 60_000;

export type Asset = { readonly id: number; readonly name: string; readonly size: number; readonly state: string };
export type GitHubRelease = { readonly id: number; readonly tag_name: string; readonly target_commitish: string; readonly draft: boolean; readonly prerelease: boolean; readonly body: string | null; readonly html_url: string; readonly assets: readonly Asset[] };
export type Run = { readonly id: number; readonly display_title: string; readonly status: string; readonly conclusion: string | null; readonly html_url: string };

export type GitHub = ReturnType<typeof github>;

/** `api` and `uploads`: https://api.github.com and https://uploads.github.com, or a test's own. */
export function github({ api, uploads, repo, token }: { readonly api: string; readonly uploads: string; readonly repo: string; readonly token: string }) {
	const headers = { authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28", "user-agent": "pi-term" };
	const unreached = (error: unknown) => {
		throw new Error(`GitHub could not be reached (${reasonOf(error)})`, { cause: error });
	};
	const refused = (status: number, method: string, path: string, answer: string) => Object.assign(new Error(`GitHub answered ${status} to ${method} ${path}: ${answer.slice(0, 300)}`), { status });

	async function ask(method: string, path: string, { body, accept = "application/vnd.github+json" }: { readonly body?: string; readonly accept?: string } = {}): Promise<Response> {
		const response = await fetch(`${api}/repos/${repo}${path}`, {
			method,
			body,
			// An asset is answered with an address that must not be sent the token.
			redirect: "manual",
			headers: { ...headers, accept, ...(body !== undefined && { "content-type": "application/json" }) },
			signal: AbortSignal.timeout(60_000),
		}).catch(unreached);
		if (response.status >= 400) throw refused(response.status, method, path, await response.text());
		return response;
	}
	const json = async <T>(method: string, path: string, body?: unknown) => (await (await ask(method, path, body === undefined ? {} : { body: JSON.stringify(body) })).json()) as T;

	const release = (id: number) => json<GitHubRelease>("GET", `/releases/${id}`);
	/** For what makes a release of a commit: the one 404 whose reason GitHub doesn't give. */
	const aimed = (answer: Promise<GitHubRelease>) =>
		answer.catch((error: Error & { status?: number }) => {
			if (error.status === 404) error.message += "\nIf the workflows on main changed since this commit, gh's token needs the workflow scope: gh auth refresh -s workflow. Then run this again";
			throw error;
		});
	async function mustBeDraft(id: number): Promise<void> {
		if (!(await release(id)).draft) throw new Error("that release is published, and stays");
	}
	/** The address GitHub gives an asset out at, for a few minutes, to anyone who has it. */
	async function link(asset: number): Promise<string> {
		const address = (await ask("GET", `/releases/assets/${asset}`, { accept: "application/octet-stream" })).headers.get("location");
		if (address === null) throw new Error("GitHub gave no address for a release's file");
		return address;
	}

	return {
		release,
		link,
		/** Every release, drafts too. */
		async releases(): Promise<GitHubRelease[]> {
			const all: GitHubRelease[] = [];
			for (let page = 1; ; page++) {
				const some = await json<GitHubRelease[]>("GET", `/releases?per_page=100&page=${page}`);
				all.push(...some);
				if (some.length < 100) return all;
			}
		},
		/** The commit a tag names, or undefined without such a tag. */
		async tag(name: string): Promise<string | undefined> {
			try {
				return (await json<{ object: { sha: string } }>("GET", `/git/ref/tags/${name}`)).object.sha;
			} catch (error) {
				if ((error as { status?: number }).status === 404) return undefined;
				throw error;
			}
		},
		createDraft: (tag: string, commit: string, title: string, body: string, prerelease: boolean) =>
			aimed(json("POST", "/releases", { tag_name: tag, target_commitish: commit, name: title, body, draft: true, prerelease, make_latest: "false" })),
		/** Never a published one. */
		async deleteDraft(id: number): Promise<void> {
			await mustBeDraft(id);
			await ask("DELETE", `/releases/${id}`);
		},
		/** "latest" stays with the release that has it. */
		publish: (id: number, tag: string, commit: string, prerelease: boolean) => aimed(json("PATCH", `/releases/${id}`, { tag_name: tag, target_commitish: commit, draft: false, prerelease, make_latest: "false" })),
		/** Not with fetch, which gives up when no answer came after 5 minutes, though the file is still on its way. */
		async upload(id: number, name: string, data: Uint8Array<ArrayBuffer>): Promise<void> {
			const path = `/releases/${id}/assets?name=${encodeURIComponent(name)}`;
			const url = `${uploads}/repos/${repo}${path}`;
			const [status, answer] = await new Promise<IncomingMessage>((done, fail) => {
				const sending = (url.startsWith("https:") ? https : http)(url, { method: "POST", agent: false, timeout: IDLE_MS, headers: { ...headers, "content-type": "application/octet-stream", "content-length": data.length } }, done);
				sending.once("timeout", () => sending.destroy(new Error("the upload stood still")));
				pipeline(Readable.from(parts(data)), sending).catch(fail);
				sending.once("error", fail);
			})
				.then(async (response) => [response.statusCode!, await text(response)] as const)
				.catch(unreached);
			if (status >= 300) throw refused(status, "POST", path, answer);
		},
		/** Never one of a published release. */
		async deleteAsset(id: number, asset: number): Promise<void> {
			await mustBeDraft(id);
			await ask("DELETE", `/releases/assets/${asset}`);
		},
		async download(asset: number): Promise<Buffer> {
			const response = await fetch(await link(asset), { signal: AbortSignal.timeout(60 * 60_000) });
			if (!response.ok) throw new Error(`a release's file could not be downloaded: HTTP ${response.status}`);
			return Buffer.from(await response.arrayBuffer());
		},
		/** Starts a workflow as it is on main. */
		async dispatch(workflow: string, inputs: Record<string, string>): Promise<void> {
			await ask("POST", `/actions/workflows/${workflow}/dispatches`, { body: JSON.stringify({ ref: "main", inputs }) });
		},
		/** The workflow's runs that were started so, newest first. */
		runs: async (workflow: string) => (await json<{ workflow_runs: Run[] }>("GET", `/actions/workflows/${workflow}/runs?event=workflow_dispatch&per_page=100`)).workflow_runs,
	};
}

function* parts(data: Uint8Array) {
	for (let at = 0; at < data.length; at += 65_536) yield data.subarray(at, at + 65_536);
}

/** `owner/name` of the GitHub repository this checkout's origin is. */
export function repoOf(origin: string): string {
	const [, repo] = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(origin.trim()) ?? [];
	if (repo === undefined) throw new Error(`origin is not a GitHub repository: ${origin.trim()}`);
	return repo;
}
