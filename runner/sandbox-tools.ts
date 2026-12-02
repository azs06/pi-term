import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * pi-term's own static bwrap and pasta for Linux and WSL machines that have neither, or whose copies cannot make a
 * sandbox. runner/sandbox-tools.json pins them: the upstream versions, their source tarballs by sha256, and each
 * binary's sha256 and download URL (a GitHub release of this repo, built by scripts/build-sandbox-tools.sh).
 * runner/install.sh downloads them into `SANDBOX_TOOLS_DIR/<version>`, inside the runner's own data folder, which no
 * command or file method may write (access.ts `readOnly`). The runner uses one only after `trustBundled` passes.
 */

export type ToolName = "bwrap" | "pasta";
export type ToolArch = "x86_64" | "aarch64";

export type SandboxToolsManifest = {
	/** pi-term's version of the set: the folder they go in, and the release tag's suffix. */
	version: string;
	/** The release tag (`sandbox-tools-<version>`). */
	release: string;
	build: { image: string; packages: string[]; sourceDateEpoch: number };
	tools: Record<ToolName, { upstream: string; source: { url: string; sha256: string }; binaries: Record<ToolArch, { sha256: string; url: string }> }>;
	deb: { package: string; version: string; image: string; file: string; sha256: string; url: string };
};

/** Where install.sh puts them, under the home folder: beside the screenshot browser, in the runner's data folder. */
export const SANDBOX_TOOLS_DIR = ".local/share/pi-term/sandbox-tools";

const TOOLS: readonly ToolName[] = ["bwrap", "pasta"];
const ARCHES: readonly ToolArch[] = ["x86_64", "aarch64"];
const SHA256 = /^[0-9a-f]{64}$/;

/** The release asset a binary is published as. */
export const assetName = (tool: string, arch: string) => `${tool}-${arch}`;

/** The manifest from its text, checked: anything missing or malformed throws, with what. */
export function readManifest(text: string): SandboxToolsManifest {
	const manifest = JSON.parse(text) as SandboxToolsManifest;
	const fail = (what: string) => {
		throw new Error(`runner/sandbox-tools.json: ${what}`);
	};
	if (typeof manifest?.version !== "string" || !/^[0-9A-Za-z.+~-]+$/.test(manifest.version)) fail(`"version" must be a plain version string`);
	if (manifest.release !== `sandbox-tools-${manifest.version}`) fail(`"release" must be sandbox-tools-${manifest.version}`);
	if (!/@sha256:[0-9a-f]{64}$/.test(manifest.build?.image ?? "")) fail(`"build.image" must be pinned by digest`);
	if (!Array.isArray(manifest.build.packages) || manifest.build.packages.some((pkg) => !/^[a-z0-9.+_-]+=[^\s=]+$/.test(pkg))) fail(`"build.packages" must be name=version pins`);
	if (!Number.isInteger(manifest.build.sourceDateEpoch)) fail(`"build.sourceDateEpoch" must be a number`);
	const base = `https://github.com/azs06/pi-term/releases/download/${manifest.release}/`;
	for (const tool of TOOLS) {
		const entry = manifest.tools?.[tool];
		if (typeof entry?.upstream !== "string" || !entry.upstream) fail(`"tools.${tool}.upstream" is missing`);
		if (!entry.source?.url?.startsWith("https://") || !SHA256.test(entry.source.sha256 ?? "")) fail(`"tools.${tool}.source" needs an https url and a sha256`);
		for (const arch of ARCHES) {
			const binary = entry.binaries?.[arch];
			if (binary?.url !== `${base}${assetName(tool, arch)}`) fail(`"tools.${tool}.binaries.${arch}.url" must be ${base}${assetName(tool, arch)}`);
			if (typeof binary.sha256 !== "string" || (binary.sha256 !== "" && !SHA256.test(binary.sha256))) fail(`"tools.${tool}.binaries.${arch}.sha256" must be a sha256`);
		}
	}
	const deb = manifest.deb;
	if (deb?.package !== "pi-term-sandbox" || deb.file !== `${deb.package}_${deb.version}_all.deb`) fail(`"deb.file" must be pi-term-sandbox_<version>_all.deb`);
	if (deb.url !== `${base}${deb.file}`) fail(`"deb.url" must be ${base}${deb.file}`);
	if (!/@sha256:[0-9a-f]{64}$/.test(deb.image ?? "")) fail(`"deb.image" must be pinned by digest`);
	if (typeof deb.sha256 !== "string" || (deb.sha256 !== "" && !SHA256.test(deb.sha256))) fail(`"deb.sha256" must be a sha256`);
	return manifest;
}

