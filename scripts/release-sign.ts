/**
 * Publishes a release of pt (docs/releases.md; docs/pt-cli/phase-1.md, section 4). The owner runs it:
 *
 *   node scripts/release-sign.ts 0.2.0                   on a clean checkout of a commit that is on main
 *   node scripts/release-sign.ts 0.2.0 --dry-run         builds and shows it, and asks GitHub nothing
 *   node scripts/release-sign.ts 0.2.0 --key <file>      signs with that key, such as the spare on its USB stick
 *   node scripts/release-sign.ts 0.2.0 --new-keys        after both keys were lost: no machine can update to it
 *
 * It builds from that commit alone, in a clean copy, uploads to a draft, waits for CI to have tried those files, checks
 * that the draft still holds what it built, and only then asks for the passphrase, signs and publishes. What it signs
 * is the manifest it made here: nothing GitHub or CI say is signed or believed. Stopped anywhere, it is run again with
 * the same version: it goes on with its own draft.
 *
 * It loads no npm package, as anything may have written to this checkout's node_modules. Nor is it an npm script: npm
 * would take even sh and node from the node_modules/.bin here or in a folder above.
 */
import { execFileSync, spawn } from "node:child_process";
import { createPublicKey, type KeyObject, sign } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { askHere, saidYes } from "../cli/ask.ts";
import { stateDirOf } from "../cli/auth.ts";
import { installCommand, releaseTag, releaseUrl } from "../cli/release-address.ts";
import { archiveName, type Manifest, MANIFEST, manifestText, parseManifest, type ReleaseKey, SIGNATURE, verifyManifest } from "../cli/releases.ts";
import { compareVersions, parseVersion } from "../cli/semver.ts";
import { type GitHub, github, type GitHubRelease, repoOf, type Run } from "./github-releases.ts";
import { INSTALL_TEMPLATE, stampInstall } from "./install-template.ts";
import { PLATFORMS, sha256 } from "./pt-node.ts";
import { checkoutProblem, cleanEnv, gitIn, keepPathSafe } from "./release-checkout.ts";
import { askSecret, KEY_FILES, openKey, PUBLIC_KEYS, readKey, readPublicKeys, type Terminal } from "./release-keys.ts";

/** Tries a draft's files on every platform (.github/workflows/test-pt-release.yml). */
const WORKFLOW = "test-pt-release.yml";
const RELEASE_JSON = "cli/release.json";
const INSTALL = "install.sh";
const MAIN = "refs/remotes/origin/main";
/** A draft whose text has this is ours to change or delete. */
const MARK = "<!-- scripts/release-sign.ts -->";
const POLL_MS = 15_000;
const CI_MS = 60 * 60_000;

type Files = ReadonlyMap<string, Buffer<ArrayBuffer>>;
/** What the release on GitHub must be. */
type Wanted = { readonly tag: string; readonly commit: string; readonly prerelease: boolean; readonly files: Files };

export type SignOptions = {
	readonly root: string;
	readonly stateDir: string;
	readonly dryRun: boolean;
	/** The key's file; else the main key's in `stateDir`. */
	readonly keyFile?: string;
	/** Signs also with a key the last release doesn't know. */
	readonly newKeys?: boolean;
	readonly terminal: Terminal;
	/** Not called in a dry run. */
	readonly github: (repo: string) => GitHub;
	/** Puts the release's folders and archives into `<copy>/.pt/release`. */
	readonly build?: (copy: string, version: string, root: string) => Promise<void>;
	readonly wait?: (ms: number) => Promise<unknown>;
};

/** Packages in a lock file that `npm ci` would take from somewhere else than npm's registry, or without their hash. */
export function unpinned(lock: string): string[] {
	const { packages } = JSON.parse(lock) as { packages: Record<string, { resolved?: string; integrity?: string }> };
	return Object.entries(packages).filter(([path, { resolved, integrity }]) => path !== "" && !(resolved?.startsWith("https://registry.npmjs.org/") && /^sha512-/.test(integrity ?? ""))).map(([path]) => path);
}

