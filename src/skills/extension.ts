import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { decodeExactUtf8, SKILLS_DIR, type SkillSummary, WORKSPACE_FOLDER } from "../runner/protocol.ts";
import { importSkillsFromGitHub, type GitHubFetchOptions } from "./import.ts";
import {
	checkSkillFilePath,
	checkSlug,
	MAX_SKILL_BODY_BYTES,
	MAX_SKILL_DESCRIPTION,
	MAX_SKILL_NAME,
	SkillConflictError,
	type SkillFileInput,
	SkillInputError,
	type SkillRecord,
	type SkillsStore,
} from "./store.ts";

/**
 * The `skills` extension: injects each conversation's allowed skills into its prompt and provides:
 * - `read_skill`: read a skill's full `SKILL.md` or any supporting file (`references/`, `scripts/`, etc.) straight from
 *   PiTerm's store — works even for dedicated agents without `coding-tools` or when every machine is asleep.
 * - `manage_skill`: create, update, delete, or import skills (Main & non-scout agents only; fails closed when approvals
 *   are off; every write waits for user approval on a card showing full content, and GitHub imports bind approval to
 *   the immutable commit SHA and contentHash).
 */

const MAX_READ_SKILL_CHARS = 100_000;
const MAX_APPROVAL_CARD_CHARS = 95_000;
const out = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], ...(isError && { isError: true }) });

export type ConversationSkillAccess = {
	/** Live stored skills this conversation is allowed to see and read. */
	readonly skills: readonly SkillRecord[];
	/**
	 * Legacy workspace-reported summaries not yet managed in SQLite (from an older runner without `skillsSync`).
	 * Caller MUST already exclude every slug present in `pt_skills` (including private skills and tombstones).
	 */
	readonly legacy?: readonly SkillSummary[];
	/** Whether this conversation may propose/save/delete/import skills via `manage_skill` (false for scouts, temp, helpers). */
	readonly canManage: boolean;
	/** Whether this conversation is restricted to managing only its own assigned skills (true for dedicated agents in selected/none mode). */
	readonly manageScoped?: boolean;
	/** Whether this conversation has machine/filesystem tools (`coding-tools`), so workspace paths are relevant. */
	readonly hasMachine: boolean;
	/** True when this conversation is explicitly forbidden from seeing any skills (`skillMode: "none"` or scout with none assigned). */
	readonly disabled?: boolean;
};

export type SkillsExtensionDeps = {
	readonly store: () => SkillsStore;
	readonly accessFor: (conversationId: ConversationId) => ConversationSkillAccess | Promise<ConversationSkillAccess>;
	readonly workspace?: () => string;
	readonly onChanged?: () => void;
	readonly onDeleted?: (slug: string) => void;
	readonly onAgentCreatedSkill?: (conversationId: ConversationId, slug: string) => void;
	/** Whether user approvals are enabled. `manage_skill` writes fail closed when false. */
	readonly approvalsEnabled: () => boolean;
	/** Whether the current run read untrusted external input (blocks blind external fetches in `import_github`). */
	readonly isUntrusted?: (conversationId: ConversationId) => boolean | Promise<boolean>;
	/** Required approval gate for external GitHub imports, bound to the fetched package's `digest` (contentHash). */
	readonly approveImport: (
		conversationId: ConversationId,
		taskId: string,
		what: string,
		detail: string,
		digest: string,
		context: Context,
	) => Promise<"approved" | "denied" | "timed-out">;
	readonly githubOptions?: (url: string) => Promise<GitHubFetchOptions> | GitHubFetchOptions;
};

const ReadSkillParams = Type.Object({
	name: Type.String({ minLength: 1, maxLength: 100, description: "The skill's slug or name from the <skills> list" }),
	file: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Optional relative path of a supporting file inside the skill (e.g. 'references/api.md')" })),
});

const ManageSkillFile = Type.Object({
	path: Type.String({ minLength: 1, maxLength: 200, description: "Relative file path inside the skill folder (e.g. 'references/guide.md')" }),
	content: Type.String({ description: "UTF-8 text content of the supporting file" }),
});

const ManageSkillParams = Type.Object({
	action: Type.Union([Type.Literal("save"), Type.Literal("delete"), Type.Literal("import_github")], {
		description: "save: create or update a skill; delete: remove a skill; import_github: fetch and install a skill from a GitHub URL (waits for user approval with full preview)",
	}),
	slug: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "Skill folder slug (letters, digits, dots, hyphens, underscores). Required for save and delete; optional override for import_github" })),
	name: Type.Optional(Type.String({ maxLength: MAX_SKILL_NAME, description: "save: display name (written into SKILL.md frontmatter)" })),
	description: Type.Optional(Type.String({ maxLength: MAX_SKILL_DESCRIPTION, description: "save: one-line description saying when to use this skill" })),
	body: Type.Optional(Type.String({ maxLength: MAX_SKILL_BODY_BYTES, description: "save: full SKILL.md markdown content" })),
	shared: Type.Optional(Type.Boolean({ description: "save/import_github: whether this skill is shared with Main and agents in shared mode (default true)" })),
	files: Type.Optional(Type.Array(ManageSkillFile, { description: "save: optional supporting text files (references/, scripts/, etc.) to store with the skill" })),
	url: Type.Optional(Type.String({ description: "import_github: https://github.com/owner/repo/tree/ref/path/to/skill URL" })),
});

