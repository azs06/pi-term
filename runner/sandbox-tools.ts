import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * pi-term's own static bwrap and pasta for Linux and WSL machines that have neither, or whose copies cannot make a
 * sandbox. runner/sandbox-tools.json pins them: the upstream versions, their source tarballs by sha256, and each
 * binary's sha256 and download URL (a GitHub release of this repo, built by scripts/build-sandbox-tools.sh).
 * runner/install.sh downloads them into `SANDBOX_TOOLS_DIR/<version>`, inside the runner's own data folder, which no
 * command or file method may write (access.ts `readOnly`). The runner uses one only after `bundledTool` passes, and
 * runs the bytes it checked from its own state folder.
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
	/** The user's primary group: a folder above the runner's data may be writable by it (umask 002 makes that common). */
	readonly gid?: number;
	readonly arch?: string;
	readonly manifest?: SandboxToolsManifest;
};

const message = (error: unknown) => ((error as NodeJS.ErrnoException)?.code ?? (error instanceof Error ? error.message : String(error)));

/**
 * pi-term's copy of `tool` for this machine, if the runner may run it, else why not. The runner runs it outside every
 * sandbox (the probe, then as the sandbox's launcher), so only a copy that is exactly the pinned one, and only from a
 * place nothing but this user can change.
 *
 * The downloaded copy, at `<home>/SANDBOX_TOOLS_DIR/<version>/<tool>`, must be reached with no symlink anywhere on the
 * way (from the home folder's real path). The home folder and the folders above the runner's data folder must be this
 * user's (or root's) and writable by no one else: not by others unless sticky, and by the group only when it is the
 * user's own. From the data folder down, which install.sh makes, everything must be this user's and writable by no one
 * else, and the copy a regular file. Then it is read once, through a descriptor opened without following a link, and its
 * sha256 must be the manifest's.
 *
 * The bytes that passed are what runs: they are written to `runFrom`, a folder in the runner's state folder (mode 700,
 * which commands can neither read nor write), and that copy's path is returned. So a swap of the downloaded copy after
 * this check (by another user who can write a folder above it, say) changes nothing the runner runs. pasta on x86_64
 * runs `<itself>.avx2` when there is one, so none is left beside that copy.
 *
 * Never throws: anything it cannot read or write makes the copy unusable, with the reason.
 */
export function bundledTool(tool: ToolName, runFrom: string, options: TrustOptions = {}): BundledTool {
	const manifest = options.manifest ?? sandboxToolsManifest();
	const arch = toolArch(options.arch);
	if (arch === undefined) return { reason: `none for this architecture (${options.arch ?? process.arch})`, missing: true };
	const expected = manifest.tools[tool].binaries[arch].sha256;
	if (!expected) return { reason: `none pinned for ${arch} yet`, missing: true };
	const uid = options.uid ?? process.getuid?.();
	const gid = options.gid ?? process.getgid?.();
	let home: string;
	try {
		home = realpathSync.native(options.home ?? homedir());
	} catch (error) {
		return { reason: `the home folder cannot be read: ${error instanceof Error ? error.message : error}` };
	}
	const parts = [...SANDBOX_TOOLS_DIR.split("/"), manifest.version, tool];
	const path = join(home, ...parts);
	// The home folder, .local and .local/share: the user's to arrange, but no one else's to change.
	const above = 2;
	let data: Buffer;
	try {
		let dir = home;
		for (let i = -1; i < parts.length; i++) {
			if (i >= 0) dir = join(dir, parts[i]);
			const stat = lstatSync(dir, { throwIfNoEntry: false });
			if (stat === undefined) return { reason: `not downloaded (runner/install.sh downloads it to ${path})`, missing: true };
			if (stat.isSymbolicLink()) return { reason: `${dir} is a symlink` };
			const last = i === parts.length - 1;
			if (last ? !stat.isFile() : !stat.isDirectory()) return { reason: `${dir} is not a ${last ? "regular file" : "folder"}` };
			if (i < above) {
				const sticky = (stat.mode & 0o1000) !== 0;
				if (stat.uid !== uid && stat.uid !== 0) return { reason: `${dir} is not owned by this user or root` };
				if ((stat.mode & 0o002) !== 0 && !sticky) return { reason: `${dir} is writable by other users` };
				if ((stat.mode & 0o020) !== 0 && !sticky && stat.gid !== gid) return { reason: `${dir} is writable by a group that is not this user's` };
			} else {
				if (stat.uid !== uid) return { reason: `${dir} is not owned by this user` };
				if ((stat.mode & 0o022) !== 0) return { reason: `${dir} is writable by other users` };
			}
		}
		// The walk above checked the path; this checks the file it opens is the one it checked.
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o022) !== 0) return { reason: `${path} changed while it was checked` };
			data = readFileSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		return { reason: `${path} cannot be read (${message(error)})` };
	}
	const actual = createHash("sha256").update(data).digest("hex");
	if (actual !== expected) return { reason: `${path} is not the pinned build (sha256 ${actual}, expected ${expected})` };
	try {
		return { path: stage(tool, data, runFrom, uid) };
	} catch (error) {
		return { reason: `the checked copy cannot be put in ${runFrom} to run (${message(error)})` };
	}
}

/**
 * Writes `data` to `<dir>/<tool>`, executable, through a new file renamed into place: a process running the old copy
 * keeps it, and nothing ever sees half a file. `dir` is made 700 and must be a real folder of this user's.
 */
function stage(tool: ToolName, data: Buffer, dir: string, uid: number | undefined): string {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = lstatSync(dir);
	if (!stat.isDirectory() || stat.uid !== uid) throw new Error(`${dir} is not a folder of this user's`);
	if ((stat.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
	const path = join(dir, tool);
	const temp = join(dir, `.${tool}.${process.pid}`);
	rmSync(temp, { force: true });
	writeFileSync(temp, data, { mode: 0o700, flag: "wx" });
	renameSync(temp, path);
	if (tool === "pasta") rmSync(`${path}.avx2`, { recursive: true, force: true });
	return path;
}