/** Installs from the lock file and builds every platform. No package's install scripts are run: the build needs none. */
export async function buildAll(copy: string, version: string, root: string): Promise<void> {
	// npm would read it instead.
	if (existsSync(join(copy, "npm-shrinkwrap.json"))) throw new Error("npm-shrinkwrap.json stands in for package-lock.json: delete it");
	const loose = unpinned(readFileSync(join(copy, "package-lock.json"), "utf8"));
	if (loose.length > 0) throw new Error(`package-lock.json doesn't pin ${loose.join(", ")}`);
	const temporary = join(copy, ".pt/tmp");
	mkdirSync(temporary, { recursive: true });
	// Saves the downloads: each is checked by its sha256 again.
	if (existsSync(join(root, ".pt/node"))) cpSync(join(root, ".pt/node"), join(copy, ".pt/node"), { recursive: true });
	// Not the temp folder, which the agent's commands share.
	const env = { ...cleanEnv(), TMPDIR: temporary, npm_config_userconfig: "/dev/null" };
	// Waited for without blocking: else GitHub's idle connection would close unseen, and the next request fail on it.
	const run = (command: string, ...args: string[]) =>
		new Promise<void>((done, fail) => {
			const child = spawn(command, args, { cwd: copy, env, stdio: ["ignore", "inherit", "inherit"] });
			child.once("error", fail);
			child.once("close", (code, signal) => (code === 0 ? done() : fail(new Error(`${command} ${args[0]} failed (${signal ?? `exit ${code}`})`))));
		});
	await run("npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund");
	await run(process.execPath, "scripts/build-pt.ts", "--platform", "all", "--version", version);
}

/** One run at a time, for all of it: a second would change the draft the first is about to publish. Returns what lets go. */
async function lock(stateDir: string): Promise<() => void> {
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	// A socket, as the runner's lock is: the system lets go of it however a run ends.
	const path = join(stateDir, "release-sign.sock");
	for (;;) {
		const server = createServer((socket) => socket.destroy());
		try {
			await once(server.listen(path), "listening");
			return () => void server.close();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
		}
		const socket = connect(path);
		const held = await once(socket, "connect").then(() => true, () => false);
		socket.destroy();
		if (held) throw new Error("another release-sign.ts is running");
		rmSync(path, { force: true });
	}
}

/** The manifest of what the build left in `folder`, with the archives. */
function collect(folder: string, version: string, commit: string): { manifest: Manifest; archives: Files } {
	const archives = new Map<string, Buffer<ArrayBuffer>>();
	const protocols = new Set<number>();
	const files = [...PLATFORMS].sort().map((platform) => {
		const name = archiveName(version, platform);
		const says = JSON.parse(readFileSync(join(folder, name.replace(/\.tar\.gz$/, ""), "release.json"), "utf8")) as Record<string, unknown>;
		if (says.version !== version || says.commit !== commit || says.platform !== platform) throw new Error(`the build made another release than ${version} for ${platform}: ${JSON.stringify(says)}`);
		protocols.add(says.protocol as number);
		const data = readFileSync(join(folder, name));
		archives.set(name, data);
		return { platform, name, size: data.length, sha256: sha256(data) };
	});
	const [protocol] = protocols;
	if (protocols.size !== 1) throw new Error("the platforms have different protocol numbers");
	// As every pt will read it.
	return { manifest: parseManifest(Buffer.from(manifestText({ version, protocol, commit, files }))), archives };
}

/** Makes the draft hold exactly `files`: what is there and right stays. */
async function fill(hub: GitHub, id: number, files: Files, say: Terminal["say"]): Promise<void> {
	const there = new Set<string>();
	for (const asset of (await hub.release(id)).assets) {
		const wanted = files.get(asset.name);
		if (wanted !== undefined && !there.has(asset.name) && asset.state === "uploaded" && asset.size === wanted.length && (await hub.download(asset.id)).equals(wanted)) there.add(asset.name);
		else await hub.deleteAsset(id, asset.id);
	}
	for (const [name, data] of files) {
		if (there.has(name)) continue;
		say(`Uploading ${name}`);
		await hub.upload(id, name, data);
	}
}

