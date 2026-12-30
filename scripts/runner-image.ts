/**
 * The cloud machine's base image (cloud/Dockerfile, cloud/entrypoint.sh), built here and pushed to Cloudflare's
 * registry, so that deploying needs no Docker: wrangler.jsonc names the pushed image by digest. Workers Builds, which
 * deploys on every merge to main, has no Docker since 2026-10-26.
 *
 * The live runner code is built by `scripts/build.ts` into the Worker's assets and fetched by `cloud/entrypoint.sh` on
 * startup (verified by SHA-256), so runner and protocol changes need no image rebuild and do not invalidate Cloudflare
 * Container disk snapshots. The base image still bakes in a fallback copy of the runner (`stage`), used if the bundle
 * download ever fails; `inputsHash()` hashes only the base image's own files (`cloud/Dockerfile`, `cloud/entrypoint.sh`)
 * and build flags, so `npm run image` is needed only when the OS/tools or entrypoint change.
 *
 * `npm run image` builds and pushes it when its inputs changed, then writes the new digest into wrangler.jsonc and
 * cloud/runner-image.json; commit both. scripts/build.ts works the hash out again before every deploy, so a base-image
 * change can't ship without its image.
 *
 * Cloudflare's registry is private to the account, so the other sandbox providers (src/cloud/providers.ts) need a copy
 * they can pull: `npm run image -- --public ghcr.io/<owner>/pi-term-runner` pushes one there too, once `docker login`
 * has been done for that registry, checks that anyone can pull it, and records it as `public`. From then on every
 * `npm run image` pushes to both. It holds pi-term's fallback runner and the tools cloud/Dockerfile installs, and no secrets.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { PROTOCOL } from "../src/runner/protocol.ts";
import { buildBundle } from "./build-pt.ts";
import { sha256 } from "./pt-node.ts";

const root = fileURLToPath(new URL("..", import.meta.url).href);
const REPOSITORY = "pi-term-box-runner";
const LOCK = "cloud/runner-image.json";
/** What docker is given, ignored by git. */
const CONTEXT = join(root, ".pt/image");
/** As wrangler builds it (its constructBuildCommand): the platform the Containers runtime runs, no attestations. */
const BUILD = ["--platform", "linux/amd64", "--provenance=false"];
/** The one `"image": "<managed registry>/<account>/<repository>@sha256:<hex>"` in wrangler.jsonc. */
const IMAGE_FIELD = /"image": "registry[a-z0-9.-]*\.cloudflare\.com\/[^"@]+@sha256:[a-f0-9]{64}"/g;

export interface RunnerImage {
	/** inputsHash() of what is in it. */
	inputs: string;
	/** The pushed image, by digest, as wrangler.jsonc names it. */
	image: string;
	/** The copy anyone can pull, by digest, which other sandbox providers start; without one, Settings offers none. */
	public?: string;
}

/**
 * Refuses a package that isn't the one package-lock.json names, as Workers Builds, after its own `npm ci`, would make
 * another image of it; and one made for some platforms only, which has no place in an image built on a Mac for Linux.
 * `inputs`: the files esbuild read, by their path in `folder`. `lock`: tests give their own.
 */
export function checkPackages(inputs: readonly string[], folder = root, lock = join(folder, "package-lock.json")): void {
	const { packages } = JSON.parse(readFileSync(lock, "utf8")) as { packages: Record<string, { version?: string; os?: string[]; cpu?: string[]; optional?: boolean }> };
	const used = new Set(inputs.map((input) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/.exec(input)?.[0]).filter((each) => each !== undefined));
	// It writes the bundle.
	used.add("node_modules/esbuild");
	for (const each of [...used].sort()) {
		const locked = packages[each];
		const { version } = JSON.parse(readFileSync(join(folder, each, "package.json"), "utf8")) as { version: string };
		if (locked?.version !== version) throw new Error(`${each} is ${version}, and package-lock.json has ${locked?.version ?? "none"}: run npm ci`);
		if (locked.os !== undefined || locked.cpu !== undefined) throw new Error(`${each} is for some platforms only`);
	}
	// A used package's own copy of another, when missing, is no error to esbuild: it takes the one further up, of another
	// version. npm leaves out optional ones on purpose, by platform.
	for (const [each, { optional }] of Object.entries(packages)) {
		const nested = each.lastIndexOf("/node_modules/");
		if (nested !== -1 && !optional && used.has(each.slice(0, nested)) && !existsSync(join(folder, each, "package.json"))) throw new Error(`${each} is in package-lock.json, and not installed: run npm ci`);
	}
}

