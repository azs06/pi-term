import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { onWindowsDrive, type WslInfo } from "./platform.ts";
import { SANDBOX_SETUP, SANDBOX_TOOLS_MANIFEST } from "./root.ts";

/**
 * pi-term's own static bwrap and pasta for Linux and WSL machines that have neither, or whose copies cannot make a
 * sandbox. runner/sandbox-tools.json pins them: the upstream versions, their source tarballs by sha256, and each
 * binary's sha256 and download URL (a GitHub release of this repo, built by scripts/build-sandbox-tools.sh).
 * `pt runtime sandbox` and runner/install.sh download them into `SANDBOX_TOOLS_DIR/<version>`, inside the runner's own data folder, which no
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
	loaded ??= readManifest(readFileSync(SANDBOX_TOOLS_MANIFEST, "utf8"));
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

/**
 * Whose folders the runner trusts on the way to a program it runs: this user's (`uid`) and root's. A folder its group
 * may write passes only where that group is the user's private one (`gid`, `privateGroup`): umask 002 makes those
 * common, and no one else is in such a group. On WSL (`wsl`), nothing on a Windows drive, whose permissions are made up.
 */
export type FolderOwners = {
	readonly uid?: number;
	readonly gid?: number;
	/** Whether `gid` is this user's alone (`isPrivateGroup`, read from /etc/group and /etc/passwd when needed and not given). */
	readonly privateGroup?: boolean;
	readonly wsl?: Pick<WslInfo, "drives" | "automountRoot">;
};

export type TrustOptions = FolderOwners & {
	readonly home?: string;
	readonly arch?: string;
	/** The manifest, or how to read it (`sandboxToolsManifest`, by default). */
	readonly manifest?: SandboxToolsManifest | (() => SandboxToolsManifest);
};

const message = (error: unknown) => ((error as NodeJS.ErrnoException)?.code ?? (error instanceof Error ? error.message : String(error)));

const readText = (path: string) => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
};

const records = (text: string | undefined) => (text ?? "").split("\n").map((line) => line.split(":"));

/**
 * Whether group `gid` is `user`'s private group, as Debian's and Ubuntu's user private groups are (and as pam_umask's
 * `usergroups` and login.defs' USERGROUPS_ENAB decide where umask 002 applies): named as the user, with no members
 * but the user, and no other account's primary group. Anything it cannot tell (no entry, an unreadable file) is not.
 */
export function isPrivateGroup(gid: number | undefined, user: string | undefined, group = readText("/etc/group"), passwd = readText("/etc/passwd")): boolean {
	if (gid === undefined || !user) return false;
	const entries = records(group).filter((fields) => fields.length >= 4 && fields[2] !== "" && Number(fields[2]) === gid);
	if (entries.length === 0 || entries.some((fields) => fields[0] !== user)) return false;
	if (entries.some((fields) => fields[3].split(",").some((member) => member.trim() !== "" && member.trim() !== user))) return false;
	return !records(passwd).some((fields) => fields.length >= 4 && fields[0] !== user && fields[3] !== "" && Number(fields[3]) === gid);
}

const userName = () => {
	try {
		return userInfo().username;
	} catch {
		return undefined;
	}
};

/** `options`' owners, with this process's user and group where not given (whether that group is private is read when needed). */
export function ownersFor(options: FolderOwners): FolderOwners {
	return { ...options, uid: options.uid ?? process.getuid?.(), gid: options.gid ?? process.getgid?.() };
}

/**
 * Why someone other than this user or root could change what is at `path` (absolute, and real: through no symlink),
 * or nothing when no one can. Every folder from / down to it must be a real folder (no symlink), owned by this user or
 * root, writable by no other user unless sticky (others may then add entries, but not rename this user's), and by its
 * group only when that is the user's private group (`FolderOwners`); on WSL, none may be on a Windows drive. The last
 * `own` folders are the runner's: this user's, and writable by no one else at all. With `create`, a missing folder is
 * made (700) and checked like the others; else one that is missing is `missing`.
 */
export function folderProblem(path: string, owners: FolderOwners, own = 0, create = false): { readonly reason: string; readonly missing?: true } | undefined {
	const parts = path.split("/").filter(Boolean);
	let privateGroup = owners.privateGroup;
	let dir = "/";
	for (let i = -1; i < parts.length; i++) {
		if (i >= 0) dir = join(dir, parts[i]);
		if (owners.wsl !== undefined && onWindowsDrive(dir, owners.wsl)) return { reason: `${dir} is on a Windows drive` };
		let stat = lstatSync(dir, { throwIfNoEntry: false });
		if (stat === undefined && create) {
			mkdirSync(dir, { mode: 0o700 });
			stat = lstatSync(dir);
		}
		if (stat === undefined) return { reason: `${dir} is missing`, missing: true };
		if (stat.isSymbolicLink()) return { reason: `${dir} is a symlink` };
		if (!stat.isDirectory()) return { reason: `${dir} is not a folder` };
		if (i >= parts.length - own) {
			if (stat.uid !== owners.uid) return { reason: `${dir} is not owned by this user` };
			if ((stat.mode & 0o022) !== 0) return { reason: `${dir} is writable by other users` };
			continue;
		}
		const sticky = (stat.mode & 0o1000) !== 0;
		if (stat.uid !== owners.uid && stat.uid !== 0) return { reason: `${dir} is not owned by this user or root` };
		if ((stat.mode & 0o002) !== 0 && !sticky) return { reason: `${dir} is writable by other users` };
		if ((stat.mode & 0o020) !== 0 && !sticky) {
			privateGroup ??= isPrivateGroup(owners.gid, userName());
			if (stat.gid !== owners.gid || !privateGroup) return { reason: `${dir} is writable by a group that is not this user's own` };
		}
	}
	return undefined;
}