/** Throws unless the release holds exactly `files`, byte for byte, is of that tag and commit, and is a draft or not, as said. Returns it. */
async function mustHold(hub: GitHub, id: number, { tag, commit, prerelease, files }: Wanted, draft: boolean): Promise<GitHubRelease> {
	const release = await hub.release(id);
	const wrong = (what: string) => new Error(`${what}. Somebody else changed this release: look at it before you go on. ${release.html_url}`);
	if (release.draft !== draft) throw wrong(draft ? "the draft was published" : "the release is a draft again");
	if (release.prerelease !== prerelease) throw wrong(`it is ${prerelease ? "no longer" : "now"} marked as a pre-release`);
	const names = release.assets.map(({ name }) => name).sort();
	if (JSON.stringify(names) !== JSON.stringify([...files.keys()].sort())) throw wrong(`the release holds ${names.join(", ") || "nothing"}`);
	for (const { id: asset, name } of release.assets) {
		if (!(await hub.download(asset)).equals(files.get(name)!)) throw wrong(`${name} on GitHub is not what was built here`);
	}
	// A draft has no tag yet, unless one was left behind: GitHub makes it of the target.
	const at = (await hub.tag(tag)) ?? (draft ? release.target_commitish : undefined);
	if (release.tag_name !== tag || at !== commit) throw wrong(`it is ${release.tag_name} of ${at ?? "no commit"}, not ${tag} of ${commit}`);
	return release;
}

/** Has CI try the draft's files, unless it did already, and waits. It only says whether they work. */
async function tested(hub: GitHub, id: number, manifest: Manifest, files: Files, say: Terminal["say"], wait: (ms: number) => Promise<unknown>): Promise<void> {
	const sum = sha256(files.get(MANIFEST)!);
	// The workflow's run-name: what it tries is what this manifest names.
	const title = `pt ${manifest.version} ${sum}`;
	const mine = async () => (await hub.runs(WORKFLOW)).filter((run) => run.display_title === title);
	const failed = (each: Run) => each.status === "completed" && each.conclusion !== "success";
	const before = await mine();
	let run = before.find((each) => !failed(each));
	const known = new Set(before.map((each) => each.id));
	if (run === undefined) {
		// CI gets the files' addresses, not a token that could read a draft: such a token could change releases and code too.
		const links: Record<string, string> = {};
		for (const { id: asset, name } of (await hub.release(id)).assets) if (name !== INSTALL) links[name] = await hub.link(asset);
		await hub.dispatch(WORKFLOW, { version: manifest.version, commit: manifest.commit, manifest: sum, files: JSON.stringify(links) });
	}
	say("Waiting for CI to try the files on each platform");
	let told = false;
	for (let waited = 0; ; waited += POLL_MS) {
		run = run === undefined ? (await mine()).find((each) => !known.has(each.id)) : (await mine()).find((each) => each.id === run!.id);
		if (run !== undefined && !told) say(run.html_url);
		told ||= run !== undefined;
		if (run?.status === "completed") {
			if (run.conclusion === "success") return say("CI passed");
			throw new Error(`CI did not pass (${run.conclusion}): ${run.html_url}`);
		}
		if (waited >= CI_MS) throw new Error(`CI took more than an hour${run === undefined ? "" : `: ${run.html_url}`}. Run this again to go on`);
		await wait(POLL_MS);
	}
}

/** The manifest of a published release, if that is signed and all of it is right; throws if not. `install` gives its install.sh. */
async function complete(hub: GitHub, release: GitHubRelease, version: string, keys: readonly ReleaseKey[], install: (manifest: Manifest) => string): Promise<Manifest> {
	const held = new Map<string, Buffer>();
	for (const { id, name } of release.assets) held.set(name, await hub.download(id));
	const wrong = (why: string) => new Error(`the published release is not what was signed (${why}). Delete it on GitHub, and find out who changed it: ${release.html_url}`);
	let manifest: Manifest;
	try {
		({ manifest } = verifyManifest(held.get(MANIFEST) ?? Buffer.alloc(0), held.get(SIGNATURE) ?? Buffer.alloc(0), keys));
	} catch (error) {
		throw wrong((error as Error).message);
	}
	const right = manifest.version === version && held.size === manifest.files.length + 3 && held.get(INSTALL)?.toString() === install(manifest) && manifest.files.every(({ name, sha256: sum }) => sha256(held.get(name) ?? Buffer.alloc(0)) === sum);
	if (!right) throw wrong("its files differ");
	const at = await hub.tag(release.tag_name);
	if (at !== manifest.commit) throw wrong(`its tag is on ${at ?? "no commit"}, not on ${manifest.commit}`);
	return manifest;
}

