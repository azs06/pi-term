import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { SkillsFrame } from "../src/runner/protocol.ts";
import { AccessControl } from "./access.ts";
import { parseSkill, type PutResult, type RemoteManifestItem, type RemoteSkill, type SkillsRemote, SkillsSync, SkillsWatch } from "./skills.ts";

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

const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

function makeRemoteRecord(body: string, files: RemoteSkill["files"], updatedAt = Date.now()) {
	const metas = files.map((f) => ({
		path: f.path,
		sha256: sha(f.encoding === "base64" ? Buffer.from(f.content, "base64") : f.content),
	}));
	const manifest = [
		`SKILL.md:${sha(body)}`,
		...[...metas].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map((f) => `${f.path}:${f.sha256}`),
	].join("\n");
	return { body, files, contentHash: sha(manifest), updatedAt };
}

function makeFakeRemote() {
	const store = new Map<string, { body: string; files: RemoteSkill["files"]; contentHash: string; updatedAt: number; deletedAt?: number }>();
	let putCalls = 0;
	let removeCalls = 0;
	const remote: SkillsRemote = {
		async manifest(): Promise<RemoteManifestItem[]> {
			return [...store.entries()].map(([slug, s]) => ({
				slug,
				contentHash: s.contentHash,
				updatedAt: s.updatedAt,
				...(s.deletedAt !== undefined ? { deletedAt: s.deletedAt } : {}),
			}));
		},
		async get(slug): Promise<RemoteSkill> {
			const s = store.get(slug);
			if (!s || s.deletedAt !== undefined) throw new Error("not found");
			return { slug, body: s.body, files: s.files, contentHash: s.contentHash, updatedAt: s.updatedAt };
		},
		async put(slug, payload): Promise<PutResult> {
			putCalls++;
			const cur = store.get(slug);
			const live = cur?.deletedAt === undefined ? cur : undefined;
			if (payload.baseHash === null) {
				if (live !== undefined) return { ok: false, conflict: true };
			} else if (live === undefined || live.contentHash !== payload.baseHash) {
				return { ok: false, conflict: true };
			}
			store.set(slug, { body: payload.body, files: payload.files, contentHash: payload.contentHash, updatedAt: Date.now() });
			return { ok: true, contentHash: payload.contentHash };
		},
		async remove(slug, lastSyncedHash) {
			removeCalls++;
			const s = store.get(slug);
			if (!s || s.deletedAt !== undefined) return { deleted: false };
			if (s.contentHash !== lastSyncedHash) return { deleted: false, conflict: true };
			store.set(slug, { ...s, deletedAt: Date.now() });
			return { deleted: true };
		},
	};
	return { store, remote, counts: () => ({ putCalls, removeCalls }) };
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
	expect(sent[0]!.skills).toEqual([
		{ name: "expenses", description: "File expenses", file: "pi-term/skills/expenses/SKILL.md" },
		{ name: "weekly", description: "Friday review", file: "pi-term/skills/weekly/SKILL.md" },
	]);
	expect(JSON.stringify(sent)).not.toContain("secret");

	rmSync(join(skillsDir, "weekly"), { recursive: true });
	watch.check((frame) => sent.push(frame));
	expect(sent.at(-1)?.skills.map((s) => s.name)).toEqual(["expenses"]);
});

it("performs 3-way hybrid sync with full-folder conflict backup, tracked-file pruning, and exact binary/deep-path round-trip", async () => {
	const { store: remoteStore, remote } = makeFakeRemote();
	const binaryBytes = Buffer.from([0xef, 0xbb, 0xbf, 0x63, 0x61, 0x66, 0xe9]); // BOM + non-UTF-8 byte

	remoteStore.set(
		"from-ui",
		makeRemoteRecord("---\nname: From UI\ndescription: Created in app\n---\n# Steps\n1. Do it", [
			{ path: "references/notes..md", content: "Double dot ref", encoding: "utf8" },
			{ path: "a/b/c/d/e/deep.txt", content: "Depth 6 file", encoding: "utf8" },
			{ path: "assets/raw.bin", content: binaryBytes.toString("base64"), encoding: "base64" },
		]),
	);
	skill("from-disk", "---\nname: From Disk\ndescription: Local skill\n---\n# Local");
	mkdirSync(join(skillsDir, "from-disk", "references"), { recursive: true });
	writeFileSync(join(skillsDir, "from-disk", "references", "local.md"), "Local ref");

	let diskChanges = 0;
	const sync = new SkillsSync(notes, join(dir, "state", "skills-sync.json"), access, remote, () => {}, () => {
		diskChanges++;
	}, "test-mac");

	// First sync: pulls from-ui (including depth-6, notes..md, and binary base64!) and pushes from-disk.
	await sync.sync();
	expect(diskChanges).toBe(1);
	expect(readFileSync(join(skillsDir, "from-ui", "references", "notes..md"), "utf8")).toBe("Double dot ref");
	expect(readFileSync(join(skillsDir, "from-ui", "a", "b", "c", "d", "e", "deep.txt"), "utf8")).toBe("Depth 6 file");
	expect(readFileSync(join(skillsDir, "from-ui", "assets", "raw.bin"))).toEqual(binaryBytes);
	expect(remoteStore.get("from-disk")?.files).toEqual([{ path: "references/local.md", content: "Local ref", encoding: "utf8" }]);

	// Second sync immediately after: no spurious re-uploads!
	await sync.sync();
	expect(diskChanges).toBe(1);

	// Delete from-disk locally -> propagates tombstone to remote.
	rmSync(join(skillsDir, "from-disk"), { recursive: true });
	await sync.sync();
	expect(remoteStore.get("from-disk")?.deletedAt).toBeTypeOf("number");

	// Both sides edit from-ui concurrently (including a supporting file!) -> entire local folder backed up into .conflicts/!
	writeFileSync(join(skillsDir, "from-ui", "SKILL.md"), "---\nname: From UI\ndescription: Local edit\n---\nLocal version");
	writeFileSync(join(skillsDir, "from-ui", "references", "notes..md"), "Local modified ref");
	remoteStore.set("from-ui", makeRemoteRecord("---\nname: From UI\ndescription: Remote edit\n---\nRemote version", []));
	await sync.sync();
	expect(readFileSync(join(skillsDir, "from-ui", "SKILL.md"), "utf8")).toContain("Remote version");
	const conflicts = readdirSync(join(skillsDir, ".conflicts"));
	expect(conflicts).toHaveLength(1);
	expect(readFileSync(join(skillsDir, ".conflicts", conflicts[0]!, "SKILL.md"), "utf8")).toContain("Local version");
	expect(readFileSync(join(skillsDir, ".conflicts", conflicts[0]!, "references", "notes..md"), "utf8")).toBe("Local modified ref");

	// Add an untracked hidden file, then delete from-ui on remote -> tracked SKILL.md is removed, untracked dotfile preserved!
	writeFileSync(join(skillsDir, "from-ui", ".local-note"), "keep me");
	const cur = remoteStore.get("from-ui")!;
	remoteStore.set("from-ui", { ...cur, deletedAt: Date.now() });
	await sync.sync();
	expect(existsSync(join(skillsDir, "from-ui", "SKILL.md"))).toBe(false);
	expect(readFileSync(join(skillsDir, "from-ui", ".local-note"), "utf8")).toBe("keep me");
});