/** `path` with every symlink in the part that exists resolved, the rest as it is: where it really is, or would be made. */
export function realOf(path: string): string {
	let head = path;
	const tail: string[] = [];
	for (;;) {
		try {
			return join(realpathSync.native(head), ...tail.reverse());
		} catch (error) {
			const parent = dirname(head);
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === head) throw error;
			tail.push(basename(head));
			head = parent;
		}
	}
}

/**
 * pi-term's copy of `tool` for this machine, if the runner may run it, else why not. The runner runs it outside every
 * sandbox (the probe, then as the sandbox's launcher), so only a copy that is exactly the pinned one, and only from a
 * place nothing but this user (or root) can change.
 *
 * The downloaded copy, at `<home>/SANDBOX_TOOLS_DIR/<version>/<tool>`, is reached from the home folder's real path,
 * and every folder from / down to the runner's data folder must pass `folderProblem`; from the data folder down, which
 * install.sh makes, everything must be this user's and writable by no one else, and the copy a regular file. Then it is
 * read once, through a descriptor opened without following a link, and its sha256 must be the manifest's.
 *
 * The bytes that passed are what runs: they are written to `runFrom`, a folder in the runner's state folder (mode 700,
 * which commands can neither read nor write), and that copy's real path is returned. Every folder above that copy is
 * checked the same way first (`folderProblem`, at its real path, so a symlinked state folder that leads to a Windows
 * drive or a folder others can write is refused). So a swap of the downloaded copy after this check (by another user
 * who can write a folder above it, say) changes nothing the runner runs. pasta on x86_64 runs `<itself>.avx2` when
 * there is one, so none is left beside that copy.
 *
 * With no `runFrom` nothing is written, and the path is the downloaded copy's: for `pt doctor`, which only tries it.
 *
 * Never throws: a manifest it cannot read, or anything it cannot read or write, makes the copy unusable, with the reason.
 */
export function bundledTool(tool: ToolName, runFrom: string | undefined, options: TrustOptions = {}): BundledTool {
	let manifest: SandboxToolsManifest;
	try {
		manifest = typeof options.manifest === "function" ? options.manifest() : (options.manifest ?? sandboxToolsManifest());
	} catch (error) {
		return { reason: `runner/sandbox-tools.json cannot be used (${error instanceof Error ? error.message : error})` };
	}
	const arch = toolArch(options.arch);
	if (arch === undefined) return { reason: `none for this architecture (${options.arch ?? process.arch})`, missing: true };
	const expected = manifest.tools[tool].binaries[arch].sha256;
	if (!expected) return { reason: `none pinned for ${arch} yet`, missing: true };
	let home: string;
	try {
		home = realpathSync.native(options.home ?? homedir());
	} catch (error) {
		return { reason: `the home folder cannot be read: ${error instanceof Error ? error.message : error}` };
	}
	const owners = ownersFor(options);
	const folder = join(home, SANDBOX_TOOLS_DIR, manifest.version);
	const path = join(folder, tool);
	let data: Buffer;
	try {
		// The home folder, .local and .local/share are the user's to arrange; pi-term, sandbox-tools and the version are install.sh's.
		const problem = folderProblem(folder, owners, 3);
		if (problem?.missing) return { reason: `not downloaded (${SANDBOX_SETUP} downloads it to ${path})`, missing: true };
		if (problem !== undefined) return { reason: problem.reason };
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (stat === undefined) return { reason: `not downloaded (${SANDBOX_SETUP} downloads it to ${path})`, missing: true };
		if (stat.isSymbolicLink()) return { reason: `${path} is a symlink` };
		if (!stat.isFile()) return { reason: `${path} is not a regular file` };
		if (stat.uid !== owners.uid) return { reason: `${path} is not owned by this user` };
		if ((stat.mode & 0o022) !== 0) return { reason: `${path} is writable by other users` };
		// The walk above checked the path; this checks the file it opens is the one it checked.
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			const opened = fstatSync(fd);
			if (!opened.isFile() || opened.uid !== owners.uid || (opened.mode & 0o022) !== 0) return { reason: `${path} changed while it was checked` };
			data = readFileSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		return { reason: `${path} cannot be read (${message(error)})` };
	}
	const actual = createHash("sha256").update(data).digest("hex");
	if (actual !== expected) return { reason: `${path} is not the pinned build (sha256 ${actual}, expected ${expected})` };
	if (runFrom === undefined) return { path };
	try {
		return { path: stage(tool, data, runFrom, owners) };
	} catch (error) {
		return { reason: `the checked copy cannot be put in ${runFrom} to run (${message(error)})` };
	}
}

/**
 * Writes `data` to `<dir>/<tool>`, executable, through a new file renamed into place: a process running the old copy
 * keeps it, and nothing ever sees half a file. `dir` is taken at its real path, and every folder down to it must pass
 * `folderProblem`; the last two (the state folder's `sandbox` and `tools`) are the runner's, made 700. Returns the
 * copy's real path, which is what runs.
 */
function stage(tool: ToolName, data: Buffer, dir: string, owners: FolderOwners): string {
	const real = realOf(dir);
	const problem = folderProblem(real, owners, 2, true);
	if (problem !== undefined) throw new Error(problem.reason);
	if ((lstatSync(real).mode & 0o777) !== 0o700) chmodSync(real, 0o700);
	const path = join(real, tool);
	const temp = join(real, `.${tool}.${process.pid}`);
	rmSync(temp, { force: true });
	writeFileSync(temp, data, { mode: 0o700, flag: "wx" });
	renameSync(temp, path);
	if (tool === "pasta") rmSync(`${path}.avx2`, { recursive: true, force: true });
	return path;
}
