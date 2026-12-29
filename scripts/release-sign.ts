/**
 * Publishes a release of pt (docs/releases.md; docs/pt-cli/phase-1.md, section 4). The owner runs it:
 *
 *   npm run release:sign 0.2.0                      on a clean checkout of a commit that is on main
 *   npm run release:sign 0.2.0 -- --dry-run         builds and shows it, and asks GitHub nothing
 *   npm run release:sign 0.2.0 -- --key <file>      signs with that key, such as the spare on its USB stick
 *
 * It builds from that commit alone, in a clean copy, uploads to a draft, waits for CI to have tried those files, checks
 * that the draft still holds what it built, and only then asks for the passphrase, signs and publishes. What it signs
 * is the manifest it made here: nothing GitHub or CI say is signed or believed. Stopped anywhere, it is run again with
 * the same version: it goes on with its own draft.
 *
 * It loads no npm package, as anything may have written to this checkout's node_modules.
 */
import { execFileSync, spawn } from "node:child_process";
import { createPublicKey, type KeyObject, sign } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { parseArgs } from "node:util";
import { askHere, saidYes } from "../cli/ask.ts";
import { stateDirOf } from "../cli/auth.ts";
import { archiveName, type Manifest, MANIFEST, manifestText, parseManifest, type ReleaseKey, releaseTag, releaseUrl, SIGNATURE, verifyManifest } from "../cli/releases.ts";
import { compareVersions, parseVersion } from "../cli/semver.ts";
import { commandWritable, policyFrom, within } from "../runner/access.ts";
import { type GitHub, github, type GitHubRelease, repoOf, type Run } from "./github-releases.ts";
import { INSTALL_TEMPLATE, stampInstall } from "./install-template.ts";
import { PLATFORMS, sha256 } from "./pt-node.ts";
import { askSecret, KEY_FILES, openKey, PUBLIC_KEYS, readKey, readPublicKeys, type Terminal } from "./release-keys.ts";

/** Tries a draft's files on every platform (.github/workflows/test-pt-release.yml). */
const WORKFLOW = "test-pt-release.yml";
const RELEASE_JSON = "cli/release.json";
const INSTALL = "install.sh";
/** A draft whose text has this is ours to change or delete. */
const MARK = "<!-- npm run release:sign -->";
const POLL_MS = 15_000;
const CI_MS = 60 * 60_000;

type Files = ReadonlyMap<string, Buffer<ArrayBuffer>>;

export type SignOptions = {
	readonly root: string;
	readonly stateDir: string;
	readonly dryRun: boolean;
	/** The key's file; else the main key's in `stateDir`. */
	readonly keyFile?: string;
	readonly terminal: Terminal;
	/** Not called in a dry run. */
	readonly github: (repo: string) => GitHub;
	/** Puts the release's folders and archives into `<copy>/.pt/release`. */
	readonly build?: (copy: string, version: string, root: string) => Promise<void>;
	readonly wait?: (ms: number) => Promise<unknown>;
};

/** The environment for git, npm and the build: npm run's own settings, and node_modules/.bin on the PATH, stay out. */
function cleanEnv(): NodeJS.ProcessEnv {
	const kept = ["HOME", "LANG", "TERM", "TMPDIR", "SSH_AUTH_SOCK", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS"];
	const path = (process.env.PATH ?? "").split(delimiter).filter((folder) => folder.startsWith("/") && !folder.includes("node_modules"));
	return { ...Object.fromEntries(kept.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]])), PATH: path.join(delimiter) };
}

function gitIn(folder: string) {
	return (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd: folder, env: cleanEnv(), encoding: "utf8", maxBuffer: 1e8 });
}

/** Packages in a lock file that `npm ci` would take from somewhere else than npm's registry, or without their hash. */
export function unpinned(lock: string): string[] {
	const { packages } = JSON.parse(lock) as { packages: Record<string, { resolved?: string; integrity?: string }> };
	return Object.entries(packages).filter(([path, { resolved, integrity }]) => path !== "" && !(resolved?.startsWith("https://registry.npmjs.org/") && /^sha512-/.test(integrity ?? ""))).map(([path]) => path);
}

