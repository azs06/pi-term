import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { WORKSPACE_FOLDER } from "../runner/protocol.ts";
import { NOTES_REPO, REPO_NAME } from "./names.ts";

export { NOTES_REPO, REPO_NAME };

/**
 * Versioned repos on Cloudflare Artifacts (src/index.ts `ARTIFACTS`), beyond the `notes` repo every machine syncs
 * through (src/agent-do.ts `artifactsNotes`): the agent creates a repo per project or per run and keeps files there,
 * so work survives a restarted cloud machine (`~/cloud` is kept as a tarball; anything outside it was gone) and is
 * readable from the AgentDO without a machine at all, since the binding answers in the Worker.
 *
 * Everything here reads through the binding: list, describe, browse a tree, read a file at a ref, and read the log.
 * Creating and deleting a repo are the write side. Clones and pushes are ordinary git on a machine, to
 * `https://artifacts.pi-term/<repo>.git`: the runner sends that to the Worker, which adds a credential for each request
 * (src/artifacts/git-proxy.ts), so no token ever reaches the model, the chat, an approval, or a notification.
 */

/** The default branch a repo the agent creates gets, matching the notes repo. */
export const DEFAULT_BRANCH = "main";
/** Where the agent's git finds a repo; the runner forwards this host to the Worker (runner/git-proxy.ts). */
export const ARTIFACTS_GIT_BASE = "https://artifacts.pi-term/";
/** Reading a file at a ref caps out here; a larger blob is reported, not truncated silently. */
const MAX_READ_BYTES = 256 * 1024;

const READS = ["list", "info", "tree", "read", "log"] as const;
const WRITES = ["create", "delete"] as const;

function parameters(writes: boolean) {
	const actions = writes ? [...READS, ...WRITES] : [...READS];
	return Type.Object({
		action: Type.Union(
			actions.map((action) => Type.Literal(action)),
			{ description: `list repos; info about one (with its clone URL); tree (browse a directory); read a file; log (recent commits)${writes ? "; create one; delete one" : ""}` },
		),
		name: Type.Optional(Type.String({ description: "the repo's name: letters, digits, dots, hyphens, underscores (at most 64)", pattern: REPO_NAME.source })),
		description: Type.Optional(Type.String({ description: "create: what the repo is for" })),
		path: Type.Optional(Type.String({ description: "tree/read: a path inside the repo; tree defaults to the root. read needs a file path" })),
		ref: Type.Optional(Type.String({ description: "tree/read/log: a branch, tag, or full 40-character commit id (as log and info list them); defaults to the repo's default branch" })),
		limit: Type.Optional(Type.Number({ description: "list/log: how many to return (list defaults to 50, at most 200; log defaults to 20, at most 100)" })),
		cursor: Type.Optional(Type.String({ description: "list: the cursor a previous list gave, for its next page" })),
	});
}

type ArtifactsBinding = Artifacts;
type RepoHandle = Awaited<ReturnType<ArtifactsBinding["get"]>>;
type Commit = Awaited<ReturnType<RepoHandle["log"]>>[number];

function text(value: string, isError = false) {
	return { output: [{ type: "text" as const, text: value }], ...(isError && { isError: true }) };
}

