import { defineExtension, section } from "@earendil-works/pi-durable";
import { MAX_SKILLS, SKILLS_DIR, type SkillSummary, type SkillsFrame, WORKSPACE_FOLDER } from "./runner/protocol.ts";

export * from "./skills/store.ts";
export * from "./skills/zip.ts";
export * from "./skills/import.ts";
export * from "./skills/extension.ts";

/**
 * Legacy runner-reported skill summaries (kept in KV for backwards compatibility with older runners that only send
 * `SkillsFrame` metadata without calling `/runner/skills` for full sync).
 */

const key = (runnerId: string) => `skills:${runnerId}`;

export function storeSkills(kv: SyncKvStorage, runnerId: string, frame: SkillsFrame): void {
	if (!Array.isArray(frame.skills)) return;
	const skills = frame.skills
		.filter((s) => typeof s?.name === "string" && typeof s.description === "string" && typeof s.file === "string" && s.file.startsWith(`${SKILLS_DIR}/`) && !s.file.includes(".."))
		.slice(0, MAX_SKILLS)
		.map((s) => ({
			name: s.name.slice(0, 64),
			description: s.description.slice(0, 300),
			file: s.file.slice(0, 200),
			...(typeof s.slug === "string" ? { slug: s.slug.slice(0, 64) } : {}),
			...(typeof s.contentHash === "string" ? { contentHash: s.contentHash.slice(0, 64) } : {}),
			...(typeof s.mtime === "number" && Number.isFinite(s.mtime) ? { mtime: s.mtime } : {}),
			...(typeof s.fileCount === "number" && Number.isFinite(s.fileCount) ? { fileCount: s.fileCount } : {}),
		}));
	kv.put(key(runnerId), skills);
}

/** `workspace`: the synced folder as the agent should name it (`~/workspace` unless the Mac syncs another). */
export function skillsText(skills: readonly SkillSummary[] | undefined, workspace = `~/${WORKSPACE_FOLDER}`): string {
	const DIR = `${workspace}/${SKILLS_DIR}`;
	const teach = `When the user teaches you how to do something they'll want again (or asks you to remember a procedure), save it as ${DIR}/<short-name>/SKILL.md with frontmatter lines "name:" and "description:" (one line saying when to use it), then the steps; tell them you did. Change a skill only when the user asks.`;
	if (skills === undefined || skills.length === 0) return `Skills: none saved yet. ${teach}`;
	const list = skills.map((s) => `- ${s.name.replaceAll("\n", " ")}: ${s.description.replaceAll("\n", " ")} (${workspace}/${s.file})`).join("\n");
	return [`Skills the user taught you. Before doing a task one of them covers, read its SKILL.md with your read tool and follow it. ${teach}`, `<skills>\n${list.replaceAll("</skills>", "</skills_>")}\n</skills>`].join("\n");
}

/**
 * The skills of the user's machines, one per file: a machine that synced a skill the others haven't yet adds it, and
 * the first machine listing a file names it (`runners` puts the primary first). The cloud machine's list, whose notes
 * may be behind, counts only when no machine of the user's has reported one.
 */
export function unionSkills(kv: SyncKvStorage, runners: readonly string[], fallback: readonly string[] = []): SkillSummary[] | undefined {
	const lists = runners.map((id) => kv.get<SkillSummary[]>(key(id))).filter((list) => list !== undefined);
	if (lists.length === 0) return fallback.map((id) => kv.get<SkillSummary[]>(key(id))).find((list) => list !== undefined);
	const byFile = new Map<string, SkillSummary>();
	for (const skill of lists.flat()) if (!byFile.has(skill.file)) byFile.set(skill.file, skill);
	return [...byFile.values()].slice(0, MAX_SKILLS);
}

/** Legacy section-only skills extension (kept for backwards compatibility in tests). */
export function skillsExtension(kv: SyncKvStorage, runners: () => readonly string[], fallback: readonly string[], workspace: () => string = () => `~/${WORKSPACE_FOLDER}`) {
	return defineExtension({
		name: "skills",
		sections: [section("skills", () => skillsText(unionSkills(kv, runners(), fallback), workspace()))],
	});
}
