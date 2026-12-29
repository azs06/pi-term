/** Publishing a release, against a stand-in for GitHub: the real git and signatures, with small files for the build's. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acceptRelease, type Manifest, verifyManifest } from "../../cli/releases.ts";
import { repoOf } from "../../scripts/github-releases.ts";
import { keepPathSafe } from "../../scripts/release-checkout.ts";
import { stampInstall } from "../../scripts/install-template.ts";
import { makeKeys, readPublicKeys } from "../../scripts/release-keys.ts";
import { buildAll, releaseSign, type SignOptions, unpinned } from "../../scripts/release-sign.ts";
import { fakeGitHub } from "./fixtures/github.ts";

const PASSPHRASE = "a passphrase for tests";
const TEMPLATE = `#!/bin/sh\nversion=@VERSION@ url=@URL@\ndarwin=@SHA256_DARWIN_ARM64@ arm=@SHA256_LINUX_ARM64@ x64=@SHA256_LINUX_X64@\necho "$@"\n`;
const NAMES = ["install.sh", "manifest.json", "manifest.json.sig", "pt-0.2.0-darwin-arm64.tar.gz", "pt-0.2.0-linux-arm64.tar.gz", "pt-0.2.0-linux-x64.tar.gz"];

let dir: string;
let root: string;
let stateDir: string;
let hub: Awaited<ReturnType<typeof fakeGitHub>>;
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (path: string, text: string) => (mkdirSync(dirname(join(root, path)), { recursive: true }), writeFileSync(join(root, path), text));
const commit = (push = true) => {
	git("add", "-A");
	git("commit", "-qm", "a change");
	if (push) git("push", "-q", "origin", "HEAD:main");
	return git("rev-parse", "HEAD");
};
const publicKeys = () => readPublicKeys(readFileSync(join(root, "cli/release-keys.json"), "utf8"));
const newKeys = () => makeKeys({ root, stateDir, terminal: { say() {}, secret: async () => PASSPHRASE }, cost: 2 ** 12 });

beforeEach(async () => {
	// Not in the temp folder, where the agent may write.
	dir = realpathSync(mkdtempSync(join(homedir(), ".pi-term-sign-")));
	[root, stateDir] = [join(dir, "repo"), join(dir, "state")];
	mkdirSync(root);
	git("init", "-q", "-b", "main");
	git("init", "-q", "--bare", join(dir, "origin.git"));
	git("config", "remote.origin.url", "https://github.com/example/pt.git");
	git("config", `url.${join(dir, "origin.git")}.insteadOf`, "https://github.com/example/pt.git");
	put(".gitignore", ".pt\n");
	put("cli/release.json", `{ "version": null, "repo": "example/pt" }\n`);
	put("cli/release-keys.json", `{ "keys": [] }\n`);
	put("scripts/install.sh", TEMPLATE);
	await newKeys();
	commit();
	hub = await fakeGitHub();
});
afterEach(() => {
	hub.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Stands in for npm and esbuild. */
const build = async (copy: string, version: string) => {
	const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: copy, encoding: "utf8" }).trim();
	for (const platform of ["darwin-arm64", "linux-arm64", "linux-x64"]) {
		const folder = join(copy, ".pt/release", `pt-${version}-${platform}`);
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "release.json"), JSON.stringify({ version, commit: sha, protocol: 1, platform }));
		writeFileSync(`${folder}.tar.gz`, `${platform} ${sha}`);
	}
};
function run(version = "0.2.0", { yes = "yes", passphrase = PASSPHRASE, ...more }: Partial<SignOptions> & { yes?: string; passphrase?: string } = {}) {
	const said: string[] = [];
	let asked = 0;
	const done = releaseSign(version, {
		root,
		stateDir,
		dryRun: false,
		github: hub.client,
		build,
		wait: async () => {},
		terminal: { say: (line) => void said.push(line), ask: async () => yes, secret: async () => (asked++, passphrase) },
		...more,
	});
	return { done, said, asked: () => asked };
}
const names = (at = 0) => hub.releases[at]!.assets.map(({ name }) => name).sort();
const held = (name: string, at = 0) => hub.releases[at]!.assets.find((each) => each.name === name)!.data;

