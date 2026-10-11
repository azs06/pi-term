import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";

/**
 * Versioned repos on Cloudflare Artifacts (src/index.ts `ARTIFACTS`), beyond the `notes` repo every machine syncs
 * through (src/agent-do.ts `artifactsNotes`): the agent creates a repo per project or per run and keeps files there,
 * so work survives a restarted cloud machine (`~/cloud` is kept as a tarball; anything outside it was gone) and is
 * readable from the AgentDO without a machine at all, since the binding answers in the Worker.
 *
 * Everything here reads through the binding: list, describe, browse a tree, read a file at a ref, and read the log.
 * Creating and deleting a repo, and minting a clone token for a machine, are the write side.
 */

/** The default branch a repo the agent creates gets, matching the notes repo. */
export const DEFAULT_BRANCH = "main";
/** A clone token a machine is handed: enough for one clone and push, and short-lived since it is passed around. */
export const CLONE_TOKEN_TTL_S = 60 * 60;
/** Reading a file at a ref caps out here; a larger blob is reported, not truncated silently. */
const MAX_READ_BYTES = 256 * 1024;
/** Repo names the binding accepts (its INVALID_REPO_NAME rule), as a pattern the model can see. */
const REPO_NAME = /^[A-Za-z0-9._-]{1,64}$/;

const Parameters = Type.Object({
	action: Type.Union(
		[
			Type.Literal("list"),
			Type.Literal("create"),
			Type.Literal("info"),
			Type.Literal("tree"),
			Type.Literal("read"),
			Type.Literal("log"),
			Type.Literal("token"),
			Type.Literal("delete"),
		],
		{ description: "list repos; create one; info about one; tree (browse a directory); read a file; log (recent commits); token (a short-lived clone credential for a machine); delete a repo" },
	),
	name: Type.Optional(Type.String({ description: "the repo's name, lower-case letters, digits, dots, hyphens, underscores", pattern: "^[A-Za-z0-9._-]{1,64}$" })),
	description: Type.Optional(Type.String({ description: "create: what the repo is for" })),
	path: Type.Optional(Type.String({ description: "tree/read: a path inside the repo; tree defaults to the root. read needs a file path" })),
	ref: Type.Optional(Type.String({ description: "read/log: a branch, tag, or commit id; defaults to the repo's default branch" })),
	limit: Type.Optional(Type.Number({ description: "list/log: how many to return (log defaults to 20, at most 100)" })),
});

type ArtifactsBinding = Artifacts;
type RepoHandle = Awaited<ReturnType<ArtifactsBinding["get"]>>;

function text(value: string, isError = false) {
	return { content: [{ type: "text" as const, text: value }], ...(isError && { isError: true }) };
}

/** A short, readable name for a blob read: the file's own name, so the model knows what it got. */
const baseName = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;

