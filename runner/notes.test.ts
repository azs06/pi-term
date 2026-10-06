import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { FromRunner, NotesFrame, NotesReport } from "../src/runner/protocol.ts";
import { commitMessage, NotesSync } from "./notes.ts";

let root: string;
let remote: string;

const author = { name: "Test User", email: "test@example.com" };

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-term-notes-"));
	remote = join(root, "remote.git");
	execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

/** One machine: its notes folder, its protected git dir, and the reports it sent. */
function machine(name: string) {
	const reports: NotesReport[] = [];
	const dir = join(root, name, "notes");
	mkdirSync(join(root, name, "state"), { recursive: true });
	const sync = new NotesSync(dir, join(root, name, "state", "notes.git"), (frame: FromRunner) => {
		if (frame.type === "notes-report") reports.push(frame);
	}, () => {});
	const frame: NotesFrame = { type: "notes", remote, token: "art_v2_secret?token", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), author, sync: false };
	sync.configure(frame);
	return {
		dir,
		reports,
		write: (file: string, text: string) => {
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, file), text);
		},
		read: (file: string) => readFileSync(join(dir, file), "utf8"),
		sync: async (mode: "local" | "remote" = "remote") => {
			const before = reports.length;
			await sync.sync(mode);
			return reports.length > before ? reports.at(-1)! : undefined;
		},
	};
}

const log = (format: string) => execFileSync("git", ["--git-dir", remote, "log", `--format=${format}`, "main"], { encoding: "utf8" }).trim();

it("pushes existing notes as the user, and another machine pulls them", async () => {
	const mac = machine("mac");
	mac.write("groceries.md", "milk\n");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true, conflicts: [] });
	expect(log("%an <%ae> %cn|%s")).toBe("Test User <test@example.com> Test User|Add groceries.md");
	expect(existsSync(join(mac.dir, ".git"))).toBe(false); // the git dir is not in the agent's folder

	const cloud = machine("cloud");
	expect(await cloud.sync()).toMatchObject({ ok: true, pushed: false });
	expect(cloud.read("groceries.md")).toBe("milk\n");
});

it("merges edits to different notes made on both machines", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();

	cloud.write("b.md", "written in the cloud\n");
	expect(await cloud.sync()).toMatchObject({ ok: true, pushed: true });
	mac.write("a.md", "a, edited on the Mac\n");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true, conflicts: [] });
	expect(mac.read("b.md")).toBe("written in the cloud\n");

	await cloud.sync();
	expect(cloud.read("a.md")).toBe("a, edited on the Mac\n");
});

it("leaves conflict markers and reports the note when both machines edit the same line", async () => {
	const mac = machine("mac");
	mac.write("todo.md", "buy milk\n");
	await mac.sync();
	const cloud = machine("cloud");
	await cloud.sync();

	cloud.write("todo.md", "buy oat milk\n");
	await cloud.sync();
	mac.write("todo.md", "buy almond milk\n");
	const report = await mac.sync();
	expect(report).toMatchObject({ ok: true, pushed: true, conflicts: ["todo.md"] });
	expect(mac.read("todo.md")).toMatch(/<<<<<<<[\s\S]*buy almond milk[\s\S]*=======[\s\S]*buy oat milk[\s\S]*>>>>>>>/);

	await cloud.sync();
	expect(cloud.read("todo.md")).toContain("<<<<<<<");
});

it("ignores hooks, even ones placed in its own git dir", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	await mac.sync();
	const hook = join(root, "mac", "state", "notes.git", "hooks", "pre-commit");
	writeFileSync(hook, "#!/bin/sh\nexit 1\n");
	chmodSync(hook, 0o755);
	mac.write("a.md", "a2\n");
	expect(await mac.sync()).toMatchObject({ ok: true, pushed: true });
});

it("reports a failure instead of throwing", async () => {
	const mac = machine("mac");
	execFileSync("rm", ["-rf", remote]);
	mac.write("a.md", "a\n");
	const report = await mac.sync();
	expect(report?.ok).toBe(false);
	expect(report?.error).toContain("git fetch");
	expect(report?.error).not.toContain("secret");
});

it("checks for changes without the network, and syncs when there are some", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a\n");
	expect(await mac.sync("local")).toMatchObject({ ok: true, pushed: true });
	expect(await mac.sync("local")).toBeUndefined(); // nothing changed: no fetch, no report
	mac.write("a.md", "a2\n");
	expect(await mac.sync("local")).toMatchObject({ ok: true, pushed: true });
});

it("writes plain commit messages", () => {
	expect(commitMessage("A\tgroceries.md")).toBe("Add groceries.md");
	expect(commitMessage("M\twork/plan.md")).toBe("Update plan.md");
	expect(commitMessage("D\told.md")).toBe("Delete old.md");
	expect(commitMessage("A\ta.md\nM\tb.md")).toBe("Update 2 notes");
});
