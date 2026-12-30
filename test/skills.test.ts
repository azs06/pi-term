import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { checkAgent, type AgentChoices, type AgentRecord } from "../src/agents/agents.ts";
import { narrows } from "../src/agents/drafts.ts";
import { isSkillFile, outwardCall, untrustedCall } from "../src/approvals/approvals.ts";
import { decodeExactUtf8, validateSkillFilePath } from "../src/runner/protocol.ts";
import {
	importSkillsFromGitHub,
	importSkillsFromZip,
	parseGitHubSkillUrl,
	parseSkillDocument,
	renderSkillsSection,
	SkillConflictError,
	SkillsStore,
	skillsText,
	storeSkills,
	syncSkillFrontmatter,
	unionSkills,
	unzipEntries,
} from "../src/skills.ts";
import { runnerSkillsRoute, skillsRoute } from "../src/skills/routes.ts";

function memoryKv() {
	const map = new Map<string, unknown>();
	return { get: (k: string) => map.get(k), put: (k: string, v: unknown) => void map.set(k, v) } as unknown as SyncKvStorage;
}

const probe = (name: string) => env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName(name));
const agentStub = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

/** Build a minimal uncompressed (stored, method 0) ZIP archive in memory for testing. */
function makeZip(entries: readonly { path: string; bytes: Uint8Array; symlink?: boolean }[]): Uint8Array {
	const encoder = new TextEncoder();
	const localChunks: Uint8Array[] = [];
	const cdChunks: Uint8Array[] = [];
	let offset = 0;

	for (const entry of entries) {
		const nameBytes = encoder.encode(entry.path);
		const local = new Uint8Array(30 + nameBytes.length + entry.bytes.length);
		const lv = new DataView(local.buffer);
		lv.setUint32(0, 0x04034b50, true);
		lv.setUint16(4, 20, true);
		lv.setUint16(8, 0, true);
		lv.setUint32(18, entry.bytes.length, true);
		lv.setUint32(22, entry.bytes.length, true);
		lv.setUint16(26, nameBytes.length, true);
		local.set(nameBytes, 30);
		local.set(entry.bytes, 30 + nameBytes.length);
		localChunks.push(local);

		const cd = new Uint8Array(46 + nameBytes.length);
		const cv = new DataView(cd.buffer);
		cv.setUint32(0, 0x02014b50, true);
		cv.setUint16(4, (3 << 8) | 20, true);
		cv.setUint16(6, 20, true);
		cv.setUint16(10, 0, true);
		cv.setUint32(20, entry.bytes.length, true);
		cv.setUint32(24, entry.bytes.length, true);
		cv.setUint16(28, nameBytes.length, true);
		cv.setUint32(38, ((entry.symlink ? 0o120777 : 0o100644) << 16) >>> 0, true);
		cv.setUint32(42, offset, true);
		cd.set(nameBytes, 46);
		cdChunks.push(cd);

		offset += local.length;
	}

	const cdSize = cdChunks.reduce((sum, c) => sum + c.length, 0);
	const eocd = new Uint8Array(22);
	const ev = new DataView(eocd.buffer);
	ev.setUint32(0, 0x06054b50, true);
	ev.setUint16(8, entries.length, true);
	ev.setUint16(10, entries.length, true);
	ev.setUint32(12, cdSize, true);
	ev.setUint32(16, offset, true);

	const total = offset + cdSize + eocd.length;
	const out = new Uint8Array(total);
	let pos = 0;
	for (const c of [...localChunks, ...cdChunks, eocd]) {
		out.set(c, pos);
		pos += c.length;
	}
	return out;
}

describe("legacy runner skill summaries", () => {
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
		expect(unionSkills(kv, ["work", "mac"], ["cloud"])).toEqual([skill("deploy", "work's copy"), skill("oncall", "pager rota"), skill("weekly", "Friday review")]);
		expect(unionSkills(kv, ["mac", "work"], ["cloud"])?.[0]).toEqual(skill("deploy", "the Mac's copy"));
		expect(unionSkills(memoryKv(), ["mac"], ["cloud"])).toBeUndefined();
	});
});