/** The newest version there is, of what GitHub has published and what main says; `stable` leaves pre-releases out. */
function newest(releases: readonly GitHubRelease[], committed: string | null, stable = false): string | undefined {
	const versions = releases.filter((each) => !each.draft && each.tag_name.startsWith(releaseTag(""))).map((each) => each.tag_name.slice(releaseTag("").length));
	const known = [...versions, ...(committed === null ? [] : [committed])].filter((each) => (stable ? parseVersion(each)?.pre.length === 0 : parseVersion(each) !== undefined));
	return known.sort((a, b) => compareVersions(parseVersion(a)!, parseVersion(b)!)).at(-1);
}

export async function releaseSign(version: string, options: SignOptions): Promise<void> {
	const letGo = await lock(options.stateDir);
	try {
		await release(version, options);
	} finally {
		letGo();
	}
}

async function release(version: string, { root, stateDir, dryRun, keyFile = join(stateDir, KEY_FILES.main), newKeys = false, terminal, github: hubFor, build = buildAll, wait = (ms) => new Promise((done) => setTimeout(done, ms)) }: SignOptions): Promise<void> {
	const { say, ask, secret } = terminal;
	const wanted = parseVersion(version);
	if (wanted === undefined || wanted.build !== undefined || version.startsWith("0.0.0")) throw new Error(`not a version to release, such as 0.2.0: ${version}`);
	const git = gitIn(root);
	const file = (path: string) => readFileSync(join(root, path), "utf8");
	/** What stops a release, and is only said in a dry run. */
	const stop = (problem: string) => {
		if (!dryRun) throw new Error(problem);
		say(`A release would stop here: ${problem}`);
	};

	// The checkout: one only the owner writes in, clean, of a commit on main.
	const problem = checkoutProblem(root, stateDir);
	if (problem !== undefined) stop(problem);
	if (git("status", "--porcelain", "--untracked-files=all") !== "") throw new Error("this checkout has changes: commit them, or use a clean one");
	const repo = repoOf(git("config", "remote.origin.url"));
	if (!dryRun) git("fetch", "--quiet", "origin", `+refs/heads/main:${MAIN}`);
	const commit = git("rev-parse", "HEAD").trim();
	const holds = (later: string, earlier: string) => {
		try {
			git("merge-base", "--is-ancestor", earlier, later);
			return true;
		} catch {
			return false;
		}
	};
	if (!holds(MAIN, commit)) throw new Error(`${commit} is not on origin/main${dryRun ? ", as last fetched" : ""}: merge it first`);

	// Where the new pt looks for the next one.
	const named = (JSON.parse(file(RELEASE_JSON)) as { repo?: string }).repo;
	if (named !== repo) stop(`${RELEASE_JSON} ${named === undefined ? 'has no "repo"' : `says "repo": "${named}"`}, but this is ${repo}: pt update would not find the next release`);

	// The keys: this one must be known to the new pt, and below, to those out there.
	const keys = readPublicKeys(file(PUBLIC_KEYS));
	const key = existsSync(keyFile) ? readKey(keyFile) : undefined;
	const knows = (list: readonly ReleaseKey[]) => list.some((each) => each.key === key?.publicKey);
	if (keys.length === 0) stop(`there are no release keys yet. Run: node scripts/release-keys.ts, then commit ${PUBLIC_KEYS} and merge it`);
	else if (key === undefined) stop(`there is no key at ${keyFile}. Name another with --key <file>`);
	else if (!knows(keys)) stop(`${PUBLIC_KEYS} doesn't have the ${key.name} key of ${keyFile}`);
	if (!existsSync(join(root, INSTALL_TEMPLATE))) stop(`${INSTALL_TEMPLATE} is missing, and without it no machine could install the release`);

	const tag = releaseTag(version);
	// Main's, as this checkout may be an older one.
	const recorded = JSON.parse(git("show", `${MAIN}:${RELEASE_JSON}`)) as { version: string | null; commit?: string };
	const hub = dryRun ? undefined : hubFor(repo);
	const releases = (await hub?.releases()) ?? [];
	const tagged = releases.filter((each) => each.tag_name === tag);
	const published = tagged.find((each) => !each.draft);
	if (hub !== undefined && published !== undefined) {
		const manifest = await complete(hub, published, version, keys, (each) => stampInstall(git("show", `${each.commit}:${INSTALL_TEMPLATE}`), each, releaseUrl(repo, version)));
		say(`pt ${version} is already published: ${published.html_url}`);
		return record(root, repo, manifest, recorded.version, say);
	}
	const latest = newest(releases, recorded.version);
	if (latest !== undefined && compareVersions(wanted, parseVersion(latest)!) <= 0) throw new Error(`${version} is not newer than ${latest}, the last release`);
	// What a release fixed must not come back with the next: neither its holes, nor a key it dropped.
	const last = newest(releases, recorded.version, true);
	let lastKeys: readonly ReleaseKey[] = [];
	for (const each of new Set([latest, last])) {
		if (each === undefined) continue;
		const its = each === recorded.version ? recorded.commit : await hub?.tag(releaseTag(each));
		if (its === undefined || !holds(commit, its)) throw new Error(`this commit doesn't contain pt ${each}'s (${its ?? "which has no tag"}), and would undo it: use the newest main`);
		if (each === last) lastKeys = readPublicKeys(git("show", `${its}:${PUBLIC_KEYS}`));
	}
	if (last !== undefined && key !== undefined && !knows(lastKeys)) {
		if (newKeys) say(`pt ${last} doesn't know the ${key.name} key: no machine can update to this release. Run the install script again on each`);
		else stop(`pt ${last} doesn't know the ${key.name} key, so no machine would take this release. Sign it with the other key: --key <file>. If both are lost: --new-keys`);
	}
	const at = await hub?.tag(tag);
	if (at !== undefined && at !== commit) throw new Error(`there is a tag ${tag} on another commit (${at}): delete it, or take another version`);
	let draft: GitHubRelease | undefined = tagged[0];
	if (tagged.length > 1 || (draft !== undefined && !draft.body?.includes(MARK))) throw new Error(`there is a draft of ${tag} that this command didn't make: delete it on GitHub. ${draft.html_url}`);

	// The build, from the commit alone.
	say(`Building pt ${version} from ${git("log", "-1", "--format=%h %s", commit).trim()}`);
	const behind = Number(git("rev-list", "--count", `${commit}..${MAIN}`));
	if (behind > 0) say(`main has ${behind} newer ${behind === 1 ? "commit" : "commits"}, not in this release`);
	// Where the agent can't write. A run that was killed left its own.
	const work = join(stateDir, "release-work");
	rmSync(work, { recursive: true, force: true });
	mkdirSync(work, { mode: 0o700 });
	const files = new Map<string, Buffer<ArrayBuffer>>();
	let manifest: Manifest;
	try {
		const copy = join(work, "pi-term");
		git("clone", "--quiet", "--no-hardlinks", "--no-checkout", root, copy);
		const copied = gitIn(copy);
		copied("checkout", "--quiet", "--detach", commit);
		if (copied("rev-parse", "HEAD").trim() !== commit || copied("status", "--porcelain", "--ignored") !== "") throw new Error("the clean copy is not clean");
		await build(copy, version, root);
		const built = collect(join(copy, ".pt/release"), version, commit);
		manifest = built.manifest;
		for (const [name, data] of built.archives) files.set(name, data);
		files.set(MANIFEST, Buffer.from(manifestText(manifest)));
		if (existsSync(join(copy, INSTALL_TEMPLATE))) files.set(INSTALL, Buffer.from(stampInstall(readFileSync(join(copy, INSTALL_TEMPLATE), "utf8"), manifest, releaseUrl(repo, version))));
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
	const out = join(root, ".pt", tag);
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out, { recursive: true });
	for (const [name, data] of files) {
		writeFileSync(join(out, name), data);
		say(`${sha256(data)}  ${name}`);
	}
	// A key slipped into a commit would let its owner sign for every machine. All are shown, each time: what the last
	// release had is only what GitHub and main say it had.
	const showKeys = () => {
		const has = (list: readonly ReleaseKey[], { key: one }: ReleaseKey) => list.some((each) => each.key === one);
		say("Machines with this pt will take releases signed by these keys. Compare them with the ones you kept:");
		for (const each of keys) say(`  ${each.name}  ${each.key}${last === undefined || has(lastKeys, each) ? "" : `  (new since ${last})`}`);
		for (const each of lastKeys) if (!has(keys, each)) say(`No longer: ${each.name}  ${each.key}`);
	};
	if (hub === undefined) {
		showKeys();
		return say(`Dry run: GitHub was not asked, nor main fetched. The files are in ${out}`);
	}

	// The draft, and CI.
	if (draft !== undefined && draft.target_commitish !== commit) {
		say("Deleting the draft of another commit");
		await hub.deleteDraft(draft.id);
		draft = undefined;
	}
	draft ??= await hub.createDraft(tag, commit, `pt ${version}`, `Built from ${commit}. pt checks it against \`${SIGNATURE}\`.\n\n${MARK}`, wanted.pre.length > 0);
	say(`Draft: ${draft.html_url}`);
	await fill(hub, draft.id, files, say);
	await tested(hub, draft.id, manifest, files, say, wait);
	const prerelease = wanted.pre.length > 0;
	const exact = { tag, commit, prerelease, files };
	await mustHold(hub, draft.id, exact, true);

	// The signature.
	showKeys();
	if (!saidYes(await ask(`Publish pt ${version} to every machine that updates? [y/N] `))) throw new Error("not published. The draft stays: run this again to go on");
	const signature = signed(files.get(MANIFEST)!, await unlock(keyFile, terminal));
	const { signedBy } = verifyManifest(files.get(MANIFEST)!, signature, keys);
	files.set(SIGNATURE, signature);
	await hub.upload(draft.id, SIGNATURE, signature);
	await mustHold(hub, draft.id, exact, true);
	await hub.publish(draft.id, tag, commit, prerelease);
	const { html_url: url } = await mustHold(hub, draft.id, exact, false);
	say(`Published pt ${version}, signed by the ${signedBy} key: ${url}`);
	say(`To install it: ${installCommand(repo, version)}`);
	record(root, repo, manifest, recorded.version, say);

	async function unlock(path: string, { say: tell }: Terminal): Promise<KeyObject> {
		const sealed = readKey(path);
		for (let tries = 0; tries < 3; tries++) {
			const key = openKey(sealed, await secret(`Passphrase for the ${sealed.name} key: `));
			if (key !== undefined) return key;
			tell("That is not its passphrase.");
		}
		throw new Error("not published. The draft stays: run this again to go on");
	}
}

