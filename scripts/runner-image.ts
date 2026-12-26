/**
 * The cloud machine's image (cloud/Dockerfile), built here and pushed to Cloudflare's registry, so that deploying needs
 * no Docker: wrangler.jsonc names the pushed image by digest. Workers Builds, which deploys on every merge to main, has
 * no Docker since 2026-10-26.
 *
 * `npm run image` builds and pushes it when its inputs (the files .dockerignore lets in, and the Dockerfile) changed,
 * then writes the new digest into wrangler.jsonc and cloud/runner-image.json; commit both. scripts/build.ts checks
 * the inputs against cloud/runner-image.json before every deploy, so a runner change can't ship without its image.
 *
 * Cloudflare's registry is private to the account, so the other sandbox providers (src/cloud/providers.ts) need a copy
 * they can pull: `npm run image -- --public ghcr.io/<owner>/pi-term-runner` pushes one there too, once `docker login`
 * has been done for that registry, checks that anyone can pull it, and records it as `public`. From then on every
 * `npm run image` pushes to both. It holds pi-term's runner and the tools cloud/Dockerfile installs, and no secrets.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url).href);
const REPOSITORY = "pi-term-box-runner";
const LOCK = "cloud/runner-image.json";
/** The one `"image": "<managed registry>/<account>/<repository>@sha256:<hex>"` in wrangler.jsonc. */
const IMAGE_FIELD = /"image": "registry[a-z0-9.-]*\.cloudflare\.com\/[^"@]+@sha256:[a-f0-9]{64}"/g;

export interface RunnerImage {
	/** inputsHash() when the image was pushed. */
	inputs: string;
	/** The pushed image, by digest, as wrangler.jsonc names it. */
	image: string;
	/** The copy anyone can pull, by digest, which other sandbox providers start; without one, Settings offers none. */
	public?: string;
}

/** What goes into the image, as .dockerignore lets it in: keep the two in step. */
async function inputs(): Promise<string[]> {
	const runner = (await readdir(`${root}runner`)).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts")).map((file) => `runner/${file}`);
	return [".dockerignore", "cloud/Dockerfile", "cloud/entrypoint.sh", "package.json", "package-lock.json", "runner/sandbox-tools.json", "src/runner/protocol.ts", ...runner].sort();
}

/** One hash of every input's path and content. */
export async function inputsHash(): Promise<string> {
	const hash = createHash("sha256");
	for (const file of await inputs()) hash.update(`${file}\0`).update(await readFile(`${root}${file}`)).update("\0");
	return hash.digest("hex");
}

export async function readLock(): Promise<RunnerImage | undefined> {
	try {
		return JSON.parse(await readFile(`${root}${LOCK}`, "utf8")) as RunnerImage;
	} catch {
		return undefined;
	}
}

/** Why the image wrangler.jsonc names isn't the one the inputs make, or nothing when it is. */
export async function staleReason(): Promise<string | undefined> {
	const lock = await readLock();
	if (lock === undefined) return `${LOCK} is missing`;
	if (lock.inputs !== (await inputsHash())) return "a file it is built from changed since it was pushed (cloud/Dockerfile, cloud/entrypoint.sh, runner/, src/runner/protocol.ts or the npm packages)";
	const config = await readFile(`${root}wrangler.jsonc`, "utf8");
	if (!config.includes(`"image": "${lock.image}"`)) return `wrangler.jsonc doesn't name the image in ${LOCK}`;
	return undefined;
}

function run(command: string, args: string[], input?: string): string {
	const result = spawnSync(command, args, { cwd: root, input, encoding: "utf8", stdio: [input === undefined ? "inherit" : "pipe", "pipe", "inherit"] });
	if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.error?.message ?? `exit ${result.status}`})`);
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
function digestOf(tag: string, of: (digest: string) => boolean): string {
	const digests = JSON.parse(run("docker", ["image", "inspect", "--format", "{{json .RepoDigests}}", tag])) as string[];
	const found = digests.find(of);
	if (found === undefined) throw new Error(`No registry digest for ${tag} after the push: ${digests.join(", ")}`);
	return found;
}

async function push(force: boolean, publicTo: string | undefined): Promise<void> {
	const inputs = await inputsHash();
	const lock = await readLock();
	const repository = publicTo ?? lock?.public?.split("@")[0];
	if (repository !== undefined && !PUBLIC_REPOSITORY.test(repository)) throw new Error(`"${repository}" isn't a repository such as ghcr.io/<owner>/pi-term-runner`);
	const current = !force && lock?.inputs === inputs && (await staleReason()) === undefined;
	if (current && (repository === undefined || lock.public?.startsWith(`${repository}@`))) {
		console.log(`The image is current: ${lock.image}${lock.public === undefined ? "" : `\nand ${lock.public}`}`);
		return;
	}
	const tag = `${REPOSITORY}:${inputs.slice(0, 16)}`;
	// As wrangler builds it (its constructBuildCommand): the platform the Containers runtime runs, no attestations.
	run("docker", ["build", "--load", "--platform", "linux/amd64", "--provenance=false", "-t", tag, "-f", "cloud/Dockerfile", "."]);
	let copy: string | undefined;
	if (repository !== undefined) {
		const remote = `${repository}:${inputs.slice(0, 16)}`;
		run("docker", ["tag", tag, remote]);
		run("docker", ["push", remote]);
		copy = digestOf(remote, (digest) => digest.startsWith(`${repository}@sha256:`));
		if (!(await pullable(copy))) throw new Error(`Pushed ${copy}, but it can't be pulled without signing in. Make the package public (on GitHub: the package's settings, Change visibility), then run this again.`);
	}
	let image = lock?.image;
	if (!current || image === undefined) {
		run("npx", ["wrangler", "containers", "push", tag]);
		image = digestOf(tag, (each) => /^registry[a-z0-9.-]*\.cloudflare\.com\//.test(each) && each.includes(`/${REPOSITORY}@sha256:`));
		const config = await readFile(`${root}wrangler.jsonc`, "utf8");
		const fields = config.match(IMAGE_FIELD) ?? [];
		if (fields.length !== 1) throw new Error(`wrangler.jsonc should name one registry image, and names ${fields.length}`);
		await writeFile(`${root}wrangler.jsonc`, config.replace(IMAGE_FIELD, `"image": "${image}"`));
	}
	await writeFile(`${root}${LOCK}`, `${JSON.stringify({ inputs, image, ...(copy !== undefined && { public: copy }) } satisfies RunnerImage, null, "\t")}\n`);
	console.log(`Pushed ${[...(current ? [] : [image]), ...(copy === undefined ? [] : [copy])].join("\nand ")}\nwrangler.jsonc and ${LOCK} name what is current: commit both.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { values } = parseArgs({ options: { force: { type: "boolean", default: false }, public: { type: "string" } } });
	await push(values.force, values.public);
}
