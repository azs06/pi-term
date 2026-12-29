/**
 * Builds pt's release: `pt` and the runner in one folder with its own Node, which runs without this repo, npm or a
 * Node on the machine (docs/pt-cli/phase-1.md). It only builds; nothing is uploaded or installed.
 *
 *   npm run build:pt                                 for this machine
 *   npm run build:pt -- --platform linux-x64         for another, or `all`
 *   npm run build:pt -- --version 0.2.0              the release's version (else 0.0.0-dev+<commit>)
 *
 * Each platform gets `.pt/release/pt-<version>-<platform>/` and the same as a .tar.gz. The JavaScript is the same on
 * every platform; only Node differs, so any machine can build for all of them. scripts/smoke-pt.ts tries a result out.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { build, formatMessages, type BuildOptions, type Metafile, type Plugin } from "esbuild";
import { parseVersion } from "../cli/semver.ts";
import { PROTOCOL } from "../src/runner/protocol.ts";
import { licences, section } from "./licences.ts";
import { NODE, nodeArchive, nodeName, type Platform, PLATFORMS, sha256 } from "./pt-node.ts";

const ROOT = join(import.meta.dirname, "..");
/** Ignored by git: releases, and the Node archives they are made with. */
const OUT = join(ROOT, ".pt");
/** The licences of all that is in a release. */
const LICENSES = "LICENSES.txt";

/** What release.json says. The cloud machine's image names no commit: each would make it another image. */
export type Release = { readonly version: string; readonly commit?: string; readonly protocol: number; readonly platform: string };

/**
 * Packages others try and do without: `ws`'s native speed-ups, Kerberos sign-in to a proxy, and jiti, which loads pi's
 * extensions: the runner has none, and jiti holds a copy of Babel, without its licence. In a release they are always
 * missing. Left as imports, Node would look for them in every folder above the release, where a command may be
 * allowed to write, and the runner would run what it found outside the sandbox.
 */
const missing: Plugin = {
	name: "missing",
	setup(plugin) {
		plugin.onResolve({ filter: /^(bufferutil|utf-8-validate|kerberos|jiti|jiti\/static)$/ }, ({ path }) => ({ path, namespace: "missing" }));
		plugin.onLoad({ filter: /.*/, namespace: "missing" }, ({ path }) => ({ contents: `throw new Error(${JSON.stringify(`${path} is not part of pt`)});` }));
	},
};

/**
 * Files whose computed import() esbuild cannot follow, and why a release does without what they would load. Any other
 * fails the build: it would first be missed on a user's machine.
 */
const COMPUTED_IMPORTS = [
	// Only node's own modules.
	"@earendil-works/pi-ai/dist/auth/context.js",
	"@earendil-works/pi-ai/dist/env-api-keys.js",
	// Given loaders esbuild can follow (runner/server.ts modelRuntime).
	"@earendil-works/pi-ai/dist/auth/oauth/load.js",
	"@earendil-works/pi-ai/dist/api/bedrock-converse-stream.lazy.js",
].map((file) => `node_modules/${file}`);

const ENTRY = `#!/bin/sh
# Runs this release's pt on its own Node. The folder's real path, so a running pt stays with its version when "current" moves on.
here=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd -P) || exit 1
# Meant for the machine's own Node or pi: they can stop this one or its file helper, or have it read another's files.
unset NODE_OPTIONS NODE_PATH NODE_V8_COVERAGE PI_PACKAGE_DIR
exec "$here/node/bin/node" "$here/pt.js" "$@"
`;

/**
 * Everything in a release but Node, written into `folder`. `runnerOnly` leaves pt itself out, for the cloud machine's
 * image (scripts/runner-image.ts). The rest of `extra` is for tests: another entry, sharing the chunks
 * (runner/bundle.test.ts). Returns what esbuild says each file holds and imports.
 */
