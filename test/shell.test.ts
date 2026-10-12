import { describe, expect, it } from "vitest";
import { gitPushes, simpleCommands } from "../src/approvals/shell.ts";

describe("reading a command line for git pushes", () => {
	it("splits commands and words the way a shell would, quotes and all", () => {
		expect(simpleCommands(`cd "my project" && git -c 'user.name=A B' push; echo a\\ b|wc`)).toEqual([["cd", "my project"], ["git", "-c", "user.name=A B", "push"], ["echo", "a b"], ["wc"]]);
		expect(simpleCommands(`echo "say \\"hi\\"; git push"`)).toEqual([["echo", 'say "hi"; git push']]);
	});

	it("finds real pushes, with their options and wrappers", () => {
		for (const line of [
			"git push",
			"cd repo && git push -u origin pi/fix",
			'git -C "my project" push origin main',
			"git -c 'http.extraHeader=A B' push",
			"git --git-dir /x/.git --no-pager push",
			"FOO=1 git push",
			"sudo -u me git push",
			"(cd x; git push)",
			"/usr/bin/git push",
			"bash -c 'cd x && git push origin main'",
			"sh -lc \"git push\"",
			"npm test && git push origin main",
			"git push -o ci.skip -f origin main",
			"git push -on origin main",
			"git push origin -- -n",
		]) expect(gitPushes(line), line).toEqual([{ dryRun: false }]);
	});

	it("tells a dry run, however it is spelled", () => {
		for (const line of ["git push --dry-run", "git push -n origin main", "git push -fn", "git push -nf origin main", "git -C dir push -un origin x", "git push --repo origin -n"]) {
			expect(gitPushes(line), line).toEqual([{ dryRun: true }]);
		}
	});

	it("ignores mentions and other git commands", () => {
		for (const line of ['grep -rn "git push" docs/', 'echo "git push origin main"', "git stash push", "git -C dir log --grep push", "git commit -m push", "man git push", "rg 'git push'"]) {
			expect(gitPushes(line), line).toEqual([]);
		}
	});

	it("reads a long or hostile line in linear time", () => {
		const started = Date.now();
		for (const line of ["git " + "-C ".repeat(50_000) + "x", '"'.repeat(100_000), "bash -c ".repeat(10_000) + "'git push'", "\\".repeat(100_000)]) gitPushes(line);
		expect(Date.now() - started).toBeLessThan(1000);
	});
});
