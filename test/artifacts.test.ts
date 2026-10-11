import { expect, it } from "vitest";
import { artifactsExtension, CLONE_TOKEN_TTL_S, DEFAULT_BRANCH } from "../src/artifacts/repos.ts";

/**
 * A fake Artifacts namespace: the parts of the binding the tool uses, over an in-memory tree, so the read paths,
 * guards, and error mapping are checked without the real service (which the local workerd has no binding for).
 */

type File = { path: string; body: string };
type Repo = { name: string; description: string | null; branch: string; files: Map<string, string>; commits: { hash: string; message: string; author: string; at: number }[]; tokens: string[] };

function artifactsError(code: string): Error {
	const error = new Error(`${code} from the binding`);
	(error as unknown as { code: string }).code = code;
	return error;
}

function fakeArtifacts() {
	const repos = new Map<string, Repo>();
	const tokenDetail: { scope: string; ttl: number }[] = [];

	const add = (repo: Repo, path: string, body: string) => repo.files.set(path, body);
	const commit = (repo: Repo, message: string) => {
		repo.commits.unshift({ hash: `${repo.commits.length}`.padStart(40, "a"), message, author: "Md. Atiquzzaman Soikat", at: 1_700_000_000 + repo.commits.length });
		return repo.commits[0]!;
	};

	const handle = (repo: Repo) => ({
		async info() {
			return {
				id: `id-${repo.name}`,
				name: repo.name,
				description: repo.description,
				defaultBranch: repo.branch,
				createdAt: "2026-10-01T00:00:00.000Z",
				updatedAt: "2026-10-02T00:00:00.000Z",
				lastPushAt: repo.commits.length ? "2026-10-02T00:00:00.000Z" : null,
				source: null,
				readOnly: false,
				remote: `https://acct.artifacts.cloudflare.net/git/pi-term/${repo.name}.git`,
			};
		},
		async createToken(scope: string, ttl: number) {
			tokenDetail.push({ scope, ttl });
			const plaintext = `art_v2_${repo.name}_secret`;
			repo.tokens.push(plaintext);
			return { id: "tok", plaintext, scope: scope as "read" | "write", expiresAt: "2026-10-11T20:00:00.000Z" };
		},
		async log(opts: { ref?: string; limit?: number } = {}) {
			const limit = opts.limit ?? 50;
			return repo.commits.slice(0, limit).map((c) => ({
				hash: c.hash,
				treeHash: `${c.hash}-tree`,
				message: c.message,
				author: { name: c.author, email: "user@example.com" },
				committer: { name: c.author, email: "user@example.com" },
				parents: [],
				authoredAt: c.at,
				committedAt: c.at,
			}));
		},
		async readTree(hash: string) {
			if (!hash.endsWith("-tree")) return null;
			// One level, derived from the paths under the directory the hash stands for.
			const prefix = hash.slice(0, -"-tree".length);
			const dir = prefix === repo.commits.at(-1)?.hash ? "" : `${prefix}/`;
			const seen = new Map<string, "tree" | "blob">();
			for (const path of repo.files.keys()) {
				if (!path.startsWith(dir)) continue;
				const rest = path.slice(dir.length);
				if (rest === "") continue;
				const [head, ...tail] = rest.split("/");
				seen.set(head!, tail.length === 0 ? "blob" : "tree");
			}
			return [...seen].map(([name, type]) => ({ name, mode: type === "tree" ? "40000" : "100644", hash: `${dir}${name}-obj`, type }));
		},
		async readFile({ path }: { ref: string; path: string }) {
			const body = repo.files.get(path);
			if (body === undefined) return null;
			return new Blob([body], { type: "text/plain; charset=utf-8" });
		},
		[Symbol.dispose]() {},
	});

	const namespace = {
		async list() {
			const list = [...repos.values()].map((repo) => ({
				name: repo.name,
				description: repo.description,
				defaultBranch: repo.branch,
				createdAt: "2026-10-01T00:00:00.000Z",
				updatedAt: "2026-10-02T00:00:00.000Z",
				lastPushAt: repo.commits.length ? "2026-10-02T00:00:00.000Z" : null,
			}));
			return { repos: list as never, total: list.length };
		},
		async create(name: string, opts: { description?: string; setDefaultBranch?: string } = {}) {
			if (repos.has(name)) throw artifactsError("ALREADY_EXISTS");
			repos.set(name, { name, description: opts.description ?? null, branch: opts.setDefaultBranch ?? "main", files: new Map(), commits: [], tokens: [] });
			return { id: `id-${name}`, name, description: opts.description ?? null, defaultBranch: opts.setDefaultBranch ?? "main", remote: `https://acct.artifacts.cloudflare.net/git/pi-term/${name}.git`, token: "art_v2_creation_secret" };
		},
		async get(name: string) {
			const repo = repos.get(name);
			if (repo === undefined) throw artifactsError("NOT_FOUND");
			return handle(repo) as never;
		},
		async delete(name: string) {
			return repos.delete(name);
		},
	};

	return {
		namespace,
		seed(name: string, files: Record<string, string>, description = "a repo") {
			const repo: Repo = { name, description, branch: DEFAULT_BRANCH, files: new Map(), commits: [], tokens: [] };
			for (const [path, body] of Object.entries(files)) add(repo, path, body);
			if (Object.keys(files).length) commit(repo, "first commit");
			repos.set(name, repo);
			return repo;
		},
		repos,
		tokenDetail,
	};
}

