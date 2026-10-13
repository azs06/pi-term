import { expect, it } from "vitest";
import { skillsText, storeSkills } from "../src/skills.ts";

function memoryKv() {
	const map = new Map<string, unknown>();
	return { get: (k: string) => map.get(k), put: (k: string, v: unknown) => void map.set(k, v) } as unknown as SyncKvStorage;
}

it("keeps a runner's skills, dropping entries that point outside the skills folder", () => {
	const kv = memoryKv();
	storeSkills(kv, "mac", {
		type: "skills",
		skills: [
			{ name: "weekly", description: "Friday review", file: "pi-term/skills/weekly/SKILL.md" },
			{ name: "bad", description: "x", file: "pi-term/skills/../../.ssh/id" },
			{ name: "bad2", description: "x", file: "elsewhere/SKILL.md" },
		],
	});
	expect(kv.get("skills:mac")).toEqual([{ name: "weekly", description: "Friday review", file: "pi-term/skills/weekly/SKILL.md" }]);
});

it("lists skills in the prompt with where to read them, and says how to teach one", () => {
	const text = skillsText([{ name: "weekly", description: "Friday review", file: "pi-term/skills/weekly/SKILL.md" }]);
	expect(text).toContain("- weekly: Friday review (~/workspace/pi-term/skills/weekly/SKILL.md)");
	expect(text).toContain("~/workspace/pi-term/skills/<short-name>/SKILL.md");
	expect(skillsText(undefined)).toMatch(/^Skills: none saved yet/);
});