export async function buildBundle(folder: string, release: Release, extra: { readonly runnerOnly?: boolean; readonly entryPoints?: Record<string, string>; readonly plugins?: BuildOptions["plugins"] } = {}): Promise<Metafile> {
	mkdirSync(folder, { recursive: true });
	const { metafile, warnings } = await build({
		absWorkingDir: ROOT,
		entryPoints: { ...(!extra.runnerOnly && { pt: "cli/pt.ts" }), runtime: "runner/main.ts", "file-helper": "runner/file-helper.ts", ...extra.entryPoints },
		plugins: [missing, ...(extra.plugins ?? [])],
		outdir: folder,
		bundle: true,
		// `pt` loads the runner's part only for `pt runtime run`.
		splitting: true,
		// One flat folder: runner/root.ts finds the code beside whichever file holds it.
		entryNames: "[name]",
		chunkNames: "[name]-[hash]",
		platform: "node",
		format: "esm",
		target: "node24",
		define: { PI_TERM_VERSION: JSON.stringify(release.version) },
		// CommonJS packages in the bundle call require() for node's own modules.
		banner: { js: 'import { createRequire as bundledRequire } from "node:module"; const require = bundledRequire(import.meta.url);' },
		metafile: true,
		// Warnings are checked below. esbuild keeps these two to itself unless asked.
		logLevel: "error",
		logOverride: { "unsupported-dynamic-import": "warning", "unsupported-require-call": "warning" },
	});
	const unknown = warnings.filter((each) => !(each.id === "unsupported-dynamic-import" && COMPUTED_IMPORTS.includes(each.location?.file ?? "")));
	if (unknown.length > 0) throw new Error((await formatMessages(unknown, { kind: "warning" })).join("\n"));
	// A release has no node_modules: what esbuild left outside must be node's own. (A .node file has no loader and
	// already failed the build.)
	const outside = Object.values(metafile.outputs)
		.flatMap((output) => output.imports)
		.filter((each) => each.external && !isBuiltin(each.path));
	if (outside.length > 0) throw new Error(`not in the bundle: ${[...new Set(outside.map((each) => each.path))].join(", ")}`);
	// Node looks for a package in every folder above too: one that isn't installed here must not come from there.
	const strays = Object.keys(metafile.inputs).filter((each) => each.startsWith("../"));
	if (strays.length > 0) throw new Error(`from outside this checkout: ${strays.join(", ")}`);
	const pi = JSON.parse(readFileSync(join(ROOT, "node_modules/@earendil-works/pi-coding-agent/package.json"), "utf8")) as { name: string; version: string };
	// Node reads the nearest package.json for the module type, and pi for its own version, which decides the model
	// catalog it is given. Without this one, both would take whatever stands in a folder above, such as the home folder.
	writeFileSync(join(folder, "package.json"), `${JSON.stringify({ name: pi.name, version: pi.version, type: "module" }, null, "\t")}\n`);
	copyFileSync(join(ROOT, "runner/sandbox-tools.json"), join(folder, "sandbox-tools.json"));
	writeFileSync(join(folder, "release.json"), `${JSON.stringify(release, null, "\t")}\n`);
	writeFileSync(join(folder, LICENSES), section(`pi-term\n\n${readFileSync(join(ROOT, "LICENSE"), "utf8")}`) + licences(metafile, ROOT));
	if (!extra.runnerOnly) {
		writeFileSync(join(folder, "pt"), ENTRY);
		chmodSync(join(folder, "pt"), 0o755);
	}
	return metafile;
}

/** Node's program into `<folder>/node`, and its licence after the packages'. */
async function addNode(folder: string, platform: Platform): Promise<void> {
	const name = nodeName(platform);
	const archive = await nodeArchive(join(OUT, "node"), platform);
	const unpacked = mkdtempSync(join(OUT, "node", "unpack-"));
	try {
		execFileSync("tar", ["-xzf", archive, "-C", unpacked, `${name}/bin/node`, `${name}/LICENSE`]);
		mkdirSync(join(folder, "node/bin"), { recursive: true });
		copyFileSync(join(unpacked, name, "bin/node"), join(folder, "node/bin/node"));
		chmodSync(join(folder, "node/bin/node"), 0o755);
		appendFileSync(join(folder, LICENSES), section(`Node.js ${NODE.version}\n\n${readFileSync(join(unpacked, name, "LICENSE"), "utf8")}`));
	} finally {
		rmSync(unpacked, { recursive: true, force: true });
	}
}

