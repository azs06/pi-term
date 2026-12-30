/**
 * Builds the cloud machine's runner bundle as a deterministic `.tgz` in `dist/_internal/`, deployed with the Worker's
 * static assets. On start, `cloud/entrypoint.sh` fetches and verifies it against the SHA-256 the Worker passes in env,
 * so runner and protocol releases roll out without rebuilding the container base image or invalidating disk snapshots.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { PROTOCOL } from "../src/runner/protocol.ts";
import { buildBundle, tar } from "./build-pt.ts";
import { sha256 } from "./pt-node.ts";
import { checkPackages } from "./runner-image.ts";

/** Internal asset paths inside `dist/`; direct browser requests to `/_internal/*` are refused by `src/index.ts`. */
export const CLOUD_RUNNER_ARCHIVE = "_internal/cloud-runner.tgz";
export const CLOUD_RUNNER_META = "_internal/cloud-runner.json";

export interface CloudRunnerMeta {
	readonly version: string;
	readonly protocol: number;
	readonly sha256: string;
	readonly bytes: number;
}

/** Runner version baked into the bundle; <= 32 chars so `sanitizeHello` keeps it whole. */
export const bundleVersion = (inputsHash: string) => `0.0.0-dev+bundle.${inputsHash.slice(0, 14)}`;

/**
 * Pack a flat runner bundle folder into a deterministic `.tar.gz`: sorted paths, root-owned, fixed mtime (2000-01-01),
 * fixed mode 0644 (dirs 0755), and zeroed gzip header mtime/OS bytes so identical inputs produce identical bytes across
 * macOS and Linux.
 */
export function packRunner(folder: string): Buffer {
	const files = new Map<string, { data: Uint8Array; executable: boolean }>();
	for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const path = join(entry.parentPath, entry.name);
		const within = relative(folder, path).split("\\").join("/");
		files.set(within, { data: readFileSync(path), executable: false });
	}
	const packed = gzipSync(tar(files), { level: 9 });
	// Deterministic gzip header: zero MTIME (bytes 4..7) and set OS byte (9) to 0xff (unknown).
	packed[4] = 0;
	packed[5] = 0;
	packed[6] = 0;
	packed[7] = 0;
	packed[9] = 0xff;
	return packed;
}

/**
 * Build the runner bundle for Linux x64 and write `CLOUD_RUNNER_ARCHIVE` and `CLOUD_RUNNER_META` into `outdir`.
 * Two-pass version derivation ensures the embedded version hash depends solely on the runner's inputs, never on time
 * or git commit.
 */
export async function buildCloudRunner(outdir: string, options: { readonly lock?: string } = {}): Promise<CloudRunnerMeta> {
	const work = mkdtempSync(join(tmpdir(), "pi-term-cloud-runner-"));
	try {
		const pass1 = join(work, "pass1");
		const metafile = await buildBundle(pass1, { version: bundleVersion("0".repeat(64)), protocol: PROTOCOL, platform: "linux-x64" }, { runnerOnly: true });
		checkPackages(Object.keys(metafile.inputs), undefined, options.lock);
		const contentHash = sha256(packRunner(pass1));
		const version = bundleVersion(contentHash);
		const pass2 = join(work, "pass2");
		await buildBundle(pass2, { version, protocol: PROTOCOL, platform: "linux-x64" }, { runnerOnly: true });
		const archive = packRunner(pass2);
		const digest = sha256(archive);
		const meta: CloudRunnerMeta = { version, protocol: PROTOCOL, sha256: digest, bytes: archive.byteLength };
		mkdirSync(join(outdir, "_internal"), { recursive: true });
		writeFileSync(join(outdir, CLOUD_RUNNER_ARCHIVE), archive);
		writeFileSync(join(outdir, CLOUD_RUNNER_META), `${JSON.stringify(meta, null, "\t")}\n`);
		return meta;
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}