/**
 * Writes all that docker gets into the empty `folder`: the Dockerfile, and what it copies. The modes are set here,
 * whatever this checkout's or the umask's: the agent's user must be able to read the runner's code (it runs the file
 * helper), and only root may change it. `lock`: tests give another package-lock.json.
 */
export async function stage(folder: string, version: string, lock?: string): Promise<void> {
	const { inputs } = await buildBundle(join(folder, "pi-term"), { version, protocol: PROTOCOL, platform: "linux-x64" }, { runnerOnly: true });
	checkPackages(Object.keys(inputs), root, lock);
	for (const file of ["Dockerfile", "entrypoint.sh"]) copyFileSync(join(root, "cloud", file), join(folder, file));
	for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) chmodSync(join(entry.parentPath, entry.name), entry.isDirectory() || entry.name === "entrypoint.sh" ? 0o755 : 0o644);
}

/** One hash of how docker is run (`build`) and of every file in `folder`: its path, mode and content. */
export function hashOf(folder: string, build = BUILD): string {
	const files = readdirSync(folder, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name));
	return sha256(Buffer.from(JSON.stringify([build, ...files.map((file) => [relative(folder, file), String(statSync(file).mode & 0o777), sha256(readFileSync(file))]).sort(([a], [b]) => (a! < b! ? -1 : 1))])));
}

/** Base-image inputs that require a Docker rebuild when changed (relative to `cloud/`), with their staged modes. */
const BASE_FILES: readonly (readonly [name: string, mode: number])[] = [
	["Dockerfile", 0o644],
	["entrypoint.sh", 0o755],
];

/**
 * The hash of the base image's own inputs (`cloud/Dockerfile`, `cloud/entrypoint.sh`, and build flags). Runner code is
 * delivered at startup by the Worker, so changing `runner/` or `src/runner/protocol.ts` does not change this hash.
 * Needs neither Docker nor a network.
 */
export async function inputsHash(from = root, build = BUILD): Promise<string> {
	const entries = BASE_FILES.map(([name, mode]) => [name, String(mode), sha256(readFileSync(join(from, "cloud", name)))]).sort(([a], [b]) => (a! < b! ? -1 : 1));
	return sha256(Buffer.from(JSON.stringify([build, ...entries])));
}

/**
 * What the fallback runner baked into the base image says it is: an unreleased build, which PiTerm never compares with
 * a release, and which image. The first 16 digits of `inputs` are also the image's tag. The Worker keeps 32 characters
 * of a version.
 */
export const imageVersion = (inputs: string) => `0.0.0-dev+image.${inputs.slice(0, 16)}`;

export async function readLock(from = root): Promise<RunnerImage | undefined> {
	try {
		return JSON.parse(await readFile(join(from, LOCK), "utf8")) as RunnerImage;
	} catch {
		return undefined;
	}
}

/** Why the base image wrangler.jsonc names isn't the one this checkout makes, or nothing when it is. `from`: another folder with those two files, for tests. */
export async function staleReason(from = root): Promise<string | undefined> {
	const lock = await readLock(from);
	if (lock === undefined) return `${LOCK} is missing`;
	let inputs: string;
	try {
		inputs = await inputsHash(from === root ? root : existsSync(join(from, "cloud/Dockerfile")) ? from : root);
	} catch (error) {
		return `it can't be built from these files (${error instanceof Error ? error.message : String(error)})`;
	}
	if (lock.inputs !== inputs) return "what is in the base image changed since it was pushed (cloud/Dockerfile or cloud/entrypoint.sh)";
	const config = await readFile(join(from, "wrangler.jsonc"), "utf8");
	if (!config.includes(`"image": "${lock.image}"`)) return `wrangler.jsonc doesn't name the image in ${LOCK}`;
	return undefined;
}

function command(program: string, args: string[]): string {
	const result = spawnSync(program, args, { cwd: root, encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] });
	if (result.status !== 0) throw new Error(`${program} ${args.join(" ")} failed (${result.error?.message ?? `exit ${result.status}`})`);
	return result.stdout;
}

/** A repository to push to, as `<host>/<path>` without a tag or digest. */
const PUBLIC_REPOSITORY = /^[a-z0-9.-]+\.[a-z]{2,}(?:\/[a-z0-9._-]+)+$/;