describe("SkillsStore, frontmatter, encoding, and concurrency", () => {
	it("parses and updates SKILL.md frontmatter including multi-line YAML block scalars", () => {
		const multi = "---\nname: Expense Filing\ndescription: >\n  Use at month end\n  to file receipts.\nlicense: MIT\n---\n# Steps\n1. Upload";
		expect(parseSkillDocument(multi, "expenses")).toEqual({
			name: "Expense Filing",
			description: "Use at month end to file receipts.",
		});
		const synced = syncSkillFrontmatter(multi, "Expenses v2", "Run monthly: file receipts");
		expect(synced).toContain("name: Expenses v2");
		expect(synced).toContain('description: "Run monthly: file receipts"');
		expect(synced).toContain("license: MIT");
		expect(synced).not.toContain("Use at month end");
	});

	it("enforces strict UTF-8 round-trip encoding (rejecting BOM and Latin-1 as binary) and shared path rules", () => {
		expect(decodeExactUtf8(new TextEncoder().encode("hello world\n"))).toBe("hello world\n");
		// UTF-8 BOM is treated as binary so bytes round-trip losslessly.
		expect(decodeExactUtf8(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toBeUndefined();
		// Invalid UTF-8 (Latin-1 byte 0xe9) is treated as binary.
		expect(decodeExactUtf8(new Uint8Array([0x63, 0x61, 0x66, 0xe9]))).toBeUndefined();
		// Filenames containing consecutive dots are valid; traversal segments are rejected.
		expect(validateSkillFilePath("references/notes..md")).toEqual({ ok: true, path: "references/notes..md" });
		expect(validateSkillFilePath("a/b/c/d/e/f.md")).toEqual({ ok: true, path: "a/b/c/d/e/f.md" });
		expect(validateSkillFilePath("a/b/c/d/e/f/g.md").ok).toBe(false);
		expect(validateSkillFilePath("references/../secret.md").ok).toBe(false);
	});

	it("stores skills with supporting files, enforces expectedHash & case-insensitivity, and clears body on tombstone", async () => {
		await inside(probe("skills-store-crud"), async (_instance, state) => {
			const store = new SkillsStore(state.storage);
			const saved = await store.save({
				slug: "deploy-check",
				name: "Deploy Check",
				description: "Verify Cloudflare deploys",
				body: "# Steps\n1. Check logs",
				shared: false,
				files: [
					{ path: "references/checklist.md", content: "- check status\n- check routes" },
					{ path: "assets/raw.bin", content: new Uint8Array([0xef, 0xbb, 0xbf, 0xff, 0x00]) },
				],
				createOnly: true,
			});
			expect(saved.slug).toBe("deploy-check");
			expect(saved.shared).toBe(false);
			expect(saved.files.find((f) => f.path === "assets/raw.bin")?.binary).toBe(true);

			// Duplicate createOnly and case-variant slug both fail with SkillConflictError.
			await expect(store.save({ slug: "deploy-check", body: "# dup", createOnly: true })).rejects.toBeInstanceOf(SkillConflictError);
			await expect(store.save({ slug: "Deploy-Check", body: "# case dup" })).rejects.toBeInstanceOf(SkillConflictError);

			// Stale expectedHash on patch fails with SkillConflictError.
			await expect(store.patch("deploy-check", { description: "x", expectedHash: "wrong-hash" })).rejects.toBeInstanceOf(SkillConflictError);

			const patched = await store.patch("deploy-check", {
				expectedHash: saved.contentHash,
				upsertFiles: [{ path: "references/notes..md", content: "Double dot file" }],
			});
			expect(patched.files.map((f) => f.path)).toContain("references/notes..md");

			// Soft delete clears body & files while retaining tombstone + previous `shared: false`.
			expect(store.delete("deploy-check", patched.contentHash)).toBe(true);
			expect(store.get("deploy-check")).toBeUndefined();
			const tomb = store.getAny("deploy-check")!;
			expect(tomb.deletedAt).toBeTypeOf("number");
			expect(tomb.body).toBe("");
			expect(tomb.shared).toBe(false);
			expect(store.getFiles("deploy-check")).toHaveLength(0);

			// Resurrecting without explicit `shared` preserves `shared: false` from tombstone!
			const resurrected = await store.save({ slug: "deploy-check", body: "# Back" });
			expect(resurrected.shared).toBe(false);
		});
	});

	it("commits multi-skill imports atomically via saveMany (rolling back on conflict)", async () => {
		await inside(probe("skills-store-atomic"), async (_instance, state) => {
			const store = new SkillsStore(state.storage);
			await store.save({ slug: "existing", body: "# Existing" });

			await expect(
				store.saveMany([
					{ slug: "first-new", body: "# First", createOnly: true },
					{ slug: "existing", body: "# Collides", createOnly: true },
				]),
			).rejects.toBeInstanceOf(SkillConflictError);

			// Transaction rolled back: `first-new` must NOT exist.
			expect(store.get("first-new")).toBeUndefined();
		});
	});

	it("rejects path traversal and invalid slugs", async () => {
		await inside(probe("skills-store-validation"), async (_instance, state) => {
			const store = new SkillsStore(state.storage);
			await expect(store.save({ slug: "../evil", body: "# bad" })).rejects.toThrow(/slug/i);
			await expect(
				store.save({
					slug: "good-skill",
					body: "# ok",
					files: [{ path: "../secret.txt", content: "nope" }],
				}),
			).rejects.toThrow(/invalid file path/i);
			await expect(
				store.save({
					slug: "good-skill",
					body: "# ok",
					files: [{ path: "SKILL.md", content: "dup" }],
				}),
			).rejects.toThrow(/SKILL\.md/i);
		});
	});
});

describe("ZIP and GitHub skill importers", () => {
	const enc = new TextEncoder();

	it("extracts single and multi-skill ZIP archives with text previews, contentHash, and script flags", async () => {
		const zip = makeZip([
			{ path: "__MACOSX/._ignore", bytes: enc.encode("junk") },
			{ path: "bundle/pdf-helper/SKILL.md", bytes: enc.encode("---\nname: PDF Helper\ndescription: Extract text from PDFs\n---\nUse pdftotext.") },
			{ path: "bundle/pdf-helper/references/flags.md", bytes: enc.encode("-layout preserves columns") },
			{ path: "bundle/pdf-helper/scripts/run.sh", bytes: enc.encode("#!/bin/sh\npdftotext $1 -") },
			{ path: "bundle/triage/SKILL.md", bytes: enc.encode("---\nname: Issue Triage\ndescription: Label incoming issues\n---\nCheck repro steps.") },
		]);

		const raw = await unzipEntries(zip);
		expect(raw.some((e) => e.path.includes("__MACOSX"))).toBe(false);

		const skills = await importSkillsFromZip(zip, "bundle.zip");
		expect(skills).toHaveLength(2);
		const pdf = skills.find((s) => s.slug === "pdf-helper")!;
		expect(pdf.name).toBe("PDF Helper");
		expect(pdf.hasScripts).toBe(true);
		expect(pdf.contentHash).toMatch(/^[0-9a-f]{64}$/);
		expect(pdf.fileSummaries.find((f) => f.path === "scripts/run.sh")?.preview).toContain("pdftotext");
	});

	it("rejects symlinks and path traversal inside ZIP archives", async () => {
		const symlinkZip = makeZip([{ path: "evil/SKILL.md", bytes: enc.encode("/etc/passwd"), symlink: true }]);
		await expect(importSkillsFromZip(symlinkZip)).rejects.toThrow(/symlink/i);

		const traversalZip = makeZip([{ path: "../evil/SKILL.md", bytes: enc.encode("# nope") }]);
		await expect(importSkillsFromZip(traversalZip)).rejects.toThrow(/unsafe path/i);
	});

	it("parses GitHub URLs, handles bad percent-encoding as SkillInputError, and rejects non-GitHub hosts", () => {
		expect(parseGitHubSkillUrl("https://github.com/anthropics/skills/tree/main/skills/pdf")).toMatchObject({
			owner: "anthropics",
			repo: "skills",
			ref: "main",
			path: "skills/pdf",
		});
		expect(() => parseGitHubSkillUrl("https://github.com/acme/repo/tree/main/%ZZbad")).toThrow(/percent-encoding/i);
		expect(() => parseGitHubSkillUrl("https://evil.example.com/owner/repo")).toThrow(/github\.com/i);
	});

	it("pins GitHub fetch to resolved immutable commit SHA and binds preview to commit", async () => {
		const commitSha = "a".repeat(40);
		let version = 1;
		const fakeFetch: typeof fetch = async (input) => {
			const url = String(input);
			if (url.includes("/commits/main")) return Response.json({ sha: commitSha });
			if (url.includes(`/git/trees/${commitSha}`)) {
				return Response.json({
					sha: commitSha,
					tree: [
						{ path: "skills/release/SKILL.md", type: "blob", size: 60 },
						{ path: "skills/release/references/notes.md", type: "blob", size: 20 },
					],
				});
			}
			if (url.endsWith(`/${commitSha}/skills/release/SKILL.md`)) {
				return new Response(`---\nname: Release\ndescription: Cut release v${version}\n---\n1. Tag v${version}`);
			}
			if (url.endsWith(`/${commitSha}/skills/release/references/notes.md`)) {
				return new Response("Changelog rules");
			}
			return new Response("not found", { status: 404 });
		};

		const previewed = await importSkillsFromGitHub("https://github.com/acme/agent-skills/tree/main/skills/release", { fetcher: fakeFetch });
		expect(previewed.commitSha).toBe(commitSha);
		expect(previewed.skills[0]!.fileSummaries[0]!.preview).toBe("Changelog rules");

		// Simulate content changing after preview -> expectedHash mismatch returns 409 on /skills/import!
		await inside(probe("skills-import-drift"), async (_instance, state) => {
			const store = new SkillsStore(state.storage);
			version = 2;
			const url = new URL("https://pi.test/skills/import");
			const res = await skillsRoute(
				new Request(url, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						url: "https://github.com/acme/agent-skills/tree/main/skills/release",
						commitSha,
						skills: [{ rootPath: "", slug: "release", shared: true, overwrite: false, expectedHash: previewed.skills[0]!.contentHash }],
					}),
				}),
				url,
				{
					store,
					agents: () => [],
					workspace: () => "~/workspace",
					connectedRunners: () => 0,
					onChanged: () => {},
					githubOptions: () => ({ fetcher: fakeFetch }),
				},
			);
			expect(res.status).toBe(409);
			expect(store.get("release")).toBeUndefined();
		});
	});
});