/** 2000-01-01, for every file: the archive depends on what is in it, not on when it was built. */
const MTIME = 946_684_800;

/**
 * `files` (by path in the archive) and their folders as a ustar archive in name order, all owned by root. Folders are
 * named so that they unpack as 0755 whatever the umask. Written here because the options for this differ between GNU's
 * tar and macOS's.
 */
export function tar(files: ReadonlyMap<string, { readonly data: Uint8Array; readonly executable: boolean }>): Buffer {
	const parts: Uint8Array[] = [];
	const entries = new Map(files);
	for (const name of files.keys()) {
		for (let at = name.indexOf("/"); at !== -1; at = name.indexOf("/", at + 1)) entries.set(name.slice(0, at + 1), { data: Buffer.alloc(0), executable: true });
	}
	for (const [name, { data, executable }] of [...entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
		if (Buffer.byteLength(name) > 100) throw new Error(`too long a path for the archive: ${name}`);
		const header = Buffer.alloc(512);
		const octal = (value: number, at: number, length: number) => header.write(`${value.toString(8).padStart(length - 1, "0")}\0`, at);
		header.write(name, 0);
		octal(executable ? 0o755 : 0o644, 100, 8);
		octal(0, 108, 8); // uid
		octal(0, 116, 8); // gid
		octal(data.length, 124, 12);
		octal(MTIME, 136, 12);
		header.write("        ", 148); // the checksum counts its own field as spaces
		header.write(name.endsWith("/") ? "5" : "0", 156); // a folder, or a regular file
		header.write("ustar\x0000", 257);
		octal(header.reduce((sum: number, byte: number) => sum + byte, 0), 148, 7);
		parts.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
	}
	return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

/**
 * The folder as a .tar.gz, holding it as `pt/`. The same files give the same bytes; only another version of Node may
 * compress them to others.
 */
export function pack(folder: string): Buffer {
	const files = new Map<string, { data: Uint8Array; executable: boolean }>();
	for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const path = join(entry.parentPath, entry.name);
		const within = relative(folder, path);
		files.set(`pt/${within}`, { data: readFileSync(path), executable: within === "pt" || within === "node/bin/node" });
	}
	const packed = gzipSync(tar(files), { level: 9 });
	packed[9] = 0xff; // the header's "made on this OS" byte
	return packed;
}

if (import.meta.main) {
	const here = `${process.platform}-${process.arch}`;
	const { values } = parseArgs({ options: { platform: { type: "string", default: here }, version: { type: "string" } } });
	const platforms = values.platform === "all" ? PLATFORMS : PLATFORMS.filter((each) => each === values.platform);
	if (platforms.length === 0) throw new Error(`no release for ${values.platform} (${PLATFORMS.join(", ")}, all)`);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
	const commit = git("rev-parse", "HEAD");
	const version = values.version ?? `0.0.0-dev+${commit.slice(0, 12)}${git("status", "--porcelain") === "" ? "" : ".dirty"}`;
	if (parseVersion(version) === undefined) throw new Error(`not a version such as 0.2.0: ${version}`);
	const out = join(OUT, "release");
	rmSync(out, { recursive: true, force: true });
	for (const platform of platforms) {
		const folder = join(out, `pt-${version}-${platform}`);
		await buildBundle(folder, { version, commit, protocol: PROTOCOL, platform });
		await addNode(folder, platform);
		const archive = pack(folder);
		writeFileSync(`${folder}.tar.gz`, archive);
		console.log(`${folder}.tar.gz  ${(archive.length / 1e6).toFixed(1)} MB  sha256 ${sha256(archive)}`);
	}
}