function sizeOf(size: number): string {
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
	return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function clamp(value: number | undefined, fallback: number, max: number): number {
	return Number.isFinite(value) ? Math.min(Math.max(1, Math.floor(value!)), max) : fallback;
}

// Commit ids are given whole, here and in `info` and `log`: the binding resolves a ref that is a branch, a tag or a full
// id, never a shortened one, so a 7-character id could not be passed back.
/** The commit an answer is about, so contents are tied to the revision they were read at. */
const at = (ref: string, commit: Commit) => `at ${ref === commit.hash ? "commit" : ref} (${commit.hash}, ${commit.message.split("\n")[0]})`;

const cloneUrl = (name: string) => `${ARTIFACTS_GIT_BASE}${name}.git`;

/**
 * The agent's `artifact` tool: repos in the Artifacts namespace pi-term already holds. Reads are answered by the
 * binding, so they work with every machine asleep. `writes` adds create and delete; it is off without approvals (they
 * would run unasked) and for helpers, which only read.
 */
export function artifactsExtension(artifacts: ArtifactsBinding, { writes, approvals }: { writes: boolean; approvals: boolean }) {
	const artifact = defineTool({
		name: "artifact",
		description: [
			"Keep work in versioned repos on Cloudflare Artifacts, so it survives a restarted cloud machine and is readable with every machine asleep: a repo per project, or per long-running task.",
			"Reads (list, info, tree, read, log) answer straight from the store, no machine needed.",
			writes ? "create and delete wait for the user's approval, since the repo lives in their account." : "",
			approvals
				? `Files get in with plain git on a machine: git clone ${cloneUrl("<name>")}, commit, then git push as its own command, which waits for the user's approval like any push (a push from inside a script is refused).`
				: `Clone with git clone ${cloneUrl("<name>")} to work on a machine; pushing needs approvals, which are off here, so a push is refused.`,
			"The machine adds the credential on the way; there is no token to handle. If git cannot resolve artifacts.pi-term, that machine's runner predates this and needs updating.",
			`${NOTES_REPO} is the user's synced workspace: read it here, but work in ~/${WORKSPACE_FOLDER} instead of cloning it.`,
		]
			.filter(Boolean)
			.join(" "),
		parameters: parameters(writes),
		async execute(args) {
			const action = args.action as (typeof READS)[number] | (typeof WRITES)[number];
			if (!writes && (WRITES as readonly string[]).includes(action)) return text(`${action} is not available here: only reads are.`, true);
			if (![...READS, ...WRITES].includes(action)) return text(`unknown action ${action}: use ${[...READS, ...(writes ? WRITES : [])].join(", ")}`, true);
			if (action === "list") {
				try {
					const page = await artifacts.list({ limit: clamp(args.limit, 50, 200), ...(args.cursor !== undefined && { cursor: args.cursor }) });
					if (page.repos.length === 0) return text(args.cursor !== undefined ? "No more repos." : `No repos yet.${writes ? " Create one with create." : ""}`);
					const lines = page.repos.map((repo) => `${repo.name} — ${repo.description ?? "no description"} (default ${repo.defaultBranch}, updated ${repo.updatedAt.slice(0, 10)}${repo.lastPushAt === null ? ", never pushed" : ""})`);
					const more = page.cursor ? `\nMore: list again with cursor "${page.cursor}" for the next page.` : "";
					return text(`${page.total} ${page.total === 1 ? "repo" : "repos"}${page.cursor || args.cursor !== undefined ? `, ${page.repos.length} on this page` : ""}:\n${lines.join("\n")}${more}`);
				} catch (error) {
					return text(explain(error), true);
				}
			}
			if (args.name === undefined) return text(`${action} needs name`, true);
			const name = args.name;
			if (!REPO_NAME.test(name)) return text(`"${name}" is not a repo name: use letters, digits, dots, hyphens, underscores (at most 64).`, true);
			if (action === "create" || action === "delete") {
				if (name === NOTES_REPO) return text(`${NOTES_REPO} is the user's synced workspace; it is not the agent's to ${action}. Pick another name.`, true);
				try {
					if (action === "delete") {
						const deleted = await artifacts.delete(name);
						return deleted ? text(`Deleted ${name} and all its tokens.`) : text(`There is no repo ${name}.`, true);
					}
					const created = await artifacts.create(name, { setDefaultBranch: DEFAULT_BRANCH, ...(args.description !== undefined && { description: args.description }) });
					// The creation token is never shown: a machine's git gets its own, per request, from the Worker.
					return text(`Created ${created.name} (default branch ${created.defaultBranch}). Clone it on a machine with: git clone ${cloneUrl(created.name)}`);
				} catch (error) {
					return text(explain(error, name), true);
				}
			}

			let repo: RepoHandle;
			try {
				repo = await artifacts.get(name);
			} catch (error) {
				return text(explain(error, name), true);
			}
			using _repo = repo;
			const ref = args.ref;
			try {
				const info = await repo.info();
				const branch = ref ?? info.defaultBranch;
				if (action === "info") {
					const commits = await repo.log({ ref: info.defaultBranch, limit: 5 });
					const log = commits.map((commit) => `  ${commit.hash} ${commit.message.split("\n")[0]} — ${commit.author.name}, ${new Date(commit.committedAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`);
					return text(
						`${info.name}: ${info.description ?? "no description"}\nDefault branch ${info.defaultBranch}, created ${info.createdAt.slice(0, 10)}, last push ${info.lastPushAt ?? "never"}.\nClone: git clone ${cloneUrl(info.name)}\nRecent commits:\n${log.join("\n") || "  (none)"}`,
					);
				}
				// No commits at a ref the model named is a typo, not an empty branch.
				const hint = /^[0-9a-f]{4,39}$|[~^]/i.test(ref ?? "") ? " A commit is named by its full 40-character id, as log lists it: not a shortened one, nor with ~ or ^." : "";
				const unknownRef = () => text(`No branch, tag, or commit ${ref} in ${info.name}.${hint}`, true);
				const named = ref !== undefined && ref !== info.defaultBranch;
				if (action === "log") {
					const commits = await repo.log({ ref: branch, limit: clamp(args.limit, 20, 100) });
					if (commits.length === 0) return named ? unknownRef() : text(`No commits on ${branch} yet.`);
					const lines = commits.map((commit) => `${commit.hash} ${new Date(commit.committedAt * 1000).toISOString().slice(0, 16).replace("T", " ")} ${commit.author.name} <${commit.author.email}> — ${commit.message.split("\n")[0]}`);
					return text(`${commits.length} ${commits.length === 1 ? "commit" : "commits"} on ${branch}, newest first:\n${lines.join("\n")}`);
				}
				// tree and read: resolve the ref to one commit first, so what is shown and what it is labelled agree.
				const commit = (await repo.log({ ref: branch, limit: 1 }))[0];
				if (commit === undefined) return named ? unknownRef() : text(`No commits on ${branch} yet, so there is nothing to ${action}.`, action === "read");
				const path = (args.path ?? "").replace(/^\/+|\/+$/g, "");
				if (action === "tree") {
					const picked = await descend(repo, commit.treeHash, path);
					if (picked === undefined) return text(`There is no directory ${path || "/"} in ${info.name} ${at(branch, commit)}.`, true);
					if (picked.length === 0) return text(`${info.name}/${path} is empty ${at(branch, commit)}.`);
					const lines = picked.map((entry) => `${entry.type === "tree" ? "dir" : "file"} ${entry.name}${entry.type === "exec" ? " (executable)" : ""}`);
					return text(`${info.name}/${path} ${at(branch, commit)}:\n${lines.join("\n")}`);
				}
				if (path === "") return text("read needs path: the file to read", true);
				const blob = await repo.readFile({ ref: commit.hash, path });
				if (blob === null) return text(`There is no file ${path} in ${info.name} ${at(branch, commit)}.`, true);
				if (blob.size > MAX_READ_BYTES) return text(`${path} is ${sizeOf(blob.size)}, over the ${sizeOf(MAX_READ_BYTES)} read limit. Clone the repo on a machine to work with it.`, true);
				const body = await blob.text();
				// Control characters a text file doesn't hold (tab, newlines, form feed, and ESC for terminal colours pass).
				if (/[\u0000-\u0008\u000e-\u001a\u001c-\u001f]/.test(body.slice(0, 4096))) {
					return text(`${path} (${sizeOf(blob.size)}) is not text (${blob.type || "unknown type"}); clone the repo on a machine to work with it.`, true);
				}
				return text(`${info.name}/${path} (${sizeOf(blob.size)}, ${blob.type || "unknown type"}) ${at(branch, commit)}:\n\n${body}`);
			} catch (error) {
				// The repo was found above, so a NOT_FOUND from here on is about the ref or path.
				return text(explain(error, name, `${ref ?? "the default branch"}${args.path ? `:${args.path}` : ""}`), true);
			}
		},
	});
	return defineExtension({ name: "artifacts", tools: [artifact] });
}

/** Walk a tree to a directory path (the root for ""), or undefined when any segment is missing or is a file. */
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

/**
 * The binding's errors, said plainly, so the model knows whether to retry, rename, or give up. `where` is set once
 * the repo is known to exist: a NOT_FOUND is then about the ref or path, not the repo.
 */
function explain(error: unknown, name = "the repo", where?: string): string {
	const code = (error as { code?: string } | undefined)?.code;
	if (code === "NOT_FOUND") return where === undefined ? `There is no repo ${name}.` : `Nothing at ${where} in ${name}.`;
	if (code === "ALREADY_EXISTS") return `The repo ${name} already exists; use list or info.`;
	if (code === "INVALID_REPO_NAME") return `"${name}" is not a repo name: letters, digits, dots, hyphens, underscores (at most 64).`;
	if (code === "CREATE_IN_PROGRESS" || code === "IMPORT_IN_PROGRESS" || code === "FORK_IN_PROGRESS") return `${name} is still being prepared; try again in a moment.`;
	if (code === "MEMORY_LIMIT") return `${name} is too large to read here; clone it on a machine.`;
	return error instanceof Error ? error.message : String(error);
}
