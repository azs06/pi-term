/**
 * The cloud machine's image (cloud/Dockerfile), built here and pushed to Cloudflare's registry, so that deploying needs
 * no Docker: wrangler.jsonc names the pushed image by digest. Workers Builds, which deploys on every merge to main, has
 * no Docker since 2026-10-26.
 *
 * `npm run image` builds and pushes it when its inputs (the files .dockerignore lets in, and the Dockerfile) changed,
 * then writes the new digest into wrangler.jsonc and cloud/runner-image.json; commit both. scripts/build.ts checks
 * the inputs against cloud/runner-image.json before every deploy, so a runner change can't ship without its image.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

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

async function push(force: boolean): Promise<void> {
	const inputs = await inputsHash();
	const lock = await readLock();
	if (!force && lock?.inputs === inputs && (await staleReason()) === undefined) {
		console.log(`The image is current: ${lock.image}`);
		return;
	}
	const tag = `${REPOSITORY}:${inputs.slice(0, 16)}`;
	// As wrangler builds it (its constructBuildCommand): the platform the Containers runtime runs, no attestations.
	run("docker", ["build", "--load", "--platform", "linux/amd64", "--provenance=false", "-t", tag, "-f", "cloud/Dockerfile", "."]);
	run("npx", ["wrangler", "containers", "push", tag]);
	const digests = JSON.parse(run("docker", ["image", "inspect", "--format", "{{json .RepoDigests}}", tag])) as string[];
	const image = digests.find((each) => /^registry[a-z0-9.-]*\.cloudflare\.com\//.test(each) && each.includes(`/${REPOSITORY}@sha256:`));
	if (image === undefined) throw new Error(`No registry digest for ${tag} after the push: ${digests.join(", ")}`);
	const config = await readFile(`${root}wrangler.jsonc`, "utf8");
	const fields = config.match(IMAGE_FIELD) ?? [];
	if (fields.length !== 1) throw new Error(`wrangler.jsonc should name one registry image, and names ${fields.length}`);
	await writeFile(`${root}wrangler.jsonc`, config.replace(IMAGE_FIELD, `"image": "${image}"`));
	await writeFile(`${root}${LOCK}`, `${JSON.stringify({ inputs, image } satisfies RunnerImage, null, "\t")}\n`);
	console.log(`Pushed ${image}\nwrangler.jsonc and ${LOCK} name it now: commit both.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await push(process.argv.includes("--force"));
