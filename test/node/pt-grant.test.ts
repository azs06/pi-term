/** `pt grant` (cli/grant.ts), run as a user does, in a home of its own. */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { grant, parseGrant } from "../../cli/grant.ts";
import { LABEL } from "../../cli/service.ts";
import { parseJsonc } from "../../runner/access.ts";

let home: string;
beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "pt-grant-")));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const file = () => join(home, ".config/pi-term/access.jsonc");
const text = () => readFileSync(file(), "utf8");
const folders = () => (parseJsonc(text()) as { folders: unknown[] }).folders;
const save = (value: string) => {
	mkdirSync(dirname(file()), { recursive: true });
	writeFileSync(file(), value);
};
const folder = (path: string) => (mkdirSync(join(home, path), { recursive: true }), join(home, path));

function pt(args: string[], cwd = home, env: Record<string, string> = {}) {
	const ran = spawnSync(process.execPath, [join(import.meta.dirname, "../../cli/pt.ts"), "grant", ...args], { cwd, env: { HOME: home, PATH: "/usr/bin:/bin", ...env }, encoding: "utf8" });
	return { code: ran.status, out: ran.stdout, err: ran.stderr };
}

describe("pt grant", () => {
	it("grants, lists and removes, keeping the file's comments and its mode", () => {
		expect(pt([])).toEqual({ code: 0, out: "No folders granted.\n", err: "" });
		const work = folder("code/app");
		expect(pt(["."], work)).toEqual({ code: 0, out: "Granted ~/workspace (read-write).\nGranted ~/code/app (read-write).\n", err: "" });
		expect(existsSync(join(home, "workspace"))).toBe(true);
		writeFileSync(file(), text().replace(`"~/code/app"`, `/* mine */ "~/code/app"`));
		expect(pt(["add", "../../docs", "--read", "--note", "the manuals"], work).out).toBe("Granted ~/docs (read).\n");
		expect(folders()).toEqual([
			{ path: "~/workspace", access: "read-write" },
			{ path: "~/code/app", access: "read-write" },
			{ path: "~/docs", access: "read", note: "the manuals" },
		]);
		expect(statSync(file()).mode & 0o777).toBe(0o600);
		expect(pt(["list"]).out).toBe("~/workspace  notes\n~/code/app   read-write\n~/docs       read  the manuals\n");
		const before = text();
		expect(pt(["~/docs", "--read"]).out).toBe("~/docs is granted already (read).\n");
		expect(text()).toBe(before);
		// A note on one that is there: changed or added, in place.
		pt(["add", "~/docs", "--read", "--note=old manuals"]);
		pt(["add", "~/code/app", "--note", "my app"]);
		expect(folders().slice(1)).toEqual([
			{ path: "~/code/app", access: "read-write", note: "my app" },
			{ path: "~/docs", access: "read", note: "old manuals" },
		]);
		expect(pt(["rm", "../docs"], join(home, "code")).out).toBe("Removed ~/docs.\n");
		expect(pt(["remove", "~/docs"])).toMatchObject({ code: 1, err: expect.stringContaining("~/docs isn't granted") });
		expect(text()).toContain("/* mine */");
	});

	it("grants several at once, or none, and says how many projects each holds", () => {
		for (const path of ["code/a/.git", "code/group/b/.git", "work/c/.git", "docs", "pi-term-sessions/x/.git"]) folder(path);
		writeFileSync(join(home, "a.txt"), "");
		for (const [bad, why] of [["~/a.txt", "~/a.txt is not a folder"], ["~/.ssh", "inside protected path"], ["~", "--yes"], ["wrok", "no folder wrok here"], ["~/a.txt/x", "could not make"]]) {
			expect(pt(["~/code", "~/new", bad])).toMatchObject({ code: 1, out: "", err: expect.stringContaining(why) });
			expect([existsSync(file()), existsSync(join(home, "new"))]).toEqual([false, false]);
		}
		expect(pt(["~/code", "work", "~/code/", "~/pi-term-sessions"])).toEqual({ code: 0, out: "Granted ~/workspace (read-write).\nGranted ~/code (read-write, 2 projects).\nGranted ~/work (read-write, 1 project).\nGranted ~/pi-term-sessions (read-write).\n", err: "" });
		expect(pt(["~/docs", "~/code/a", "--read"]).out).toBe("Granted ~/docs (read).\nGranted ~/code/a (read).\n");
		expect(pt([]).out).toBe("~/workspace         notes\n~/code              read-write, 1 project\n~/work              read-write, 1 project\n~/pi-term-sessions  task copies\n~/docs              read\n~/code/a            read\n");
		expect(pt(["~/code", "~/more"]).out).toBe("~/code is granted already (read-write, 1 project).\nGranted ~/more (read-write).\n");
	});

	it.runIf(process.platform === "darwin")("says which projects tasks copy", () => {
		for (const path of ["code/a/.git/worktrees/wt", "code/b/.git"]) folder(path);
		const deep = join(home, "code", ...Array.from({ length: 4 }, () => "d".repeat(230)));
		mkdirSync(deep, { recursive: true });
		writeFileSync(join(deep, ".git"), `gitdir: ${join(home, "code/a/.git/worktrees/wt")}\n`);
		writeFileSync(join(home, "code/a/.git/worktrees/wt/gitdir"), `${join(deep, ".git")}\n`);
		pt(["~/code"]);
		expect(pt([]).out).toBe("~/workspace  notes\n~/code       read-write, 2 projects\nTasks work in copies of 1 project, as git's settings can't be protected there: ~/code/a\n");
	});

	it("follows symlinks, and shows what it saves", () => {
		folder("real/place");
		symlinkSync(join(home, "real/place"), join(home, "link"));
		expect(pt(["link"]).out).toContain("Granted ~/real/place (read-write).\n");
		expect(folders()).toContainEqual({ path: "~/real/place", access: "read-write" });
		expect(pt(["rm", "link"]).out).toBe("Removed ~/real/place.\n");
	});

	it("takes a command's name as the command, and ./ or add for the folder", () => {
		for (const name of ["list", "remove", "rm", "add"]) {
			folder(name);
			expect(parseGrant([`./${name}`])).toMatchObject({ kind: "add", paths: [`./${name}`] });
			expect(parseGrant(["add", name])).toMatchObject({ kind: "add", paths: [name] });
		}
		expect(pt(["list"]).out).toBe("No folders granted.\n");
		expect(pt(["./list"]).out).toContain("Granted ~/list");
		expect(pt(["add", "add"]).out).toContain("Granted ~/add");
		expect(pt(["remove", "list"]).out).toBe("Removed ~/list.\n");
		for (const bad of [["add"], ["remove"], ["a", "b", "--note", "x"], ["list", "x"], ["list", "--read"], ["rm", "x", "--yes"], ["x", "--write"], ["x", "--note"], ["x", "--note", "n".repeat(201)]]) expect(() => parseGrant(bad), bad.join(" ")).toThrow();
	});

	it("doesn't make a folder of a mistyped command, nor take a file", () => {
		expect(pt(["lsit"])).toMatchObject({ code: 1, err: expect.stringContaining("no folder lsit here") });
		expect(existsSync(join(home, "lsit"))).toBe(false);
		writeFileSync(join(home, "a.txt"), "");
		expect(pt(["a.txt"])).toMatchObject({ code: 1, err: "~/a.txt is not a folder\n" });
		folder("trailing ");
		expect(pt(["add", "trailing "]).err).toContain("ends with a space");
		expect(existsSync(file())).toBe(false);
		expect(pt(["add", "new/one"]).code).toBe(0);
		expect(existsSync(join(home, "new/one"))).toBe(true);
	});

	it("warns when a grant leaves the sandbox no protection, and grants it only when told to", () => {
		folder("dotfiles");
		writeFileSync(join(home, "dotfiles/zshrc"), "");
		symlinkSync(join(home, "dotfiles/zshrc"), join(home, ".zshrc"));
		folder(".local/bin");
		folder(".local/share/pi-term");
		for (const path of ["~", "/", "~/dotfiles", "~/.local"]) {
			const refused = pt(["add", path]);
			expect(refused, path).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/the sandbox no longer protects you[^]*pass --yes/) });
			expect(existsSync(file())).toBe(false);
		}
		expect(pt(["add", "~/dotfiles"]).err).toContain("could change ~/.zshrc, which your next terminal runs");
		expect(pt(["~", "--read"])).toMatchObject({ code: 0, err: "" });
		expect(pt(["~", "--yes"])).toMatchObject({ code: 0, err: expect.stringContaining("no longer protects you"), out: "Granted ~ (read-write).\n" });
		// It is so already.
		expect(pt(["~"])).toMatchObject({ code: 0, err: "" });
	});

	it("warns of a folder with only a link to a startup file, of ZDOTDIR, and of folders programs are found in", () => {
		for (const path of ["real", "dots", ".config/zsh", ".local/bin", "tools/bin", "work/node_modules/.bin"]) folder(path);
		writeFileSync(join(home, "real/zshrc"), "");
		symlinkSync(join(home, "real/zshrc"), join(home, "dots/zshrc"));
		symlinkSync(join(home, "dots/zshrc"), join(home, ".zshrc"));
		const env = { ZDOTDIR: join(home, ".config/zsh"), PATH: `${home}/tools/bin:${home}/work/node_modules/.bin:/usr/bin:/bin` };
		for (const [path, words] of [
			["~/dots", "could change ~/.zshrc"],
			["~/.config/zsh", "could change ~/.config/zsh/.zshenv"],
			["~/.local/bin", "could put a program in ~/.local/bin"],
			["~/tools", "could put a program in ~/tools/bin"],
		]) expect(pt([path], home, env), path).toMatchObject({ code: 1, out: "", err: expect.stringContaining(words) });
		expect(pt(["~/work"], home, env)).toMatchObject({ code: 0, err: "" });
	});

	it("warns of a startup file that isn't there yet, through the link that leads to it", () => {
		folder("dotfiles");
		symlinkSync(join(home, "dotfiles/zshrc"), join(home, ".zshrc"));
		expect(pt(["~/dotfiles"])).toMatchObject({ code: 1, out: "", err: expect.stringContaining("could change ~/.zshrc") });
	});

	it("takes ~ for the home it is given", async () => {
		folder("work");
		const said: string[] = [];
		await grant(parseGrant(["~/work"]), { stateDir: dirname(file()), home, env: {}, say: (line) => said.push(line), warn: () => {} });
		expect(said).toContain("Granted ~/work (read-write).");
		expect(existsSync(join(home, "work"))).toBe(true);
	});

	it("takes no empty path for the folder it runs in", () => {
		const work = folder("work");
		for (const args of [[""], ["add", ""], ["rm", ""]]) expect(pt(args, work)).toMatchObject({ code: 1, out: "", err: "the path is empty\n" });
		expect(existsSync(file())).toBe(false);
	});

	it("loses no change made at the same time", async () => {
		folder("keep");
		pt(["~/keep"]);
		const all = await Promise.all(
			["rm", ...Array.from({ length: 7 }, (_, i) => `~/r${i}`)].map(
				(path) =>
					new Promise<number | null>((done) => {
						const args = path === "rm" ? ["rm", "~/keep"] : ["add", path];
						spawn(process.execPath, [join(import.meta.dirname, "../../cli/pt.ts"), "grant", ...args], { cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin" }, stdio: "ignore" }).once("close", done);
					}),
			),
		);
		expect(all).toEqual(Array(8).fill(0));
		expect(folders().map((each) => (each as { path: string }).path).sort()).toEqual([...Array.from({ length: 7 }, (_, i) => `~/r${i}`), "~/workspace"]);
		// One that crashed holds nothing up for long.
		writeFileSync(`${file()}.lock`, "");
		utimesSync(`${file()}.lock`, 1, 1);
		expect(pt(["rm", "~/r0"]).code).toBe(0);
		expect(readdirSync(dirname(file()))).toEqual(["access.jsonc"]);
	});

	it("saves no grant for a folder it can't make", () => {
		writeFileSync(join(home, "a-file"), "");
		expect(pt(["add", "~/a-file/x"])).toMatchObject({ code: 1, out: "", err: expect.stringContaining("not granted: could not make") });
		expect(existsSync(file())).toBe(false);
	});

	it("reads back the name it saved, whatever is in it", () => {
		folder("x,]");
		expect(pt(["add", "~/x,]"]).code).toBe(0);
		expect(pt(["list"]).out).toContain("~/x,]  ");
		expect(pt(["rm", "~/x,]"]).out).toBe("Removed ~/x,].\n");
	});

	it("says when a removed folder is still open through another", () => {
		folder("code/app");
		pt(["~/code"]);
		pt(["~/code/app"]);
		expect(pt(["rm", "~/code/app"])).toMatchObject({ code: 0, out: "Removed ~/code/app.\n", err: expect.stringContaining("can still read and write ~/code/app, through ~/code") });
	});

	it("changes the file a symlink leads to, and keeps the link", () => {
		save(`{ "folders": [] }`);
		renameSync(file(), join(home, "mine.jsonc"));
		symlinkSync(join(home, "mine.jsonc"), file());
		expect(pt(["add", "~/x"]).code).toBe(0);
		expect(lstatSync(file()).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(home, "mine.jsonc"), "utf8")).toContain("~/x");
	});

	it("asks in a terminal, and no is the answer to anything but yes", async () => {
		const io = (answer: string) => ({ stateDir: dirname(file()), home, env: {}, say: () => {}, warn: () => {}, ask: async () => answer });
		for (const answer of ["", "n", "yep"]) await expect(grant(parseGrant([home]), io(answer))).rejects.toThrow("nothing granted");
		expect(existsSync(file())).toBe(false);
		await grant(parseGrant([home]), io("y"));
		expect(folders()).toContainEqual({ path: "~", access: "read-write" });
	});

	it("never grants pt's own folder or state read-write, nor the checkout the service runs from", () => {
		folder(".local/share/pi-term");
		folder(".config/pi-term");
		expect(pt(["~/.local/share/pi-term", "--yes"]).err).toContain("always read-only");
		for (const path of ["~/.config/pi-term", "~/.ssh"]) expect(pt([path, "--read"]).err).toContain("inside protected path");

		const repo = folder("code/pi-term");
		for (const [path, body] of [
			[`Library/LaunchAgents/${LABEL}.plist`, `<plist version="1.0"><dict><key>Label</key><string>${LABEL}</string><key>ProgramArguments</key><array><string>/node</string><string>${repo}/runner/main.ts</string></array></dict></plist>`],
			[".config/systemd/user/pi-term-runner.service", `[Service]\nExecStart=/node "${repo}/runner/main.ts"\n`],
		]) {
			folder(dirname(path));
			writeFileSync(join(home, path), body);
		}
		expect(pt([repo]).err).toContain("the runner's own checkout");
		expect(pt(["~/code"])).toMatchObject({ code: 0, err: expect.stringContaining("kept ~/code/pi-term read-only") });
		expect(folders()).toContainEqual(expect.objectContaining({ path: "~/code/pi-term", access: "read" }));
		expect(pt(["rm", "~/code/pi-term"]).code).toBe(1);
	});

	it("says what is wrong with a broken file, and leaves it", () => {
		save("{ broken");
		for (const args of [[], ["~/x"]]) expect(pt(args)).toMatchObject({ code: 1, out: "", err: expect.stringContaining("the agent can use nothing here until this is fixed") });
		expect(pt(["rm", "~/x"])).toMatchObject({ code: 1, err: expect.stringContaining(`${file()} is not valid JSON`) });
		expect(text()).toBe("{ broken");
	});

	it("changes the file of the runner's state folder", () => {
		const other = folder("other");
		expect(pt(["add", "~/x"], home, { PI_TERM_HOME: other }).code).toBe(0);
		expect(existsSync(join(other, "access.jsonc"))).toBe(true);
		expect(existsSync(file())).toBe(false);
	});
});