let loaded: SandboxToolsManifest | undefined;

/** runner/sandbox-tools.json, read once. */
export function sandboxToolsManifest(): SandboxToolsManifest {
	loaded ??= readManifest(readFileSync(join(import.meta.dirname, "sandbox-tools.json"), "utf8"));
	return loaded;
}

/** The manifest's name for this machine's architecture, or nothing where there are no bundled tools. */
export function toolArch(arch: string = process.arch): ToolArch | undefined {
	if (arch === "x64" || arch === "x86_64") return "x86_64";
	if (arch === "arm64" || arch === "aarch64") return "aarch64";
	return undefined;
}

/**
 * Which copies the runner may use, as install.sh's `--sandbox-tools` left it in the runner's state folder (which
 * commands cannot read or write): `system` only the machine's own, `bundled` pi-term's first, `auto` (no answer kept)
 * the machine's first.
 */
export type ToolsChoice = "system" | "bundled" | "auto";

export function toolsChoice(stateDir: string): ToolsChoice {
	try {
		const kept = readFileSync(join(stateDir, "sandbox-tools"), "utf8").trim();
		return kept === "system" || kept === "bundled" ? kept : "auto";
	} catch {
		return "auto";
	}
}

/** The copy to run, or why there is none: `missing` when it is just not there (not downloaded, or none for this machine). */
export type BundledTool = { readonly path: string } | { readonly reason: string; readonly missing?: true };

export type TrustOptions = {
	readonly home?: string;
	readonly uid?: number;
	readonly arch?: string;
	readonly manifest?: SandboxToolsManifest;
};

/**
 * pi-term's copy of `tool` for this machine, if the runner may run it, else why not. The runner runs it outside every
 * sandbox (the probe, then as the sandbox's launcher), so only a copy that is exactly the pinned one, where nothing but
 * this user could have put it: at `<home>/SANDBOX_TOOLS_DIR/<version>/<tool>` with no symlink anywhere on the way (from
 * the home folder's real path), a regular file owned by this user and writable by no one else, in folders (sandbox-tools
 * and the version's) that are this user's and writable by no one else, whose sha256 is the manifest's. pasta on x86_64 runs `<itself>.avx2` when there is
 * one, so a copy with a file of that name beside it is refused too.
 */
export function bundledTool(tool: ToolName, options: TrustOptions = {}): BundledTool {
	const manifest = options.manifest ?? sandboxToolsManifest();
	const arch = toolArch(options.arch);
	if (arch === undefined) return { reason: `none for this architecture (${options.arch ?? process.arch})`, missing: true };
	const expected = manifest.tools[tool].binaries[arch].sha256;
	if (!expected) return { reason: `none pinned for ${arch} yet`, missing: true };
	const uid = options.uid ?? process.getuid?.();
	let home: string;
	try {
		home = realpathSync.native(options.home ?? homedir());
	} catch (error) {
		return { reason: `the home folder cannot be read: ${error instanceof Error ? error.message : error}` };
	}
	const parts = [...SANDBOX_TOOLS_DIR.split("/"), manifest.version, tool];
	const path = join(home, ...parts);
	let dir = home;
	for (const [i, part] of parts.entries()) {
		dir = join(dir, part);
		const stat = lstatSync(dir, { throwIfNoEntry: false });
		if (stat === undefined) return { reason: `not downloaded (runner/install.sh downloads it to ${path})`, missing: true };
		if (stat.isSymbolicLink()) return { reason: `${dir} is a symlink` };
		const last = i === parts.length - 1;
		if (last ? !stat.isFile() : !stat.isDirectory()) return { reason: `${dir} is not a ${last ? "regular file" : "folder"}` };
		// From sandbox-tools down, which install.sh makes (mode 755 whatever the umask): another user who swapped one in
		// from a folder above would own it. The folders above are the user's to arrange.
		if (i >= 3) {
			if (stat.uid !== uid) return { reason: `${dir} is not owned by this user` };
			if ((stat.mode & 0o022) !== 0) return { reason: `${dir} is writable by other users` };
		}
	}
	if (tool === "pasta" && lstatSync(`${path}.avx2`, { throwIfNoEntry: false }) !== undefined) return { reason: `${path}.avx2 is there, which pasta would run instead` };
	const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
	if (actual !== expected) return { reason: `${path} is not the pinned build (sha256 ${actual}, expected ${expected})` };
	return { path };
}
