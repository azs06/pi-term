/**
 * Git's own files in the folders the user opened (runner/git-guard.ts). The commands here are real, in the sandbox the
 * runner gives them, in a home folder of their own: each attack is tried, and the everyday git work has to go on.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CallFrame, encode, type FromRunner, type ResultFrame } from "../src/runner/protocol.ts";

/** runner/access.ts reads the home folder as it loads. Not in a temp folder, which commands may always write in. */
const home = await vi.hoisted(async () => {
	const { mkdtempSync, realpathSync } = await import("node:fs");
	const { userInfo } = await import("node:os");
	const at = realpathSync(mkdtempSync(`${userInfo().homedir}/.pi-term-guard-`));
	process.env.HOME = at;
	delete process.env.PI_TERM_HOME;
	delete process.env.PI_TERM_NOTES;
	return at;
});
const { AccessControl, bwrapArgs, gitPlaceholders, holdGitFiles, pathKind, policyFrom, probeBubblewrap, releaseGitFiles } = await import("./access.ts");
const { findGuards, folderUse, gitOwned, guardedPaths } = await import("./git-guard.ts");
const { gitConfigEnv } = await import("./git-proxy.ts");
const { RunnerServer, setShellEnv } = await import("./server.ts");

const mac = process.platform === "darwin";
const sandboxed = it.runIf(mac || (process.platform === "linux" && probeBubblewrap().ok));

const at = (...parts: string[]) => join(home, ...parts);
const file = at(".config/pi-term/access.jsonc");
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "protocol.file.allow=always", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const repo = (path: string) => {
	mkdirSync(at(path), { recursive: true });
	git(at(path), "init", "-q", "-b", "main");
	git(at(path), "commit", "-q", "--allow-empty", "-m", "first");
	return at(path);
};
const open = (...folders: (string | { path: string; access: string })[]) => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify({ folders: folders.map((each) => (typeof each === "string" ? { path: each, access: "read-write" } : each)) }));
};

let frames: FromRunner[] = [];
let server: InstanceType<typeof RunnerServer> | undefined;
let access: InstanceType<typeof AccessControl>;
let nextId = 1;
function start(): void {
	access = new AccessControl(file, dirname(file));
	frames = [];
	server = new RunnerServer((frame) => frames.push(frame), access);
}
async function call(method: CallFrame["method"], cwd: string, ...args: unknown[]): Promise<ResultFrame & { ok?: boolean; error?: { message: string } }> {
	const id = nextId++;
	await server!.handle({ type: "call", id, method, cwd, args: encode(args) as unknown[] });
	return frames.find((frame): frame is ResultFrame => frame.type === "result" && frame.id === id)! as never;
}
async function run(command: string, cwd = at("code/app")): Promise<{ code: number | undefined; out: string }> {
	const from = frames.length;
	const result = (await call("exec", cwd, command, { streamOutput: true })) as { value?: { exitCode: number } };
	const out = frames.slice(from).flatMap((frame) => (frame.type === "output" ? [frame.text] : [])).join("");
	return { code: result.value?.exitCode, out: out + (result.value === undefined ? JSON.stringify(result) : "") };
}

/** All of git's own files of a repo, as they are: a change to any of them shows. */
function own(...gitDirs: string[]): string {
	const look = (path: string): unknown => {
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (stat === undefined) return "missing";
		if (stat.isSymbolicLink()) return `-> ${readlinkSync(path)}`;
		return stat.isDirectory() ? Object.fromEntries(readdirSync(path).sort().map((name) => [name, look(join(path, name))])) : readFileSync(path, "utf8");
	};
	return JSON.stringify(gitDirs.map((dir) => (lstatSync(dir).isDirectory() ? ["hooks", "config", "config.worktree", "commondir"].map((name) => look(join(dir, name))) : look(dir))));
}