/** Render the `<skills>` system prompt section for a conversation. */
export function renderSkillsSection(access: ConversationSkillAccess, workspace = `~/${WORKSPACE_FOLDER}`): string | undefined {
	if (access.disabled) return undefined;
	const entries: { slug: string; name: string; description: string; fileCount: number; legacyFile?: string }[] = access.skills.map((s) => ({
		slug: s.slug,
		name: s.name,
		description: s.description,
		fileCount: s.files.length,
	}));
	const knownSlugs = new Set(entries.map((e) => e.slug.toLowerCase()));
	for (const leg of access.legacy ?? []) {
		const slug = leg.file.slice(`${SKILLS_DIR}/`.length).replace(/\/SKILL\.md$/i, "");
		if (!knownSlugs.has(slug.toLowerCase())) {
			entries.push({ slug, name: leg.name, description: leg.description, fileCount: 0, legacyFile: leg.file });
		}
	}

	const teach = access.canManage
		? `When the user teaches you a reusable procedure or asks you to create/update a skill, use manage_skill (the user will be asked to approve the change). Only change skills when the user asks.`
		: "";

	if (entries.length === 0) {
		return access.canManage ? `Skills: none saved yet. ${teach}` : undefined;
	}

	const lines = entries.slice(0, 100).map((e) => {
		const name = e.name.replaceAll("\n", " ");
		const desc = e.description.replaceAll("\n", " ");
		if (e.legacyFile) {
			return `- ${e.slug} (${name}): ${desc} (workspace file: ${workspace}/${e.legacyFile})`;
		}
		const extras = e.fileCount > 0 ? ` [${e.fileCount} ${e.fileCount === 1 ? "file" : "files"}]` : "";
		return `- ${e.slug}${e.name !== e.slug ? ` (${name})` : ""}: ${desc}${extras}`;
	});

	const useLine = access.hasMachine
		? `Skills available to you. Before doing a task one of them covers, call read_skill with its slug to read its full SKILL.md (and any bundled files) and follow it; synced copies also live under ${workspace}/${SKILLS_DIR}/<slug>/.`
		: `Skills available to you. Before doing a task one of them covers, call read_skill with its slug to read its full SKILL.md (and any bundled files) and follow it.`;

	const header = [useLine, teach].filter(Boolean).join(" ");
	return `${header}\n<skills>\n${lines.join("\n").replaceAll("</skills>", "</skills_>")}\n</skills>`;
}