describe("scripts/release-sign.ts", () => {
	it("publishes what it built, signed, after CI tried it, and leaves 'latest' alone", async () => {
		const sha = git("rev-parse", "HEAD");
		const { done, said } = run();
		await done;
		expect(hub.releases).toMatchObject([{ tag_name: "pt-v0.2.0", target_commitish: sha, draft: false, prerelease: false, make_latest: "false" }]);
		expect(names()).toEqual(NAMES);
		const { file, signedBy, manifest } = acceptRelease({ manifest: held("manifest.json"), signature: held("manifest.json.sig"), installed: "0.1.0", platform: "linux-x64", keys: publicKeys() });
		expect([signedBy, manifest.commit, held(file.name).toString()]).toEqual(["main", sha, `linux-x64 ${sha}`]);
		expect(held("install.sh").toString()).toContain(`version=0.2.0 url=https://github.com/example/pt/releases/download/pt-v0.2.0\ndarwin=${manifest.files[0]!.sha256}`);
		// CI got the files' addresses, and nothing that opens more.
		expect(Object.keys(JSON.parse(hub.runs[0]!.inputs.files!)).sort()).toEqual(NAMES.filter((name) => !/install|sig/.test(name)));
		expect(JSON.stringify(hub.runs)).not.toContain("owner");
		expect(JSON.parse(readFileSync(join(root, "cli/release.json"), "utf8"))).toEqual({ version: "0.2.0", protocol: 1, commit: sha, repo: "example/pt" });
		expect([...said, ...hub.sent].join("\n")).not.toContain(PASSPHRASE);
		expect(readdirSync(stateDir).sort()).toEqual(["release-key-spare.json", "release-key.json"]);

		// Nothing changes a published release.
		const before = JSON.stringify(hub.releases);
		git("checkout", "-q", "--", ".");
		await run().done;
		expect(JSON.stringify(hub.releases)).toBe(before);
		git("commit", "-qam", "the new release");
		git("push", "-q", "origin", "HEAD:main");
		await expect(run("0.1.9").done).rejects.toThrow("not newer than 0.2.0");
		await run("0.3.0-rc.1").done;
		expect(hub.releases[1]).toMatchObject({ tag_name: "pt-v0.3.0-rc.1", prerelease: true, make_latest: "false" });
		expect(git("status", "--porcelain")).toBe("");
	}, 60_000);

	it("can be cut off at any request and run again, and never publishes half a release", async () => {
		const sha = git("rev-parse", "HEAD");
		for (let cutAt = 1; ; cutAt++) {
			hub.releases.length = hub.runs.length = hub.requests.length = 0;
			hub.tags.clear();
			git("checkout", "-q", "--", ".");
			hub.set.cutAt = cutAt;
			const failed = await run().done.then(() => false, () => true);
			const cut = hub.requests.at(-1);
			hub.set.cutAt = Infinity;
			for (const release of hub.releases) if (!release.draft) expect(release.assets.map(({ name }) => name).sort(), cut).toEqual(NAMES);
			if (!failed) break;
			await run().done;
			expect(hub.releases, cut).toMatchObject([{ draft: false, target_commitish: sha }]);
			expect(names(), cut).toEqual(NAMES);
			verifyManifest(held("manifest.json"), held("manifest.json.sig"), publicKeys());
			expect(JSON.parse(readFileSync(join(root, "cli/release.json"), "utf8")).version, cut).toBe("0.2.0");
			// CI isn't asked twice about the same files.
			expect(hub.runs.length, cut).toBe(1);
		}
		expect(hub.requests.length).toBeGreaterThan(20);
	}, 180_000);

	it("shows it all in a dry run, and asks GitHub nothing", async () => {
		put("cli/release-keys.json", `{ "keys": [] }\n`);
		rmSync(join(root, "scripts/install.sh"));
		git("update-ref", "refs/remotes/origin/main", commit());
		const { done, said, asked } = run("0.2.0", {
			dryRun: true,
			github: () => {
				throw new Error("asked");
			},
		});
		await done;
		expect(said.join("\n")).toMatch(/stop here: there are no release keys yet\. Run: node scripts\/release-keys\.ts[^]*stop here: scripts\/install\.sh is missing[^]*manifest\.json/);
		expect(asked()).toBe(0);
		expect(readdirSync(join(root, ".pt/pt-v0.2.0")).length).toBe(4);
		expect(hub.requests).toEqual([]);
		expect(git("status", "--porcelain")).toBe("");
		await expect(run().done).rejects.toThrow("release-keys.ts");
	});

	it("takes only a clean checkout of a commit on main", async () => {
		put("new.txt", "x");
		await expect(run().done).rejects.toThrow("has changes");
		await expect(run("0.2.0", { dryRun: true }).done).rejects.toThrow("has changes");
		commit(false);
		await expect(run().done).rejects.toThrow("not on origin/main");
		// What origin/main says here is not asked: main itself is.
		git("update-ref", "refs/remotes/origin/main", "HEAD");
		await expect(run().done).rejects.toThrow("not on origin/main");
		expect(hub.requests).toEqual([]);
	});

	it("builds from the commit, not from what git ignores here", async () => {
		put(".pt/planted", "x");
		await run("0.2.0", { build: (copy, version) => (expect(existsSync(join(copy, ".pt"))).toBe(false), build(copy, version)) }).done;
	});

	it("takes only a new version", async () => {
		for (const version of ["1.0", "v0.2.0", "0.0.0-dev", "0.2.0+build", "0.2.0;x"]) await expect(run(version).done, version).rejects.toThrow("not a version to release");
		hub.tags.set("pt-v0.2.0", "b".repeat(40));
		await expect(run().done).rejects.toThrow("on another commit");
		// Though GitHub knows of none, this checkout does.
		put("cli/release.json", JSON.stringify({ version: "0.5.0", commit: git("rev-parse", "HEAD"), repo: "example/pt" }));
		commit();
		await expect(run("0.5.0-rc.1").done).rejects.toThrow("not newer than 0.5.0");
		expect(hub.releases).toEqual([]);
	});

	it("isn't run where the agent can write", async () => {
		writeFileSync(join(stateDir, "access.jsonc"), JSON.stringify({ folders: [{ path: root, access: "read-write" }] }));
		await expect(run().done).rejects.toThrow("the agent may write in");
		// In a part of it, or in the repo a worktree belongs to, whose config names programs that git runs.
		writeFileSync(join(stateDir, "access.jsonc"), JSON.stringify({ folders: [{ path: join(root, "scripts"), access: "read-write" }] }));
		await expect(run().done).rejects.toThrow("the agent may write in");
		git("worktree", "add", "-q", "--detach", join(dir, "worktree"));
		git("config", "filter.x.clean", `touch ${join(dir, "ran")}; cat`);
		writeFileSync(join(root, ".git/info/attributes"), "* filter=x\n");
		writeFileSync(join(dir, "worktree/cli/release.json"), `{ "version": null }\n`);
		writeFileSync(join(stateDir, "access.jsonc"), JSON.stringify({ folders: [{ path: root, access: "read-write" }] }));
		await expect(run("0.2.0", { root: join(dir, "worktree") }).done).rejects.toThrow("the agent may write in");
		expect(existsSync(join(dir, "ran"))).toBe(false);
	});

	it("isn't made where the new pt would look for the next one elsewhere", async () => {
		put("cli/release.json", `{ "version": null, "repo": "example/other" }\n`);
		commit();
		await expect(run().done).rejects.toThrow("but this is example/pt: pt update would not find the next release");
		expect(hub.requests).toEqual([]);
	});

	it("doesn't undo the last release by building a commit without it", async () => {
		const old = git("rev-parse", "HEAD");
		put("fix.txt", "x");
		commit();
		const { done, said } = run();
		await done;
		expect(said.join("\n")).not.toContain("newer commit");
		git("checkout", "-q", "--", ".");
		git("checkout", "-q", old);
		// GitHub knows it, though main doesn't say so yet; then main does.
		await expect(run("0.3.0").done).rejects.toThrow("doesn't contain pt 0.2.0's");
		git("checkout", "-q", "main");
		put("cli/release.json", JSON.stringify({ version: "0.2.0", protocol: 1, commit: git("rev-parse", "HEAD"), repo: "example/pt" }));
		commit();
		git("checkout", "-q", old);
		hub.releases.length = 0;
		await expect(run("0.3.0").done).rejects.toThrow("doesn't contain pt 0.2.0's");
		// One that has it is taken, and what it lacks is said.
		git("checkout", "-q", "main~1");
		const behind = run("0.3.0");
		await behind.done;
		expect(behind.said).toContain("main has 1 newer commit, not in this release");
	}, 60_000);

	it("shows every key the new pt trusts before it asks, whatever GitHub says the last one had", async () => {
		const first = run();
		await first.done;
		for (const { name, key } of publicKeys()) expect(first.said).toContain(`  ${name}  ${key}`);
		const [main, spare] = publicKeys();
		const planted = "A".repeat(43);
		put("cli/release-keys.json", JSON.stringify({ keys: [main, { name: "spare", key: planted }] }));
		commit();
		const { done, said } = run("0.3.0", { yes: "" });
		await expect(done).rejects.toThrow("not published");
		expect(said.slice(-3)).toEqual([`  main  ${main!.key}`, `  spare  ${planted}  (new since 0.2.0)`, `No longer: spare  ${spare!.key}`]);
		// A release somebody else put there, which has the planted key already.
		const fake = { id: 999, tag_name: "pt-v0.2.1", target_commitish: "", draft: false, prerelease: false, make_latest: "false", body: "", html_url: "", assets: [] };
		hub.releases.push(fake);
		hub.tags.set("pt-v0.2.1", git("rev-parse", "HEAD"));
		const fooled = run("0.3.0", { yes: "" });
		await expect(fooled.done).rejects.toThrow("not published");
		expect(fooled.said.slice(-2)).toEqual([`  main  ${main!.key}`, `  spare  ${planted}`]);
	}, 60_000);

	it("publishes only its own tag, of its own commit", async () => {
		const other = "b".repeat(40);
		hub.set.during = () => void hub.tags.set("pt-v0.2.0", other);
		await expect(run().done).rejects.toThrow("Somebody else changed this release");
		hub.set.during = () => {};
		hub.tags.clear();
		const terminal = { say() {}, secret: async () => PASSPHRASE };
		const moved = async () => (Object.assign(hub.releases[0]!, { tag_name: "pt-v0.9.0" }), "yes");
		await expect(run("0.2.0", { terminal: { ...terminal, ask: moved } }).done).rejects.toThrow("it is pt-v0.9.0");
		expect(hub.releases).toMatchObject([{ draft: true }]);
		hub.releases.length = 0;
		const marked = async () => (Object.assign(hub.releases[0]!, { prerelease: true }), "yes");
		await expect(run("0.2.0", { terminal: { ...terminal, ask: marked } }).done).rejects.toThrow("now marked as a pre-release");
		hub.releases.length = 0;
		await run().done;
		git("checkout", "-q", "--", ".");
		hub.tags.set("pt-v0.2.0", other);
		await expect(run().done).rejects.toThrow(`its tag is on ${other}`);
	}, 60_000);

	it("runs once at a time, to the end, and isn't stopped by what a killed run left", async () => {
		const path = join(stateDir, "release-sign.sock");
		spawnSync(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, "SIGKILL"))`]);
		expect(existsSync(path)).toBe(true);
		mkdirSync(join(stateDir, "release-work/pi-term"), { recursive: true });
		const secret = async () => {
			await expect(run().done).rejects.toThrow("another release-sign.ts is running");
			return PASSPHRASE;
		};
		await run("0.2.0", { terminal: { say() {}, ask: async () => "yes", secret } }).done;
		expect(names()).toEqual(NAMES);
		expect(readdirSync(stateDir).sort()).toEqual(["release-key-spare.json", "release-key.json"]);
		// Another machine's run that is still at it.
		await expect(hub.client("example/pt").deleteAsset(hub.releases[0]!.id, hub.releases[0]!.assets[0]!.id)).rejects.toThrow("published, and stays");
		expect(names()).toEqual(NAMES);
	}, 60_000);

	it("signs nothing when the draft was changed, or CI failed, or the answer isn't yes", async () => {
		hub.set.conclusion = "failure";
		const failed = run();
		await expect(failed.done).rejects.toThrow("CI did not pass");
		hub.set.conclusion = "success";
		hub.set.during = () => {
			const asset = hub.releases[0]!.assets.find(({ name }) => name.includes("linux-x64"))!;
			asset.data = Buffer.from("x".repeat(asset.size));
		};
		const changed = run();
		await expect(changed.done).rejects.toThrow("pt-0.2.0-linux-x64.tar.gz on GitHub is not what was built here");
		expect(hub.runs.length).toBe(2);
		hub.set.during = () => {};
		const declined = run("0.2.0", { yes: "" });
		await expect(declined.done).rejects.toThrow("not published");
		expect([failed, changed, declined].map(({ asked }) => asked())).toEqual([0, 0, 0]);
		const mistyped = run("0.2.0", { passphrase: "another passphrase" });
		await expect(mistyped.done).rejects.toThrow("not published");
		expect(mistyped.asked()).toBe(3);
		expect(hub.releases).toMatchObject([{ draft: true }]);
		expect(names()).not.toContain("manifest.json.sig");
		await run().done;
		expect(hub.releases).toMatchObject([{ draft: false }]);
	}, 60_000);

	it("replaces its own draft of another commit, and no other's", async () => {
		await expect(run("0.2.0", { yes: "" }).done).rejects.toThrow("not published");
		put("more.txt", "x");
		const sha = commit();
		await run().done;
		expect(hub.releases).toMatchObject([{ draft: false, target_commitish: sha }]);
		hub.releases.push({ ...hub.releases[0]!, id: 999, tag_name: "pt-v0.4.0", draft: true, body: "by hand", assets: [] });
		git("checkout", "-q", "--", ".");
		await expect(run("0.4.0").done).rejects.toThrow("didn't make");
		expect(hub.releases[1]).toMatchObject({ draft: true, body: "by hand" });
	}, 60_000);

	it("says so when a published release was changed since", async () => {
		await run().done;
		git("checkout", "-q", "--", ".");
		hub.releases[0]!.assets.find(({ name }) => name === "install.sh")!.data = Buffer.from("#!/bin/sh\n");
		await expect(run().done).rejects.toThrow("not what was signed");
	});

	it("lets the spare sign a release that replaces the main key, which machines then take", async () => {
		await run().done;
		const old = publicKeys();
		put("cli/release-keys.json", JSON.stringify({ keys: old.filter(({ name }) => name === "spare") }));
		rmSync(join(stateDir, "release-key.json"));
		await newKeys();
		commit();
		await expect(run("0.3.0").done).rejects.toThrow("doesn't know the main key");
		await run("0.3.0", { keyFile: join(stateDir, "release-key-spare.json") }).done;
		const offer = { manifest: held("manifest.json", 1), signature: held("manifest.json.sig", 1), installed: "0.2.0", platform: "darwin-arm64" };
		expect(acceptRelease({ ...offer, keys: old }).signedBy).toBe("spare");
		// What the old main key signed is refused from then on.
		expect(() => verifyManifest(held("manifest.json"), held("manifest.json.sig"), publicKeys())).toThrow("not signed by a key");
	}, 60_000);

	it("signs with two new keys only when told that no machine can update to it", async () => {
		await run().done;
		put("cli/release-keys.json", JSON.stringify({ keys: [] }));
		for (const file of ["release-key.json", "release-key-spare.json"]) rmSync(join(stateDir, file));
		await newKeys();
		commit();
		await expect(run("0.3.0").done).rejects.toThrow("If both are lost: --new-keys");
		const { done, said } = run("0.3.0", { newKeys: true });
		await done;
		expect(said).toContain("pt 0.2.0 doesn't know the main key: no machine can update to this release. Run the install script again on each");
		expect(hub.releases[1]).toMatchObject({ draft: false });
	}, 60_000);
});

it("runs no program from a folder the agent may write in", () => {
	const state = mkdtempSync(join(homedir(), ".pi-term-sign-"));
	const before = process.env.PATH;
	try {
		for (const folder of ["granted/bin", "mine"]) mkdirSync(join(state, folder), { recursive: true });
		symlinkSync(join(state, "granted/bin"), join(state, "mine/link"));
		writeFileSync(join(state, "access.jsonc"), JSON.stringify({ folders: [{ path: join(state, "granted"), access: "read-write" }] }));
		process.env.PATH = [join(state, "granted/bin"), join(state, "mine/link"), join(state, "mine"), "/usr/bin"].join(":");
		keepPathSafe(state);
		expect(process.env.PATH).toBe(`${join(state, "mine")}:/usr/bin`);
	} finally {
		process.env.PATH = before;
		rmSync(state, { recursive: true, force: true });
	}
});

it("installs only packages the lock file pins to npm's registry", () => {
	const lock = readFileSync(join(import.meta.dirname, "../../package-lock.json"), "utf8");
	expect(unpinned(lock)).toEqual([]);
	const { packages } = JSON.parse(lock);
	const from = (more: object) => unpinned(JSON.stringify({ packages: { "": {}, "node_modules/ws": { ...packages["node_modules/ws"], ...more } } }));
	expect([from({}), from({ integrity: undefined }), from({ resolved: "git+ssh://git@github.com/websockets/ws.git" })]).toEqual([[], ["node_modules/ws"], ["node_modules/ws"]]);
});

it("installs nothing by npm-shrinkwrap.json, which npm would read instead of the lock file", async () => {
	const copy = mkdtempSync(join(homedir(), ".pi-term-sign-"));
	try {
		writeFileSync(join(copy, "npm-shrinkwrap.json"), "{}");
		await expect(buildAll(copy, "0.2.0", copy)).rejects.toThrow("npm-shrinkwrap.json");
	} finally {
		rmSync(copy, { recursive: true, force: true });
	}
});

it("finds the repository in origin's address", () => {
	for (const origin of ["https://github.com/example/pt.git\n", "https://github.com/example/pt", "git@github.com:example/pt.git", "ssh://git@github.com/example/pt.git"]) expect(repoOf(origin)).toBe("example/pt");
	for (const origin of ["https://example.com/example/pt", "/srv/pt.git", "https://github.com/example/pt/../../x"]) expect(() => repoOf(origin), origin).toThrow("not a GitHub repository");
});

it("fills the real template", () => {
	const sha = (at: number) => String(at).repeat(64);
	const manifest: Manifest = { version: "0.2.0", protocol: 1, commit: "a".repeat(40), files: ["darwin-arm64", "linux-arm64", "linux-x64"].map((platform, at) => ({ platform, name: `pt-0.2.0-${platform}.tar.gz`, size: 1, sha256: sha(at) })) };
	const script = stampInstall(readFileSync(join(import.meta.dirname, "../../scripts/install.sh"), "utf8"), manifest, "https://example.com/r");
	for (const line of ["version='0.2.0'", "url='https://example.com/r'", `darwin-arm64) sum='${sha(0)}'`, `linux-arm64) sum='${sha(1)}'`, `linux-x64) sum='${sha(2)}'`]) expect(script).toContain(line);
});

it("fills install.sh's template only when it holds each placeholder once, and no other", () => {
	const manifest: Manifest = { version: "0.2.0", protocol: 1, commit: "a".repeat(40), files: ["darwin-arm64", "linux-arm64", "linux-x64"].map((platform, at) => ({ platform, name: `pt-0.2.0-${platform}.tar.gz`, size: 1, sha256: String(at).repeat(64) })) };
	expect(stampInstall(TEMPLATE, manifest, "https://example.com/$&")).toBe(`#!/bin/sh\nversion=0.2.0 url=https://example.com/$&\ndarwin=${"0".repeat(64)} arm=${"1".repeat(64)} x64=${"2".repeat(64)}\necho "$@"\n`);
	expect(() => stampInstall(TEMPLATE.replace("@URL@", ""), manifest, "u")).toThrow("@URL@ 0 times");
	expect(() => stampInstall(`${TEMPLATE}@VERSION@`, manifest, "u")).toThrow("@VERSION@ 2 times");
	expect(() => stampInstall(`${TEMPLATE}@SHA256_DARWIN_X64@`, manifest, "u")).toThrow("nothing fills: SHA256_DARWIN_X64");
});