function signed(manifest: Buffer, key: KeyObject): Buffer<ArrayBuffer> {
	if (createPublicKey(key).asymmetricKeyType !== "ed25519") throw new Error("not an Ed25519 key");
	return Buffer.from(`${sign(null, manifest, key).toString("base64")}\n`);
}

/** Notes the newest release for the Worker, which tells machines on an older one, and where it is, for new ones. A pre-release is not for them. */
function record(root: string, repo: string, { version, protocol, commit }: Manifest, last: string | null, say: Terminal["say"]): void {
	const mine = parseVersion(version)!;
	if (mine.pre.length > 0) return say(`A pre-release: machines are not told of it, and ${RELEASE_JSON} stays.`);
	if (last !== null && compareVersions(mine, parseVersion(last)!) <= 0) return;
	writeFileSync(join(root, RELEASE_JSON), `${JSON.stringify({ version, protocol, commit, repo }, null, "\t")}\n`);
	say(`Now commit ${RELEASE_JSON} and merge it: from then on PiTerm tells machines of ${version}.`);
}

if (import.meta.main) {
	try {
		const { values, positionals } = parseArgs({ allowPositionals: true, options: { "dry-run": { type: "boolean", default: false }, key: { type: "string" }, "new-keys": { type: "boolean", default: false } } });
		if (positionals.length !== 1) throw new Error("usage: node scripts/release-sign.ts <version> [--dry-run] [--key <file>] [--new-keys]");
		if (!values["dry-run"] && !(process.stdin.isTTY && process.stdout.isTTY)) throw new Error("run this at a terminal: it asks for the key's passphrase");
		const stateDir = stateDirOf(process.env);
		keepPathSafe(stateDir);
		await releaseSign(positionals[0], {
			root: join(import.meta.dirname, ".."),
			stateDir,
			dryRun: values["dry-run"],
			keyFile: values.key,
			newKeys: values["new-keys"],
			terminal: { say: (line) => console.log(line), ask: (question) => askHere(question), secret: (question) => askSecret(question) },
			github: (repo) => {
				const token = execFileSync("gh", ["auth", "token", "--hostname", "github.com"], { env: { ...process.env, PATH: cleanEnv().PATH }, encoding: "utf8" }).trim();
				return github({ api: "https://api.github.com", uploads: "https://uploads.github.com", repo, token });
			},
		});
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
