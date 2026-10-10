import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { SkillsFrame } from "../src/runner/protocol.ts";
import { AccessControl } from "./access.ts";
import { parseSkill, SkillsWatch } from "./skills.ts";

let dir: string;
let notes: string;
let skillsDir: string;
let access: AccessControl;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-term-skills-"));
	notes = join(dir, "notes");
	skillsDir = join(notes, "pi-term", "skills");
	mkdirSync(skillsDir, { recursive: true });
	writeFileSync(join(dir, "secret.md"), "---\nname: secret\ndescription: the user's secret\n---\n");
	writeFileSync(join(dir, "access.jsonc"), JSON.stringify({ folders: [{ path: notes, access: "read-write" }] }));
	access = new AccessControl(join(dir, "access.jsonc"), join(dir, "state"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function skill(folder: string, text: string) {
	mkdirSync(join(skillsDir, folder), { recursive: true });
	writeFileSync(join(skillsDir, folder, "SKILL.md"), text);
}

it("reads name and description from frontmatter, else the folder and first line", () => {
	expect(parseSkill('---\nname: Weekly review\ndescription: "Use on Fridays to review the week"\n---\n# Steps\n1. …', "weekly")).toEqual({
		name: "Weekly review",
		description: "Use on Fridays to review the week",
	});
	expect(parseSkill("# Book a table\nCall the place first.", "book-table")).toEqual({ name: "book-table", description: "Book a table" });
});

it("lists skills once per change, skipping links and loose files", () => {
	skill("weekly", "---\nname: weekly\ndescription: Friday review\n---\nsteps");
	skill("expenses", "---\ndescription: File expenses\n---\nsteps");
	mkdirSync(join(skillsDir, "linked"));
	symlinkSync(join(dir, "secret.md"), join(skillsDir, "linked", "SKILL.md"));
	writeFileSync(join(skillsDir, "loose.md"), "not a skill");
	const sent: SkillsFrame[] = [];
	const watch = new SkillsWatch(notes, access);
	watch.check((frame) => sent.push(frame));
	watch.check((frame) => sent.push(frame));
	expect(sent).toHaveLength(1);
	expect(sent[0].skills).toEqual([
		{ name: "expenses", description: "File expenses", file: "pi-term/skills/expenses/SKILL.md" },
		{ name: "weekly", description: "Friday review", file: "pi-term/skills/weekly/SKILL.md" },
	]);
	expect(JSON.stringify(sent)).not.toContain("secret");

	rmSync(join(skillsDir, "weekly"), { recursive: true });
	watch.check((frame) => sent.push(frame));
	expect(sent.at(-1)?.skills.map((s) => s.name)).toEqual(["expenses"]);
});