/** Installs from the lock file and builds every platform. No package's install scripts are run: the build needs none. */
async function buildAll(copy: string, version: string, root: string): Promise<void> {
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

/** A new folder for the clean copy, where the agent can't write; those of runs that were killed go. */
function workFolder(stateDir: string): string {
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	for (const name of readdirSync(stateDir)) {
		const [, pid] = /^release-work-(\d+)$/.exec(name) ?? [];
		if (pid === undefined) continue;
		try {
			process.kill(Number(pid), 0);
			if (Number(pid) !== process.pid) throw new Error(`another release:sign is running (process ${pid})`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
		rmSync(join(stateDir, name), { recursive: true, force: true });
	}
	const work = join(stateDir, `release-work-${process.pid}`);
	mkdirSync(work, { mode: 0o700 });
	return work;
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
		else await hub.deleteAsset(asset.id);
	}
	for (const [name, data] of files) {
		if (there.has(name)) continue;
		say(`Uploading ${name}`);
		await hub.upload(id, name, data);
	}
}

/** Throws unless the release holds exactly `files`, byte for byte, and is a draft or not, as said. Returns it. */
async function mustHold(hub: GitHub, id: number, files: Files, draft: boolean): Promise<GitHubRelease> {
	const release = await hub.release(id);
	const wrong = (what: string) => new Error(`${what}. Somebody else changed this release: look at it before you go on. ${release.html_url}`);
	if (release.draft !== draft) throw wrong(draft ? "the draft was published" : "the release is a draft again");
	const names = release.assets.map(({ name }) => name).sort();
	if (JSON.stringify(names) !== JSON.stringify([...files.keys()].sort())) throw wrong(`the release holds ${names.join(", ") || "nothing"}`);
	for (const { id: asset, name } of release.assets) {
		if (!(await hub.download(asset)).equals(files.get(name)!)) throw wrong(`${name} on GitHub is not what was built here`);
	}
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
	const { manifest } = verifyManifest(held.get(MANIFEST) ?? Buffer.alloc(0), held.get(SIGNATURE) ?? Buffer.alloc(0), keys);
	const right = manifest.version === version && held.size === manifest.files.length + 3 && held.get(INSTALL)?.toString() === install(manifest) && manifest.files.every(({ name, sha256: sum }) => sha256(held.get(name) ?? Buffer.alloc(0)) === sum);
	if (!right) throw new Error(`the published release is not what was signed. Delete it on GitHub, and find out who changed it: ${release.html_url}`);
	return manifest;
}

/** The newest version there is: what GitHub has published, and what this checkout knows of. */
function newest(releases: readonly GitHubRelease[], committed: string | null): string | undefined {
	const versions = releases.filter((each) => !each.draft && each.tag_name.startsWith(releaseTag(""))).map((each) => each.tag_name.slice(releaseTag("").length));
	const known = [...versions, ...(committed === null ? [] : [committed])].filter((each) => parseVersion(each) !== undefined);
	return known.sort((a, b) => compareVersions(parseVersion(a)!, parseVersion(b)!)).at(-1);
}

export async function releaseSign(version: string, { root, stateDir, dryRun, keyFile = join(stateDir, KEY_FILES.main), terminal, github: hubFor, build = buildAll, wait = (ms) => new Promise((done) => setTimeout(done, ms)) }: SignOptions): Promise<void> {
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

	// The checkout: a clean one, of a commit on main.
	if (git("status", "--porcelain", "--untracked-files=all") !== "") throw new Error("this checkout has changes: commit them, or use a clean one");
	const repo = repoOf(git("config", "remote.origin.url"));
	if (!dryRun) git("fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main");
	const commit = git("rev-parse", "HEAD").trim();
	try {
		git("merge-base", "--is-ancestor", commit, "refs/remotes/origin/main");
	} catch {
		throw new Error(`${commit} is not on origin/main${dryRun ? ", as last fetched" : ""}: merge it first`);
	}
	const accessFile = join(stateDir, "access.jsonc");
	const access = existsSync(accessFile) ? readFileSync(accessFile, "utf8") : undefined;
	const policy = policyFrom(access, accessFile, stateDir);
	if (access !== undefined && policy.summary.error !== undefined) stop(policy.summary.error);
	const open = commandWritable(policy).find((folder) => within(realpathSync(root), folder));
	if (open !== undefined) stop(`the agent may write in ${open}, and so in this checkout, which signs what every machine runs. Use a clone it has no grant for`);

	// The keys: this one must be known to the pts out there, and to the new one.
	const keys = readPublicKeys(file(PUBLIC_KEYS));
	const last = JSON.parse(file(RELEASE_JSON)) as { version: string | null; commit?: string };
	if (keys.length === 0) stop(`there are no release keys yet. Run: npm run release:keys, then commit ${PUBLIC_KEYS} and merge it`);
	else if (!existsSync(keyFile)) stop(`there is no key at ${keyFile}. Name another with --key <file>`);
	else {
		const { name, publicKey } = readKey(keyFile);
		const knows = (list: readonly { readonly key: string }[]) => list.some((each) => each.key === publicKey);
		if (!knows(keys)) stop(`${PUBLIC_KEYS} doesn't have the ${name} key of ${keyFile}`);
		if (last.commit !== undefined && !knows(readPublicKeys(git("show", `${last.commit}:${PUBLIC_KEYS}`)))) stop(`pt ${last.version} doesn't know the ${name} key, so no machine would take this release. Sign it with the spare: --key <file>`);
	}
	if (!existsSync(join(root, INSTALL_TEMPLATE))) stop(`${INSTALL_TEMPLATE} doesn't exist yet, and without it no machine could install the release`);

	const tag = releaseTag(version);
	const hub = dryRun ? undefined : hubFor(repo);
	const releases = (await hub?.releases()) ?? [];
	const named = releases.filter((each) => each.tag_name === tag);
	const published = named.find((each) => !each.draft);
	if (hub !== undefined && published !== undefined) {
		const manifest = await complete(hub, published, version, keys, (each) => stampInstall(git("show", `${each.commit}:${INSTALL_TEMPLATE}`), each, releaseUrl(repo, version)));
		say(`pt ${version} is already published: ${published.html_url}`);
		return record(root, manifest, last.version, say);
	}
	const latest = newest(releases, last.version);
	if (latest !== undefined && compareVersions(wanted, parseVersion(latest)!) <= 0) throw new Error(`${version} is not newer than ${latest}, the last release`);
	const at = await hub?.tag(tag);
	if (at !== undefined && at !== commit) throw new Error(`there is a tag ${tag} on another commit (${at}): delete it, or take another version`);
	let draft: GitHubRelease | undefined = named[0];
	if (named.length > 1 || (draft !== undefined && !draft.body?.includes(MARK))) throw new Error(`there is a draft of ${tag} that this command didn't make: delete it on GitHub. ${draft.html_url}`);

	// The build, from the commit alone.
	say(`Building pt ${version} from ${git("log", "-1", "--format=%h %s", commit).trim()}`);
	const work = workFolder(stateDir);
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
	if (hub === undefined) return say(`Dry run: GitHub was not asked, nor main fetched. The files are in ${out}`);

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
	await mustHold(hub, draft.id, files, true);

	// The signature.
	if (!saidYes(await ask(`Publish pt ${version} to every machine that updates? [y/N] `))) throw new Error("not published. The draft stays: run this again to go on");
	const signature = signed(files.get(MANIFEST)!, await unlock(keyFile, terminal));
	const { signedBy } = verifyManifest(files.get(MANIFEST)!, signature, keys);
	files.set(SIGNATURE, signature);
	await hub.upload(draft.id, SIGNATURE, signature);
	await mustHold(hub, draft.id, files, true);
	await hub.publish(draft.id);
	const { html_url: url } = await mustHold(hub, draft.id, files, false);
	say(`Published pt ${version}, signed by the ${signedBy} key: ${url}`);
	record(root, manifest, last.version, say);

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

/** Notes the newest release for the Worker, which tells machines on an older one. A pre-release is not for them. */
function record(root: string, { version, protocol, commit }: Manifest, last: string | null, say: Terminal["say"]): void {
	const mine = parseVersion(version)!;
	if (mine.pre.length > 0) return say(`A pre-release: machines are not told of it, and ${RELEASE_JSON} stays.`);
	if (last !== null && compareVersions(mine, parseVersion(last)!) <= 0) return;
	writeFileSync(join(root, RELEASE_JSON), `${JSON.stringify({ version, protocol, commit }, null, "\t")}\n`);
	say(`Now commit ${RELEASE_JSON} and merge it: from then on PiTerm tells machines of ${version}.`);
}

if (import.meta.main) {
	try {
		const { values, positionals } = parseArgs({ allowPositionals: true, options: { "dry-run": { type: "boolean", default: false }, key: { type: "string" } } });
		if (positionals.length !== 1) throw new Error("usage: npm run release:sign <version> -- [--dry-run] [--key <file>]");
		// Without the `--`, npm takes it for its own and says nothing.
		if (process.env.npm_config_dry_run !== undefined) throw new Error("put -- before the options: npm run release:sign <version> -- --dry-run");
		if (!values["dry-run"] && !(process.stdin.isTTY && process.stdout.isTTY)) throw new Error("run this at a terminal: it asks for the key's passphrase");
		await releaseSign(positionals[0], {
			root: join(import.meta.dirname, ".."),
			stateDir: stateDirOf(process.env),
			dryRun: values["dry-run"],
			keyFile: values.key,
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