export function buildSkillsExtension(deps: SkillsExtensionDeps) {
	const workspace = deps.workspace ?? (() => `~/${WORKSPACE_FOLDER}`);

	const readSkill = defineTool({
		name: "read_skill",
		description:
			"Read a skill's full SKILL.md instructions (or a supporting file inside it, such as references/api.md). Works even without machine/filesystem access.",
		parameters: ReadSkillParams,
		replay: "safe",
		async execute(args, api) {
			const access = await deps.accessFor(api.conversationId);
			if (access.disabled) return out("No skills are enabled for this agent.", true);
			const store = deps.store();
			const skill = store.resolve(args.name, access.skills);
			if (skill === undefined) {
				const leg = (access.legacy ?? []).find((s) => {
					const slug = s.file.slice(`${SKILLS_DIR}/`.length).replace(/\/SKILL\.md$/i, "");
					return slug.toLowerCase() === args.name.trim().toLowerCase() || s.name.toLowerCase() === args.name.trim().toLowerCase();
				});
				if (leg) {
					return out(
						`Skill "${leg.name}" has not synced its body into PiTerm yet. Read ${workspace()}/${leg.file} with your read tool.`,
						true,
					);
				}
				const available = access.skills.map((s) => s.slug).join(", ");
				return out(
					available
						? `Skill "${args.name}" is not available here. Available skills: ${available}.`
						: `Skill "${args.name}" is not available here (no skills are assigned).`,
					true,
				);
			}

			if (args.file !== undefined) {
				let safePath: string;
				try {
					safePath = checkSkillFilePath(args.file);
				} catch (error) {
					return out(error instanceof Error ? error.message : String(error), true);
				}
				const file = store.getFile(skill.slug, safePath);
				if (file === undefined) {
					const listed = skill.files.map((f) => f.path).join(", ");
					return out(
						listed
							? `File "${safePath}" not found in skill "${skill.slug}". Bundled files: ${listed}.`
							: `Skill "${skill.slug}" has no supporting files.`,
						true,
					);
				}
				const text = decodeExactUtf8(file.content);
				if (file.binary || text === undefined) {
					const diskHint = access.hasMachine ? ` Synced copy: ${workspace()}/${SKILLS_DIR}/${skill.slug}/${file.path}` : "";
					return out(`${skill.slug}/${file.path} is a binary file (${file.contentType}, ${file.size} bytes) and cannot be displayed as text.${diskHint}`, true);
				}
				const shown =
					text.length > MAX_READ_SKILL_CHARS
						? `${text.slice(0, MAX_READ_SKILL_CHARS)}\n\n[… ${text.length - MAX_READ_SKILL_CHARS} characters truncated]`
						: text;
				return out(`# Skill ${skill.slug}: ${file.path}\n\n${shown}`);
			}

			const parts = [`# Skill: ${skill.name} (${skill.slug})`, ...(skill.description ? [`Description: ${skill.description}`] : [])];
			if (skill.files.length > 0) {
				parts.push(
					`Bundled files (read with read_skill { name: "${skill.slug}", file: "<path>" }):\n` +
						skill.files.map((f) => `- ${f.path} (${f.size} B${f.binary ? ", binary" : ""})`).join("\n"),
				);
			}
			if (access.hasMachine) {
				parts.push(`Workspace path: ${workspace()}/${SKILLS_DIR}/${skill.slug}/`);
			}
			parts.push("", skill.body);
			return out(parts.join("\n"));
		},
	});

	const manageSkill = defineTool({
		name: "manage_skill",
		description:
			"Create, update, delete, or import a skill from GitHub. Every change requires the user's approval on a card. Only call this when the user asks you to save, edit, import, or remove a skill.",
		parameters: ManageSkillParams,
		async execute(args, api, context) {
			const access = await deps.accessFor(api.conversationId);
			if (!access.canManage) {
				return out("This conversation cannot create, edit, import, or delete skills.", true);
			}
			// Fail closed: agent-authored skill mutations always require approvals to be enabled.
			if (!deps.approvalsEnabled()) {
				return out("manage_skill is unavailable while approvals are off: skills can only be changed with user approval or in Settings → Skills.", true);
			}
			const store = deps.store();
			const allowedSlugs = new Set(access.skills.map((s) => s.slug.toLowerCase()));
			try {
				if (args.action === "delete") {
					const slug = checkSlug(args.slug);
					if (access.manageScoped && !allowedSlugs.has(slug.toLowerCase())) {
						return out(`Skill "${slug}" is not assigned to this agent and cannot be modified here.`, true);
					}
					const deleted = store.delete(slug);
					if (!deleted) return out(`No skill "${slug}" exists.`, true);
					deps.onDeleted?.(slug);
					deps.onChanged?.();
					return out(`Deleted skill "${slug}".`);
				}

				if (args.action === "save") {
					const slug = checkSlug(args.slug);
					if (typeof args.body !== "string" || args.body.trim() === "") {
						return out("save requires a non-empty body (SKILL.md markdown).", true);
					}
					const existing = store.get(slug);
					if (access.manageScoped && existing !== undefined && !allowedSlugs.has(slug.toLowerCase())) {
						return out(`Skill "${slug}" is not assigned to this agent and cannot be modified here.`, true);
					}
					const files: SkillFileInput[] | undefined = args.files?.map((f) => ({ path: f.path, content: f.content, encoding: "utf8" as const }));
					const saved = await store.save({
						slug,
						...(args.name !== undefined ? { name: args.name } : {}),
						...(args.description !== undefined ? { description: args.description } : {}),
						body: args.body,
						...(args.shared !== undefined ? { shared: args.shared } : access.manageScoped && !existing ? { shared: false } : {}),
						source: existing?.source ?? "agent",
						updatedBy: "agent",
						...(files !== undefined ? { files } : existing ? { files: store.getFiles(slug).map((f) => ({ path: f.path, content: f.content })) } : {}),
					});
					if (!existing && access.manageScoped) deps.onAgentCreatedSkill?.(api.conversationId, saved.slug);
					deps.onChanged?.();
					return out(`${existing ? "Updated" : "Saved"} skill "${saved.name}" (${saved.slug})${saved.shared ? ", shared with Main and agents" : ", assigned agents only"}.`);
				}

				if (args.action === "import_github") {
					if (!args.url || typeof args.url !== "string") return out("import_github requires url.", true);
					if (await deps.isUntrusted?.(api.conversationId)) {
						return out("This run read external content and cannot fetch external skill packages automatically. Ask the user to import it in Settings → Skills.", true);
					}
					const fetchOpts = deps.githubOptions ? await deps.githubOptions(args.url) : {};
					const imported = await importSkillsFromGitHub(args.url, fetchOpts);
					if (imported.skills.length > 1) {
						const list = imported.skills.map((s) => `- ${s.slug}: ${s.description} (${s.sourceUrl ?? s.rootPath})`).join("\n");
						return out(
							`That GitHub URL contains ${imported.skills.length} skills. Point to a single skill folder URL, or let the user import multiple skills in Settings → Skills:\n${list}`,
							true,
						);
					}
					const candidate = imported.skills[0]!;
					const slug = args.slug ? checkSlug(args.slug) : candidate.slug;
					const existing = store.get(slug);
					if (access.manageScoped && existing !== undefined && !allowedSlugs.has(slug.toLowerCase())) {
						return out(`Skill "${slug}" already exists and is not assigned to this agent.`, true);
					}
					const shared = args.shared ?? (access.manageScoped ? false : true);

					const fileBlocks: string[] = [];
					for (const f of candidate.fileSummaries) {
						fileBlocks.push(`--- ${f.path} (${f.size} B${f.isScript ? ", SCRIPT" : ""}${f.binary ? ", binary" : ""}) ---`);
						if (f.binary) fileBlocks.push("(binary file — inspect in Settings → Skills before importing)");
						else if (f.preview !== undefined) fileBlocks.push(f.preview + (f.truncated ? "\n[… truncated]" : ""));
					}

					const lines = [
						`Source: ${candidate.sourceUrl ?? args.url}`,
						`Commit: ${imported.commitSha}`,
						`Package hash: ${candidate.contentHash.slice(0, 16)}`,
						`Slug: ${slug}${existing ? " (OVERWRITES existing skill)" : " (new skill)"}`,
						`Name: ${candidate.name}`,
						`Description: ${candidate.description}`,
						`Shared: ${shared ? "yes (Main and shared-mode agents)" : "no (selected agents only)"}`,
						...(candidate.fileSummaries.length > 0
							? [
									`Bundled files (${candidate.fileSummaries.length}):`,
									...candidate.fileSummaries.map((f) => `  - ${f.path} (${f.size} B${f.isScript ? ", SCRIPT" : ""}${f.binary ? ", binary" : ""})`),
								]
							: ["Bundled files: none"]),
						...(candidate.hasScripts ? ["", "WARNING: This skill includes script files. Review every file below carefully before approving."] : []),
						"",
						"--- SKILL.md ---",
						candidate.body,
						...(fileBlocks.length > 0 ? ["", ...fileBlocks] : []),
					];
					const detail = lines.join("\n");
					if (detail.length > MAX_APPROVAL_CARD_CHARS) {
						return out(
							`This skill package is too large (${detail.length.toLocaleString("en-US")} chars) to inspect in full on an approval card. Ask the user to import it in Settings → Skills instead.`,
							true,
						);
					}

					// Bind approval to the exact immutable contentHash + slug + shared setting so replay/late-approval cannot install drifted content.
					const digest = `${slug}:${shared ? "1" : "0"}:${candidate.contentHash}`;
					const decision = await deps.approveImport(
						api.conversationId,
						`skill-import:${api.taskId}`,
						`${existing ? "Overwrite" : "Import"} skill ${slug} from GitHub`,
						detail,
						digest,
						context,
					);
					if (decision !== "approved") {
						return out(decision === "timed-out" ? "Skill import timed out waiting for user approval." : "User denied the skill import.", true);
					}

					const saved = await store.save({
						slug,
						name: candidate.name,
						description: candidate.description,
						body: candidate.body,
						files: candidate.files,
						shared,
						source: "github",
						sourceUrl: candidate.sourceUrl ?? args.url,
						updatedBy: "import",
					});
					if (!existing && access.manageScoped) deps.onAgentCreatedSkill?.(api.conversationId, saved.slug);
					deps.onChanged?.();
					return out(`Imported skill "${saved.name}" (${saved.slug}) at ${imported.commitSha.slice(0, 7)} with ${saved.files.length} supporting ${saved.files.length === 1 ? "file" : "files"}.`);
				}

				return out(`Unknown action "${String(args.action)}".`, true);
			} catch (error) {
				if (error instanceof SkillInputError || error instanceof SkillConflictError) return out(error.message, true);
				return out(error instanceof Error ? error.message : String(error), true);
			}
		},
	});

	return defineExtension({
		name: "skills",
		tools: [readSkill, manageSkill],
		sections: [section("skills", async ({ conversationId }) => renderSkillsSection(await deps.accessFor(conversationId), workspace()))],
	});
}
