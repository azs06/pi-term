import { expect, it } from "vitest";
import { skillsText, storeSkills, unionSkills } from "../src/skills.ts";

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

it("lists every machine's skills once, the primary's copy first, and the cloud machine's only when no other reported", () => {
	const kv = memoryKv();
	const skill = (name: string, description: string) => ({ name, description, file: `pi-term/skills/${name}/SKILL.md` });
	storeSkills(kv, "cloud", { type: "skills", skills: [skill("stale", "from the cloud")] });
	expect(unionSkills(kv, ["work", "mac"], ["cloud"])).toEqual([skill("stale", "from the cloud")]);

	storeSkills(kv, "mac", { type: "skills", skills: [skill("deploy", "the Mac's copy"), skill("weekly", "Friday review")] });
	storeSkills(kv, "work", { type: "skills", skills: [skill("deploy", "work's copy"), skill("oncall", "pager rota")] });
	// "work" is primary here: it wins the tie; the Mac's other skill still shows; the cloud's is left out.
	expect(unionSkills(kv, ["work", "mac"], ["cloud"])).toEqual([skill("deploy", "work's copy"), skill("oncall", "pager rota"), skill("weekly", "Friday review")]);
	expect(unionSkills(kv, ["mac", "work"], ["cloud"])?.[0]).toEqual(skill("deploy", "the Mac's copy"));
	expect(unionSkills(memoryKv(), ["mac"], ["cloud"])).toBeUndefined();
});