/** Whether anyone can pull `<host>/<path>@<digest>`: its manifest answers a client that has not signed in. */
export async function pullable(reference: string, fetcher: typeof fetch = fetch): Promise<boolean> {
	const [, host, path, digest] = /^([^/]+)\/(.+)@(sha256:[a-f0-9]{64})$/.exec(reference) ?? [];
	if (host === undefined) return false;
	const url = `https://${host === "docker.io" ? "registry-1.docker.io" : host}/v2/${path}/manifests/${digest}`;
	const accept = "application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json";
	const first = await fetcher(url, { headers: { accept } });
	if (first.status !== 401) return first.ok;
	// A registry hands anyone a token for what is public (https://distribution.github.io/distribution/spec/auth/token/).
	const challenge = Object.fromEntries([...(first.headers.get("www-authenticate") ?? "").matchAll(/(\w+)="([^"]*)"/g)].map(([, name, value]) => [name, value]));
	if (!challenge.realm) return false;
	const answer = await fetcher(`${challenge.realm}?${new URLSearchParams({ service: challenge.service ?? host!, scope: `repository:${path}:pull` })}`);
	if (!answer.ok) return false;
	const { token, access_token } = (await answer.json()) as { token?: string; access_token?: string };
	return (await fetcher(url, { headers: { accept, authorization: `Bearer ${token ?? access_token}` } })).ok;
}

/** The digest `tag` has at the registry it was pushed to. */
function digestOf(run: typeof command, tag: string, of: (digest: string) => boolean): string {
	const digests = JSON.parse(run("docker", ["image", "inspect", "--format", "{{json .RepoDigests}}", tag])) as string[];
	const found = digests.find(of);
	if (found === undefined) throw new Error(`No registry digest for ${tag} after the push: ${digests.join(", ")}`);
	return found;
}

/** `run` and `from`: tests give their own, so that nothing is built or pushed, and nothing written here. */
export async function push(force: boolean, publicTo?: string, run = command, from = root): Promise<void> {
	const inputs = await inputsHash();
	const lock = await readLock(from);
	const repository = publicTo ?? lock?.public?.split("@")[0];
	if (repository !== undefined && !PUBLIC_REPOSITORY.test(repository)) throw new Error(`"${repository}" isn't a repository such as ghcr.io/<owner>/pi-term-runner`);
	const current = !force && lock?.inputs === inputs && (await staleReason(from)) === undefined;
	if (current && (repository === undefined || lock.public?.startsWith(`${repository}@`))) {
		console.log(`The image is current: ${lock.image}${lock.public === undefined ? "" : `\nand ${lock.public}`}`);
		return;
	}
	const tag = `${REPOSITORY}:${inputs.slice(0, 16)}`;
	rmSync(CONTEXT, { recursive: true, force: true });
	mkdirSync(CONTEXT, { recursive: true });
	await stage(CONTEXT, imageVersion(inputs));
	run("docker", ["build", "--load", ...BUILD, "-t", tag, "-f", join(CONTEXT, "Dockerfile"), CONTEXT]);
	let copy: string | undefined;
	if (repository !== undefined) {
		const remote = `${repository}:${inputs.slice(0, 16)}`;
		run("docker", ["tag", tag, remote]);
		run("docker", ["push", remote]);
		copy = digestOf(run, remote, (digest) => digest.startsWith(`${repository}@sha256:`));
		if (!(await pullable(copy))) throw new Error(`Pushed ${copy}, but it can't be pulled without signing in. Make the package public (on GitHub: the package's settings, Change visibility), then run this again.`);
	}
	let image = lock?.image;
	if (!current || image === undefined) {
		run("npx", ["wrangler", "containers", "push", tag]);
		image = digestOf(run, tag, (each) => /^registry[a-z0-9.-]*\.cloudflare\.com\//.test(each) && each.includes(`/${REPOSITORY}@sha256:`));
		const config = await readFile(join(from, "wrangler.jsonc"), "utf8");
		const fields = config.match(IMAGE_FIELD) ?? [];
		if (fields.length !== 1) throw new Error(`wrangler.jsonc should name one registry image, and names ${fields.length}`);
		await writeFile(join(from, "wrangler.jsonc"), config.replace(IMAGE_FIELD, `"image": "${image}"`));
	}
	await writeFile(join(from, LOCK), `${JSON.stringify({ inputs, image, ...(copy !== undefined && { public: copy }) } satisfies RunnerImage, null, "\t")}\n`);
	console.log(`Pushed ${[...(current ? [] : [image]), ...(copy === undefined ? [] : [copy])].join("\nand ")}\nwrangler.jsonc and ${LOCK} name what is current: commit both.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { values } = parseArgs({ options: { force: { type: "boolean", default: false }, public: { type: "string" } } });
	await push(values.force, values.public);
}
