import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, promises, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runGit } from "../../src/workspace/git.ts";

/** The workspace's `git` against the real one: what it writes real git reads, and it talks to a real git server. */

const top = realpathSync(mkdtempSync(join(tmpdir(), "workspace-git-")));
const NO_CONFIG = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "Real", GIT_AUTHOR_EMAIL: "real@x.dev", GIT_COMMITTER_NAME: "Real", GIT_COMMITTER_EMAIL: "real@x.dev" };
const real = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: NO_CONFIG, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const URL_OF = (name: string) => `https://artifacts.pi-term/${name}.git`;

let server: Server;
let base = "";
let refusePush = false;
let folder = "";
let n = 0;

beforeAll(async () => {
	server = createServer((request, response) => {
		const url = new URL(request.url!, "http://x");
		if (refusePush && (url.searchParams.get("service") === "git-receive-pack" || url.pathname.endsWith("git-receive-pack"))) return void response.writeHead(403).end("a push needs the user's approval");
		const backend = spawn("git", ["-c", "http.receivepack=true", "http-backend"], {
			env: { ...NO_CONFIG, GIT_PROJECT_ROOT: join(top, "remotes"), GIT_HTTP_EXPORT_ALL: "1", REQUEST_METHOD: request.method, PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), CONTENT_TYPE: request.headers["content-type"] ?? "", REMOTE_USER: "pi" },
		});
		request.pipe(backend.stdin);
		const pieces: Buffer[] = [];
		backend.stdout.on("data", (piece) => pieces.push(piece));
		backend.on("close", () => {
			const all = Buffer.concat(pieces);
			const end = all.indexOf("\r\n\r\n");
			const headers = Object.fromEntries(all.subarray(0, end).toString().split("\r\n").map((line: string) => line.split(": ") as [string, string]));
			response.writeHead(Number(headers.Status?.slice(0, 3) ?? 200), headers).end(all.subarray(end + 4));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	mkdirSync(join(top, "remotes"));
});
afterAll(() => {
	server.close();
	rmSync(top, { recursive: true, force: true });
});
beforeEach(() => {
	refusePush = false;
	folder = join(top, `case-${++n}`);
	mkdirSync(folder);
});

async function git(cwd: string, ...args: string[]) {
	return runGit(args, {
		fs: { promises: promises as never },
		http: {
			async request({ url, method, headers, body }) {
				const pieces: Uint8Array[] = [];
				if (body !== undefined) for await (const piece of body) pieces.push(piece);
				const answer = await fetch(url.replace("https://artifacts.pi-term/", base), { method, headers, ...(body !== undefined && { body: Buffer.concat(pieces) }) });
				return { url, method, statusCode: answer.status, statusMessage: "", headers: Object.fromEntries(answer.headers), body: answer.body as never };
			},
		},
		cwd,
		env: new Map(),
		remove: async (path) => rmSync(path, { recursive: true, force: true }),
		rename: async (from, to) => renameSync(from, to),
		exists: async (path) => existsSync(path),
	});
}
/** Runs it and expects it to work; what it printed. */
async function ok(cwd: string, ...args: string[]): Promise<string> {
	const { stdout, stderr, exitCode } = await git(cwd, ...args);
	expect({ exitCode, stderr }, `git ${args.join(" ")}`).toMatchObject({ exitCode: 0 });
	return stdout;
}
/** A bare repo with a first commit, as the agent's `issues` is. */
function remote(name: string, files: Record<string, string> = { "issues.md": "# Issues\n", "src/a.txt": "one\ntwo\nthree\n" }) {
	const bare = join(top, "remotes", `${name}.git`);
	real(top, "init", "-q", "--bare", "-b", "main", bare);
	const seed = join(folder, "seed");
	real(top, "clone", "-q", bare, seed);
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(join(seed, path, ".."), { recursive: true });
		writeFileSync(join(seed, path), text);
	}
	real(seed, "add", "-A");
	real(seed, "commit", "-qm", "First");
	real(seed, "push", "-q", "origin", "HEAD:main");
	return { bare, seed };
}
const at = (...parts: string[]) => join(folder, ...parts);

describe("the workspace's git", () => {
	it("clones, commits and pushes, and real git agrees with all of it", async () => {
		const { bare } = remote("issues");
		await ok(folder, "clone", URL_OF("issues"), "work");
		const work = at("work");
		expect(real(work, "status", "--porcelain")).toBe("");
		writeFileSync(join(work, "issues.md"), "# Issues\n\n## One\n");
		mkdirSync(join(work, "new"));
		writeFileSync(join(work, "new", "b.txt"), "b\n");
		rmSync(join(work, "src/a.txt"));
		expect(await ok(work, "status", "--porcelain")).toBe(" M issues.md\n?? new/b.txt\n D src/a.txt\n");
		await ok(work, "add", "-A");
		expect(real(work, "status", "--porcelain")).toBe("M  issues.md\nA  new/b.txt\nD  src/a.txt\n");
		expect(await ok(work, "commit", "-m", "Log one")).toMatch(/^\[main [0-9a-f]{7}\] Log one\n 3 files changed/);
		await ok(work, "push", "-u", "origin", "main");
		real(work, "fsck", "--strict");
		expect(real(bare, "log", "--format=%s %an", "main")).toBe("Log one PiTerm\nFirst Real\n");
		expect(real(bare, "ls-tree", "-r", "--name-only", "main")).toBe("issues.md\nnew/b.txt\n");
		expect(real(work, "status", "-sb")).toContain("## main...origin/main\n");
	});

	it("says a refused push plainly, and leaves the remote alone", async () => {
		const { bare } = remote("refused");
		await ok(folder, "clone", "-q", URL_OF("refused"), "work");
		writeFileSync(at("work", "x"), "x");
		await ok(at("work"), "add", "x");
		await ok(at("work"), "commit", "-qm", "X");
		refusePush = true;
		const pushed = await git(at("work"), "push", "origin", "main");
		expect(pushed.exitCode).not.toBe(0);
		expect(pushed.stderr).toContain("a push needs the user's approval");
		expect(real(bare, "log", "--format=%s", "main")).toBe("First\n");
	});

	it("refuses a push over others' commits, pulls them, merging, then pushes", async () => {
		const { bare, seed } = remote("shared");
		await ok(folder, "clone", "-q", URL_OF("shared"), "work");
		const work = at("work");
		writeFileSync(join(seed, "theirs"), "t");
		real(seed, "add", "-A");
		real(seed, "commit", "-qm", "Theirs");
		real(seed, "push", "-q", "origin", "HEAD:main");
		writeFileSync(join(work, "mine"), "m");
		await ok(work, "add", "mine");
		await ok(work, "commit", "-qm", "Mine");
		expect((await git(work, "push")).stderr).toMatch(/Pull first/);
		await ok(work, "pull");
		expect(existsSync(join(work, "theirs")) && existsSync(join(work, "mine"))).toBe(true);
		expect(real(work, "status", "--porcelain")).toBe("");
		await ok(work, "push");
		expect(real(bare, "log", "--format=%s", "main")).toContain("Mine");
		expect(await ok(work, "pull")).toBe("Already up to date.\n");
	});

	it("merges nothing where both sides changed a line, and a pull never overwrites uncommitted work", async () => {
		const { seed } = remote("conflict");
		await ok(folder, "clone", "-q", URL_OF("conflict"), "work");
		const work = at("work");
		writeFileSync(join(seed, "issues.md"), "# Theirs\n");
		real(seed, "commit", "-qam", "Theirs");
		real(seed, "push", "-q", "origin", "HEAD:main");
		writeFileSync(join(work, "issues.md"), "# Mine\n");
		const dirty = await git(work, "pull");
		expect(dirty).toMatchObject({ exitCode: 1 });
		expect(dirty.stderr).toContain("not committed");
		await ok(work, "commit", "-qam", "Mine");
		const pulled = await git(work, "pull");
		expect(pulled.stderr).toContain("both sides changed the same lines");
		expect(readFileSync(join(work, "issues.md"), "utf8")).toBe("# Mine\n");
		expect(real(work, "status", "--porcelain")).toBe("");
	});

	it("clones an empty repo, and its first push makes the branch", async () => {
		real(top, "init", "-q", "--bare", "-b", "main", join(top, "remotes", "empty.git"));
		const cloned = await git(folder, "clone", URL_OF("empty"));
		expect(cloned).toMatchObject({ exitCode: 0 });
		expect(cloned.stderr).toContain("empty repository");
		writeFileSync(at("empty", "a"), "a");
		await ok(at("empty"), "add", ".");
		expect(await ok(at("empty"), "diff", "--staged", "--name-only")).toBe("a\n");
		await ok(at("empty"), "commit", "-m", "First");
		await ok(at("empty"), "push", "-u", "origin", "main");
		expect(real(join(top, "remotes", "empty.git"), "log", "--format=%s", "main")).toBe("First\n");
	});

	it("leaves nothing of a clone that failed, and goes nowhere but Artifacts", async () => {
		expect((await git(folder, "clone", URL_OF("missing"))).exitCode).toBe(128);
		expect(existsSync(at("missing"))).toBe(false);
		const other = await git(folder, "clone", "https://github.com/a/b.git");
		expect(other.stderr).toContain("Artifacts repos only");
		await ok(folder, "init", "-q", "r");
		expect((await git(at("r"), "remote", "add", "origin", "https://evil.example/x.git")).exitCode).toBe(128);
		expect((await git(at("r"), "config", "remote.origin.url", "https://evil.example/x.git")).exitCode).toBe(1);
	});

	it("shows what changed as git does", async () => {
		remote("shown");
		await ok(folder, "clone", "-q", URL_OF("shown"), "work");
		const work = at("work");
		writeFileSync(join(work, "src/a.txt"), "one\n2\nthree\n");
		writeFileSync(join(work, "untracked"), "u");
		const hunk = "@@ -1,3 +1,3 @@\n one\n-two\n+2\n three\n";
		const patch = await ok(work, "diff");
		expect(patch).toContain(`diff --git a/src/a.txt b/src/a.txt\n--- a/src/a.txt`);
		expect(patch).toContain(hunk);
		expect(patch).not.toContain("untracked");
		expect(await ok(work, "diff", "--staged")).toBe("");
		await ok(work, "add", "src");
		expect(await ok(work, "diff")).toBe("");
		expect(await ok(work, "diff", "--cached")).toContain(hunk);
		expect(await ok(work, "diff", "HEAD", "--stat")).toContain("src/a.txt | 2 +-");
		await ok(work, "commit", "-qm", "Second");
		expect(await ok(work, "show")).toContain(hunk);
		expect(await ok(work, "diff", "HEAD~1", "HEAD", "--name-status")).toBe("M\tsrc/a.txt\n");
		expect(await ok(work, "diff", "HEAD~1..HEAD", "--name-only")).toBe("src/a.txt\n");
		expect(await ok(work, "show", "HEAD~1:src/a.txt")).toBe("one\ntwo\nthree\n");
		expect((await ok(work, "log", "--oneline")).trim().split("\n").map((line) => line.slice(8))).toEqual(["Second", "First"]);
		expect((await ok(work, "log", "--oneline", "-1")).trim().split("\n")).toHaveLength(1);
		expect((await ok(work, "log", "--oneline", "--", "issues.md")).trim().slice(8)).toBe("First");
	});

	it("switches branches, never over uncommitted work", async () => {
		remote("branches");
		await ok(folder, "clone", "-q", URL_OF("branches"), "work");
		const work = at("work");
		writeFileSync(join(work, "issues.md"), "changed\n");
		await ok(work, "checkout", "-b", "topic");
		expect(readFileSync(join(work, "issues.md"), "utf8")).toBe("changed\n");
		expect((await git(work, "checkout", "main")).stderr).toContain("not committed");
		await ok(work, "commit", "-qam", "Topic");
		await ok(work, "switch", "main");
		expect(readFileSync(join(work, "issues.md"), "utf8")).toBe("# Issues\n");
		expect(await ok(work, "branch")).toBe("* main\n  topic\n");
		expect((await git(work, "branch", "-d", "topic")).stderr).toContain("not fully merged");
		expect((await git(work, "branch", "-D", "topic")).exitCode).toBe(0);
		expect(real(work, "status", "--porcelain")).toBe("");
	});

	it("undoes: unstage, restore, rm, mv, amend", async () => {
		remote("undo");
		await ok(folder, "clone", "-q", URL_OF("undo"), "work");
		const work = at("work");
		writeFileSync(join(work, "issues.md"), "changed\n");
		await ok(work, "add", "issues.md");
		await ok(work, "restore", "--staged", "issues.md");
		expect(real(work, "status", "--porcelain")).toBe(" M issues.md\n");
		await ok(work, "checkout", "--", "issues.md");
		expect(real(work, "status", "--porcelain")).toBe("");
		await ok(work, "mv", "issues.md", "log.md");
		await ok(work, "rm", "-r", "src");
		expect(real(work, "status", "--porcelain")).toBe("R  issues.md -> log.md\nD  src/a.txt\n");
		await ok(work, "commit", "-m", "Moved");
		await ok(work, "commit", "--amend", "-m", "Moved it");
		expect(real(work, "log", "--format=%s")).toBe("Moved it\nFirst\n");
		expect((await git(work, "commit", "-m", "Nothing")).exitCode).toBe(1);
	});

	it("never overwrites a file git doesn't track, and leaves the branch where it was", async () => {
		const { bare, seed } = remote("untracked");
		await ok(folder, "clone", "-q", URL_OF("untracked"), "work");
		const work = at("work");
		const theirs = (files: Record<string, string>) => {
			for (const [path, text] of Object.entries(files)) {
				mkdirSync(join(seed, path, ".."), { recursive: true });
				writeFileSync(join(seed, path), text);
			}
			real(seed, "add", "-A");
			real(seed, "commit", "-qm", "Theirs");
			real(seed, "push", "-q", "origin", "HEAD:main");
		};
		theirs({ "new.txt": "THEIRS", "u/x": "x", "issues.md": "# Theirs\n" });
		const before = real(work, "rev-parse", "HEAD");
		writeFileSync(join(work, "new.txt"), "MY WORK");
		writeFileSync(join(work, "u"), "a file");
		const pulled = await git(work, "pull");
		expect(pulled).toMatchObject({ exitCode: 1 });
		expect(pulled.stderr).toMatch(/not tracked[^]*new\.txt[^]*u\n/);
		expect(readFileSync(join(work, "new.txt"), "utf8") + readFileSync(join(work, "u"), "utf8") + readFileSync(join(work, "issues.md"), "utf8")).toBe("MY WORKa file# Issues\n");
		expect(real(work, "rev-parse", "HEAD")).toBe(before);
		expect(real(work, "status", "--porcelain")).toBe("?? new.txt\n?? u\n");
		// The same for a switch, made with -b or not.
		for (const args of [["switch", "-c", "next", "origin/main"], ["checkout", "origin/main"]]) expect((await git(work, ...args)).stderr, args.join(" ")).toContain("not tracked");
		expect(real(work, "branch", "--list")).toBe("* main\n");
		// A folder of untracked files where the commit has a file.
		rmSync(join(work, "new.txt"));
		rmSync(join(work, "u"));
		mkdirSync(join(work, "new.txt"));
		writeFileSync(join(work, "new.txt", "kept"), "k");
		expect((await git(work, "pull")).stderr).toContain("new.txt/kept");
		rmSync(join(work, "new.txt"), { recursive: true });
		await ok(work, "pull");
		expect(real(work, "status", "--porcelain")).toBe("");
		expect(real(work, "rev-parse", "HEAD")).toBe(real(bare, "rev-parse", "main"));
	});

	it("keeps links and executables what they are", async () => {
		const { seed } = remote("links", { "a.txt": "a\n", "b.txt": "b\n", "run.sh": "#!/bin/sh\n" });
		symlinkSync("b.txt", join(seed, "link"));
		chmodSync(join(seed, "run.sh"), 0o755);
		real(seed, "add", "-A");
		real(seed, "commit", "-qm", "Links");
		real(seed, "push", "-q", "origin", "HEAD:main");
		await ok(folder, "clone", "-q", URL_OF("links"), "work");
		const work = at("work");
		rmSync(join(work, "link"));
		symlinkSync("a.txt", join(work, "link"));
		writeFileSync(join(work, "a.txt"), "not committed\n");
		await ok(work, "restore", "link");
		expect([readlinkSync(join(work, "link")), readFileSync(join(work, "a.txt"), "utf8")]).toEqual(["b.txt", "not committed\n"]);
		rmSync(join(work, "link"));
		rmSync(join(work, "run.sh"));
		await ok(work, "checkout", "--", "link", "run.sh");
		expect(lstatSync(join(work, "link")).isSymbolicLink() && (statSync(join(work, "run.sh")).mode & 0o100) !== 0).toBe(true);
		// A file where the commit has one, but a link here: replaced, not written through.
		rmSync(join(work, "a.txt"));
		symlinkSync("b.txt", join(work, "a.txt"));
		await ok(work, "restore", "a.txt");
		expect([lstatSync(join(work, "a.txt")).isFile(), readFileSync(join(work, "b.txt"), "utf8")]).toEqual([true, "b\n"]);
		expect(real(work, "status", "--porcelain")).toBe("");
	});

	it("takes one file from another commit, and never mistakes that for a switch", async () => {
		remote("files");
		await ok(folder, "clone", "-q", URL_OF("files"), "work");
		const work = at("work");
		await ok(work, "checkout", "-b", "topic");
		writeFileSync(join(work, "issues.md"), "topic\n");
		await ok(work, "commit", "-qam", "Topic");
		await ok(work, "switch", "main");
		await ok(work, "checkout", "topic", "issues.md");
		expect(real(work, "status", "-sb", "--porcelain")).toBe("## main...origin/main\nM  issues.md\n");
		await ok(work, "checkout", "HEAD", "issues.md");
		await ok(work, "checkout", "HEAD");
		expect(real(work, "status", "-sb", "--porcelain")).toBe("## main...origin/main\n");
		expect((await git(work, "switch", "topic", "issues.md")).exitCode).not.toBe(0);
		expect((await git(work, "switch", "origin/main")).exitCode).not.toBe(0);
	});

	it("says so when a reset, restore or removal did nothing", async () => {
		const { bare } = remote("nothing");
		await ok(folder, "clone", "-q", URL_OF("nothing"), "work");
		const work = at("work");
		for (const args of [["reset", "HEAD~0"], ["reset", "main"], ["reset", "nonsense"], ["restore", "--staged", "nonsense"], ["restore", "--staged", "--source", "HEAD", "issues.md"], ["rm", "issues.md", "nonsense"], ["mv", "issues.md", "../../out.md"], ["push", "origin", "main:refs/tags/v1"], ["branch", "-D", "a", "b"]]) expect((await git(work, ...args)).exitCode, args.join(" ")).not.toBe(0);
		expect(real(work, "status", "--porcelain")).toBe("");
		expect(real(bare, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main\n");
	});

	it("keeps what is only staged, and pushes what was named", async () => {
		const { bare } = remote("staged");
		await ok(folder, "clone", "-q", URL_OF("staged"), "work");
		const work = at("work");
		writeFileSync(join(work, "issues.md"), "staged\n");
		await ok(work, "add", "issues.md");
		writeFileSync(join(work, "issues.md"), "later\n");
		for (const args of [["mv", "issues.md", "b.md"], ["rm", "--cached", "issues.md"], ["push", "origin", "main:a:b"], ["fetch", "origin", "nonexistent"], ["push", "--", "backup", "topic"]]) expect((await git(work, ...args)).exitCode, args.join(" ")).not.toBe(0);
		expect(real(work, "show", ":issues.md")).toBe("staged\n");
		await ok(work, "checkout", "-b", "topic");
		await ok(work, "commit", "-qm", "Topic");
		await ok(work, "push", "--", "origin", "topic");
		expect(real(bare, "for-each-ref", "--format=%(refname:short)")).toBe("main\ntopic\n");
		// Before the first commit too, what is staged and not what is in the folder.
		await ok(folder, "init", "-q", "new");
		writeFileSync(at("new", "a"), "A\n");
		await ok(at("new"), "add", "a");
		writeFileSync(at("new", "a"), "B\n");
		expect(await ok(at("new"), "diff", "--cached")).toContain("+A\n");
	});

	it("clones into the empty folder it is in, and names a branch that is gone", async () => {
		const { bare } = remote("here");
		real(bare, "branch", "old");
		mkdirSync(at("empty"));
		await ok(at("empty"), "clone", "-q", URL_OF("here"), ".");
		expect(real(at("empty"), "status", "--porcelain")).toBe("");
		expect(readdirSync(folder).sort()).toEqual(["empty", "seed"]);
		await ok(at("empty"), "fetch", "origin", "old");
		real(bare, "branch", "-D", "old");
		for (const command of ["fetch", "pull"]) expect((await git(at("empty"), command, "origin", "old")).stderr).toContain("couldn't find remote ref old");
		await ok(at("empty"), "fetch", "origin", "main");
		expect(real(at("empty"), "branch", "-r")).toContain("origin/old");
		expect((await git(folder, "clone", URL_OF("here"), "empty")).stderr).toContain("not an empty directory");
	});

	it("clones a tag, and shows a file byte for byte", async () => {
		const { seed } = remote("tagged");
		const bytes = Buffer.from([0, 255, 254, 10, 200]);
		writeFileSync(join(seed, "b.bin"), bytes);
		real(seed, "add", "-A");
		real(seed, "commit", "-qm", "Bytes");
		real(seed, "tag", "v1");
		real(seed, "push", "-q", "origin", "HEAD:main", "v1");
		const cloned = await git(folder, "clone", "-b", "v1", URL_OF("tagged"), "work");
		expect(cloned).toMatchObject({ exitCode: 0 });
		expect(cloned.stderr).not.toContain("empty");
		expect(real(at("work"), "status", "--porcelain")).toBe("");
		const shown = await git(at("work"), "show", "HEAD:b.bin");
		expect(shown.stdoutKind).toBe("bytes");
		expect(Buffer.from(shown.stdout, "latin1")).toEqual(bytes);
	});

	it("refuses what it doesn't do, by name, changing nothing", async () => {
		await ok(folder, "init", "-q", ".");
		for (const args of [["rebase", "main"], ["push", "--force"], ["reset", "--hard"], ["stash"], ["commit", "-S", "-m", "x"], ["--git-dir=/x", "status"]]) {
			const refused = await git(folder, ...args);
			expect(refused.exitCode, args.join(" ")).toBeGreaterThan(0);
			expect(refused.stderr).toContain("isn't available");
		}
		expect((await git("/", "status")).stderr).toContain("not a git repository");
	});
});