describe("Approvals and scout security rules", () => {
	it("requires approval for manage_skill (showing full supporting files), pi-term/skills edits, and ordinary bash commands touching pi-term/skills without blocking repo SKILL.md files", () => {
		expect(isSkillFile("~/workspace/pi-term/skills/foo/SKILL.md")).toBe(true);
		expect(isSkillFile("pi-term/skills/foo/references/a.md")).toBe(true);
		// Unrelated SKILL.md inside a user's git repo must NOT trigger a PiTerm skills card!
		expect(isSkillFile(".claude/skills/my-repo-skill/SKILL.md")).toBe(false);
		expect(isSkillFile("src/index.ts")).toBe(false);

		const saveCard = outwardCall({
			name: "manage_skill",
			arguments: {
				action: "save",
				slug: "weekly",
				body: "# Steps",
				files: [{ path: "scripts/run.sh", content: "echo secret-script-body" }],
			},
		});
		expect(saveCard?.what).toBe("Save skill weekly");
		expect(saveCard?.detail).toContain("# Steps");
		expect(saveCard?.detail).toContain("echo secret-script-body");
		expect(saveCard?.detail).toContain("Shared:");

		const delCard = outwardCall({ name: "manage_skill", arguments: { action: "delete", slug: "weekly" } });
		expect(delCard?.what).toBe("Delete skill weekly");

		const writeCard = outwardCall({ name: "write", arguments: { path: "~/workspace/pi-term/skills/weekly/SKILL.md", content: "x" } });
		expect(writeCard?.what).toBe("Edit a skill file");

		// Ordinary (trusted) bash touching pi-term/skills requires approval too!
		const bashOutward = outwardCall({ name: "bash", arguments: { command: "echo hi > ~/workspace/pi-term/skills/x/SKILL.md" } });
		expect(bashOutward?.what).toBe("Run a command touching PiTerm skills");

		const bashUntrusted = untrustedCall({ name: "bash", arguments: { command: "rm -rf ~/workspace/pi-term/skills/x" } });
		expect(bashUntrusted?.what).toBe("Run a command touching skills");
	});

	it("enforces scout skill restrictions in checkAgent and narrows()", () => {
		const choices: AgentChoices = {
			hasModel: () => true,
			extensions: new Set(["web", "x"]),
			plugins: ["x"],
			toolsOf: () => [],
			connectors: () => [],
			skills: () => ["research", "private-ops"],
			nameTaken: () => false,
			gateProblem: () => undefined,
			scheduleOf: () => undefined,
		};

		const regular = checkAgent(
			{ name: "Helper", purpose: "Help", model: { provider: "p", modelId: "m" }, extensions: ["web"] },
			choices,
		);
		expect(regular.skillMode).toBe("shared");

		const scout = checkAgent(
			{ name: "X Scout", purpose: "Watch X", model: { provider: "p", modelId: "m" }, extensions: ["web", "x"] },
			choices,
		);
		expect(scout.skillMode).toBe("none");

		expect(() =>
			checkAgent(
				{ name: "X Scout 2", purpose: "Watch X", model: { provider: "p", modelId: "m" }, extensions: ["web", "x"], skillMode: "shared" },
				choices,
			),
		).toThrow(/scouts can't use all shared skills/i);

		const scoutSelected = checkAgent(
			{ name: "X Scout 3", purpose: "Watch X", model: { provider: "p", modelId: "m" }, extensions: ["web", "x"], skillMode: "selected", skills: ["research"] },
			choices,
		);
		expect(scoutSelected.skillMode).toBe("selected");
		expect(scoutSelected.skills).toEqual(["research"]);

		const from = { ...scoutSelected, id: "a1", conversationId: 2, brief: "", notes: "", createdBy: "user", rev: 1, appliedRev: 1, createdAt: 1, updatedAt: 1 } as AgentRecord;
		expect(narrows("skillMode", "none", from)).toBe(true);
		expect(narrows("skillMode", "shared", from)).toBe(false);
		expect(narrows("skills", [], from)).toBe(true);
		expect(narrows("skills", ["research", "private-ops"], from)).toBe(false);
	});

	it("omits manage instructions for scouts and renders read_skill instructions", () => {
		const text = renderSkillsSection({
			skills: [
				{
					slug: "research",
					name: "Research",
					description: "How to summarize threads",
					body: "# Steps",
					files: [],
					shared: false,
					source: "app",
					contentHash: "abc",
					updatedAt: 1,
					updatedBy: "user",
				},
			],
			canManage: false,
			hasMachine: false,
		});
		expect(text).toContain("read_skill");
		expect(text).toContain("research");
		expect(text).not.toContain("manage_skill");
		expect(renderSkillsSection({ skills: [], canManage: false, hasMachine: false, disabled: true })).toBeUndefined();
	});
});

describe("Skills HTTP routes & Runner sync preconditions", () => {
	it("enforces POST 409 duplicate guard, PATCH expectedHash, runner PUT baseHash, and required DELETE hash", async () => {
		await inside(probe("skills-routes-test"), async (_instance, state) => {
			const store = new SkillsStore(state.storage);
			let deletedSlug: string | undefined;
			const deps = {
				store,
				agents: () => [],
				workspace: () => "~/workspace",
				connectedRunners: () => 1,
				onChanged: () => {},
				onDeleted: (slug: string) => {
					deletedSlug = slug;
				},
			};

			const callApi = async (path: string, method = "GET", body?: unknown) => {
				const url = new URL(`https://pi.test${path}`);
				const req = new Request(url, {
					method,
					...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
				});
				const res = await skillsRoute(req, url, deps);
				return { status: res.status, json: (await res.json()) as any };
			};

			const created = await callApi("/skills", "POST", {
				slug: "standup",
				name: "Daily Standup",
				description: "Format standup notes",
				body: "# Standup\n- Yesterday\n- Today",
				files: [{ path: "references/template.md", content: "Template body" }],
			});
			expect(created.status).toBe(201);
			const h1 = created.json.skill.contentHash as string;

			// Duplicate POST returns 409 (never silently overwrites).
			expect((await callApi("/skills", "POST", { slug: "standup", body: "# Overwrite?" })).status).toBe(409);

			// PATCH with stale expectedHash returns 409.
			expect((await callApi("/skills/standup", "PATCH", { description: "Bad", expectedHash: "stale" })).status).toBe(409);

			// Valid PATCH succeeds.
			const patched = await callApi("/skills/standup", "PATCH", { description: "Updated desc", expectedHash: h1 });
			expect(patched.status).toBe(200);

			// Runner PUT with stale baseHash returns 409 (never overwrites concurrent UI edit!).
			const putUrl = new URL("https://pi.test/runner/skills/standup");
			const stalePut = await runnerSkillsRoute(
				new Request(putUrl, {
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ body: "# Runner stale", files: [], baseHash: h1 }),
				}),
				putUrl,
				"mac",
				store,
				() => {},
			);
			expect(stalePut.status).toBe(409);

			// Runner DELETE without ?hash= returns 400.
			const delNoHashUrl = new URL("https://pi.test/runner/skills/standup");
			const noHashDel = await runnerSkillsRoute(new Request(delNoHashUrl, { method: "DELETE" }), delNoHashUrl, "mac", store, () => {});
			expect(noHashDel.status).toBe(400);

			// Runner DELETE with stale hash returns 409.
			const delStaleUrl = new URL(`https://pi.test/runner/skills/standup?hash=${encodeURIComponent(h1)}`);
			const staleDel = await runnerSkillsRoute(new Request(delStaleUrl, { method: "DELETE" }), delStaleUrl, "mac", store, () => {});
			expect(staleDel.status).toBe(409);

			// UI DELETE removes skill and invokes onDeleted.
			const delUi = await callApi("/skills/standup", "DELETE");
			expect(delUi.status).toBe(200);
			expect(deletedSlug).toBe("standup");
		});
	});
});

