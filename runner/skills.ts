import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { MAX_SKILL_DESCRIPTION, MAX_SKILLS, SKILLS_DIR, type SkillSummary, type SkillsFrame } from "../src/runner/protocol.ts";
import type { AccessControl } from "./access.ts";
import { readInstructions } from "./instructions.ts";

/**
 * Reports the user's skills (SKILLS_DIR in the notes folder: `<name>/SKILL.md` each) to the agent, as names and
 * descriptions only; the agent reads a skill's file when it needs it. Sent on connect and when the folder changes.
 * Files are read like the standing instructions: plain files the agent's own rules let it read, no links.
 */
export class SkillsWatch {
	readonly dir: string;
	private readonly access: Pick<AccessControl, "check">;
	private readonly log: (message: string) => void;
	private stamp: string | undefined;

	constructor(notesDir: string, access: Pick<AccessControl, "check">, log: (message: string) => void = () => {}) {
		this.dir = join(notesDir, SKILLS_DIR);
		this.access = access;
		this.log = log;
	}

	reset(): void {
		this.stamp = undefined;
	}

	/** Send the list if anything in the skills folder changed since the last check (an emptied folder sends an empty list). */
	check(send: (frame: SkillsFrame) => void): void {
		const files = this.files();
		const stamp = files.map(({ folder, stamp }) => `${folder}:${stamp}`).join("|");
		if (stamp === this.stamp) return;
		this.stamp = stamp;
		const skills: SkillSummary[] = [];
		for (const { folder, path } of files) {
			const read = readInstructions(path, this.access);
			if ("error" in read) {
				this.log(`skill ${folder} skipped: ${read.error}`);
				continue;
			}
			skills.push({ ...parseSkill(read.text, folder), file: `${SKILLS_DIR}/${folder}/SKILL.md` });
		}
		send({ type: "skills", skills });
	}

	/** Each skill folder's SKILL.md with a stamp of its file, sorted; links are skipped. */
	private files(): { folder: string; path: string; stamp: string }[] {
		let entries;
		try {
			entries = readdirSync(this.dir, { withFileTypes: true });
		} catch {
			return [];
		}
		const found: { folder: string; path: string; stamp: string }[] = [];
		for (const entry of entries.filter((e) => e.isDirectory() && /^[\w.-]+$/.test(e.name) && !e.name.startsWith(".")).sort((a, b) => a.name.localeCompare(b.name))) {
			const path = join(this.dir, entry.name, "SKILL.md");
			try {
				const stat = lstatSync(path);
				if (stat.isFile()) found.push({ folder: entry.name, path, stamp: `${stat.ino}:${stat.size}:${stat.mtimeMs}` });
			} catch {
				// A folder without SKILL.md is not a skill.
			}
			if (found.length >= MAX_SKILLS) break;
		}
		return found;
	}
}

/** Name and description from a SKILL.md's frontmatter; else the folder's name and the first line of text. */
export function parseSkill(text: string, folder: string): Omit<SkillSummary, "file"> {
	const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	const field = (key: string) => front?.[1].match(new RegExp(`^${key}:\\s*(.+)$`, "m"))?.[1].trim().replace(/^(["'])(.*)\1$/, "$2");
	const body = front ? text.slice(front[0].length) : text;
	const firstLine = body.split(/\r?\n/).map((line) => line.replace(/^#+\s*/, "").trim()).find((line) => line !== "") ?? "";
	const oneLine = (value: string) => value.replace(/\s+/g, " ").slice(0, MAX_SKILL_DESCRIPTION);
	return { name: oneLine(field("name") ?? folder).slice(0, 64), description: oneLine(field("description") ?? firstLine) };
}
