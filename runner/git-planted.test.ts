import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { gitlinks, plainConfig } from "./git-planted.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-term-index-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("gitlinks", () => {
	const git = (at: string, ...args: string[]) => execFileSync("git", ["-C", at, "-c", "user.name=a", "-c", "user.email=a@b", ...args], { encoding: "utf8" }).trim();
	for (const format of ["sha1", "sha256"]) {
		for (const version of ["2", "3", "4"]) {
			it(`finds the repos in an index of version ${version} with ${format}`, () => {
				const at = join(dir, `${format}-${version}`);
				execFileSync("git", ["init", "-q", `--object-format=${format}`, at]);
				for (const name of ["a", "b.txt", "dir with space", "é", "long".repeat(40)]) writeFileSync(join(at, name), name);
				git(at, "add", ".");
				git(at, "commit", "-qm", "x");
				const head = git(at, "rev-parse", "HEAD");
				const add = (path: string) => git(at, "update-index", "--add", "--cacheinfo", `160000,${head},${path}`);
				for (const path of ["b", "deep/er/sub", "z"]) add(path);
				if (version === "3") git(at, "update-index", "--skip-worktree", "a");
				git(at, "update-index", "--index-version", version);
				const read = () => gitlinks(readFileSync(join(at, ".git/index")), (id) => readFileSync(join(at, `.git/sharedindex.${id}`)), format === "sha1" ? 20 : 32).sort();
				expect(read()).toEqual(["b", "deep/er/sub", "z"]);
				// The rest in a file of its own, then one more, and one in place of a file.
				git(at, "update-index", "--split-index");
				add("zz");
				expect(readdirSync(join(at, ".git")).some((name) => name.startsWith("sharedindex."))).toBe(true);
				expect(read()).toEqual(expect.arrayContaining(["b", "deep/er/sub", "z", "zz"]));
				git(at, "update-index", "--cacheinfo", `160000,${head},a`);
				expect(read()).toContain("a");
			});
		}
	}

	it("makes nothing of what is no index", () => {
		expect(gitlinks(Buffer.from("x"))).toEqual([]);
		expect(gitlinks(Buffer.concat([Buffer.from("DIRC\0\0\0\x02\xff\xff\xff\xff", "latin1"), Buffer.alloc(100, 0xff)]))).toEqual([]);
	});
});

describe("plainConfig", () => {
	it("takes what git and a clone write", () => {
		expect(plainConfig("")).toBe(true);
		expect(plainConfig('[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ../../../lib\n[remote "origin"]\n\turl = https://github.com/a/b.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "a.b"]\n\tremote = origin\n\tmerge = refs/heads/a.b\n# mine\n[user]\n\tname = me\n')).toBe(true);
	});

	it("takes nothing that runs something, however it is written", () => {
		for (const text of [
			"[core]\nfsmonitor = x",
			"[CORE]\n\tFsMonitor=x",
			"[core] fsmonitor = x",
			"[core]\nbare = false\\\nfsmonitor = x",
			"[core]\nhooksPath = x",
			"[core]\nsshCommand = x",
			"[include]\npath = x",
			'[includeIf "gitdir:/"]\npath = x',
			'[filter "a"]\nclean = x',
			"[filter.a]\nclean = x",
			"[alias]\nst = !x",
			'[remote "a"]\nurl = ext::sh -c x',
			'[remote "a"]\nuploadpack = x',
			"[core]\r\nfsmonitor = x\r\n",
			"\ufeff[core]\nfsmonitor = x",
			"fsmonitor = x",
		]) expect(plainConfig(text), text).toBe(false);
	});
});
