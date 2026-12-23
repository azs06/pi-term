import { expect, it } from "vitest";
import { artifactsExtension, DEFAULT_BRANCH } from "../src/artifacts/repos.ts";

/**
 * A fake Artifacts namespace: the parts of the binding the tool uses, over an in-memory tree, so the read paths,
 * guards, and error mapping are checked without the real service (which the local workerd has no binding for).
 */

type Commit = { hash: string; message: string; author: string; at: number };
type Repo = {
	name: string;
	description: string | null;
	branch: string;
	files: Map<string, string>;
	commits: Commit[];
	tokens: string[];
	branches: Map<string, { commits: Commit[]; files: Map<string, string> }>;
	reads: string[];
};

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
		// As the binding: a ref is a branch or a full commit id (never a shortened one), and history starts at it.
		async log(opts: { ref?: string; limit?: number } = {}) {
			const limit = opts.limit ?? 50;
			const ref = opts.ref ?? repo.branch;
			const other = repo.branches.get(ref);
			if (other === undefined && ref !== repo.branch && !repo.commits.some((c) => c.hash === ref)) throw artifactsError("NOT_FOUND");
			const from = Math.max(0, repo.commits.findIndex((c) => c.hash === ref));
			return (other?.commits ?? repo.commits.slice(from)).slice(0, limit).map((c) => ({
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
		async readFile({ ref, path }: { ref: string; path: string }) {
			repo.reads.push(ref);
			const other = [...repo.branches.values()].find((branch) => branch.commits.some((c) => c.hash === ref));
			const body = (other?.files ?? repo.files).get(path);
			if (body === undefined) return null;
			return new Blob([body], { type: "text/plain; charset=utf-8" });
		},
		[Symbol.dispose]() {},
	});

	const namespace = {
		async list({ limit = 50, cursor }: { limit?: number; cursor?: string } = {}) {
			const all = [...repos.values()].map((repo) => ({
				name: repo.name,
				description: repo.description,
				defaultBranch: repo.branch,
				createdAt: "2026-10-01T00:00:00.000Z",
				updatedAt: "2026-10-02T00:00:00.000Z",
				lastPushAt: repo.commits.length ? "2026-10-02T00:00:00.000Z" : null,
			}));
			const from = cursor === undefined ? 0 : Number(cursor);
			const page = all.slice(from, from + limit);
			return { repos: page as never, total: all.length, ...(from + limit < all.length && { cursor: String(from + limit) }) };
		},
		async create(name: string, opts: { description?: string; setDefaultBranch?: string } = {}) {
			if (repos.has(name)) throw artifactsError("ALREADY_EXISTS");
			repos.set(name, { name, description: opts.description ?? null, branch: opts.setDefaultBranch ?? "main", files: new Map(), commits: [], tokens: [], branches: new Map(), reads: [] });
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
			const repo: Repo = { name, description, branch: DEFAULT_BRANCH, files: new Map(), commits: [], tokens: [], branches: new Map(), reads: [] };
			for (const [path, body] of Object.entries(files)) add(repo, path, body);
			if (Object.keys(files).length) commit(repo, "first commit");
			repos.set(name, repo);
			return repo;
		},
		repos,
		tokenDetail,
	};
}

type ToolResult = { output: { text: string }[]; isError?: boolean };

const run = (binding: ReturnType<typeof fakeArtifacts>["namespace"], args: object, writes = true): Promise<ToolResult> => {
	const tool = artifactsExtension(binding as unknown as Artifacts, { writes, approvals: writes }).tools![0] as unknown as { execute: (args: object, api: object) => Promise<ToolResult> };
	return tool.execute(args, { conversationId: "root" });
};

const body = async (result: ToolResult) => result.output[0]!.text;

it("lists no repos, then creates one and gives its clone URL, never the real remote or a token", async () => {
	const fake = fakeArtifacts();
	expect(await body(await run(fake.namespace, { action: "list" }))).toContain("No repos yet");

	const created = await body(await run(fake.namespace, { action: "create", name: "web-scrape", description: "page dumps" }));
	expect(created).toContain("Created web-scrape");
	expect(created).toContain("git clone https://artifacts.pi-term/web-scrape.git");
	expect(created).not.toContain("artifacts.cloudflare.net");
	expect(created).not.toContain("art_v2_creation_secret");
	const info = await body(await run(fake.namespace, { action: "info", name: "web-scrape" }));
	expect(info).toContain("Clone: git clone https://artifacts.pi-term/web-scrape.git");
	expect(info).not.toContain("artifacts.cloudflare.net");

	const listed = await body(await run(fake.namespace, { action: "list" }));
	expect(listed).toContain("web-scrape — page dumps");
});

it("pages through a long list with its cursor", async () => {
	const fake = fakeArtifacts();
	for (let i = 0; i < 5; i++) fake.seed(`r${i}`, {});
	const first = await body(await run(fake.namespace, { action: "list", limit: 2 }));
	expect(first).toContain("5 repos, 2 on this page");
	expect(first).toContain('cursor "2"');
	const last = await body(await run(fake.namespace, { action: "list", limit: 2, cursor: "4" }));
	expect(last).toContain("r4");
	expect(last).not.toContain("cursor");
	expect(await body(await run(fake.namespace, { action: "list", cursor: "9" }))).toBe("No more repos.");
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
	expect(result).toContain(`at main (${"0".padStart(40, "a")}, first commit)`); // seeded commit hash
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
	expect(log).toContain("1 commit on main");
	expect(log).toContain("Md. Atiquzzaman Soikat");

	await run(fake.namespace, { action: "create", name: "empty" });
	const empty = await run(fake.namespace, { action: "log", name: "empty" });
	expect(await body(empty)).toContain("No commits on main yet");
	expect(empty.isError).toBeUndefined();
	// A count is a whole number of at least one.
	expect(await body(await run(fake.namespace, { action: "log", name: "log", limit: 0 }))).toContain("1 commit on main");
});

it("takes back every commit id log and info list, so an older version can be read", async () => {
	const fake = fakeArtifacts();
	const repo = fake.seed("history", { "issues.md": "x" });
	repo.commits.unshift({ hash: "cf0be0c".padEnd(40, "1"), message: "second commit", author: "Md. Atiquzzaman Soikat", at: 1_700_000_100 });
	const log = await body(await run(fake.namespace, { action: "log", name: "history" }));
	const listed = [...log.matchAll(/^([0-9a-f]{40}) /gm)].map((match) => match[1]!);
	expect(listed).toEqual(repo.commits.map((each) => each.hash));
	expect((await body(await run(fake.namespace, { action: "info", name: "history" }))).match(/^ {2}[0-9a-f]{40} /gm)).toHaveLength(2);

	const older = listed[1]!;
	const read = await run(fake.namespace, { action: "read", name: "history", path: "issues.md", ref: older });
	expect(read.isError).toBeUndefined();
	expect(await body(read)).toContain(`at commit (${older}, first commit)`);
	expect(repo.reads.at(-1)).toBe(older);
	expect(await body(await run(fake.namespace, { action: "tree", name: "history", ref: older }))).toContain("file issues.md");
	expect(await body(await run(fake.namespace, { action: "log", name: "history", ref: older }))).toContain("1 commit on");

	// A shortened id resolves to no commits in the binding: the answer says what to pass instead.
	for (const ref of ["cf0be0c", "main~9"]) {
		repo.branches.set(ref, { commits: [], files: new Map() });
		const short = await run(fake.namespace, { action: "read", name: "history", path: "issues.md", ref });
		expect(short.isError).toBe(true);
		expect(await body(short)).toContain(`No branch, tag, or commit ${ref} in history. A commit is named by its full 40-character id`);
	}
});

it("has no way to hand out a token", async () => {
	const fake = fakeArtifacts();
	fake.seed("secrets", { "notes.md": "hi" });
	const result = await run(fake.namespace, { action: "token", name: "secrets" });
	expect(await body(result)).toContain("unknown action token");
	expect(result.isError).toBe(true);
	expect(fake.tokenDetail).toEqual([]);
	const tool = artifactsExtension(fake.namespace as unknown as Artifacts, { writes: true, approvals: true }).tools![0] as unknown as { description: string };
	expect(tool.description).not.toMatch(/extraHeader|Bearer/i);
});

it("keeps the notes repo out of the agent's hands, but readable", async () => {
	const fake = fakeArtifacts();
	fake.seed("notes", { "inbox.md": "- milk" });
	const gone = await run(fake.namespace, { action: "delete", name: "notes" });
	expect(await body(gone)).toContain("not the agent's to delete");
	expect(gone.isError).toBe(true);
	expect(fake.repos.has("notes")).toBe(true);
	expect(await body(await run(fake.namespace, { action: "create", name: "notes" }))).toContain("not the agent's to create");
	expect(await body(await run(fake.namespace, { action: "read", name: "notes", path: "inbox.md" }))).toContain("- milk");
});

it("only reads when writes are off (no approvals, or a helper)", async () => {
	const fake = fakeArtifacts();
	fake.seed("keep", { "a.md": "x" });
	const tool = artifactsExtension(fake.namespace as unknown as Artifacts, { writes: false, approvals: false }).tools![0] as unknown as { description: string; parameters: { properties: { action: { anyOf: { const: string }[] } } } };
	expect(tool.parameters.properties.action.anyOf.map((a) => a.const)).toEqual(["list", "info", "tree", "read", "log"]);
	expect(tool.description).not.toContain("create and delete");
	expect(tool.description).toContain("a push is refused");
	for (const action of ["create", "delete"]) {
		const refused = await run(fake.namespace, { action, name: "keep" }, false);
		expect(await body(refused)).toContain("only reads are");
		expect(refused.isError).toBe(true);
	}
	expect(fake.repos.has("keep")).toBe(true);
	expect(await body(await run(fake.namespace, { action: "read", name: "keep", path: "a.md" }, false))).toContain("x");
});

it("reads a file at the ref asked for, labelled with that ref's commit", async () => {
	const fake = fakeArtifacts();
	const repo = fake.seed("multi", { "a.md": "on main" });
	repo.branches.set("feature", { commits: [{ hash: "f".repeat(40), message: "feature work", author: "t", at: 1_700_000_100 }], files: new Map([["a.md", "on feature"]]) });
	const result = await body(await run(fake.namespace, { action: "read", name: "multi", path: "a.md", ref: "feature" }));
	expect(result).toContain("on feature");
	expect(result).toContain(`at feature (${"f".repeat(40)}, feature work)`);
	expect(result).not.toContain("main");
	// The file is read at the commit the label names, not at a branch that may move in between.
	expect(repo.reads.at(-1)).toBe("f".repeat(40));
	const log = await body(await run(fake.namespace, { action: "log", name: "multi", ref: "feature" }));
	expect(log).toContain("on feature");
	expect(log).toContain("feature work");
});

it("tells a missing ref from a missing repo, and a mistyped one from an empty branch", async () => {
	const fake = fakeArtifacts();
	const repo = fake.seed("p", { "a.txt": "x" });
	// A binding that answers an unknown ref with no commits rather than NOT_FOUND.
	repo.branches.set("mian", { commits: [], files: new Map() });
	for (const action of ["log", "tree", "read"]) {
		const typo = await run(fake.namespace, { action, name: "p", path: "a.txt", ref: "mian" });
		expect(await body(typo)).toBe("No branch, tag, or commit mian in p.");
		expect(typo.isError).toBe(true);
	}
	const missing = await run(fake.namespace, { action: "read", name: "p", path: "a.txt", ref: "nope" });
	expect(await body(missing)).toBe("Nothing at nope:a.txt in p.");
	expect(missing.isError).toBe(true);
});

it("reads text with terminal colours, and refuses binary", async () => {
	const fake = fakeArtifacts();
	fake.seed("logs", { "run.log": "\u001b[31mred\u001b[0m line\n", "blob.bin": "\u0000\u0001\u0002" });
	expect(await body(await run(fake.namespace, { action: "read", name: "logs", path: "run.log" }))).toContain("red");
	expect(await body(await run(fake.namespace, { action: "read", name: "logs", path: "blob.bin" }))).toContain("is not text");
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
