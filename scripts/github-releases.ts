/**
 * What release-sign.ts asks of GitHub, about one repository. Nothing it answers is trusted: it holds what was uploaded,
 * and is compared with that.
 */
import { reasonOf } from "../runner/pair.ts";

export type Asset = { readonly id: number; readonly name: string; readonly size: number; readonly state: string; readonly digest?: string | null };
export type GitHubRelease = { readonly id: number; readonly tag_name: string; readonly target_commitish: string; readonly draft: boolean; readonly body: string | null; readonly html_url: string; readonly assets: readonly Asset[] };
export type Run = { readonly id: number; readonly display_title: string; readonly status: string; readonly conclusion: string | null; readonly html_url: string };

export type GitHub = ReturnType<typeof github>;

/** `api` and `uploads`: https://api.github.com and https://uploads.github.com, or a test's own. */
export function github({ api, uploads, repo, token }: { readonly api: string; readonly uploads: string; readonly repo: string; readonly token: string }) {
	async function ask(method: string, path: string, { base = api, body, type = "application/json", accept = "application/vnd.github+json" }: { readonly base?: string; readonly body?: string | Uint8Array<ArrayBuffer>; readonly type?: string; readonly accept?: string } = {}): Promise<Response> {
		const response = await fetch(`${base}/repos/${repo}${path}`, {
			method,
			body,
			// An asset is answered with an address that must not be sent the token.
			redirect: "manual",
			headers: { authorization: `Bearer ${token}`, accept, "x-github-api-version": "2022-11-28", ...(body !== undefined && { "content-type": type }) },
			signal: AbortSignal.timeout(15 * 60_000),
		}).catch((error: unknown) => {
			throw new Error(`GitHub could not be reached (${reasonOf(error)})`, { cause: error });
		});
		if (response.status >= 400) throw Object.assign(new Error(`GitHub answered ${response.status} to ${method} ${path}: ${(await response.text()).slice(0, 300)}`), { status: response.status });
		return response;
	}
	const json = async <T>(method: string, path: string, body?: unknown) => (await (await ask(method, path, body === undefined ? {} : { body: JSON.stringify(body) })).json()) as T;

	const release = (id: number) => json<GitHubRelease>("GET", `/releases/${id}`);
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
			json<GitHubRelease>("POST", "/releases", { tag_name: tag, target_commitish: commit, name: title, body, draft: true, prerelease, make_latest: "false" }),
		/** Never a published one. */
		async deleteDraft(id: number): Promise<void> {
			if (!(await release(id)).draft) throw new Error("that release is published, and stays");
			await ask("DELETE", `/releases/${id}`);
		},
		/** "latest" stays with the release that has it. */
		publish: (id: number) => json<GitHubRelease>("PATCH", `/releases/${id}`, { draft: false, make_latest: "false" }),
		async upload(id: number, name: string, data: Uint8Array<ArrayBuffer>): Promise<void> {
			await ask("POST", `/releases/${id}/assets?name=${encodeURIComponent(name)}`, { base: uploads, body: data, type: "application/octet-stream" });
		},
		async deleteAsset(asset: number): Promise<void> {
			await ask("DELETE", `/releases/assets/${asset}`);
		},
		async download(asset: number): Promise<Buffer> {
			const response = await fetch(await link(asset), { signal: AbortSignal.timeout(15 * 60_000) });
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

/** `owner/name` of the GitHub repository this checkout's origin is. */
export function repoOf(origin: string): string {
	const [, repo] = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(origin.trim()) ?? [];
	if (repo === undefined) throw new Error(`origin is not a GitHub repository: ${origin.trim()}`);
	return repo;
}