it("starts no sync while it is paused, and one that was asked for once it goes on", async () => {
	const { store, remote } = makeFakeRemote();
	skill("one", "# One");
	const sync = new SkillsSync(notes, join(dir, "state", "skills-sync.json"), access, remote, () => {}, () => {}, "mac");
	const running = sync.sync();
	sync.pause();
	expect(sync.busy).toBe(true);
	await running;
	skill("two", "# Two");
	await sync.sync();
	expect([sync.busy, [...store.keys()]]).toEqual([false, ["one"]]);
	sync.resume();
	await expect.poll(() => [...store.keys()]).toEqual(["one", "two"]);
});

it("never propagates deletes when the skills directory disappears, >3 skills vanish at once, or a skill is unreadable/incomplete, and cleans up stale tombstones", async () => {
	const { store: remoteStore, remote, counts } = makeFakeRemote();
	remoteStore.set("alpha", makeRemoteRecord("# Alpha", []));
	remoteStore.set("beta", makeRemoteRecord("# Beta", [{ path: "references/a.md", content: "important", encoding: "utf8" }]));
	remoteStore.set("gamma", makeRemoteRecord("# Gamma", []));
	remoteStore.set("delta", makeRemoteRecord("# Delta", []));

	const stateFile = join(dir, "state", "skills-sync.json");
	const sync = new SkillsSync(notes, stateFile, access, remote, () => {}, () => {}, "test-mac");
	await sync.sync();
	expect(existsSync(join(skillsDir, "alpha", "SKILL.md"))).toBe(true);
	expect(existsSync(join(skillsDir, "beta", "references", "a.md"))).toBe(true);

	// 1a. Missing skills directory (unmounted/moved workspace) must NOT delete synced skills!
	rmSync(skillsDir, { recursive: true, force: true });
	await sync.sync();
	expect(counts().removeCalls).toBe(0);

	// 1b. Recreated empty skills directory with 4 (>3) missing synced skills must ALSO block mass deletes!
	mkdirSync(skillsDir, { recursive: true });
	await sync.sync();
	expect(counts().removeCalls).toBe(0);
	expect(remoteStore.get("alpha")?.deletedAt).toBeUndefined();
	expect(remoteStore.get("beta")?.deletedAt).toBeUndefined();

	// Re-sync on fresh state pulls beta back cleanly.
	rmSync(stateFile, { force: true });
	await sync.sync();
	expect(existsSync(join(skillsDir, "beta", "references", "a.md"))).toBe(true);

	// 2. Plant a symlink inside beta -> makes local scan incomplete -> must NOT upload partial package that wipes remote files!
	symlinkSync(join(dir, "secret.md"), join(skillsDir, "beta", "evil-link.md"));
	writeFileSync(join(skillsDir, "beta", "SKILL.md"), "# Beta edited");
	const putsBefore = counts().putCalls;
	await sync.sync();
	expect(counts().putCalls).toBe(putsBefore);
	expect(remoteStore.get("beta")?.files).toEqual([{ path: "references/a.md", content: "important", encoding: "utf8" }]);

	// 3. Tombstone with NO local state (fresh machine) removes older local copy instead of resurrecting it!
	const freshState = join(dir, "state", "fresh-sync.json");
	const oldTime = new Date(Date.now() - 60_000);
	skill("deleted-earlier", "# Old local copy");
	utimesSync(join(skillsDir, "deleted-earlier", "SKILL.md"), oldTime, oldTime);
	remoteStore.set("deleted-earlier", { ...makeRemoteRecord("# Old local copy", []), deletedAt: Date.now() });
	const freshSync = new SkillsSync(notes, freshState, access, remote, () => {}, () => {}, "fresh-mac");
	await freshSync.sync();
	expect(existsSync(join(skillsDir, "deleted-earlier", "SKILL.md"))).toBe(false);
	expect(remoteStore.get("deleted-earlier")?.deletedAt).toBeTypeOf("number");
});