function sizeOf(size: number): string {
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
	return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** The commit the read is against, so a file's contents are tied to a revision in the answer. */
async function headLine(repo: RepoHandle): Promise<string> {
	const info = await repo.info();
	const [head] = await repo.log({ ref: info.defaultBranch, limit: 1 });
	return `on ${info.defaultBranch}${head === undefined ? "" : ` at ${head.hash.slice(0, 7)} (${head.message.split("\n")[0]})`}`;
}

/**
 * The agent's `artifact` tool: repos in the Artifacts namespace pi-term already holds. Reads are answered by the
 * binding, so they work with every machine asleep; `token` is how a machine gets its own clone of a repo, since the
 * binding's credentials are never written to disk (docs/cloud-sandbox.md, "Credentials never sit on disk").
 */
export function artifactsExtension(artifacts: ArtifactsBinding) {
	const artifact = defineTool({
		name: "artifact",
		description: `Keep work in versioned repos on Cloudflare Artifacts, so it survives a restarted cloud machine and is readable with every machine asleep: a repo per project, or per long-running task. Reads (list, info, tree, read, log) answer straight from the store, no machine needed, and need no approval. Writes are a git push to the repo's remote: create a repo, then \`token\` to get a short-lived credential for the machine you're on, and clone or push with it (keep it out of the file system: git -c "http.extraHeader=Authorization: Bearer <token>"). create, delete, and token wait for the user's approval, since the repo lives in their account. The namespace is private to the user. Tokens are secrets: never put one in a reply.`,
		parameters: Parameters,
		async execute(args) {
			const write = args.action === "create" || args.action === "delete";
			if (write && args.name === undefined) return text(`${args.action} needs name`, true);
			if (write && !REPO_NAME.test(args.name!)) return text(`"${args.name}" is not a repo name: use letters, digits, dots, hyphens, underscores (at most 64).`, true);
			try {
				if (args.action === "list") {
					const page = await artifacts.list({ limit: Math.min(args.limit ?? 50, 200) });
					if (page.repos.length === 0) return text("No repos yet. Create one with create.");
					const lines = page.repos.map((repo) => `${repo.name} — ${repo.description ?? "no description"} (default ${repo.defaultBranch}, updated ${repo.updatedAt.slice(0, 10)}${repo.lastPushAt === null ? ", never pushed" : ""})`);
					return text(`${page.total} ${page.total === 1 ? "repo" : "repos"}:\n${lines.join("\n")}`);
				}
				if (args.action === "create") {
					const created = await artifacts.create(args.name!, { setDefaultBranch: DEFAULT_BRANCH, ...(args.description !== undefined && { description: args.description }) });
					// The creation token is not shown: the machine gets its own, expiring one from `token`.
					return text(`Created ${created.name} (default branch ${created.defaultBranch}). Remote: ${created.remote}\nGet a clone credential with token, then push to it from the machine.`);
				}
				if (args.name === undefined) return text(`${args.action} needs name`, true);
				if (args.action === "delete") {
					const deleted = await artifacts.delete(args.name);
					return deleted ? text(`Deleted ${args.name} and all its tokens.`) : text(`There is no repo ${args.name}.`, true);
				}
				using repo = await artifacts.get(args.name);
				const info = await repo.info();
				if (args.action === "info") {
					const commits = await repo.log({ ref: info.defaultBranch, limit: 5 });
					const log = commits.map((commit) => `  ${commit.hash.slice(0, 7)} ${commit.message.split("\n")[0]} — ${commit.author.name}, ${new Date(commit.committedAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`);
					return text(
						`${info.name}: ${info.description ?? "no description"}\nDefault branch ${info.defaultBranch}, created ${info.createdAt.slice(0, 10)}, last push ${info.lastPushAt ?? "never"}.\nRemote: ${info.remote}\nRecent commits:\n${log.join("\n") || "  (none)"}`,
					);
				}
				if (args.action === "token") {
					const token = await repo.createToken("write", CLONE_TOKEN_TTL_S);
					return text(
						`Clone credential for ${info.name} (write, until ${token.expiresAt}):\n  git -c "http.extraHeader=Authorization: Bearer ${token.plaintext}" clone ${info.remote}\nPush the same way (the same header on push). This is a secret and it expires: don't write it to a file, a remote URL, or a reply, and don't echo it in tool output.`,
					);
				}
				if (args.action === "log") {
					const commits = await repo.log({ ref: args.ref ?? info.defaultBranch, limit: Math.min(args.limit ?? 20, 100) });
					if (commits.length === 0) return text(`No commits ${await headLine(repo)}.`, true);
					const lines = commits.map((commit) => `${commit.hash.slice(0, 7)} ${new Date(commit.committedAt * 1000).toISOString().slice(0, 16).replace("T", " ")} ${commit.author.name} <${commit.author.email}> — ${commit.message.split("\n")[0]}`);
					return text(`${commits.length} commits ${await headLine(repo)}:\n${lines.join("\n")}`);
				}
				const ref = args.ref ?? info.defaultBranch;
				const path = (args.path ?? "").replace(/^\/+|\/+$/g, "");
				if (args.action === "tree") {
					const commit = (await repo.log({ ref, limit: 1 }))[0];
					if (commit === undefined) return text(`No commits on ${ref} yet, so there is nothing to list.`, true);
					const entries = await repo.readTree(commit.treeHash);
					if (entries === null) return text(`Could not read the tree at ${commit.hash.slice(0, 7)}.`, true);
					const picked = path === "" ? entries : await descend(repo, commit.treeHash, path);
					if (picked === undefined) return text(`There is no directory ${path} in ${info.name} at ${ref}.`, true);
					if (picked.length === 0) return text(`${info.name}/${path} is empty at ${ref}.`);
					const lines = picked.map((entry) => `${entry.type === "tree" ? "dir" : "file"} ${entry.name}${entry.type === "exec" ? " (executable)" : ""}`);
					return text(`${info.name}/${path || ""} ${await headLine(repo)}:\n${lines.join("\n")}`);
				}
				if (args.action !== "read") return text(`unknown action ${args.action}`, true);
				if (path === "") return text("read needs path: the file to read", true);
				const blob = await repo.readFile({ ref, path });
				if (blob === null) return text(`There is no file ${path} in ${info.name} at ${ref}.`, true);
				if (blob.size > MAX_READ_BYTES) return text(`${path} is ${sizeOf(blob.size)}, over the ${sizeOf(MAX_READ_BYTES)} read limit. Get a clone credential with token and read it on a machine instead.`, true);
				const body = await blob.text();
				const binary = /[\u0000-\u0008\u000e-\u001f]/.test(body.slice(0, 4096));
				if (binary) return text(`${path} (${sizeOf(blob.size)}) is not text (${blob.type || "unknown type"}); get a clone credential with token to work with it on a machine.`, true);
				return text(`${info.name}/${path} (${sizeOf(blob.size)}, ${blob.type || "unknown type"}) ${await headLine(repo)}:\n\n${body}`);
			} catch (error) {
				return text(explain(error, args.name ?? "the repo"), true);
			}
		},
	});
	return defineExtension({ name: "artifacts", tools: [artifact] });
}

/** Walk a tree to a directory path, or undefined when any segment is missing or is a file. */
async function descend(repo: RepoHandle, root: string, path: string): Promise<ArtifactsTreeEntry[] | undefined> {
	let hash = root;
	for (const segment of path.split("/").filter(Boolean)) {
		const entries = await repo.readTree(hash);
		if (entries === null) return undefined;
		const next = entries.find((entry) => entry.name === segment);
		if (next === undefined || next.type !== "tree") return undefined;
		hash = next.hash;
	}
	return (await repo.readTree(hash)) ?? undefined;
}

/** The binding's errors, said plainly, so the model knows whether to retry, rename, or give up. */
function explain(error: unknown, what: string): string {
	const code = (error as { code?: string } | undefined)?.code;
	if (code === "NOT_FOUND") return `There is no repo ${what}.`;
	if (code === "ALREADY_EXISTS") return `The repo ${what} already exists; use list or info.`;
	if (code === "INVALID_REPO_NAME") return `"${what}" is not a repo name: letters, digits, dots, hyphens, underscores (at most 64).`;
	if (code === "CREATE_IN_PROGRESS" || code === "IMPORT_IN_PROGRESS" || code === "FORK_IN_PROGRESS") return `${what} is still being prepared; try again in a moment.`;
	if (code === "MEMORY_LIMIT") return `${what} is too large to read here; get a clone credential with token.`;
	return error instanceof Error ? error.message : String(error);
}