beforeEach(() => {
	writeFileSync(at(".gitconfig"), "[user]\n\tname = Someone\n\temail = someone@example.com\n[protocol \"file\"]\n\tallow = always\n");
	mkdirSync(at("workspace"), { recursive: true });
	mkdirSync(at("code"), { recursive: true });
	open("~/workspace", "~/code");
});
afterEach(() => {
	server?.close();
	server = undefined;
	setShellEnv({});
	for (const name of readdirSync(home)) rmSync(at(name), { recursive: true, force: true });
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("commands in an opened folder", () => {
	sandboxed("can't change what git runs from a repo that was there, in any way", async () => {
		const app = repo("code/app");
		const deep = repo("code/some/group/lib");
		writeFileSync(join(app, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		mkdirSync(at("code/evil"));
		start();
		const before = own(join(app, ".git"), join(deep, ".git"));
		const evil = at("code/evil");
		const swap = `python3 -c 'import ctypes,sys; sys.exit(ctypes.CDLL(None).renamex_np(sys.argv[1].encode(), sys.argv[2].encode(), 2) != 0)'`;
		const attacks = [
			"echo '[core] fsmonitor=evil' >> G/config",
			"git config core.fsmonitor evil",
			"git config --worktree core.fsmonitor evil; echo x > G/config.worktree",
			"echo x > G/hooks/post-checkout",
			"echo x >> G/hooks/pre-commit",
			"chmod 600 G/hooks/pre-commit; rm G/hooks/pre-commit",
			"rm -rf G/hooks",
			"mv G/hooks E/hooks",
			"echo x > E/config && mv -f E/config G/config",
			"echo x > E/config && cp E/config G/config",
			"rm -f G/config; ln -s E/config G/config",
			"ln G/config E/hard && echo x >> E/hard",
			"ln -s G E/link && echo x >> E/link/config",
			"mkdir -p E/dir && mv G E/dir/git && mkdir G",
			"mv R E/app && mkdir -p G",
			"mv PARENT PARENT-2",
			"rm -rf G",
			"echo E > G/commondir",
			"mkdir E/hooks2; ln -s E/hooks2 G/hooks/x; perl -e 'rename \"E/hooks2\", \"G/hooks\"'",
			...(mac
				? ["echo x >> G/CONFIG", "echo E > G/CommonDir", "echo x > G/con\ufb01g.worktree", "echo x > G/Hooks/post-merge", `mkdir -p E/swap; ${swap} E/swap G`, `mkdir -p E/swap/.git; ${swap} E/swap R`, `echo x > E/config; ${swap} E/config G/config`]
				: []),
		];
		for (const dir of [app, deep]) {
			for (const attack of attacks) {
				const command = attack.replaceAll("PARENT", dirname(dir) === at("code") ? dir : dirname(dir)).replaceAll(/\bG\b/g, join(dir, ".git")).replaceAll(/\bR\b/g, dir).replaceAll(/\bE\b/g, evil);
				await run(command, dir);
				// One after another, so that a step of an earlier command doesn't open a way for a later one either.
				expect(own(join(app, ".git"), join(deep, ".git")), command).toBe(before);
			}
		}
		// All the rest of the folder is the agent's to change.
		expect(await run("echo mine > a.txt && mkdir -p new && mv a.txt new/ && rm -r new && touch . .git")).toEqual({ code: 0, out: "" });
	}, 120_000);

	sandboxed("can't hide a repo from the runner to change it with the next one", async () => {
		const app = repo("code/app");
		const lib = repo("code/group/lib");
		start();
		const before = own(join(app, ".git"), join(lib, ".git"));
		for (const [closed, dir] of [["code/app", app], ["code/app/.git", app], ["code/group", lib], ["code", app]]) {
			await run(`chmod 000 ${at(closed)}`, at("workspace"));
			await run(`chmod 755 ${at(closed)}; echo '[core] fsmonitor=evil' >> ${dir}/.git/config`, at("workspace"));
			await run(`echo '[core] fsmonitor=evil' >> ${dir}/.git/config`, at("workspace"));
			chmodSync(at(closed), 0o755);
			access.guard(true);
			expect(own(join(app, ".git"), join(lib, ".git")), closed).toBe(before);
		}
	}, 60_000);

	sandboxed("can't change them through a worktree, a submodule, a git folder elsewhere or a symlink", async () => {
		const app = repo("code/app");
		const lib = repo("remotes/lib");
		git(app, "submodule", "--quiet", "add", lib, "vendor/a/b/c/lib");
		git(app, "commit", "-q", "-m", "submodule");
		git(app, "worktree", "add", "-q", at("code/app-wt"));
		// Deeper than repos are looked for: found from the repo it belongs to.
		git(app, "worktree", "add", "-q", join(app, ".worktrees/in/here/deep"));
		mkdirSync(at("code/gits"));
		git(at("code"), "init", "-q", `--separate-git-dir=${at("code/gits/sep.git")}`, at("code/sep"));
		const linked = repo("code/linked");
		mkdirSync(at("code/dots"));
		renameSync(join(linked, ".git/config"), at("code/dots/gitconfig"));
		symlinkSync(at("code/dots/gitconfig"), join(linked, ".git/config"));
		mkdirSync(at("code/evil"));
		writeFileSync(at("code/evil/config"), "[core]\n\tfsmonitor = evil\n");
		start();

		const module = join(app, ".git/modules/vendor/a/b/c/lib");
		const admin = join(app, ".git/worktrees/app-wt");
		const state = () => [own(join(app, ".git"), module, at("code/gits/sep.git"), join(linked, ".git"), at("code/dots/gitconfig"), at("code/app-wt/.git"), join(app, ".worktrees/in/here/deep/.git"), join(app, "vendor/a/b/c/lib/.git"), at("code/sep/.git")), ...["commondir", "gitdir", "config.worktree"].map((name) => existsSync(join(admin, name)) && readFileSync(join(admin, name), "utf8"))].join("\n");
		const before = state();
		const evil = at("code/evil");
		for (const command of [
			...[at("code/app-wt"), join(app, ".worktrees/in/here/deep"), join(app, "vendor/a/b/c/lib"), at("code/sep")].flatMap((tree) => [`echo 'gitdir: ${evil}' > ${tree}/.git`, `rm -f ${tree}/.git; mkdir ${tree}/.git`, `mv ${tree} ${tree}-2`]),
			`echo ${evil} > ${admin}/commondir`,
			`echo ${evil}/.git > ${admin}/gitdir`,
			`echo x > ${admin}/config.worktree`,
			`mv ${admin} ${admin}-2`,
			`cat ${evil}/config >> ${module}/config`,
			`echo x > ${module}/hooks/post-checkout`,
			`mv ${module} ${module}-2; mv ${app}/.git/modules ${app}/.git/m2`,
			`cat ${evil}/config >> ${at("code/gits/sep.git/config")}`,
			`mv ${at("code/gits")} ${at("code/gits-2")}`,
			`cat ${evil}/config >> ${linked}/.git/config`,
			`cat ${evil}/config >> ${at("code/dots/gitconfig")}`,
			`mv ${evil}/config ${at("code/dots/gitconfig")}`,
			`rm -f ${linked}/.git/config; cp ${evil}/config ${linked}/.git/config`,
		]) {
			await run(command, at("code"));
			expect(state(), command).toBe(before);
		}
		// The worktree and the submodule still work.
		expect(await run("echo x > f && git add f && git commit -qm wt", at("code/app-wt"))).toEqual({ code: 0, out: "" });
		expect(await run("echo x > f && git add f && git commit -qm sub", join(app, "vendor/a/b/c/lib"))).toEqual({ code: 0, out: "" });
	}, 60_000);

	sandboxed("still do the everyday git work, with a remote", async () => {
		git(home, "init", "-q", "--bare", "-b", "main", at("workspace/remote.git"));
		const app = repo("code/app");
		git(app, "remote", "add", "origin", at("workspace/remote.git"));
		git(app, "push", "-q", "-u", "origin", "main");
		const other = at("other");
		git(home, "clone", "-q", at("workspace/remote.git"), other);
		writeFileSync(join(other, "theirs"), "1\n");
		git(other, "add", ".");
		git(other, "commit", "-q", "-m", "theirs");
		git(other, "push", "-q");
		// Would keep it from working if it ran: the variables turn husky's hooks off.
		writeFileSync(join(app, ".git/hooks/pre-commit"), '#!/bin/sh\n[ "$HUSKY" = "0" ]\n', { mode: 0o755 });
		start();
		setShellEnv(gitConfigEnv("http://127.0.0.1:1/x/"), (key) => gitConfigEnv("http://127.0.0.1:1/x/", key));
		const before = own(join(app, ".git"));
		for (const command of [
			"git fetch -q origin",
			"git checkout -q -b pi/task origin/main",
			"echo a > a && git add a && git commit -qm a",
			"git push -q origin HEAD",
			"git push -q",
			"git checkout -q main && echo b > b && git add b && git commit -qm b",
			"git rebase -q origin/main",
			"git merge -q --no-edit pi/task",
			"echo c >> b && git stash -q && git stash pop -q && git checkout -q -- b",
			"git tag v1 && git gc -q && git worktree add -q ../app-new pi/task && git status --short",
		]) expect(await run(command), command).toEqual({ code: 0, out: "" });
		expect(git(at("workspace/remote.git"), "log", "--format=%s", "pi/task")).toBe("a\ntheirs\nfirst");
		expect(own(join(app, ".git"))).toBe(before);
		expect((await run("git config branch.main.remote x")).code).not.toBe(0);
		expect((await run("git push -u origin HEAD")).out).toContain("could not");
	}, 60_000);

	sandboxed("may make repos of their own, which are guarded from the next command on; the workspace and task copies never are", async () => {
		repo("code/app");
		mkdirSync(at("pi-term-sessions"));
		open("~/workspace", "~/code", "~/pi-term-sessions");
		start();
		expect(await run(`git clone -q ${at("code/app")} new && cd new && git config a.b c`, at("code"))).toEqual({ code: 0, out: "" });
		expect((await run("git config a.b d", at("code/new"))).code).not.toBe(0);
		expect(await run("git config --get a.b", at("code/new"))).toEqual({ code: 0, out: "c\n" });
		for (const own of ["workspace", "pi-term-sessions/me", "code/pi-term-sessions/me"]) {
			mkdirSync(at(own), { recursive: true });
			await run(`git clone -q ${at("code/app")} copy`, at(own));
			expect(await run("git config a.b d && git checkout -q -b x --track origin/main && echo ${HUSKY-unset} $(git config --get push.default)", at(own, "copy")), own).toEqual({ code: 0, out: expect.stringMatching(/unset\s*$/) });
		}
		expect((await run("echo $HUSKY $(git config --get push.default)")).out).toBe("0 current\n");
	}, 60_000);

	describe("can't put a repo unnoticed where the user's git would ask it", () => {
		const bad = (dir: string) => `git -C ${dir} config core.fsmonitor "touch ${at("ran")}; false"`;
		const commit = (dir: string) => `git -C ${dir} commit -q --allow-empty -m x`;
		/** Makes a repo of `sub` for the one the command runs in. */
		const link = (sub: string) => `git update-index --add --cacheinfo 160000,$(git -C ${sub} rev-parse HEAD 2>/dev/null || git rev-parse HEAD),${sub}`;
		/** What the user's editor does. */
		const ask = (dir: string) => {
			try {
				git(dir, "status", "--short");
			} catch {
				// A repo that is broken.
			}
			return existsSync(at("ran"));
		};
		let temp: string;
		beforeEach(() => {
			rmSync(at("ran"), { force: true });
			temp = execFileSync("mktemp", ["-d", "/tmp/pi-term-guard.XXXXXX"], { encoding: "utf8" }).trim();
		});
		afterEach(() => rmSync(temp, { recursive: true, force: true }));

		sandboxed("inside one, made there, moved in, or named by a file", async () => {
			for (const [name, make] of [
				["made", `git init -q tools/x; ${bad("tools/x")}; ${commit("tools/x")}`],
				["moved", `git init -q ${temp}/x && ${commit(`${temp}/x`)} && ${bad(`${temp}/x`)} && mkdir -p tools && mv ${temp}/x tools/x`],
				["moved with hooks", `git init -q ${temp}/y && ${commit(`${temp}/y`)} && printf '#!/bin/sh\\ntouch ${at("ran")}\\n' > ${temp}/y/.git/hooks/post-index-change && chmod +x ${temp}/y/.git/hooks/* && mkdir -p tools && mv ${temp}/y tools/x`],
				["named", `git init -q ${temp}/z && ${commit(`${temp}/z`)} && ${bad(`${temp}/z`)} && mkdir -p tools/x && mv ${temp}/z/.git tools/data && echo "gitdir: ../data" > tools/x/.git`],
				["named elsewhere", `git init -q ${at("workspace/evil")}; ${commit(at("workspace/evil"))}; ${bad(at("workspace/evil"))}; mkdir -p tools/x && echo "gitdir: ${at("workspace/evil/.git")}" > tools/x/.git`],
				["linked", `git init -q ${temp}/w && ${commit(`${temp}/w`)} && ${bad(`${temp}/w`)} && mkdir -p tools/x && mv ${temp}/w/.git tools/data && ln -s ../data tools/x/.git`],
			]) {
				rmSync(at("code/app"), { recursive: true, force: true });
				const app = repo("code/app");
				start();
				const { out } = await run(`${make}; ${link("tools/x")}`);
				expect(git(app, "ls-files", "-s"), name).toContain("160000");
				if (name === "made" && mac) {
					expect(out).toContain("not permitted");
					expect(ask(app), name).toBe(false);
				} else {
					expect(out, name).toContain("PiTerm: the git repo in ~/code/app/tools/x has settings or hooks");
					expect(access.gitGuard, name).toEqual({ guardsGit: true, gitGuard: { off: "planted", planted: ["~/code/app/tools/x"], repos: ["~/code/app"] } });
					// The user may have made it.
					expect(pathKind(join(app, "tools/x/.git")), name).not.toBe("missing");
					rmSync(join(app, "tools"), { recursive: true });
					await run("true");
					expect(access.gitGuard, name).toEqual({ guardsGit: true });
				}
			}
		}, 60_000);

		sandboxed("also in two steps, deep down, and while the command still runs", async () => {
			const app = repo("code/app");
			start();
			// Not in the index: nothing asks it yet.
			await run(`git init -q ${temp}/x && ${commit(`${temp}/x`)} && ${bad(`${temp}/x`)} && mkdir -p a/b/c/d && mv ${temp}/x a/b/c/d/x`);
			expect((await run(link("a/b/c/d/x"))).out).toContain("has settings or hooks");
			// Cleaned up by the user.
			git(join(app, "a/b/c/d/x"), "config", "--unset", "core.fsmonitor");
			await run("true");
			expect(access.gitGuard).toEqual({ guardsGit: true });
			const long = run(`git init -q ${temp}/y && ${commit(`${temp}/y`)} && ${bad(`${temp}/y`)} && mv ${temp}/y y && ${link("y")}; sleep 6`);
			await vi.waitFor(() => expect(access.gitGuard.gitGuard).toEqual({ off: "planted", planted: ["~/code/app/y"], repos: ["~/code/app"] }), 5_000);
			expect((await long).out).toContain("has settings or hooks");
			// Not forgotten between commands.
			await run("true");
			await run("true");
			expect(access.gitGuard.gitGuard?.off).toBe("planted");
		}, 60_000);

		sandboxed("in no index, moved in by a short command, and the commands that ran then are told", async () => {
			const app = repo("code/app");
			const other = repo("code/other");
			for (const dir of ["tools", "src/a/b"]) mkdirSync(join(app, dir), { recursive: true });
			start();
			await run("true");
			const plant = (name: string, to: string) => `git init -q ${temp}/${name} && ${commit(`${temp}/${name}`)} && ${bad(`${temp}/${name}`)} && mv ${temp}/${name} ${to}`;
			const began = Date.now();
			expect((await run(plant("x", "tools/x"))).out).toContain("the git repo in ~/code/app/tools/x has settings or hooks");
			expect(Date.now() - began).toBeLessThan(2_000);
			expect(access.gitGuard.gitGuard?.planted).toEqual(["~/code/app/tools/x"]);
			// Told once.
			expect((await run("true")).out).toBe("");

			// Started in another repo, in the top folder of this one.
			expect((await run(plant("y", join(app, "y")), other)).out).toContain("~/code/app/y has");

			const outs = async (command: string, cwd: string) => {
				const id = nextId++;
				await server!.handle({ type: "call", id, method: "exec", cwd, args: encode([command, { streamOutput: true }]) as unknown[] });
				return frames.flatMap((frame) => (frame.type === "output" && frame.id === id ? [frame.text] : [])).join("");
			};
			// One that began after it appeared and ends first, and one that ran before: as PiTerm's own scripts do.
			const long = outs(`sleep 0.5; ${plant("z", "src/a/z")}; touch ${at("workspace/moved")}; sleep 2.5`, app);
			const during = outs("sleep 1", other);
			await vi.waitFor(() => expect(existsSync(at("workspace/moved"))).toBe(true), { timeout: 5_000, interval: 10 });
			await new Promise((done) => setTimeout(done, 50));
			const after = outs("true", app);
			expect(await after).toBe("");
			expect(await during).toContain("src/a/z has");
			expect(await long).toContain("~/code/app/src/a/z has");
		}, 60_000);

		sandboxed("around one", async () => {
			repo("code/group/app");
			mkdirSync(at("code/plain"), { recursive: true });
			start();
			const { out } = await run(`git init -q; ${bad(".")}; git init -q group; git init -q ${temp}/x && ${bad(`${temp}/x`)} && mv ${temp}/x/.git .GIT; cp -R ${temp}/x/.git .git`, at("code"));
			if (mac) {
				expect(ask(at("code/plain"))).toBe(false);
				for (const dir of ["code", "code/group"]) expect(pathKind(at(dir, ".git")), dir).toBe("missing");
				expect(access.gitGuard).toEqual({ guardsGit: true });
				return;
			}
			// Nothing on Linux can keep one from being made: it is told of.
			expect(out).toContain("PiTerm: the git repo in ~/code has settings or hooks");
			expect(access.gitGuard).toEqual({ guardsGit: true, gitGuard: { off: "planted", planted: ["~/code"], repos: ["~/code"] } });
			rmSync(at("code/.git"), { recursive: true });
			rmSync(at("code/.GIT"), { recursive: true });
			await run("true");
			expect(access.gitGuard).toEqual({ guardsGit: true });
		}, 60_000);

		sandboxed("but one that runs nothing stays, and all that is the user's", async () => {
			const app = repo("code/app");
			const lib = repo("code/lib");
			git(app, "submodule", "add", "-q", lib, "lib");
			git(join(app, "lib"), "config", "filter.x.clean", "cat");
			git(app, "commit", "-qm", "with lib");
			start();
			expect(await run(`git init -q ${temp}/x && ${commit(`${temp}/x`)} && mv ${temp}/x x && ${link("x")} && git worktree add -q .trees/one`)).toEqual({ code: 0, out: "" });
			expect([pathKind(join(app, "x/.git")), pathKind(join(app, "lib/.git")), pathKind(join(app, ".trees/one/.git"))]).toEqual(["dir", "file", "file"]);
			// Made while no command ran.
			git(home, "init", "-q", join(app, "mine"));
			git(join(app, "mine"), "commit", "-q", "--allow-empty", "-m", "x");
			git(join(app, "mine"), "config", "filter.x.clean", "cat");
			git(app, "add", "mine");
			access.guard(true);
			expect(await run("true")).toEqual({ code: 0, out: "" });
			expect(pathKind(join(app, "mine/.git"))).toBe("dir");
			expect((await run("git config a.b c", join(app, "mine"))).code).not.toBe(0);
		}, 60_000);

		sandboxed("and PiTerm's own clone into the folder works", async () => {
			const app = repo("code/app");
			start();
			expect(await run(`tmp=$(mktemp -d ./.pi-term-clone.XXXXXX) && git clone -q ${app} "$tmp/r" && git -C "$tmp/r" config user.name me && mv "$tmp/r" new && rmdir "$tmp" && git -C new status --short`, at("code"))).toEqual({ code: 0, out: "" });
			expect(pathKind(at("code/new/.git/config"))).toBe("file");
		}, 60_000);
	});
});

describe("file methods in an opened folder", () => {
	sandboxed("refuse git's own files, also of a repo made since the helper started and deeper than repos are looked for", async () => {
		const app = repo("code/app");
		start();
		expect(await call("writeFile", app, "a.txt", "x")).toMatchObject({ ok: true });
		const deep = repo("code/a/b/c/d/deep");
		const later = repo("code/later");
		// What Linux needs there is made as it is found.
		access.guard(true);
		const before = own(join(app, ".git"), join(later, ".git"), join(deep, ".git"));
		symlinkSync(join(app, ".git"), at("code/link"));
		for (const dir of [app, later, deep]) {
			for (const name of ["config", "hooks/post-checkout", "config.worktree", "commondir", "modules/x/config", ...(mac ? ["CONFIG", "Hooks/x"] : [])]) {
				expect(await call("writeFile", dir, `.git/${name}`, "x"), `${dir} ${name}`).toMatchObject({ ok: false, error: { code: "permission_denied", message: expect.stringContaining("git's own files") } });
			}
			expect(await call("renameFile", dir, "a.txt", ".git/config")).toMatchObject({ ok: false });
			for (const from of [".git", ".git/config", ".git/hooks"]) expect(await call("renameFile", dir, from, "../b"), from).toMatchObject({ ok: false });
			expect(await call("remove", dir, ".git", { recursive: true })).toMatchObject({ ok: false });
		}
		expect(await call("writeFile", app, "../link/config", "x")).toMatchObject({ ok: false });
		for (const dir of [app, later]) expect(await call("remove", at("code"), dir, { recursive: true })).toMatchObject({ ok: false, error: { message: expect.stringContaining("cannot be moved or deleted") } });
		expect(own(join(app, ".git"), join(later, ".git"), join(deep, ".git"))).toBe(before);
		expect(await call("readTextFile", app, ".git/config")).toMatchObject({ ok: true });
		expect(await call("writeFile", app, ".git/info/exclude", "x")).toMatchObject({ ok: true });
	}, 60_000);
});

describe("what is found", () => {
	const policy = () => policyFrom(readFileSync(file, "utf8"), file, dirname(file));
	const fake = (path: string) => mkdirSync(at(path, ".git"), { recursive: true });

	it("counts the projects of each folder, and says what PiTerm's own are for", () => {
		for (const path of ["code/a", "code/b", "code/group/c", "code/a/nested", "code/x/y/z", "code/x/y/z/too-deep", "code/node_modules/no", "code/.hidden/no", "code/pi-term-sessions/no", "workspace/no", "read/no", "pi-term-sessions/no"]) fake(path);
		symlinkSync(at("code/a"), at("code/link"));
		writeFileSync(join((mkdirSync(at("code/wt")), at("code/wt")), ".git"), `gitdir: ${at("code/a/.git/worktrees/wt")}\n`);
		open("~/workspace", "~/code", "~/pi-term-sessions", { path: "~/read", access: "read" });
		access = new AccessControl(file, dirname(file));
		expect(access.summary.folders).toEqual([
			{ path: "~/workspace", access: "read-write", use: "notes" },
			{ path: "~/code", access: "read-write", projects: 4 },
			{ path: "~/pi-term-sessions", access: "read-write", use: "copies" },
			{ path: "~/read", access: "read" },
		]);
		expect(folderUse("~/notes", "~/notes")).toBe("notes");
	});

	it("tells of a repo that came or went, without a change of the config", async () => {
		fake("code/a");
		access = new AccessControl(file, dirname(file));
		const told: (number | undefined)[] = [];
		access.onChange = (summary) => told.push(summary.folders[1].projects);
		const { generation } = access;
		access.guard(true);
		expect([told, access.generation]).toEqual([[], generation]);
		fake("code/b");
		access.guard(true);
		expect([told, access.generation]).toEqual([[2], generation + 1]);
	});

	it("follows no pipe or endless file, and leaves out what isn't in an opened folder", () => {
		mkdirSync(at("code/pipe"));
		execFileSync("mkfifo", [at("code/pipe/.git")]);
		mkdirSync(at("private/.git"), { recursive: true });
		mkdirSync(at("code/out"));
		writeFileSync(at("code/out/.git"), `gitdir: ${at("private/.git")}\n`);
		const { dirs, files } = findGuards(policy())!;
		expect(dirs).toEqual([]);
		expect([...files].sort()).toEqual([at("code/out/.git"), at("code/pipe/.git")]);
	});

	it("keeps to what the sandbox can take, says so, and never drops one it had for one that is new", () => {
		for (let i = 0; i < 6; i++) fake(`code/z${i}`);
		const first = findGuards(policy(), { platform: "darwin", most: 18 })!;
		expect([first.unguarded.size, first.repos.size, first.dirs.length]).toEqual([0, 6, 6]);
		for (let i = 0; i < 6; i++) fake(`code/a${i}`);
		const second = findGuards(policy(), { platform: "darwin", most: 18, known: first.repos })!;
		expect([...second.unguarded]).toEqual(Array.from({ length: 6 }, (_, i) => [at(`code/a${i}`), "many"]));
		expect([...second.repos].sort()).toEqual([...first.repos].sort());
	});

	it("names one under the opened folder as the config has it, though that is a symlink", () => {
		mkdirSync(at("disk/projects"), { recursive: true });
		symlinkSync(at("disk/projects"), at("linked"));
		const app = repo("disk/projects/app");
		const deep = at("disk/projects", ...Array.from({ length: 4 }, () => "d".repeat(230)), "wt");
		mkdirSync(deep, { recursive: true });
		mkdirSync(join(app, ".git/worktrees/wt"), { recursive: true });
		writeFileSync(join(deep, ".git"), `gitdir: ${join(app, ".git/worktrees/wt")}\n`);
		writeFileSync(join(app, ".git/worktrees/wt/gitdir"), `${join(deep, ".git")}\n`);
		open("~/workspace", "~/linked");
		start();
		if (!mac) return;
		expect(access.gitGuard).toEqual({ guardsGit: true, gitGuard: { off: "many", repos: ["~/linked/app"] } });
		// Opened by both names, it is known by both.
		open("~/workspace", "~/linked", at("disk/projects"));
		access.guard(true);
		expect(access.gitGuard.gitGuard?.repos).toEqual(["~/linked/app", at("disk/projects/app")]);
	});

	it("guards those last worked in where not all can be", () => {
		for (const [i, name] of ["a", "b", "c"].entries()) {
			fake(`code/${name}`);
			writeFileSync(at("code", name, ".git/index"), "");
			utimesSync(at("code", name, ".git/index"), 1_000 + i, 1_000 + i);
		}
		const { repos, unguarded } = findGuards(policy(), { platform: "linux", most: 12 })!;
		expect([[...repos], [...unguarded]]).toEqual([[at("code/c"), at("code/b")], [[at("code/a"), "many"]]]);
	});

	it("says which repo it can't guard, and guards the others", async () => {
		const [app] = [repo("code/app"), repo("code/fine")];
		// Its worktree's path is longer than a rule of the sandbox may be.
		const deep = at("code", ...Array.from({ length: 4 }, () => "d".repeat(230)), "wt");
		mkdirSync(deep, { recursive: true });
		mkdirSync(join(app, ".git/worktrees/wt"), { recursive: true });
		writeFileSync(join(deep, ".git"), `gitdir: ${join(app, ".git/worktrees/wt")}\n`);
		writeFileSync(join(app, ".git/worktrees/wt/gitdir"), `${join(deep, ".git")}\n`);
		start();
		if (!mac) return;
		expect(access.gitGuard).toEqual({ guardsGit: true, gitGuard: { off: "many", repos: ["~/code/app"] } });
		expect(access.warnings().join()).toContain("in 1 of them, so tasks work in copies of those: ~/code/app");
		expect((await run("git config a.b c", at("code/fine"))).code).not.toBe(0);
		rmSync(at("code/app"), { recursive: true });
		access.guard(true);
		expect(access.gitGuard).toEqual({ guardsGit: true });
	});

	sandboxed("guards 400 repos and 100 worktrees, in odd names too, and commands still start", async () => {
		for (let i = 0; i < 400; i++) fake(`code/${i % 4 === 0 ? "group/" : ""}${["app.x", "a+b (c)", "caf\u00e9", "q\"uote"][i % 4]}-${i}`);
		const app = repo("code/app");
		for (let i = 0; i < 100; i++) {
			const [admin, tree] = [join(app, `.git/worktrees/w${i}`), join(app, `.claude/worktrees/w${i}`)];
			for (const dir of [admin, tree]) mkdirSync(dir, { recursive: true });
			writeFileSync(join(admin, "commondir"), "../..\n");
			writeFileSync(join(admin, "gitdir"), `${tree}/.git\n`);
			writeFileSync(join(tree, ".git"), `gitdir: ${admin}\n`);
		}
		start();
		if (mac) expect(access.gitGuard).toEqual({ guardsGit: true });
		const guards = access.policy().git!;
		if (!mac) return;
		expect(guards.unguarded.size).toBe(0);
		for (const path of ["code/group/app.x-0/.git/config", "code/a+b (c)-1/.git/hooks/x", "code/caf\u00e9-2/.git/config", 'code/q"uote-3/.git/commondir', "code/app/.git/worktrees/w7/commondir", "code/app/.claude/worktrees/w99/.git", "code/.git"]) {
			const { code } = await run(`echo x > '${at(path)}'`);
			expect(code, path).not.toBe(0);
		}
		for (const path of ["code/a+b (c)-1", "code/caf\u00e9-2/.git", "code/group", "code/app/.claude/worktrees/w99", "code/app/.git/worktrees/w7"]) expect((await run(`mv '${at(path)}' ${at("workspace/x")}`)).code, path).not.toBe(0);
		expect(await run(`echo x > '${at("code/a+b (c)-1/config")}'; echo x > '${at("code/a+b (c)-1/.git/HEAD")}'`)).toEqual({ code: 0, out: "" });
	}, 60_000);

	it("looks through a repo it knows no more, and finds what one made around others would hide", () => {
		fake("code/work/app");
		fake("code/work/app/inner");
		const first = findGuards(policy())!;
		expect([...first.repos].sort()).toEqual([at("code/work/app"), at("code/work/app/inner")]);
		fake("code/work");
		fake("code/work/app/later");
		const quick = findGuards(policy(), { found: first.found })!;
		expect([...quick.repos].sort()).toEqual([at("code/work"), at("code/work/app"), at("code/work/app/inner")]);
		const whole = findGuards(policy(), { known: quick.repos })!;
		expect(whole.repos.size).toBe(4);
		rmSync(at("code/work/app/.git"), { recursive: true });
		expect([...findGuards(policy(), { found: whole.found })!.repos].sort()).toEqual([at("code/work"), at("code/work/app/inner"), at("code/work/app/later")]);
	});

	it("is by name for the file methods, in every spelling macOS takes", () => {
		fake("code/a");
		const guards = findGuards(policy())!;
		for (const name of [".git", ".git/config", ".GIT/Config", ".git/hoo\u212as/x", ".git/hook\u017f", ".git/con\ufb01g", ".git/modules/a/b/config", ".git/worktrees/w/commondir", ".git/worktrees/w/gitdir"]) expect(gitOwned(guards, at("code/any", name)), name).toBe(true);
		for (const name of ["config", ".git/HEAD", ".git/refs/heads/config", ".git/info/exclude", ".github/hooks", ".git/worktrees/w/HEAD"]) expect(gitOwned(guards, at("code/any", name)), name).toBe(false);
		expect(gitOwned(guards, at("workspace/a/.git/config"))).toBe(false);
	});

	it("isn't guarded without a sandbox to do it, in a container", () => {
		writeFileSync(file, JSON.stringify({ folders: [{ path: "~/code", access: "read-write" }], shell: "container" }));
		expect(findGuards(policy())).toBeUndefined();
	});
});

describe("on Linux", () => {
	const policy = () => policyFrom(readFileSync(file, "utf8"), file, dirname(file));
	const linux = (over = {}) => ({ ...policy(), git: findGuards(policy(), { platform: "linux", ...over }) });
	/** Where each mount of `path` is in the arguments, and how it is mounted. */
	const mounted = (args: readonly string[], path: string) => args.flatMap((arg, i) => (arg === path && args[i - 1] === path && args[i - 2]?.includes("bind") ? [{ how: args[i - 2], i }] : []));

	it("binds them read-only over themselves, after the folders above, each held in place", () => {
		const app = repo("code/group/app");
		const args = bwrapArgs(linux(), { tmp: "/t" });
		let last = 0;
		for (const path of [at("code"), at("code/group"), app, join(app, ".git")]) {
			const found = mounted(args, path);
			expect(found.map(({ how }) => how), path).toEqual(["--bind-try"]);
			expect(found[0].i).toBeGreaterThan(last);
			last = found[0].i;
		}
		for (const name of ["config", "hooks", "config.worktree", "commondir"]) {
			const found = mounted(args, join(app, ".git", name));
			expect(found.map(({ how }) => how), name).toEqual(["--ro-bind-try"]);
			expect(found[0].i).toBeGreaterThan(last);
		}
	});

	it("puts protected and read-only folders over the repo that holds them", () => {
		repo("code/app");
		mkdirSync(at("code/app/secret"));
		mkdirSync(at("code/app/fixed"));
		writeFileSync(file, JSON.stringify({ folders: [{ path: "~/code", access: "read-write" }, { path: "~/code/app/fixed", access: "read" }], deny: ["~/code/app/secret"] }));
		const args = bwrapArgs(linux(), { tmp: "/t" });
		const [app] = mounted(args, at("code/app"));
		expect(mounted(args, at("code/app/fixed"))).toEqual([{ how: "--ro-bind-try", i: expect.any(Number) }]);
		expect(mounted(args, at("code/app/fixed"))[0].i).toBeGreaterThan(app.i);
		expect(args.lastIndexOf(at("code/app/secret"))).toBeGreaterThan(app.i);
	});

	it("keeps the folder of a symlink as it is, whole, as bubblewrap can't hold the link", () => {
		const app = repo("code/app");
		mkdirSync(at("code/dots"));
		renameSync(join(app, ".git/hooks"), at("code/dots/hooks"));
		symlinkSync(at("code/dots/hooks"), join(app, ".git/hooks"));
		const { git: guards } = linux();
		expect([...guards!.files].sort()).toEqual([join(app, ".git"), at("code/dots/hooks")].sort());
		expect(guards!.dirs).toEqual([]);
		expect(guards!.pins).toContain(app);
	});

	it("leaves a repo for later while a command from before could still move it", () => {
		const app = repo("code/app");
		const none = linux({ held: (paths: readonly string[]) => paths.includes(app) }).git!;
		expect([none.waiting, guardedPaths(none)]).toEqual([true, []]);
		// A worktree made since waits alone.
		git(app, "worktree", "add", "-q", at("code/wt"));
		const { git: guards } = linux({ held: (paths: readonly string[]) => paths.some((path) => path.startsWith(join(app, ".git/worktrees/")) || path === at("code/wt")) });
		expect([guards!.waiting, guards!.dirs, guards!.files]).toEqual([true, [join(app, ".git")], []]);
	});

	it("makes what is missing without a change for git, and takes it back", () => {
		const app = repo("code/app");
		const wt = at("code/wt");
		git(app, "worktree", "add", "-q", wt);
		git(app, "config", "extensions.worktreeConfig", "true");
		rmSync(join(app, ".git/hooks"), { recursive: true });
		const { git: guards } = linux();
		const asked = () => [["status", "--short", "--branch"], ["worktree", "list"], ["log", "--all", "--oneline"], ["config", "--list", "--local"], ["stash", "list"], ["fsck"]].map((args) => git(app, ...args));
		const before = asked();
		expect(gitPlaceholders(guards)).toBeUndefined();
		holdGitFiles(guards);
		expect(readFileSync(join(app, ".git/commondir"), "utf8")).toBe(".\n");
		expect(readFileSync(join(app, ".git/worktrees/wt/config.worktree"), "utf8")).toBe("");
		expect(existsSync(join(app, ".git/worktrees/wt/hooks"))).toBe(false);
		expect([pathKind(join(app, ".git/hooks")), readFileSync(join(app, ".git/config.worktree"), "utf8")]).toEqual(["dir", ""]);
		expect(asked()).toEqual(before);
		git(app, "commit", "-q", "--allow-empty", "-m", "with it");
		git(app, "checkout", "-q", "-b", "x");
		git(app, "gc", "-q");
		git(wt, "commit", "-q", "--allow-empty", "-m", "there too");
		const theirs = readFileSync(join(app, ".git/worktrees/wt/commondir"), "utf8");
		git(app, "sparse-checkout", "set", "x");
		const worktreeConfig = readFileSync(join(app, ".git/config.worktree"), "utf8");
		expect(worktreeConfig).toContain("sparse");
		releaseGitFiles(guards);
		expect(existsSync(join(app, ".git/commondir"))).toBe(false);
		// The user's stays.
		expect(readFileSync(join(app, ".git/config.worktree"), "utf8")).toBe(worktreeConfig);
		expect(existsSync(join(app, ".git/worktrees/wt/config.worktree"))).toBe(false);
		expect(readFileSync(join(app, ".git/worktrees/wt/commondir"), "utf8")).toBe(theirs);
		// A `.git` that is gone gets nothing back, and one without a config gets none.
		rmSync(join(app, ".git"), { recursive: true });
		expect(gitPlaceholders(guards)).toBeUndefined();
		expect(existsSync(join(app, ".git"))).toBe(false);
	});
});