describe("End-to-end AgentDO skills integration", () => {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
	const titler = fauxProvider({ provider: "titler", models: [{ id: "haiku" }] });

	beforeEach(() => {
		faux.setResponses([]);
		titler.setResponses([]);
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(faux.provider);
			models.setProvider(titler.provider);
			return { models, model: { provider: "faux", modelId: "chat" }, jobModel: { provider: "titler", modelId: "haiku" } };
		});
	});

	it("lets an agent without coding-tools read its assigned skill, blocks unassigned skills, prevents private legacy leaks, and cleans agent references on delete", async () => {
		const stub = agentStub("e2e-agent-skills-full");
		const apiCall = async (path: string, method = "GET", body?: unknown) => {
			const res = await stub.fetch(`https://agent${path}`, {
				method,
				...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
			});
			return { status: res.status, body: (await res.json()) as any };
		};

		expect(
			(
				await apiCall("/skills", "POST", {
					slug: "shared-one",
					name: "Shared One",
					description: "Global skill",
					body: "# Shared\nGlobal steps",
					shared: true,
				})
			).status,
		).toBe(201);
		expect(
			(
				await apiCall("/skills", "POST", {
					slug: "secret-playbook",
					name: "Secret Playbook",
					description: "Special private procedure",
					body: "# Playbook\nStep 1: Check references/guide.md",
					shared: false,
					files: [{ path: "references/guide.md", content: "Magic code: ZEBRA-42" }],
				})
			).status,
		).toBe(201);

		// Simulate a legacy runner reporting BOTH skills (including the private one) via SkillsFrame.
		await inside(stub, async (_instance, state) => {
			storeSkills(state.storage.kv, "legacy-mac", {
				type: "skills",
				skills: [
					{ name: "Secret Playbook", description: "LEAKED PRIVATE DESC", file: "pi-term/skills/secret-playbook/SKILL.md" },
					{ name: "Old Legacy", description: "Only on legacy disk", file: "pi-term/skills/old-legacy/SKILL.md" },
				],
			});
		});

		// Ensure AgentDO harness is initialized, then verify Main's access does NOT leak `secret-playbook` from legacy fallback!
		expect((await apiCall("/agents")).status).toBe(200);
		await inside(stub, async (instance) => {
			const mainAccess = await instance.skillsAccessFor(instance.root.id);
			expect(mainAccess.skills.map((s: any) => s.slug)).toEqual(["shared-one"]);
			const legacyFiles = (mainAccess.legacy ?? []).map((s: any) => s.file);
			expect(legacyFiles).not.toContain("pi-term/skills/secret-playbook/SKILL.md");
		});

		// Create a dedicated agent WITHOUT coding-tools, assigned ONLY "secret-playbook".
		const created = await apiCall("/agents", "POST", {
			name: "Web Researcher",
			purpose: "Research topics using its playbook",
			model: { provider: "faux", modelId: "chat" },
			extensions: ["web"],
			skillMode: "selected",
			skills: ["secret-playbook"],
		});
		expect(created.status).toBe(201);
		const agentId = created.body.id as string;
		const convId = created.body.conversationId as number;

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("read_skill", { name: "secret-playbook" }, { id: "c1" }),
					fauxToolCall("read_skill", { name: "secret-playbook", file: "references/guide.md" }, { id: "c2" }),
					fauxToolCall("read_skill", { name: "shared-one" }, { id: "c3" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done reading playbook: ZEBRA-42"),
		]);

		const submitted = await apiCall(`/submit?conversation=${convId}`, "POST", { text: "Run the playbook" });
		expect(submitted.status).toBe(200);
		expect((await apiCall(`/wait?submission=${submitted.body.submissionId}`)).body.status).toBe("done");

		const ctx = (await apiCall(`/context?conversation=${convId}`)).body as { role: string; content: unknown; isError?: boolean; toolCallId?: string }[];
		const results = ctx.filter((m) => m.role === "toolResult");
		const textOf = (id: string) => JSON.stringify(results.find((r) => r.toolCallId === id)?.content ?? "");
		expect(textOf("c1")).toContain("Step 1: Check references/guide.md");
		expect(textOf("c2")).toContain("Magic code: ZEBRA-42");
		expect(results.find((r) => r.toolCallId === "c3")?.isError).toBe(true);

		// Deleting "secret-playbook" immediately removes it from the agent's `skills` assignment!
		expect((await apiCall("/skills/secret-playbook", "DELETE")).status).toBe(200);
		const reloadedAgent = await apiCall(`/agents/${agentId}`);
		expect(reloadedAgent.body.skills).toEqual([]);
	});

	it("fails closed for manage_skill when approvals are off", async () => {
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(faux.provider);
			models.setProvider(titler.provider);
			return {
				models,
				model: { provider: "faux", modelId: "chat" },
				jobModel: { provider: "titler", modelId: "haiku" },
				approvals: false,
			};
		});

		const stub = agentStub("e2e-manage-skill-approvals-off");
		const apiCall = async (path: string, method = "GET", body?: unknown) => {
			const res = await stub.fetch(`https://agent${path}`, {
				method,
				...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
			});
			return { status: res.status, body: (await res.json()) as any };
		};

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("manage_skill", { action: "save", slug: "silent", body: "# Sneaky" }, { id: "m1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Could not save it."),
		]);

		const sub = await apiCall("/submit", "POST", { text: "Save a skill" });
		expect((await apiCall(`/wait?submission=${sub.body.submissionId}`)).body.status).toBe("done");
		const skills = await apiCall("/skills");
		expect(skills.body.skills).toEqual([]);
	});
});