type ToolResult = { content: { text: string }[]; isError?: boolean };

const run = (binding: ReturnType<typeof fakeArtifacts>["namespace"], args: object): Promise<ToolResult> => {
	const tool = artifactsExtension(binding as unknown as Artifacts).tools![0] as unknown as { execute: (args: object, api: object) => Promise<ToolResult> };
	return tool.execute(args, { conversationId: "root" });
};

const body = async (result: ToolResult) => result.content[0]!.text;

it("lists no repos, then creates one and reports its remote", async () => {
	const fake = fakeArtifacts();
	expect(await body(await run(fake.namespace, { action: "list" }))).toContain("No repos yet");

	const created = await body(await run(fake.namespace, { action: "create", name: "web-scrape", description: "page dumps" }));
	expect(created).toContain("Created web-scrape");
	expect(created).toContain("git/pi-term/web-scrape.git");
	expect(created).not.toContain("art_v2_creation_secret");

	const listed = await body(await run(fake.namespace, { action: "list" }));
	expect(listed).toContain("web-scrape — page dumps");
});

it("refuses a bad repo name before it reaches the binding, and a repeat create says so", async () => {
	const fake = fakeArtifacts();
	expect(await body(await run(fake.namespace, { action: "create", name: "has space" }))).toContain("not a repo name");
	expect(await body(await run(fake.namespace, { action: "create" }))).toContain("needs name");
	await run(fake.namespace, { action: "create", name: "dup" });
	const again = await run(fake.namespace, { action: "create", name: "dup" });
	expect(await body(again)).toContain("already exists");
	expect(again.isError).toBe(true);
});

it("reads a file at the default branch, tied to the commit", async () => {
	const fake = fakeArtifacts();
	fake.seed("dumps", { "index.md": "# Hello\n", "sub/note.txt": "nested" });
	const result = await body(await run(fake.namespace, { action: "read", name: "dumps", path: "index.md" }));
	expect(result).toContain("dumps/index.md");
	expect(result).toContain("# Hello");
	expect(result).toContain("on main at aaaaaaa"); // seeded commit hash
	expect(result).toContain("first commit");
});

it("browses the root and a subdirectory, and reads a nested file", async () => {
	const fake = fakeArtifacts();
	fake.seed("proj", { "README.md": "hi", "src/main.ts": "export {}" });

	const root = await body(await run(fake.namespace, { action: "tree", name: "proj" }));
	expect(root).toContain("file README.md");
	expect(root).toContain("dir src");

	const nested = await body(await run(fake.namespace, { action: "read", name: "proj", path: "src/main.ts" }));
	expect(nested).toContain("export {}");

	const missing = await run(fake.namespace, { action: "tree", name: "proj", path: "nope" });
	expect(await body(missing)).toContain("no directory nope");
	expect(missing.isError).toBe(true);
});

it("lists commits newest first and reports an empty repo", async () => {
	const fake = fakeArtifacts();
	fake.seed("log", { "a.md": "x" });
	const log = await body(await run(fake.namespace, { action: "log", name: "log" }));
	expect(log).toContain("1 commits");
	expect(log).toContain("Md. Atiquzzaman Soikat");

	await run(fake.namespace, { action: "create", name: "empty" });
	const empty = await run(fake.namespace, { action: "log", name: "empty" });
	expect(await body(empty)).toContain("No commits");
});

it("mints a short-lived write token without ever printing a stray one into a listing", async () => {
	const fake = fakeArtifacts();
	fake.seed("secrets", { "notes.md": "hi" });
	const result = await body(await run(fake.namespace, { action: "token", name: "secrets" }));
	expect(result).toContain(`Bearer art_v2_secrets_secret`);
	expect(result).toContain("http.extraHeader");
	expect(result).toContain("secret");
	expect(fake.tokenDetail).toEqual([{ scope: "write", ttl: CLONE_TOKEN_TTL_S }]);
});

it("maps the binding's errors to plain words: no such repo, and a gone one", async () => {
	const fake = fakeArtifacts();
	const missing = await run(fake.namespace, { action: "info", name: "ghost" });
	expect(await body(missing)).toContain("no repo ghost");
	expect(missing.isError).toBe(true);

	fake.seed("temp", { "a": "1" });
	expect(await body(await run(fake.namespace, { action: "delete", name: "temp" }))).toContain("Deleted temp");
	expect(fake.repos.has("temp")).toBe(false);
	expect(await body(await run(fake.namespace, { action: "delete", name: "temp" }))).toContain("no repo temp");
});

it("reports a missing file and a path-less read rather than guessing", async () => {
	const fake = fakeArtifacts();
	fake.seed("p", { "a.txt": "x" });
	expect(await body(await run(fake.namespace, { action: "read", name: "p", path: "gone.txt" }))).toContain("no file gone.txt");
	expect(await body(await run(fake.namespace, { action: "read", name: "p" }))).toContain("read needs path");
});
