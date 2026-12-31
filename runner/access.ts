import { spawnSync } from "node:child_process";
import {
	accessSync,
	chmodSync,
	closeSync,
	constants,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { type RunnerHello, RUNNER_BROWSER_DIR } from "../src/runner/protocol.ts";
import { CHECKOUT, CODE_READS, CODE_ROOT, SANDBOX_SETUP, sandboxChoice } from "./root.ts";
import { findGuards, folderUse, type GitGuards, gitOwned, guardedPaths, guardRules, type Unguarded } from "./git-guard.ts";
import { Planted } from "./git-planted.ts";
import { detectPlatform, type HostPlatform, hostFacts, letterFolders, onWindowsDrive, windowsDriveOf, windowsDrives, type WslInfo } from "./platform.ts";
import {
	type BundledTool,
	bundledTool,
	type FolderOwners,
	folderProblem,
	ownersFor,
	realOf,
	sandboxToolsManifest,
	type ToolName,
	type ToolsChoice,
	toolsChoice,
} from "./sandbox-tools.ts";
import { vsockFilter } from "./seccomp.ts";

/**
 * Which folders the agent may touch on this machine, from a config file the cloud cannot change. Everything not
 * granted is denied: file methods are checked here, and shell commands run under a sandbox built from the same policy
 * (Seatbelt on macOS, bubblewrap on Linux). The file is re-read when it changes, so an edit applies to the next tool call.
 *
 *   {
 *     "folders": [
 *       { "path": "~/workspace", "access": "read-write" },
 *       { "path": "~/code/pi-term", "access": "read-write", "note": "your own source code" },  // the note goes to the agent
 *       { "path": "~/Documents/ref", "access": "read" }
 *     ],
 *     "deny": ["~/workspace/private"],  // carve-outs inside granted folders
 *     "toolPaths": ["~/.deno"],         // extra read-only paths commands need (toolchains); added to the defaults
 *     "toolWritePaths": ["~/.codex"],   // paths commands may read and write (agent CLIs' state); not the file methods
 *     "shellEnv": { "PI_CODING_AGENT_DIR": "~/.pi-agent" },  // variables for every command (~/ expanded)
 *     "keychain": true                  // commands may use the login keychain (claude's sign-in, git's saved logins)
 *   }
 *
 * Protected paths stay protected: the runner itself trusts what is in them (it relays models from ~/.pi, whose config
 * can name commands to run), so a command able to write there could act as the runner. The agent's own pi gets its own
 * folder through `shellEnv` instead.
 *
 * In a cloud container, `"shell": "container"` runs commands without the macOS sandbox (the container is the sandbox),
 * as `"shellUser"` so they cannot read the runner's credentials. It has no effect on macOS, and is refused on WSL.
 */

export type FolderAccess = "read" | "read-write";
/** `projects`: how many repos are in a folder opened to change; `use`: what PiTerm's own folders are for. */
export type AccessFolder = { path: string; access: FolderAccess; note?: string; projects?: number; use?: "notes" | "copies" };
export type AccessSummary = { readonly folders: readonly AccessFolder[]; readonly error?: string };

type Root = { readonly path: string; readonly write: boolean };

export type AccessPolicy = {
	/** Granted folders, canonical. */
	readonly grants: readonly Root[];
	/** Always denied, canonical; beats any grant. */
	readonly deny: readonly string[];
	/**
	 * Never written, even inside a read-write grant, and never moved with a folder above it: the runner's own data (the
	 * screenshot browser), which the runner trusts when it opens it to commands, and what the user's session starts
	 * outside the sandbox (`startsOutside`). Each is canonical up to its parent, but not followed itself, so the rule
	 * names the entry even if it is a symlink.
	 */
	readonly readOnly: readonly string[];
	/** Git's own files in the folders the user opened, as last looked for (`AccessControl.guard`): never written either. */
	readonly git?: GitGuards;
	/** Read-only paths shell commands need (toolchains, git config), canonical. Not open to the file methods. */
	readonly toolPaths: readonly string[];
	/** Read-write paths shell commands need (agent CLIs' sessions and sign-ins), canonical. Not open to the file methods. */
	readonly toolWritePaths: readonly string[];
	/**
	 * The keychain folder commands may read, canonical, when the config opens the keychain to them (with the keychain
	 * service and the `security` CLI). It stays in `deny`, so the file methods never reach it.
	 */
	readonly keychain?: string;
	/** Variables set for every command, after the runner's own. */
	readonly shellEnv: Readonly<Record<string, string>>;
	/** Read-write scratch every process shares (the temp dirs), canonical. */
	readonly scratch: readonly string[];
	/** How commands are confined: the sandbox (Seatbelt, or bubblewrap on Linux), or (in a container) nothing beyond a separate user. */
	readonly shell: "sandbox" | "container";
	readonly shellUser?: string;
	/**
	 * On WSL: its version, and the Windows drives. A drive is denied unless a grant names it or a folder on it (a grant
	 * of / or /mnt does not reach into it), and commands' PATH keeps none of their folders.
	 */
	readonly wsl?: Pick<WslInfo, "version" | "drives" | "automountRoot">;
	/** What the policy leaves out, with why, for the runner's log: a default path that commands may have redirected. */
	readonly skipped?: readonly string[];
	readonly summary: AccessSummary;
};

const home = homedir();

const KEYCHAINS = "~/Library/Keychains";

const DEFAULT_STATE = "~/.config/pi-term";

/** Credential stores only Linux desktops have. */
const LINUX_DENY = ["~/.local/share/keyrings", "~/.password-store", "~/.config/.wrangler", "~/.Xauthority"];

/**
 * Sockets that reach programs outside a Linux sandbox: the user's runtime folder (session bus, systemd, the gpg, ssh
 * and keyring agents), the system bus, container daemons, and the X11 and ICE sockets in /tmp. Connecting works on a
 * read-only mount, so a grant of `/` or `/tmp` would otherwise hand them over. Root's daemons create them; the runner
 * never does.
 */
export function linuxRuntimeDeny(uid = process.getuid?.(), runtimeDir = process.env.XDG_RUNTIME_DIR): string[] {
	const user = uid === undefined ? [] : [`/run/user/${uid}`];
	if (runtimeDir?.startsWith("/") && !user.includes(runtimeDir)) user.push(runtimeDir);
	return [
		...user,
		"/run/dbus",
		"/var/run/dbus",
		"/run/docker.sock",
		"/var/run/docker.sock",
		"/run/containerd",
		"/run/podman",
		"/run/systemd/private",
		"/tmp/.X11-unix",
		"/tmp/.ICE-unix",
	];
}

/**
 * WSL's ways out of a Linux sandbox, denied even under a grant of `/`: /init, which runs Windows programs (WSL's binfmt
 * entry hands them to it); the interop servers' sockets in /run/WSL, through which it starts them; /run/wsl, where
 * virtiofs mode mounts every Windows drive together; the folder WSL shares between distros (`wsl`, where Docker Desktop
 * keeps its sockets); and WSLg's (`wslg`: display, audio, and its runtime folder). WSL mounts those two under the
 * automount root it booted with (`<root>/wsl`, so /wsl with a root of /), so they are denied under each of `roots`
 * (`automountRoots`); /mnt/wsl and /mnt/wslg stay denied too, where its own init mounts the first and tools look for them.
 */
export function wslDeny(roots: readonly string[]): string[] {
	return [...new Set(["/init", "/run/WSL", "/run/wsl", "/mnt/wsl", "/mnt/wslg", ...roots.flatMap((root) => [join(root, "wsl"), join(root, "wslg")])])];
}

/** `wslDeny` for the default automount root. */
export const WSL_DENY = wslDeny(["/mnt"]);

/** What the policy keeps of WSL's details, or nothing off WSL. */
function wslPolicy(host: HostPlatform): AccessPolicy["wsl"] {
	if (host.wsl === undefined) return undefined;
	const { version, drives, automountRoot } = host.wsl;
	return { version, drives: drives.map(canonical), automountRoot };
}

/** The drives, and every `<root>/<letter>` as one not mounted yet (`onWindowsDrive`): what the file methods keep off. */
function driveRoots(wsl: AccessPolicy["wsl"]): string[] {
	return wsl === undefined ? [] : [...new Set([...wsl.drives, ...letterFolders(wsl.automountRoot)])];
}

/**
 * Whether a grant (or mount) of `root` reaches `path` inside it: never across into a Windows drive below it. On WSL a
 * drive is denied unless a grant names it or a folder on it, so a grant of `/` or `/mnt` alone does not open C:.
 */
export function reaches(root: string, path: string, drives: readonly string[]): boolean {
	const drive = windowsDriveOf(path, drives);
	return drive === undefined || within(root, drive);
}

/** Credentials and keys, denied even inside a grant as broad as `~`. The runner itself still reads what it needs. */
export function builtInDeny(stateDir: string, platform: NodeJS.Platform = process.platform): string[] {
	return [
		stateDir,
		// Where the user's own `pt` keeps its sign-in, also when this runner's state is somewhere else (PI_TERM_HOME).
		...(stateDir === expandHome(DEFAULT_STATE) ? [] : [DEFAULT_STATE]),
		"~/.pi",
		"~/.ssh",
		"~/.gnupg",
		// macOS only; on Linux they would only be created as placeholders.
		...(platform === "linux" ? [] : [KEYCHAINS, "~/Library/Preferences/.wrangler"]),
		"~/.wrangler",
		"~/.config/gh",
		"~/.config/gcloud",
		"~/.aws",
		"~/.azure",
		"~/.kube",
		"~/.docker",
		"~/.netrc",
		"~/.npmrc",
		"~/.git-credentials",
		...(platform === "linux" ? LINUX_DENY : []),
	];
}

/** The protected folders whose content the runner, or the user's own `pt`, goes by. */
const RUNNER_TRUSTS = [DEFAULT_STATE, "~/.pi"];

const DEFAULT_TOOL_PATHS = [
	"~/.gitconfig",
	"~/.config/git",
	"~/.nvm",
	"~/.volta",
	"~/.bun",
	"~/.cargo",
	"~/.rustup",
	"~/.pyenv",
	"~/.local/bin",
];

/**
 * The runner's own data folder, where pt and runner/install.sh keep the screenshot browser. No command or file method may
 * write in it (see `readOnly`); canonical up to its parent, the folder itself not followed.
 */
function runnerData(): string {
	const data = join(home, dirname(RUNNER_BROWSER_DIR));
	return unfollowed(data);
}

/** `path`, canonical up to its parent and not followed itself. */
const unfollowed = (path: string) => join(canonical(dirname(path)), basename(path));

/** The `pt` command (docs/pt-cli/phase-1.md), which the user runs outside the sandbox. */
const PT_LAUNCHER = "~/.local/bin/pt";

/**
 * What the user's session starts by itself, outside the sandbox: launchd agents, systemd user units and their
 * environment, and desktop autostart entries, the runner's own service among them. A command that could write there would
 * run unconfined at the next login, so a grant as broad as `~` leaves them read-only, and `pt` with them. Each is named
 * where it really is, with every symlink on the way there, or one could be replaced with a folder of the command's own.
 *
 * It narrows what a grant of `~` gives away, and is no boundary under one: shell startup files are the user's to have
 * edited, so such a grant includes them, and bubblewrap can keep neither a symlink nor a missing `pt` from being replaced.
 */
export function startsOutside(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
	const roots = (name: string, usual: string) => [usual, ...(env[name]?.startsWith("/") ? [env[name]] : [])];
	const folders =
		platform === "darwin"
			? ["~/Library/LaunchAgents"]
			: [
					...roots("XDG_CONFIG_HOME", "~/.config").flatMap((root) => ["systemd/user", "environment.d", "autostart"].map((name) => `${root}/${name}`)),
					...roots("XDG_DATA_HOME", "~/.local/share").map((root) => `${root}/systemd/user`),
				];
	return [...new Set([PT_LAUNCHER, ...folders].map(expandHome).flatMap((path) => [unfollowed(path), canonical(path), ...linksTo(path)]))];
}

/** Whether macOS takes two spellings for one name: it ignores case, and how an accent is written. */
const sameName = (a: string, b: string) => a === b || (process.platform === "darwin" && a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase());

/**
 * Where `path` really is, also when it or what a symlink leads to is missing, and every symlink on the way. Both come
 * from one walk: a command still running could swap a folder for a symlink between two, and the second would miss it.
 */
export function follow(path: string): { readonly real: string; readonly links: readonly string[] } {
	const tail: string[] = [];
	for (let head = resolve(path); ; head = dirname(head)) {
		const hops = symlinkHops(head, true);
		if (hops === undefined) {
			tail.unshift(basename(head));
			continue;
		}
		const walked = join(hops.real, ...tail);
		const real = canonical(walked);
		const links = sameName(real, walked) ? hops.links : [...hops.links, walked];
		// Also as the disk spells the folder a link is in, which rules are compared with.
		return { real, links: [...new Set(links.flatMap((link) => [unfollowed(link), link]))] };
	}
}

/** Every symlink on the way to `path`. */
export const linksTo = (path: string): readonly string[] => follow(path).links;

/** Where commands may write under a policy: by its grants, the most specific one deciding, and wherever else (`always`). */
type Reach = { readonly grants: readonly Root[]; readonly always: readonly string[] };

function reachOf({ grants, toolWritePaths, scratch, shell }: Pick<AccessPolicy, "grants" | "toolWritePaths" | "scratch" | "shell">): Reach {
	// bubblewrap gives commands temp folders of their own, unless a grant names the host's.
	const shared = process.platform === "linux" && shell === "sandbox" ? scratch.filter((path) => grants.some((grant) => grant.path === path)) : scratch;
	return { grants, always: [...toolWritePaths, ...shared] };
}

function mayWrite({ grants, always }: Reach, path: string): boolean {
	if (always.some((root) => within(path, root))) return true;
	const around = grants.filter((grant) => within(path, grant.path));
	const deepest = Math.max(...around.map((grant) => grant.path.length));
	return around.some((grant) => grant.write && grant.path.length === deepest);
}

/** Whether this user, as whom commands run, may add and remove entries in `dir`, or let themselves. */
function ownFolder(dir: string): boolean {
	try {
		if (statSync(dir).uid === process.getuid?.()) return true;
		accessSync(dir, constants.W_OK);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

/** Whether commands may have made the symlink `link`, or put a folder holding it there, with one of these reaches. */
function plantable(link: string, reaches: readonly Reach[]): boolean {
	return reaches.some((reach) => {
		for (let dir = dirname(link); mayWrite(reach, dir); dir = dirname(dir)) {
			if (ownFolder(dir)) return true;
			if (dir === "/") break;
		}
		return false;
	});
}

/** Where commands could write under every policy so far, in the runner's state: a link they made outlives the grant that let them. */
const REACHES = "sandbox/reaches.json";

function pastReaches(stateDir: string): readonly Reach[] {
	const file = join(stateDir, REACHES);
	const text = readText(file);
	if (text === undefined && pathKind(file) !== "missing") throw new Error(`${file} cannot be read`);
	if (text === undefined) return [];
	const texts = (value: unknown): boolean => Array.isArray(value) && value.every((each) => typeof each === "string");
	const reach = (value: Partial<Reach> | null): boolean => Array.isArray(value?.grants) && value.grants.every((root: Partial<Root> | null) => typeof root?.path === "string" && typeof root.write === "boolean") && texts(value.always);
	let past: unknown;
	try {
		past = JSON.parse(text);
	} catch {
		// Said below.
	}
	if (!Array.isArray(past) || !past.every(reach)) throw new Error(`${file} is damaged: put back a copy, or delete it once no folder you ever granted holds a symlink you don't know`);
	return past as Reach[];
}

function rememberReach(policy: AccessPolicy, stateDir: string): void {
	const all = reachOf(policy);
	const writable = all.grants.filter((grant) => grant.write);
	const grants = all.grants.filter((grant) => grant.write || writable.some((other) => within(grant.path, other.path))).map(({ path, write }) => ({ path, write }));
	// In one order, so that the same reach is kept once.
	const reach: Reach = { grants: grants.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : Number(a.write) - Number(b.write))), always: [...new Set(all.always)].sort() };
	if (writable.length + reach.always.length === 0) return;
	const past = pastReaches(stateDir);
	if (past.some((each) => JSON.stringify(each) === JSON.stringify(reach))) return;
	const file = join(stateDir, REACHES);
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify([...past, reach])}\n`, { mode: 0o600 });
	renameSync(temp, file);
}

/**
 * A symlink on the way to `path` that commands may have made, by the grants kept in `stateDir`, now or before. For the
 * places pt goes by that the policy doesn't guard by itself (`cli/onboard.ts`).
 */
export function plantedOn(path: string, stateDir: string): string | undefined {
	const file = join(stateDir, "access.jsonc");
	const links = linksTo(path);
	if (links.length === 0) return undefined;
	const reaches = [reachOf(policyFrom(readText(file), file, stateDir)), ...pastReaches(stateDir)];
	return links.find((link) => plantable(link, reaches));
}

/** A path the policy opens, as named and as found. `optional`: one the config doesn't name, left out rather than refused. */
type Named = Root & { readonly field: string; readonly name: string; readonly links: readonly string[]; readonly optional?: boolean };

/**
 * The paths found through a symlink that commands may have made: one in a place they write, or once wrote, leading out
 * of what they are given. Followed, a command could put `~/code/app -> ~` where a granted folder was and be given all of ~.
 */
function planted(named: readonly Named[], reaches: readonly Reach[]): (Named & { readonly link: string })[] {
	const found = named.map((each) => ({ ...each, link: each.links.find((link) => plantable(link, reaches)) }));
	// Not the temp folders: on Linux commands have their own, so what leads into the host's would open it.
	const sure = found.filter(({ link, field }) => link === undefined && field !== "temp");
	return found.filter((each): each is Named & { readonly link: string } => each.link !== undefined && !sure.some((other) => within(each.path, other.path) && (other.write || !each.write)));
}

/**
 * What is never written on this machine (`AccessPolicy.readOnly`): a bundle's own code too, wherever it was put. A
 * container has no session that starts anything, and its XDG_DATA_HOME is the agent's own folder (cloud/entrypoint.sh).
 */
const keptReadOnly = (shell?: "container") => [runnerData(), ...(CHECKOUT === undefined && !within(CODE_ROOT, runnerData()) ? [CODE_ROOT] : []), ...(shell === "container" ? [] : startsOutside())];

/**
 * The screenshot browser's folder (runner/install.sh --browser), for commands to read and run, or nothing. Only when
 * screenshots are on (install.sh's answer, kept in the runner's state, which commands can't write) and the folder is
 * really there: a directory of this user's at exactly its path, whose `current` leads to a folder inside it. Tool paths
 * are opened at their resolved paths, so a symlink anywhere along the way would open whatever it points at instead.
 * Never throws: on a machine without it (the cloud), it opens nothing.
 */
export function screenshotBrowserGrant(home: string, stateDir: string): string | undefined {
	try {
		if (readFileSync(join(stateDir, "screenshot-browser"), "utf8").trim() !== "yes") return undefined;
		const path = join(realpathSync.native(home), RUNNER_BROWSER_DIR);
		const stat = lstatSync(path);
		if (!stat.isDirectory() || stat.uid !== process.getuid?.() || realpathSync.native(path) !== path) return undefined;
		// A dangling `current` throws here, and opens nothing either.
		const current = join(path, "current");
		if (lstatSync(current, { throwIfNoEntry: false })) {
			const target = realpathSync.native(current);
			if (!within(target, path) || target === path || !statSync(target).isDirectory()) return undefined;
		}
		return path;
	} catch {
		return undefined;
	}
}

/**
 * System folders commands read: binaries, libraries and the dyld cache (under /System), /etc, time zones, the active
 * developer tools, and Homebrew. Everything else outside the grants stays unreadable to commands.
 */
const SYSTEM_READ = [
	"/usr",
	"/bin",
	"/sbin",
	"/System",
	"/private/etc",
	"/private/var/db/timezone",
	"/private/var/select",
	"/dev",
	"/opt/homebrew",
	"/Library/Developer/CommandLineTools",
	"/Applications/Xcode.app",
];

/** The root's links into /private, so `/etc/hosts` and `/tmp` resolve. */
const SYSTEM_LINKS = ["/etc", "/var", "/tmp"];

export function expandHome(path: string): string {
	if (path === "~") return home;
	if (path.startsWith("~/")) return join(home, path.slice(2));
	return path;
}

/** The real path, following symlinks; for a path that does not exist yet, its deepest existing ancestor's. */
export function canonical(path: string): string {
	let head = resolve(path);
	const tail: string[] = [];
	for (;;) {
		try {
			return join(realpathSync.native(head), ...tail.reverse());
		} catch {
			const parent = dirname(head);
			if (parent === head) return resolve(path);
			tail.push(head.slice(parent === "/" ? 1 : parent.length + 1));
			head = parent;
		}
	}
}

export function within(path: string, root: string): boolean {
	return root === "/" || path === root || path.startsWith(`${root}/`);
}

/** JSON with `//` and `/* *\/` comments and trailing commas. Comment markers inside strings are kept. */
export function parseJsonc(text: string): unknown {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '"') {
			let j = i + 1;
			while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
			out += text.slice(i, j + 1);
			i = j;
		} else if (c === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			out += "\n";
		} else if (c === "/" && text[i + 1] === "*") {
			const end = text.indexOf("*/", i + 2);
			i = end < 0 ? text.length : end + 1;
		} else {
			// Here, and not over the whole text at the end, where a string may hold the same.
			if (c === "}" || c === "]") out = out.replace(/,\s*$/, "");
			out += c;
		}
	}
	return JSON.parse(out);
}

function denyAll(error: string, stateDir: string, host: HostPlatform): AccessPolicy {
	return {
		grants: [],
		deny: [...builtInDeny(stateDir), ...(host.os === "wsl" ? wslDeny(host.wsl?.roots ?? ["/mnt"]) : [])].map((path) => canonical(expandHome(path))),
		readOnly: keptReadOnly(),
		toolPaths: [],
		toolWritePaths: [],
		shellEnv: {},
		scratch: [],
		shell: "sandbox",
		wsl: wslPolicy(host),
		summary: { folders: [], error },
	};
}

/**
 * Builds the policy from the config text, for `host` (this machine, its Windows drives read again). Anything malformed
 * denies everything, with the reason.
 */
export function policyFrom(text: string | undefined, file: string, stateDir: string, host: HostPlatform = detectPlatform()): AccessPolicy {
	if (text === undefined) return denyAll(`no access config: create ${file} to grant folders`, stateDir, host);
	let config: {
		folders?: unknown;
		deny?: unknown;
		toolPaths?: unknown;
		toolWritePaths?: unknown;
		shellEnv?: unknown;
		keychain?: unknown;
		shell?: unknown;
		shellUser?: unknown;
	};
	try {
		config = parseJsonc(text) as typeof config;
		if (config === null || typeof config !== "object") throw new Error("expected an object");
	} catch (error) {
		return denyAll(`${file} is not valid JSON: ${error instanceof Error ? error.message : error}`, stateDir, host);
	}
	const strings = (value: unknown, field: string): string[] => {
		if (value === undefined) return [];
		if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item)) throw new Error(`"${field}" must be a list of paths`);
		return value as string[];
	};
	try {
		// The container shell runs commands with no sandbox, for the cloud's container, which is the sandbox there.
		// Detection never takes WSL for a container, so here it can only be a copied config, and would open Windows.
		if (host.os === "wsl" && config.shell === "container") {
			throw new Error(
				`"shell": "container" is for the cloud's container; on WSL it would run commands without the sandbox, open to Windows through interop and the drives. Remove it`,
			);
		}
		if (!Array.isArray(config.folders)) throw new Error(`"folders" must be a list`);
		const folders = config.folders.map((entry) => {
			const { path, access, note } = (entry ?? {}) as { path?: unknown; access?: unknown; note?: unknown };
			if (typeof path !== "string" || !path) throw new Error(`every folder needs a "path"`);
			if (access !== "read" && access !== "read-write") throw new Error(`folder "${path}": "access" must be "read" or "read-write"`);
			if (note !== undefined && (typeof note !== "string" || note.length > 200)) throw new Error(`folder "${path}": "note" must be text of at most 200 characters`);
			const absolute = expandHome(path);
			if (!absolute.startsWith("/")) throw new Error(`folder "${path}" must be absolute or start with ~/`);
			const { real, links } = follow(absolute);
			return { path, access: access as FolderAccess, note: note || undefined, links, root: { path: real, write: access === "read-write" } };
		});
		const found = (path: string) => {
			const expanded = expandHome(path);
			if (!expanded.startsWith("/")) throw new Error(`path "${path}" must be absolute or start with ~/`);
			return follow(expanded);
		};
		const absolute = (path: string) => found(path).real;
		const runtime = process.platform === "linux" && config.shell !== "container" ? linuxRuntimeDeny() : [];
		const wslRules = host.os === "wsl" ? wslDeny(host.wsl?.roots ?? ["/mnt"]) : [];
		// This file too, where it is kept elsewhere behind a symlink: it says what the agent may do.
		const kept = typeof pathKind(file) === "object" ? [file] : [];
		const denied = [...builtInDeny(stateDir), ...runtime, ...wslRules, ...strings(config.deny, "deny"), ...kept].map((name) => ({ name, ...found(name) }));
		const deny = denied.map(({ real }) => real);
		const readOnly = keptReadOnly(config.shell === "container" ? "container" : undefined);
		const browser = screenshotBrowserGrant(home, stateDir);
		const named = (names: readonly string[], field: string, write: boolean, optional = false): Named[] =>
			names.map((name) => {
				const { real, links } = found(name);
				return { path: real, links, write, field, name, optional };
			});
		const tools = [...named(DEFAULT_TOOL_PATHS, "toolPaths", false, true), ...named(strings(config.toolPaths, "toolPaths"), "toolPaths", false)];
		const temps = named([tmpdir(), "/tmp"], "temp", true, true);
		const writeTools = named(strings(config.toolWritePaths, "toolWritePaths"), "toolWritePaths", true);
		for (const { path: real, name: path } of writeTools) {
			const inside = deny.find((denied) => within(real, denied));
			if (inside !== undefined) throw new Error(`"toolWritePaths": ${path} is protected (${inside}); commands may not write there`);
			const kept = readOnly.find((root) => within(real, root));
			if (kept !== undefined) throw new Error(`"toolWritePaths": ${path} is read-only (${kept}); commands may not write there`);
		}
		const grants = folders.map((folder) => folder.root);
		const shell = config.shell === "container" ? "container" : "sandbox";
		const paths = (from: readonly Named[]) => from.map(({ path }) => path);
		const now = reachOf({ grants, toolWritePaths: paths(writeTools), scratch: paths(temps), shell });
		const suspect = planted([...folders.map(({ path, root, links }) => ({ ...root, links, field: "folders", name: path })), ...writeTools, ...tools, ...temps], [now, ...pastReaches(stateDir)]);
		const why = ({ name, path, link }: (typeof suspect)[number]) => `${name} leads to ${path} through the symlink ${link}, which the agent can change, or once could`;
		const link = suspect.find((each) => !each.optional);
		if (link !== undefined) throw new Error(`"${link.field}": ${why(link)}. Name the real folder instead, or remove it`);
		const skipped = suspect.map((each) => `not opened to commands: ${why(each)}${each.field === "toolPaths" ? `. If it is yours, add ${each.path} to "toolPaths"` : ""}`);
		const trusted = (from: readonly Named[]) => paths(from.filter((each) => !suspect.some(({ name, field }) => name === each.name && field === each.field)));
		const toolPaths = [...trusted(tools), ...(browser !== undefined ? [browser] : [])];
		const toolWritePaths = paths(writeTools);
		const scratch = [...new Set(trusted(temps))];
		// A symlink on the way to a protected path: pointed elsewhere, it would take the protection along at the next load.
		// Those of the system's own (`runtime`) lie in root's folders.
		for (const { name, real, links } of shell === "container" ? [] : denied.filter((each) => !runtime.includes(each.name) && !wslRules.includes(each.name))) {
			// One in a protected folder is out of commands' reach, whatever is granted around it.
			const loose = links.filter((each) => !deny.some((root) => within(dirname(each), root)) && plantable(each, [now]));
			if (process.platform !== "linux") readOnly.push(...loose.filter((each) => !readOnly.includes(each)));
			// bubblewrap can't mount over a symlink. It matters where commands would then see what it led to, or the runner
			// go by what is in it.
			else if (loose.length > 0 && ([...RUNNER_TRUSTS, stateDir, file].includes(name) || [...grants.map(({ path }) => path), ...toolPaths, ...toolWritePaths, ...LINUX_SYSTEM_READ].some((root) => within(real, root)))) {
				throw new Error(`${name} is protected, but found through the symlink ${loose[0]}, which the agent can change; grant the folders beside it instead`);
			}
		}
		if (config.keychain !== undefined && typeof config.keychain !== "boolean") throw new Error(`"keychain" must be true or false`);
		const keychains = absolute(KEYCHAINS);
		if (config.keychain === true) {
			// Opening the keychains must not open anything else: another protected path that resolves to, holds, or sits
			// inside them (through a symlink, or the runner's state kept there) refuses the keychain instead.
			const builtInKeychains = builtInDeny(stateDir).indexOf(KEYCHAINS);
			const overlap = deny.find((path, i) => i !== builtInKeychains && (within(path, keychains) || within(keychains, path)));
			if (overlap !== undefined) throw new Error(`"keychain": ${KEYCHAINS} overlaps the protected path ${overlap}`);
		}
		const shellEnv = config.shellEnv ?? {};
		if (typeof shellEnv !== "object" || shellEnv === null || Array.isArray(shellEnv)) throw new Error(`"shellEnv" must be an object`);
		for (const [name, value] of Object.entries(shellEnv)) {
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== "string") throw new Error(`"shellEnv": ${name} must be a variable name with a text value`);
		}
		if (config.shell !== undefined && config.shell !== "sandbox" && config.shell !== "container") {
			throw new Error(`"shell" must be "sandbox" or "container"`);
		}
		if (config.shellUser !== undefined && (typeof config.shellUser !== "string" || !/^[a-z_][a-z0-9_-]*$/.test(config.shellUser))) {
			throw new Error(`"shellUser" must be a user name`);
		}
		const wsl = wslPolicy(host);
		if (wsl !== undefined) {
			// On a Windows drive, names ignore case (DrvFs's case=off) and NTFS may give long ones 8.3 short forms
			// (SECRET~1). bubblewrap masks the one name a rule spells, so a command could reach the path by another, and
			// the file methods compare names as spelt too. A rule under a folder on a drive that commands see therefore
			// refuses the config; one naming the folder itself is masked where only that name exists. Below the drive's
			// mount point, names are compared ignoring case, so a rule spelt in another case than the grant is caught too;
			// so is a grant inside a protected path spelt in another case, which would otherwise be mounted unmasked.
			const drives = driveRoots(wsl);
			const shown = [...folders.map((folder) => folder.root.path), ...toolPaths, ...toolWritePaths];
			const folded = (path: string, drive: string) => (within(path, drive) ? drive + path.slice(drive.length).toLowerCase() : path);
			for (const rule of [...deny, ...readOnly]) {
				const drive = windowsDriveOf(rule, drives);
				if (drive === undefined) continue;
				const what = deny.includes(rule) ? "protected" : "the runner's own and read-only";
				const holder = shown.find((root) => root !== rule && within(folded(rule, drive), folded(root, drive)) && reaches(root, rule, drives));
				if (holder !== undefined) {
					throw new Error(
						`${rule} is ${what} but inside ${holder}, on the Windows drive ${drive}, ` +
							"where names ignore case and may have short 8.3 forms, so commands could reach it by another name; grant the folders beside it instead",
					);
				}
				const variant = shown.find((root) => within(folded(root, drive), folded(rule, drive)) && !within(root, rule));
				if (variant !== undefined) {
					throw new Error(`${variant} is inside ${rule}, which is ${what}, spelt in another case on the Windows drive ${drive}, where names ignore case; spell them alike`);
				}
			}
		}
		return {
			grants,
			deny,
			readOnly,
			toolPaths,
			toolWritePaths,
			keychain: config.keychain === true ? keychains : undefined,
			shellEnv: Object.fromEntries(Object.entries(shellEnv as Record<string, string>).map(([name, value]) => [name, expandHome(value)])),
			scratch,
			shell,
			shellUser: config.shellUser as string | undefined,
			wsl,
			skipped,
			summary: { folders: folders.map(({ path, access, note }) => ({ path, access, ...(note !== undefined && { note }) })) },
		};
	} catch (error) {
		return denyAll(`${file}: ${error instanceof Error ? error.message : error}`, stateDir, host);
	}
}

/**
 * Read-only grants strictly nested inside a read-write grant: under most-specific-grant-wins, these stay read-only even
 * though an ancestor folder is writable, and their ancestor directories must be pinned so they cannot be renamed away.
 */
function nestedReadOnlyGrants(policy: AccessPolicy): string[] {
	const drives = driveRoots(policy.wsl);
	const writable = policy.grants.filter((grant) => grant.write);
	return policy.grants
		.filter(
			(grant) =>
				!grant.write &&
				!writable.some((same) => same.path === grant.path) &&
				writable.some((parent) => parent.path !== grant.path && within(grant.path, parent.path) && reaches(parent.path, grant.path, drives)),
		)
		.map((grant) => grant.path);
}

/** Why `path` may not be used for `mode`, or undefined when it may. `path` must be absolute. */
export function denial(policy: AccessPolicy, path: string, mode: "read" | "write", file: string): string | undefined {
	const real = canonical(path);
	const shown = path === real ? path : `${path} (${real})`;
	if (policy.deny.some((root) => within(real, root))) return `${shown} is protected; the agent cannot access it`;
	// Before the temp folders, which these may be in.
	if (mode === "write" && policy.readOnly.some((root) => within(real, root))) return `${shown} is read-only for the agent (the runner's own files, or programs the user's session starts outside its sandbox)`;
	if (mode === "write" && policy.git !== undefined && gitOwned(policy.git, real)) return `${shown} is one of git's own files, read-only for the agent in the user's folders: git would run what is in it outside the sandbox`;
	if (policy.scratch.some((root) => within(real, root))) return undefined;
	const drives = driveRoots(policy.wsl);
	const grants = policy.grants.filter((grant) => within(real, grant.path) && reaches(grant.path, real, drives));
	if (grants.length === 0) {
		if (policy.summary.error) return `${shown} is not accessible: ${policy.summary.error}`;
		if (policy.shell === "container") {
			return `${shown} is outside the folders this cloud machine has (${policy.summary.folders.map((f) => f.path).join(", ")})`;
		}
		const drive = windowsDriveOf(real, drives);
		if (drive !== undefined) {
			return `${shown} is on the Windows drive ${drive}, which the agent may use only where the drive or a folder on it is granted by name; the user can add one to ${file}`;
		}
		return `${shown} is outside the folders granted to the agent; the user can add it to ${file}`;
	}
	// Most-specific grant wins: a narrower "read" grant inside a "read-write" parent keeps that subfolder read-only.
	const maxLen = Math.max(...grants.map((grant) => grant.path.length));
	const specific = grants.filter((grant) => grant.path.length === maxLen);
	if (mode === "write" && !specific.some((grant) => grant.write)) return `${shown} is read-only for the agent (granted "read" in ${file})`;
	return undefined;
}

/**
 * A protected, read-only or granted path inside `path`, or a granted folder that is `path` itself, which moving or
 * deleting `path` would carry out from under its rule (the rules name paths, so after `mv project elsewhere`,
 * `elsewhere/private` would no longer be denied).
 */
export function protectedInside(policy: AccessPolicy, path: string): string | undefined {
	const real = canonical(path);
	const inside = [...policy.deny, ...policy.readOnly, ...(policy.git ? guardedPaths(policy.git) : []), ...policy.grants.map((grant) => grant.path), ...policy.toolWritePaths].find((root) => root !== real && within(root, real));
	// A granted file may go: programs save one by replacing it.
	return inside ?? (policy.grants.some((grant) => grant.path === real) && pathKind(real) === "dir" ? real : undefined);
}

/** SBPL string literal. */
const sb = (path: string) => JSON.stringify(path);

/**
 * The macOS sandbox profile for shell commands (and, with `extraReads`, for the file helper). Later rules override
 * earlier ones: every read is denied, then system folders, granted folders, tool paths, and the temp dirs are opened,
 * then protected paths are closed again. Writes are denied except in read-write grants and the temp dirs, never allowed
 * in read-only paths, and a folder holding a protected or read-only path cannot itself be moved or deleted. Nor can a
 * granted folder, or one holding it, and no symlink can take its place: the next policy would follow it. Commands that
 * hand work to a process outside the sandbox (AppleScript, `open`, launchd, the keychain CLI) are refused, and the
 * keychain service cannot be reached: reading it
 * is IPC, not a file read, and git's credential helper would otherwise hand out saved passwords. `keychain` lifts the
 * keychain rules (claude keeps its sign-in there, and reads it with the CLI).
 *
 * The file helper's profile leaves out what only commands get (`toolWritePaths`, the keychain): the helper serves the
 * file methods, which may use the grants and nothing more, even when a path is swapped after the runner's check.
 */
export function seatbeltProfile(policy: AccessPolicy, extraReads: readonly string[] = []): string {
	const readable = [
		...policy.grants.map((grant) => grant.path),
		...policy.toolPaths,
		...policy.toolWritePaths,
		...(policy.keychain !== undefined ? [policy.keychain] : []),
		...policy.scratch,
		...extraReads,
	];
	const ancestors = new Set<string>(SYSTEM_LINKS);
	for (const path of [...readable, ...SYSTEM_READ]) {
		for (let dir = dirname(path); ; dir = dirname(dir)) {
			ancestors.add(dir);
			if (dir === "/") break;
		}
	}
	const writable = [...policy.grants.filter((grant) => grant.write).map((grant) => grant.path), ...policy.toolWritePaths, ...policy.scratch];
	const nestedReadOnly = nestedReadOnlyGrants(policy);
	// Folders between a writable root and a protected or read-only path inside it: entries may be added to them, but they
	// stay put.
	const holders = new Set<string>();
	for (const denied of [...policy.deny, ...policy.readOnly, ...nestedReadOnly]) {
		for (let dir = dirname(denied); dir !== denied && writable.some((root) => within(dir, root)); dir = dirname(dir)) {
			holders.add(dir);
			if (dir === "/") break;
		}
	}
	// What the next policy finds its folders by: each, and those above it that commands may write, the temp folders among
	// them. In a folder commands write only a directory has to stay: programs save a file by replacing it, and `planted`
	// catches a symlink swapped in there.
	const inside = (dir: string) => writable.some((root) => within(dir, root));
	const pinned = new Set<string>();
	const fixed = new Set<string>();
	for (const root of [...policy.grants.map((grant) => grant.path), ...policy.toolWritePaths, ...policy.scratch]) {
		pinned.add(root);
		if (!inside(dirname(root))) fixed.add(root);
		for (let dir = dirname(root); dir !== "/" && inside(dir); dir = dirname(dir)) pinned.add(dir);
	}
	// Emit grant write rules parent-before-child so Seatbelt's last-matching-rule semantics enforce most-specific-grant-wins.
	const orderedGrants = [...policy.grants].sort((a, b) => a.path.length - b.path.length || Number(a.write) - Number(b.write));
	const grantWriteRules: string[] = [];
	for (const grant of orderedGrants) {
		if (grant.write) grantWriteRules.push(`(allow file-write* (subpath ${sb(grant.path)}))`);
		else if (nestedReadOnly.includes(grant.path)) grantWriteRules.push(`(deny file-write* (subpath ${sb(grant.path)}))`);
	}
	const baseWritable = [...policy.toolWritePaths, ...policy.scratch];
	const lines = [
		"(version 1)",
		"(allow default)",
		"(deny appleevent-send)",
		`(deny process-exec (literal "/usr/bin/osascript") (literal "/usr/bin/open") (literal "/bin/launchctl")${policy.keychain ? "" : ' (literal "/usr/bin/security")'})`,
		...(policy.keychain
			? []
			: ['(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.security.keychaind"))']),
		"(deny file-read*)",
		`(allow file-read* (literal "/") ${SYSTEM_READ.map((path) => `(subpath ${sb(path)})`).join(" ")})`,
		// Directory entries along the way, so `cd`, realpath, and getcwd work; not their contents.
		`(allow file-read-metadata ${[...ancestors].map((dir) => `(literal ${sb(dir)})`).join(" ")})`,
		// An allow with no filter would allow everything, so an empty list adds no rule.
		...(readable.length > 0 ? [`(allow file-read* ${readable.map((path) => `(subpath ${sb(path)})`).join(" ")})`] : []),
		"(deny file-write*)",
		`(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/") (regex #"^/dev/ttys"))`,
		...grantWriteRules,
		...(baseWritable.length > 0 ? [`(allow file-write* ${baseWritable.map((path) => `(subpath ${sb(path)})`).join(" ")})`] : []),
	];
	if (pinned.size > 0) {
		// Not every write, as for the holders: `tar` and `rsync` set the times and mode of the folder they fill.
		const names = (paths: ReadonlySet<string>) => [...paths].map((path) => `(literal ${sb(path)})`).join(" ");
		if (fixed.size > 0) lines.push(`(deny file-write-unlink ${names(fixed)})`);
		for (const [what, type] of [["unlink", "DIRECTORY"], ["create", "SYMLINK"]]) lines.push(`(deny file-write-${what} (require-all (vnode-type ${type}) (require-any ${names(pinned)})))`);
	}
	if (holders.size > 0) lines.push(`(deny file-write* ${[...holders].map((dir) => `(literal ${sb(dir)})`).join(" ")})`);
	if (policy.readOnly.length > 0) lines.push(`(deny file-write* ${policy.readOnly.map((path) => `(subpath ${sb(path)})`).join(" ")})`);
	if (policy.git !== undefined) lines.push(...guardRules(policy.git));
	// Only the keychains' own entry matches: the policy refuses the keychain when another protected path overlaps it.
	const denied = policy.deny.filter((path) => path !== policy.keychain);
	if (denied.length > 0) lines.push(`(deny file-read* file-write* ${denied.map((path) => `(subpath ${sb(path)})`).join(" ")})`);
	return `${lines.join("\n")}\n`;
}

/**
 * System folders commands read on Linux: binaries and libraries (on merged-/usr distros /bin, /sbin and /lib* are
 * links into /usr, recreated as links), and add-on software under /opt.
 */
const LINUX_SYSTEM_READ = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/opt"];

/**
 * The parts of /etc commands need: the loader cache, DNS, TLS roots, users and groups, time zone and locale, and
 * Debian's alternatives (where `editor` or `java` point). Bound through their links, so /etc/resolv.conf still works
 * when it points into /run, which is not mounted.
 */
const LINUX_ETC_READ = [
	"/etc/ld.so.cache",
	"/etc/ld.so.conf",
	"/etc/ld.so.conf.d",
	"/etc/alternatives",
	"/etc/resolv.conf",
	"/etc/hosts",
	"/etc/host.conf",
	"/etc/gai.conf",
	"/etc/nsswitch.conf",
	"/etc/services",
	"/etc/protocols",
	"/etc/passwd",
	"/etc/group",
	"/etc/ssl",
	"/etc/ca-certificates",
	"/etc/pki",
	"/etc/crypto-policies",
	"/etc/localtime",
	"/etc/timezone",
	"/etc/locale.conf",
	"/etc/default/locale",
	"/etc/os-release",
	"/etc/mime.types",
	"/etc/gitconfig",
];

/**
 * Variables naming ways out of the sandbox: the session bus (systemd-run reaches an unconfined shell through it), the
 * display, agents and the runtime folder. Their sockets are masked or not mounted (`linuxRuntimeDeny`), and abstract
 * ones (X11's, a dbus-launch bus) belong to the host's network namespace, which commands are not in, so they would only
 * mislead; the rest is the environment Seatbelt commands get (already without credential-like variables). On WSL, the
 * interop server's socket (WSL_INTEROP) and the variables only Windows programs read or that send tools to Windows
 * (WSLENV, the distro's name, which `wslview`-style helpers look for, and WSLg's audio server); harmless elsewhere.
 */
const LINUX_DROP_ENV = [
	"DBUS_SESSION_BUS_ADDRESS",
	"DBUS_SYSTEM_BUS_ADDRESS",
	"SSH_AUTH_SOCK",
	"SSH_AGENT_PID",
	"GPG_AGENT_INFO",
	"GNOME_KEYRING_CONTROL",
	"XDG_RUNTIME_DIR",
	"DISPLAY",
	"WAYLAND_DISPLAY",
	"XAUTHORITY",
	"SESSION_MANAGER",
	"NOTIFY_SOCKET",
	"WSL_INTEROP",
	"WSLENV",
	"WSL_DISTRO_NAME",
	"WSL2_GUI_APPS_ENABLED",
	"PULSE_SERVER",
];

/** What is at a path, without following a final link: how the bubblewrap arguments mount or mask it. */
export type PathKind = "dir" | "file" | "missing" | { readonly symlink: string };

export function pathKind(path: string): PathKind {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) return { symlink: readlinkSync(path) };
		return stat.isDirectory() ? "dir" : "file";
	} catch {
		return "missing";
	}
}

export type BwrapOptions = {
	/** Read-only paths beyond the policy's (node and the runner's code, for the file helper). */
	readonly extraReads?: readonly string[];
	/** The host folder mounted at every temp dir no grant covers: private to the agent, shared by its processes. */
	readonly tmp: string;
	/** The working directory inside; the shell wrapper passes its own. */
	readonly chdir?: string;
	readonly kind?: (path: string) => PathKind;
	/** Missing protected paths the runner could not create (so commands cannot either): bubblewrap could not mask them. */
	readonly uncreatable?: ReadonlySet<string>;
	/**
	 * Set when pasta runs bubblewrap inside the network namespace it made (`pastaArgs`): bubblewrap keeps that one, and
	 * commands get the resolv.conf pointing at pasta's DNS forwarder, and the user's own ids (pasta's namespace maps the
	 * user to root). Without it, commands get a network namespace of their own with only loopback.
	 */
	readonly pasta?: { readonly resolvConf: string; readonly uid: number; readonly gid: number };
	/**
	 * A descriptor bubblewrap reads a seccomp filter from (`vsockFilter`, on WSL 2), applied to the program it runs. The
	 * caller opens it (`shellCommand`).
	 */
	readonly seccomp?: number;
	/**
	 * Keep the host's network namespace: only for the file helper, which runs the runner's own code (no command of the
	 * agent's) and uploads and downloads notes media and files to URLs the Worker gives. Its IPC channel to the runner is
	 * a descriptor pasta would not pass on.
	 */
	readonly hostNetwork?: boolean;
};

/** A host folder bound in, or (`hide`) an empty folder over a Windows drive that a mount above it would show. */
type Mount = { readonly source: string; readonly path: string; readonly write: boolean; readonly hide?: boolean };

const depth = (path: string) => (path === "/" ? 0 : path.split("/").length - 1);

/**
 * The bubblewrap arguments (before `--` and the program) for shell commands, or with `extraReads` the file helper, on
 * Linux: the same policy as `seatbeltProfile`. The new root holds only what is mounted: system folders read-only,
 * grants and tool paths read-only or read-write, and the temp dirs. Mounts go parents first, as a later mount hides
 * what is under it; a read-only grant inside a read-write grant is bound read-only over itself (most-specific grant
 * wins, as in `denial`), while read-only tool paths and `extraReads` inside another bound host folder are left to it
 * (under a read-only mount bubblewrap could not create the mount point). Protected paths are masked last so they beat
 * every grant: an empty read-only folder over a folder,
 * /dev/null over a file. A missing one inside a read-write mount is masked too (bubblewrap leaves an empty folder on the
 * user's disk for it), or commands could create it; one only under read-only mounts cannot be created, and the runner
 * reloads when it appears. The runner's read-only paths inside a read-write mount are bound read-only over themselves,
 * before the masks; so are git's own files (`AccessPolicy.git`). A folder holding a protected, read-only or read-write granted path is mounted over itself: a mount
 * point cannot be renamed or removed, which keeps the path where its rule names it.
 *
 * Every namespace is the sandbox's own, the network's too: pasta's (`options.pasta`), or one with only loopback. The
 * host's (`hostNetwork`, the file helper's) would let commands reach its loopback services and its abstract sockets
 * (X11's, which takes keystrokes).
 * `--new-session` keeps commands from pushing keystrokes into the runner's terminal. `keychain` means nothing here.
 *
 * On WSL a mount does not reach into a Windows drive below it (`reaches`): a drive under a grant of `/` or `/mnt` gets
 * an empty folder over it, made read-only once the grants inside it that name a folder on it are mounted there.
 */
export function bwrapArgs(policy: AccessPolicy, options: BwrapOptions): string[] {
	const kind = options.kind ?? pathKind;
	const args = ["--unshare-user-try", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try"];
	if (options.pasta !== undefined) args.push("--uid", String(options.pasta.uid), "--gid", String(options.pasta.gid));
	else if (!options.hostNetwork) args.push("--unshare-net");
	args.push("--die-with-parent", "--new-session");
	if (options.seccomp !== undefined) args.push("--seccomp", String(options.seccomp));
	for (const name of LINUX_DROP_ENV) args.push("--unsetenv", name);
	const drives = policy.wsl?.drives ?? [];
	/** Whether `mount` shows `path`: under it, and not across into a Windows drive it does not name. */
	const covers = (mount: Mount, path: string) => within(path, mount.path) && reaches(mount.path, path, drives);
	const mounts: Mount[] = [];
	const add = (path: string, write: boolean, source = path) => mounts.push({ source, path, write });
	for (const path of LINUX_SYSTEM_READ) {
		const found = kind(path);
		if (typeof found === "object") args.push("--symlink", found.symlink, path);
		else if (found !== "missing") add(path, false);
	}
	for (const path of LINUX_ETC_READ) {
		if (path === "/etc/resolv.conf" && options.pasta !== undefined) add(path, false, options.pasta.resolvConf);
		else if (kind(path) !== "missing") add(path, false);
	}
	// A grant or tool path inside a protected path is not mounted: the protected path beats it, as in `denial` (and in
	// Seatbelt, whose deny rules come last). Masks only cover what is under a mount, never a mount inside them.
	const open = (path: string) => !policy.deny.some((denied) => within(path, denied));
	for (const grant of policy.grants) if (open(grant.path)) add(grant.path, grant.write);
	for (const path of policy.toolPaths) if (open(path)) add(path, false);
	for (const path of options.extraReads ?? []) add(path, false);
	for (const path of policy.toolWritePaths) if (open(path)) add(path, true);
	// Temp dirs are writable whatever the grants say; only a grant naming one shares the host's (and its sockets), not
	// one of `/`.
	for (const path of policy.scratch) {
		if (policy.grants.some((grant) => grant.path === path)) add(path, true);
		else add(path, true, options.tmp);
	}
	const shared = (mount: Mount) => mount.write && mount.source === mount.path;
	const allNestedReadOnly = nestedReadOnlyGrants(policy).filter(open);
	const nestedReadOnlyExisting = allNestedReadOnly.filter((path) => kind(path) === "dir" || kind(path) === "file");
	// A missing read-only grant inside a writable parent must still be bounded read-only (as an empty read-only tmpfs,
	// matching missing protected paths), or commands would inherit write access from the parent and create it.
	const nestedReadOnlyMissing = allNestedReadOnly.filter(
		(path) =>
			kind(path) === "missing" &&
			!options.uncreatable?.has(path) &&
			![...policy.scratch, "/run", "/var/run"].some((root) => within(path, root)),
	);
	const nestedReadOnlyLinks = allNestedReadOnly.filter((path) => typeof kind(path) === "object");
	const nestedReadOnly = [...nestedReadOnlyExisting, ...nestedReadOnlyMissing];
	/** Whether `path` is writable after accounting for narrower read-only grants inside writable parents. */
	const effectivelyWritable = (path: string) => {
		const rwMounts = mounts.filter((mount) => shared(mount) && covers(mount, path));
		if (rwMounts.length === 0) return false;
		const deepestRw = Math.max(...rwMounts.map((mount) => mount.path.length));
		return !nestedReadOnly.some((ro) => within(path, ro) && reaches(ro, path, drives) && ro.length > deepestRw);
	};
	// A missing path is masked where commands could create it, in a host folder they write; root's folders and the
	// temp dirs are left alone, as bubblewrap could not make the mount point there (or would leave it in /tmp).
	const maskable = (path: string) =>
		kind(path) !== "missing" ||
		(!options.uncreatable?.has(path) &&
			effectivelyWritable(path) &&
			![...policy.scratch, "/run", "/var/run"].some((root) => within(path, root)));
	// Masks: protected paths that can be seen, the outermost only (nothing can be mounted inside a mask).
	const masks = [...new Set(policy.deny)]
		.filter((path) => mounts.some((mount) => covers(mount, path)) && maskable(path))
		.filter((path, _, all) => !all.some((other) => other !== path && within(path, other)));
	// The runner's own read-only paths that commands could write: each inside a folder they write, and each folder they
	// write inside one (a read-write grant there), bound read-only over itself after the binds. A missing one has a
	// placeholder by now (`denyPlaceholders`), unless the runner could not create it, and then commands cannot either.
	// A symlink cannot be mounted over: the folders holding it are pinned, but the link itself could be replaced. That is
	// safe for the runner's data folder, though pi-term's bundled bwrap and pasta are kept in it on Linux: the runner
	// refuses them when any folder on the way is a symlink (`bundledTool`), and runs only the bytes it checked, copied to
	// its state folder. A real data folder is bound read-only here from the next start.
	const readOnly = [...new Set(policy.readOnly)].filter((path) => !masks.some((mask) => within(path, mask)));
	const writableInside = mounts.filter((mount) => shared(mount) && readOnly.some((root) => within(mount.path, root))).map((mount) => mount.path);
	const kept = [...new Set([...readOnly.filter(effectivelyWritable), ...writableInside])]
		.filter((path) => {
			const found = kind(path);
			return found === "dir" || found === "file";
		})
		.sort((a, b) => depth(a) - depth(b));
	const links = readOnly.filter((path) => typeof kind(path) === "object" && effectivelyWritable(path));
	const activeNestedReadOnly = nestedReadOnlyExisting.filter((path) => !masks.some((mask) => within(path, mask)));
	const maskedNestedReadOnly = nestedReadOnlyMissing.filter((path) => !masks.some((mask) => within(path, mask)));
	const linkNestedReadOnly = nestedReadOnlyLinks.filter((path) => !masks.some((mask) => within(path, mask)));
	// A granted folder is a mount point itself; those above it, in another one, are not yet.
	const writableRoots = mounts.filter(shared).map((mount) => mount.path);
	for (const pinned of [...writableRoots, ...masks, ...kept, ...links, ...activeNestedReadOnly, ...maskedNestedReadOnly, ...linkNestedReadOnly]) {
		for (let dir = dirname(pinned); mounts.some((mount) => shared(mount) && covers(mount, dir)); dir = dirname(dir)) {
			if (effectivelyWritable(dir)) add(dir, true);
			if (dir === "/") break;
		}
	}
	const git = policy.git ?? { dirs: [], files: [], pins: [] };
	// Only here, past what compares each mount with every other: there may be hundreds.
	for (const pin of git.pins) add(pin, true);
	// Drives a mount above would show, each a folder (a file or link at a letter is no drive's mount point) not already
	// under a mask, which hides it with everything else there.
	const hidden = drives.filter(
		(drive) =>
			kind(drive) === "dir" &&
			!masks.some((mask) => within(drive, mask)) &&
			!mounts.some((mount) => mount.path === drive) &&
			mounts.some((mount) => within(drive, mount.path)),
	);
	for (const drive of hidden) mounts.push({ source: "", path: drive, write: false, hide: true });
	for (const missingRo of maskedNestedReadOnly) mounts.push({ source: "", path: missingRo, write: false, hide: true });
	const byPath = new Map<string, Mount>();
	for (const mount of mounts) {
		const seen = byPath.get(mount.path);
		if (seen === undefined || (mount.write && !seen.write) || (mount.hide && !seen.write)) byPath.set(mount.path, mount);
	}
	const nestedReadOnlySet = new Set(activeNestedReadOnly);
	// One missing inside a folder commands write is theirs to make through that folder. Bound too, it would be followed by
	// each command's bubblewrap, wherever a symlink an earlier command put there leads.
	const followed = (mount: Mount) =>
		shared(mount) && kind(mount.path) !== "dir" && kind(mount.path) !== "file" && mounts.some((other) => shared(other) && other.path !== mount.path && covers(other, mount.path));
	const ordered = [...byPath.values()]
		.filter((mount) => !followed(mount))
		.filter(
			(mount) =>
				mount.write ||
				mount.source !== mount.path ||
				nestedReadOnlySet.has(mount.path) ||
				!mounts.some((other) => other.source === other.path && other.path !== mount.path && covers(other, mount.path)),
		)
		.sort((a, b) => depth(a.path) - depth(b.path));
	for (const mount of ordered) {
		if (mount.hide) args.push("--tmpfs", mount.path);
		else args.push(mount.write ? "--bind-try" : "--ro-bind-try", mount.source, mount.path);
	}
	// After the binds, so a grant of `/` cannot replace them; before the masks, which may cover parts of them.
	args.push("--proc", "/proc", "--dev", "/dev");
	for (const path of kept) args.push("--ro-bind", path, path);
	// Tried only: the user may have deleted a repo since it was found.
	for (const path of guardedPaths(git)) args.push("--ro-bind-try", path, path);
	for (const denied of masks) {
		const found = kind(denied);
		if (found === "dir" || found === "missing") args.push("--tmpfs", denied, "--remount-ro", denied);
		else args.push("--ro-bind", "/dev/null", denied);
	}
	for (const path of [...hidden, ...maskedNestedReadOnly]) args.push("--remount-ro", path);
	// The new root is bubblewrap's own tmpfs, holding the mount points: read-only once they are made, so a write
	// outside the grants fails (as under Seatbelt) rather than landing in a folder that is gone when the command ends.
	// Not over a read-write grant of `/`, which is mounted there.
	if (!ordered.some((mount) => mount.path === "/" && mount.write)) args.push("--remount-ro", "/");
	if (options.chdir !== undefined) args.push("--chdir", options.chdir);
	return args;
}

/** The host's folders and files `args` (`bwrapArgs`) mount where they are. */
const boundBy = (args: readonly string[]) => args.filter((path, i) => /^--(ro-)?bind(-try)?$/.test(args[i - 1] ?? "") && args[i + 1] === path);

/** Always-denied names that are files, not folders. */
const DENY_FILES = new Set([".netrc", ".npmrc", ".git-credentials", ".Xauthority"]);

/**
 * Missing protected paths to create as placeholders, so bubblewrap masks them (and pins the folders holding them):
 * the always-denied ones in the home folder that a grant or tool path shows, as under a read-only mount only what
 * exists can be masked and a credential created later (`gh auth login`) would be readable until the policy reloads;
 * and any inside a read-write grant or tool path, which commands could otherwise create (with its parent, then move
 * away). Not under root's folders or the temp dirs. Masked, a placeholder stays empty to commands while the user's own
 * tools fill it. Names with an extension, and the known credential files, are files. Also the read-only folders inside a
 * read-write grant or tool path, so commands cannot create them and fill them first. Not a missing `pt`: a folder in
 * its place would stop its install, which replaces whatever is there and trusts none of it.
 */
export function denyPlaceholders(
	policy: AccessPolicy,
	builtIn: readonly string[],
	homeDir = home,
	kind: (path: string) => PathKind = pathKind,
): { readonly path: string; readonly file: boolean }[] {
	const seen = [...policy.grants.map((grant) => grant.path), ...policy.toolPaths, ...policy.toolWritePaths];
	const writable = [...policy.grants.filter((grant) => grant.write).map((grant) => grant.path), ...policy.toolWritePaths];
	// On WSL, only where the root reaches: never on a drive a grant of / or /mnt stops at.
	const drives = driveRoots(policy.wsl);
	const under = (path: string, root: string) => within(path, root) && reaches(root, path, drives);
	const visible = (path: string) => builtIn.includes(path) && path !== homeDir && within(path, homeDir) && seen.some((root) => under(path, root));
	const creatable = (path: string) =>
		writable.some((root) => under(path, root)) && ![...policy.scratch, "/run", "/var/run"].some((root) => within(path, root));
	const denied = [...new Set(policy.deny)]
		.filter((path) => (visible(path) || creatable(path)) && kind(path) === "missing")
		.map((path) => {
			const name = path.slice(path.lastIndexOf("/") + 1);
			return { path, file: DENY_FILES.has(name) || name.slice(1).includes(".") };
		});
	const kept = [...new Set(policy.readOnly)]
		.filter((path) => creatable(path) && kind(path) === "missing" && basename(path) !== basename(PT_LAUNCHER) && !denied.some((other) => other.path === path))
		.map((path) => ({ path, file: false }));
	const nested = [...new Set(nestedReadOnlyGrants(policy))]
		.filter(
			(path) =>
				creatable(path) &&
				kind(path) === "missing" &&
				!denied.some((other) => other.path === path) &&
				!kept.some((other) => other.path === path),
		)
		.map((path) => ({ path, file: false }));
	return [...denied, ...kept, ...nested];
}

/**
 * On Linux, an empty `hooks` in the repos that have none, for bubblewrap to hold: it changes nothing for git. Never a
 * `config`: without one it is no repo. Returns why one could not be made.
 */
export function gitPlaceholders(git: Pick<GitGuards, "dirs"> | undefined): string | undefined {
	for (const dir of git?.dirs ?? []) {
		try {
			if (pathKind(dir) === "dir" && pathKind(join(dir, "hooks")) === "missing") mkdirSync(join(dir, "hooks"));
		} catch (error) {
			// What the runner may not create, commands may not either, and the user may have made or deleted it by now.
			if (["EEXIST", "ENOENT", "EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
			return `cannot hold git's own files in ${dir}: ${error instanceof Error ? error.message : error}`;
		}
	}
	return undefined;
}

/**
 * On Linux, files that say what is so without them, in the repos that have none, while commands run: bubblewrap can't
 * keep a missing file from being made. A `commondir` that names its own folder (an empty one breaks git), and an empty
 * `config.worktree`, which git reads once `git sparse-checkout` was used. Gone again after (`releaseGitFiles`), as they
 * are the user's repos, and the first makes one look like a linked worktree to some tools.
 */
const heldFiles = (git: Pick<GitGuards, "dirs" | "files"> | undefined): [string, string][] => [
	...(git?.dirs ?? []).flatMap((dir): [string, string][] => [
		[join(dir, "commondir"), ".\n"],
		[join(dir, "config.worktree"), ""],
	]),
	// A linked worktree's.
	...(git?.files ?? []).filter((path) => basename(path) === "config.worktree").map((path): [string, string] => [path, ""]),
];

export function holdGitFiles(git: Pick<GitGuards, "dirs" | "files"> | undefined): void {
	for (const [path, text] of heldFiles(git)) {
		try {
			writeFileSync(path, text, { flag: "wx" });
		} catch {
			// There already, or not for commands to make either.
		}
	}
}

export function releaseGitFiles(git: Pick<GitGuards, "dirs" | "files"> | undefined): void {
	for (const [path, text] of heldFiles(git)) {
		try {
			const stat = lstatSync(path, { throwIfNoEntry: false });
			if (stat?.isFile() && stat.size === text.length && readFileSync(path, "utf8") === text) rmSync(path);
		} catch {
			// In a folder that is closed now: the next look finds it (`AccessControl.guard`).
		}
	}
}

/** The runner's working directory, canonical, or nothing if it is gone. */
function workingDirectory(): string | undefined {
	try {
		return canonical(process.cwd());
	} catch {
		return undefined;
	}
}

/**
 * How the kernel resolves `path`: where it really is (`real`), and every symlink on the way (`links`), each at its own
 * real place (the real folder holding it, and its name). Or nothing, if part of it is missing (unless `missing`, which
 * takes such a part as it is named), cannot be read, or loops.
 */
export function symlinkHops(path: string, missing = false): { readonly real: string; readonly links: readonly string[] } | undefined {
	const links: string[] = [];
	let pending = path.split("/").filter(Boolean);
	let real = "/";
	try {
		while (pending.length > 0) {
			const part = pending.shift() as string;
			if (part === ".") continue;
			if (part === "..") {
				real = dirname(real);
				continue;
			}
			const next = join(real, part);
			if (!lstatSync(next, { throwIfNoEntry: !missing })?.isSymbolicLink()) {
				real = next;
				continue;
			}
			// The kernel gives up after 40.
			if (links.push(next) > 40) return undefined;
			const target = readlinkSync(next);
			if (target.startsWith("/")) real = "/";
			pending = [...target.split("/").filter(Boolean), ...pending];
		}
	} catch {
		return undefined;
	}
	return { real, links };
}

/**
 * Whether anyone but `owners` (root, by default) could change what is at `place`: it, or a folder anywhere above it,
 * is owned by someone else or writable by group or others (a sticky folder excepted: others may add entries there, but
 * not rename root's). Something it cannot read counts as changeable.
 */
function changeable(place: string, owners: readonly number[]): boolean {
	const parts = place.split("/").filter(Boolean);
	let path = "/";
	try {
		for (let i = -1; i < parts.length; i++) {
			if (i >= 0) path = join(path, parts[i]);
			const stat = lstatSync(path);
			if (!owners.includes(stat.uid)) return true;
			// A symlink's own mode means nothing; its folder's (checked above) decides who can replace it.
			if (stat.isSymbolicLink()) continue;
			const sticky = stat.isDirectory() && (stat.mode & 0o1000) !== 0;
			if ((stat.mode & 0o022) !== 0 && !sticky) return true;
		}
	} catch {
		return true;
	}
	return false;
}

/**
 * The folders commands may write under `policy`: its read-write grants, `toolWritePaths` and the temp dirs (`scratch`;
 * a grant naming one shares the host's with commands, read-write, whatever its access says). A program the runner
 * runs outside the sandbox is never taken from one this user could change (`findProgram`).
 */
export function commandWritable(policy: Pick<AccessPolicy, "grants" | "toolWritePaths" | "scratch">): string[] {
	return [...new Set([...policy.grants.filter((grant) => grant.write).map((grant) => grant.path), ...policy.toolWritePaths, ...policy.scratch])].sort();
}

/** Who may own a system program the runner runs, and every folder above it: root. */
const SYSTEM_OWNERS: readonly number[] = [0];

/**
 * A program on this machine: on the PATH, else where distributions put it. The runner runs it outside the sandbox (the
 * probes, then as the sandbox's launcher), so the decision covers every place exec would go through: the PATH folder's
 * real path, each symlink on the way and the file it ends at (`symlinkHops`).
 *
 * Each of those, and every folder above it, must be root's and writable by no one else (`changeable`; `owners` is for
 * tests). Commands run as this user, so they cannot have written such a file at any time, whatever the grants were
 * then: a ~/.cargo/bin/bwrap of the user's is never taken, even after the grant that let commands write it is removed.
 * None may be in the working directory (`cwd`), where a command in a granted folder could put one, as Codex does: so no
 * relative or empty PATH entry, nor one inside it (the repo's node_modules/.bin), nor a link elsewhere that leads there
 * or a link there that leads elsewhere. A working directory of / rules nothing out. Nor in a folder commands may write
 * (`writable`, `commandWritable`) when the runner is one of `owners` (it runs as root, say): only then could a command
 * change what passed the check above. Otherwise a grant of / or /usr leaves root's /usr/bin as it was, out of commands'
 * reach, and its programs are still taken. On WSL (`wsl`), none on a Windows
 * drive: DrvFs marks every file there executable, so any file of that name in a Windows folder on the PATH (WSL appends
 * them), or in a granted one, would do. With every place on the way out of commands' reach, running the path found runs
 * the file checked; it keeps its own name, which pasta reads (a `pasta` link to `passt` runs as pasta). A folder of that
 * name is skipped. `refused` collects each copy that is there but not taken, with why, for the refusal and the log.
 */
function findProgram(
	name: string,
	path: string,
	wsl?: Pick<WslInfo, "drives" | "automountRoot">,
	cwd = workingDirectory(),
	writable: readonly string[] = [],
	owners: readonly number[] = SYSTEM_OWNERS,
	refused?: string[],
): string | undefined {
	const dirs = path.split(delimiter).filter((dir) => dir.startsWith("/"));
	const here = cwd === undefined ? undefined : canonical(cwd);
	// Commands run as this user: they can change a place the check below passes only when this user is one of its owners.
	const mine = owners.includes(process.getuid?.() ?? 0);
	for (const candidate of new Set([...dirs.map((dir) => join(dir, name)), `/usr/bin/${name}`])) {
		const hops = symlinkHops(candidate);
		if (hops === undefined) continue;
		try {
			if (!statSync(hops.real).isFile()) continue;
			accessSync(hops.real, constants.X_OK);
		} catch {
			// Not here.
			continue;
		}
		const places = [...hops.links, hops.real];
		const why =
			here !== undefined && here !== "/" && places.some((place) => within(place, here))
				? "it is in the runner's working directory"
				: wsl !== undefined && places.some((place) => onWindowsDrive(place, wsl))
					? "it is on a Windows drive"
					: mine && places.some((place) => writable.some((root) => within(place, root)))
						? "it is in a folder commands may write"
						: places.some((place) => changeable(place, owners))
							? "it, or a folder above it, is not root's alone (owned by someone else, or writable by group or others)"
							: undefined;
		if (why === undefined) return candidate;
		refused?.push(`${candidate}: ${why}`);
	}
	return undefined;
}

/** bubblewrap on this machine (root's, not in the working directory or a folder commands may write; on WSL, not on a Windows drive). */
export const findBwrap = (path = process.env.PATH ?? "", wsl?: Pick<WslInfo, "drives" | "automountRoot">, cwd?: string, writable?: readonly string[], owners?: readonly number[]) =>
	findProgram("bwrap", path, wsl, cwd ?? workingDirectory(), writable, owners);

/** Where a sandbox program comes from: the machine's own (on the PATH or in /usr/bin), or pi-term's bundled copy. */
export type ToolOrigin = "system" | "bundled";
export type SandboxTool = { readonly path: string; readonly origin: ToolOrigin };

/** Where the copies of a sandbox program are looked for; the defaults are this machine's. */
export type ToolSources = {
	readonly path?: string;
	readonly wsl?: Pick<WslInfo, "drives" | "automountRoot">;
	readonly cwd?: string;
	/** The folders commands may write (`commandWritable`): no system copy is taken from one. */
	readonly writable?: readonly string[];
	/** Who may own a system copy and every folder above it (`findProgram`): root, unless a test says otherwise. */
	readonly owners?: readonly number[];
	/** install.sh's `--sandbox-tools` (`toolsChoice`): `system` never takes the bundled copy, `bundled` takes it first. */
	readonly choice?: ToolsChoice;
	/** Where the bundled copies run from once checked (`bundledTool`): a folder in the runner's state folder. */
	readonly runFrom?: string;
	/** pi-term's copy, once it passes its checks (`bundledTool`), or why not. */
	readonly bundled?: (tool: ToolName) => BundledTool;
};

/** Where the runner runs pi-term's checked copies from, in its state folder (`bundledTool`). */
export const bundledRunFrom = (stateDir: string) => join(stateDir, "sandbox", "tools");

/** `findProgram` with `sources`' PATH, working directory, Windows drives, command-writable folders and owners. */
const findIn = (sources: ToolSources) => (name: string, refused?: string[]) =>
	findProgram(name, sources.path ?? process.env.PATH ?? "", sources.wsl, sources.cwd ?? workingDirectory(), sources.writable, sources.owners, refused);

/**
 * The copies of `tool` to try, in order: the machine's own first (`findProgram`), then pi-term's bundled copy, as Codex
 * does (the other way round with `choice` "bundled"; the system's only with "system"). `skipped` says why the bundled
 * copy is not among them, when it is there but fails its checks (`unusable`) or is not there. `refused` names the
 * machine's copies that are there but not taken, each with why (`findProgram`).
 */
export function toolCandidates(
	tool: ToolName,
	sources: ToolSources = {},
): { readonly candidates: SandboxTool[]; readonly skipped?: string; readonly unusable?: boolean; readonly refused: readonly string[] } {
	const refused: string[] = [];
	const found = findIn(sources)(tool, refused);
	const system: SandboxTool[] = found === undefined ? [] : [{ path: found, origin: "system" }];
	const choice = sources.choice ?? "auto";
	if (choice === "system") return { candidates: system, skipped: `not used (${sandboxChoice("system")})`, refused };
	const runFrom = sources.runFrom;
	const fromState = (name: ToolName): BundledTool =>
		runFrom === undefined ? { reason: "not used without the runner's state folder to run it from", missing: true } : bundledTool(name, runFrom, { wsl: sources.wsl });
	const copy = (sources.bundled ?? fromState)(tool);
	if ("reason" in copy) return { candidates: system, skipped: copy.reason, unusable: copy.missing !== true, refused };
	if (sources.wsl !== undefined && onWindowsDrive(copy.path, sources.wsl)) return { candidates: system, skipped: `${copy.path} is on a Windows drive`, unusable: true, refused };
	const bundled: SandboxTool[] = [{ path: copy.path, origin: "bundled" }];
	return { candidates: choice === "bundled" ? [...bundled, ...system] : [...system, ...bundled], refused };
}

/**
 * The address commands send DNS queries to (their resolv.conf names only it): pasta forwards them to the host's
 * resolver, which may be on the host's loopback (systemd-resolved's 127.0.0.53) where commands cannot reach. Podman
 * uses the same link-local address.
 */
export const PASTA_DNS = "169.254.1.1";

/**
 * The flag that keeps the host's loopback from being mapped to an address commands can connect to, for the installed
 * pasta (its `--help`): `--no-map-gw` in older versions (Debian 12, Ubuntu 24.04), `--map-host-loopback none` in newer.
 */
export function pastaLoopback(help: string): string[] {
	return help.includes("--map-host-loopback") ? ["--map-host-loopback", "none"] : ["--no-map-gw"];
}

/**
 * pasta's flags, before `--` and bubblewrap: a new network namespace with outbound connections only (nothing forwarded
 * in, and of the host's loopback only `hostPorts`, which show up on the namespace's own: the runner's git proxy),
 * the host's loopback not mapped to an address (`loopback`, from `pastaLoopback`), DNS forwarded, and nothing logged
 * (the probe shows what goes wrong; commands' output should be only theirs).
 */
export function pastaArgs(loopback: readonly string[], hostPorts: readonly number[] = []): string[] {
	return [
		"--config-net",
		"--foreground",
		"--quiet",
		"--log-file",
		"/dev/null",
		"--tcp-ports",
		"none",
		"--udp-ports",
		"none",
		"--tcp-ns",
		hostPorts.length > 0 ? hostPorts.join(",") : "none",
		"--udp-ns",
		"none",
		...loopback,
		// Not `--dns` too: older versions forward to the first address it names.
		"--dns-forward",
		PASTA_DNS,
	];
}

/**
 * The resolv.conf commands see under pasta: the host's search domains and options, with pasta's forwarder as the only
 * nameserver.
 */
export function sandboxResolvConf(host: string | undefined): string {
	const kept = (host ?? "").split("\n").filter((line) => /^\s*(search|domain|options)\s/.test(line));
	return [`nameserver ${PASTA_DNS}`, ...kept.map((line) => line.trim())].join("\n") + "\n";
}

/**
 * How commands reach the internet: through pasta, started by `before` (`setpriv --pdeathsig KILL`, so it dies with the
 * runner, as bubblewrap does) with `pastaArgs(loopback)`, and then `through` (on pasta builds that also make a PID
 * namespace, `unshare --mount-proc`, so bubblewrap sees its own processes in /proc); or not at all.
 */
export type CommandNetwork =
	| {
			readonly ok: true;
			readonly pasta: string;
			readonly before: readonly string[];
			readonly loopback: readonly string[];
			readonly through: readonly string[];
	  }
	| { readonly ok: false; readonly reason: string };

/**
 * What the probe found: the bubblewrap commands run under (`tool`, its path again as `bwrap`) and how they reach the
 * network (with the pasta it runs as `pastaTool`), and `log`, one line for the runner's log saying which copies those
 * are and why. Or why there is no sandbox.
 */
export type SandboxProbe =
	| {
			readonly ok: true;
			readonly bwrap: string;
			readonly tool: SandboxTool;
			readonly network: CommandNetwork;
			readonly pastaTool?: SandboxTool;
			readonly log: string;
	  }
	| { readonly ok: false; readonly reason: string };

/** The AppArmor fix where it restricts user namespaces: the package runner/install.sh offers (packaging/pi-term-sandbox). */
const SANDBOX_PACKAGE =
	`install the pi-term-sandbox package (${SANDBOX_SETUP} prints the command; it needs sudo once), which pulls in Debian's bubblewrap and passt and adds AppArmor profiles letting only /usr/bin/bwrap and /usr/bin/pasta create one, without giving what they run capabilities. ` +
	"pi-term's bundled copies cannot help here: AppArmor allows only profiled programs, and a profile for a folder the user can write would lift the restriction for anything put there";

const NO_PASTA = `no network for commands: install passt (sudo apt install passt, or sudo dnf install passt), or run ${sandboxChoice("auto")}, which downloads pi-term's bundled pasta`;
/** `NO_PASTA`, or, when the machine has copies the runner does not take (`refused`, `findProgram`), which and why. */
const noPasta = (refused: readonly string[]) =>
	refused.length === 0 ? NO_PASTA : `no network for commands: the pasta on this machine is not used (${refused.join("; ")}); ${NO_PASTA.slice("no network for commands: ".length)}`;
/** With no bubblewrap the runner takes: `bwrapFailure`'s "not installed", or which copies are there and why not them. */
const noBwrap = (refused: readonly string[]) =>
	refused.length === 0
		? bwrapFailure(undefined, readSysctl)
		: `the bubblewrap on this machine is not used (${refused.join("; ")}): run ${sandboxChoice("auto")}, which downloads pi-term's bundled copy, or install bubblewrap from the system's packages (sudo apt install bubblewrap, or sudo dnf install bubblewrap)`;
const NO_SETPRIV = "no network for commands: setpriv (util-linux) is missing, so pasta would outlive the runner; install util-linux";
const NO_SETSID = "no network for commands: setsid (util-linux) is missing, needed to probe pasta safely; install util-linux";

/** Why pasta cannot run commands in a network namespace here, from its error output, with the fix. */
export function pastaFailure(stderr: string, sysctl: (name: string) => string | undefined): string {
	const lines = stderr.split("\n").map((line) => line.trim()).filter((line) => line && !/^Failed to send .* to syslog$/.test(line));
	const last = lines.at(-1) ?? "no error output";
	if (sysctl("kernel/apparmor_restrict_unprivileged_userns") === "1") {
		return (
			`no network for commands: pasta cannot create its namespace (${last}); AppArmor restricts user namespaces (Ubuntu 23.10 and later) and this pasta has no profile allowing one: ${SANDBOX_PACKAGE}`
		);
	}
	return `no network for commands: pasta cannot run them in a network namespace here: ${last}`;
}

/**
 * The environment the probes start pasta with: PATH alone. Nothing of the runner's own reaches pasta or the bubblewrap
 * it starts (no LD_PRELOAD or LD_LIBRARY_PATH, say, which a dynamically linked bwrap would load from).
 */
const pastaEnv = (): NodeJS.ProcessEnv => (process.env.PATH === undefined ? {} : { PATH: process.env.PATH });

/**
 * sh for the shell wrapper, before pasta: unsets every exported LD_* variable, GCONV_PATH and GLIBC_TUNABLES, which
 * make the dynamic loader or libc load code, so none reaches pasta, the bubblewrap it starts or the commands. Where
 * AppArmor restricts user namespaces, pasta starts bubblewrap through a profile transition that clears them anyway
 * (packaging/pi-term-sandbox: `Px`); this keeps them out everywhere else too. The variables the access config sets
 * (`shellEnv`) are exported after it, so one set there on purpose still reaches commands. It reads `export -p`, as sh
 * prints it (`export NAME=...`) and as bash does outside POSIX mode (`declare -x NAME=...`). A value of several lines
 * prints as several, and a later one may look like a variable whose name is none (`LD_FLAGS += -static`): only a
 * name is unset, as `unset` of anything else ends dash, and the wrapper with it.
 */
export const LOADER_SCRUB =
	"set -f; IFS='\n'; for v in $(export -p); do v=${v#export }; v=${v#declare -x }; case $v in LD_*=*|GCONV_PATH=*|GLIBC_TUNABLES=*) n=${v%%=*}; case $n in *[!A-Za-z0-9_]*) ;; *) unset \"$n\" ;; esac ;; esac; done; unset IFS v n; set +f\n";

/**
 * Runs a pasta probe to the end, with its output. When pasta cannot set up the namespace (no /dev/net/tun, AppArmor), it
 * exits, but the child it started stays, waiting, holding the output: so the probe gets a session of its own (killed
 * afterwards) and writes to a file, not to a pipe that would stay open.
 */
function probeRun(setsid: string, command: string, args: readonly string[]): { readonly status: number | null; readonly output: string } {
	const dir = mkdtempSync(join(tmpdir(), "pi-term-probe-"));
	const fd = openSync(join(dir, "output"), "w", 0o600);
	try {
		const result = spawnSync(setsid, [command, ...args], { stdio: ["ignore", fd, fd], timeout: 10_000, env: pastaEnv() });
		if (result.pid) {
			try {
				process.kill(-result.pid, "SIGKILL");
			} catch {
				// Nothing left.
			}
		}
		return { status: result.status, output: readFileSync(join(dir, "output"), "utf8") || result.error?.message || `exit code ${result.status}` };
	} finally {
		closeSync(fd);
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Between pasta and bubblewrap: the command's stderr is its stdout (`shellCommand`). */
const INTO_SANDBOX = ["/bin/sh", "-c", `exec "$@" 2>&1`, "sh"];

/** The descriptor bubblewrap reads the seccomp filter from: opened by the shell wrapper, inside pasta if it runs. */
const SECCOMP_FD = 3;

/** `INTO_SANDBOX`, also opening the seccomp filter for bubblewrap (pasta passes on no descriptor but the standard three). */
const intoSandbox = (seccomp: string | undefined) =>
	seccomp === undefined ? INTO_SANDBOX : ["/bin/sh", "-c", `f=$1; shift; exec "$@" 2>&1 ${SECCOMP_FD}<"$f"`, "sh", seccomp];

/**
 * Whether pasta (`pasta`, else the one `findProgram` finds) can run bubblewrap in a network namespace of its own: the
 * same composition as commands, checked by the exit status coming back. Some pasta builds (Debian 12's) also give the
 * command a PID namespace without its own /proc, where bubblewrap fails; `unshare --mount-proc` gives it one.
 */
export function probePasta(
	bwrap: string,
	empty: AccessPolicy,
	path = process.env.PATH ?? "",
	wsl?: Pick<WslInfo, "drives" | "automountRoot">,
	pasta = findProgram("pasta", path, wsl),
	find: (name: string) => string | undefined = (name) => findProgram(name, path, wsl),
): CommandNetwork {
	if (pasta === undefined) return { ok: false, reason: NO_PASTA };
	const setpriv = find("setpriv");
	if (setpriv === undefined) return { ok: false, reason: NO_SETPRIV };
	const setsid = find("setsid");
	if (setsid === undefined) return { ok: false, reason: NO_SETSID };
	const help = spawnSync(pasta, ["--help"], { encoding: "utf8", timeout: 10_000, env: pastaEnv() });
	const loopback = pastaLoopback(`${help.stdout ?? ""}${help.stderr ?? ""}`);
	const args = pastaArgs(loopback);
	const ids = { resolvConf: "/dev/null", uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
	const inner = [bwrap, ...bwrapArgs(empty, { tmp: "/", chdir: "/", pasta: ids }), "--", "/bin/sh", "-c", "exit 3"];
	const before = [setpriv, "--pdeathsig", "KILL"];
	const [command, ...prefix] = [...before, pasta];
	const run = (through: string[]) => probeRun(setsid, command, [...prefix, ...args, "--", ...INTO_SANDBOX, ...through, ...inner]);
	const direct = run([]);
	if (direct.status === 3) return { ok: true, pasta, before, loopback, through: [] };
	const unshare = find("unshare");
	if (unshare !== undefined) {
		const through = [unshare, "--mount", "--mount-proc"];
		if (run(through).status === 3) return { ok: true, pasta, before, loopback, through };
	}
	return { ok: false, reason: pastaFailure(direct.output, readSysctl) };
}

/**
 * The line the shell wrapper runs bash with, after its exports: bubblewrap with `args` in the directory it was started
 * in (without --chdir, bwrap falls back to home), inside pasta when commands have a network. pasta's own messages
 * (warnings about the host's IPv6 or nameservers, on every start) go nowhere, as they would otherwise read as the
 * command's; the probe reports what fails. pasta passes on no descriptor but the standard three, so bubblewrap and the
 * command write their errors to stdout: the tool result merges both streams anyway. With `seccomp` (a filter file;
 * `args` then name `SECCOMP_FD`), bubblewrap gets it open on that descriptor.
 */
export function shellCommand(
	bwrap: string,
	args: readonly string[],
	network: CommandNetwork | undefined,
	hostPorts: readonly number[] = [],
	seccomp?: string,
): string {
	const sandboxed = [quote(bwrap), ...args.map(quote), `--chdir "$(pwd -P)" -- /bin/bash "$@"`].join(" ");
	if (!network?.ok) return `exec ${sandboxed}${seccomp === undefined ? "" : ` ${SECCOMP_FD}<${quote(seccomp)}`}`;
	const pasta = [...network.before, network.pasta, ...pastaArgs(network.loopback, hostPorts), "--", ...intoSandbox(seccomp), ...network.through].map(quote).join(" ");
	return `exec 2>/dev/null ${pasta} ${sandboxed}`;
}

/**
 * sh for the shell wrapper on WSL: PATH without the Windows folders WSL appends to it, as `withoutWindowsPath` does
 * (platform.ts): their programs are Windows ones, which never run in the sandbox (interop is closed to it), and
 * commands would find `git.exe` or `code` there and fail in confusing ways. Empty entries (the working directory) go
 * too. An unset PATH is left unset, so bash uses its default.
 */
export function sandboxPathFilter(wsl: Pick<WslInfo, "drives" | "automountRoot">): string {
	const root = wsl.automountRoot === "/" ? "" : wsl.automountRoot;
	const patterns = ["''", ...wsl.drives.flatMap((drive) => [quote(drive), `${quote(drive)}/*`]), `${quote(root)}/[A-Za-z]`, `${quote(root)}/[A-Za-z]/*`];
	return (
		`if [ -n "\${PATH+set}" ]; then set -f; IFS=:; kept=; for entry in $PATH; do case $entry in ${patterns.join("|")}) ;; ` +
		`*) kept=\${kept:+$kept:}$entry ;; esac; done; unset IFS entry; set +f; PATH=$kept; unset kept; fi\n`
	);
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * Why bubblewrap cannot run, from its error output and the kernel settings that block user namespaces, with the fix.
 * `sysctl` reads one under /proc/sys.
 */
export function bwrapFailure(stderr: string | undefined, sysctl: (name: string) => string | undefined): string {
	if (stderr === undefined) {
		return `bubblewrap is not installed: run ${sandboxChoice("auto")}, which downloads pi-term's bundled copy (or sudo apt install bubblewrap, or sudo dnf install bubblewrap)`;
	}
	const first = stderr.trim().split("\n")[0] || "no error output";
	if (/permission denied|operation not permitted|no permissions|namespace/i.test(stderr)) {
		if (sysctl("kernel/apparmor_restrict_unprivileged_userns") === "1") {
			return (
				`AppArmor blocks the user namespaces bubblewrap needs (kernel.apparmor_restrict_unprivileged_userns=1, Ubuntu 23.10 and later): ${SANDBOX_PACKAGE}. ` +
				"For bubblewrap alone, Ubuntu's own profile does the same: " +
				"sudo cp /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/ && sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict " +
				"(an unconfined bwrap profile, or sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0, lifts the restriction for every program)"
			);
		}
		if (sysctl("kernel/unprivileged_userns_clone") === "0") {
			return "unprivileged user namespaces are off (kernel.unprivileged_userns_clone=0); turn them on: sudo sysctl kernel.unprivileged_userns_clone=1";
		}
		if (sysctl("user/max_user_namespaces") === "0") {
			return "user namespaces are off (user.max_user_namespaces=0); turn them on: sudo sysctl user.max_user_namespaces=15000";
		}
	}
	return `bubblewrap cannot start a sandbox here: ${first}`;
}

const readSysctl = (name: string) => {
	try {
		return readFileSync(join("/proc/sys", name), "utf8").trim();
	} catch {
		return undefined;
	}
};

/** The policy the probes confine `true` with: nothing granted. */
const EMPTY_POLICY: AccessPolicy = { grants: [], deny: [], readOnly: [], toolPaths: [], toolWritePaths: [], shellEnv: {}, scratch: [], shell: "sandbox", summary: { folders: [] } };

/**
 * Runs `true` under the same bubblewrap flags as commands (with nothing granted, and on WSL 2 the seccomp filter), so a
 * broken setup shows at start.
 */
export function probeBwrapRun(bwrap: string, seccomp?: Buffer): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
	const filter = seccomp === undefined ? {} : { seccomp: 0 };
	const result = spawnSync(bwrap, [...bwrapArgs(EMPTY_POLICY, { tmp: "/", chdir: "/", ...filter }), "--", "true"], { encoding: "utf8", timeout: 10_000, input: seccomp });
	if (result.status === 0) return { ok: true };
	if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return { ok: false, reason: bwrapFailure(undefined, readSysctl) };
	return { ok: false, reason: bwrapFailure(result.stderr || result.error?.message || `exit code ${result.status}`, readSysctl) };
}

/** How the probes run a copy, so tests can stand in for bubblewrap and pasta. */
export type ProbeRunners = {
	readonly bwrap?: (bwrap: string, seccomp?: Buffer) => { readonly ok: true } | { readonly ok: false; readonly reason: string };
	readonly pasta?: (bwrap: string, pasta: string) => CommandNetwork;
};

const whose = (tool: SandboxTool) => (tool.origin === "system" ? "the system's" : "pi-term's bundled");

/** The copies' failures, one each (the same reason once), for the runner's log and the refusal. */
const failures = (tried: readonly { readonly tool: SandboxTool; readonly reason: string }[]) =>
	[...new Map(tried.map(({ tool, reason }) => [reason, `${whose(tool)} ${tool.path}: ${reason}`])).values()];

/** The upstream version the manifest pins for `tool`, after a space; nothing if the manifest cannot be read (never throws). */
const upstreamOf = (tool: ToolName) => {
	try {
		return ` ${sandboxToolsManifest().tools[tool].upstream}`;
	} catch {
		return "";
	}
};

/**
 * Why the bundled copy of `tool` was taken: the copies tried before it failed (`tried`), it is tried first
 * (--sandbox-tools=bundled), or there is no other.
 */
const bundledWhy = (
	tool: ToolName,
	tried: readonly { readonly tool: SandboxTool; readonly reason: string }[],
	choice: ToolsChoice | undefined,
	refused: readonly string[] = [],
) =>
	`pi-term's bundled${upstreamOf(tool)}, ${
		tried.length > 0
			? `as ${failures(tried).join("; ")}`
			: choice === "bundled"
				? `as ${sandboxChoice("bundled")} tries it first`
				: refused.length > 0
					? `as the machine's is not used (${refused.join("; ")})`
					: "as there is none on the PATH"
	}`;

/**
 * Probes the sandbox: each copy of bubblewrap in turn (`toolCandidates`: the system's, then pi-term's bundled one) until
 * one runs `true` under the commands' flags, then each copy of pasta until one runs that bubblewrap in a network
 * namespace of its own (`probePasta`); without one, commands still run, offline. So a system bwrap that cannot make a
 * sandbox gives way to the bundled one, and the other way round. Never anything unconfined: with no bubblewrap that
 * works, the reason, every copy's.
 */
export function probeSandbox(
	options: { readonly seccomp?: Buffer; readonly sources?: ToolSources; readonly bwraps?: readonly SandboxTool[]; readonly run?: ProbeRunners } = {},
): SandboxProbe {
	const sources = options.sources ?? {};
	const runBwrap = options.run?.bwrap ?? probeBwrapRun;
	const runPasta = options.run?.pasta ?? ((bwrap: string, pasta: string) => probePasta(bwrap, EMPTY_POLICY, sources.path, sources.wsl, pasta, findIn(sources)));
	const bwraps: ReturnType<typeof toolCandidates> = options.bwraps === undefined ? toolCandidates("bwrap", sources) : { candidates: [...options.bwraps], refused: [] };
	const tried: { tool: SandboxTool; reason: string }[] = [];
	let tool: SandboxTool | undefined;
	for (const candidate of bwraps.candidates) {
		const result = runBwrap(candidate.path, options.seccomp);
		if (result.ok) {
			tool = candidate;
			break;
		}
		tried.push({ tool: candidate, reason: result.reason });
	}
	const bundledNote = bwraps.skipped === undefined ? [] : [`pi-term's bundled bwrap: ${bwraps.skipped}`];
	if (tool === undefined) {
		const reasons = tried.length === 0 ? [noBwrap(bwraps.refused)] : tried.length === 1 && bundledNote.length === 0 ? [tried[0].reason] : failures(tried);
		return { ok: false, reason: [...reasons, ...bundledNote].join("; ") };
	}
	const why = tool.origin === "system" ? "the system's" : bundledWhy("bwrap", tried, sources.choice, bwraps.refused);
	const notes = bwraps.unusable && bwraps.skipped !== undefined ? [`pi-term's bundled bwrap is not used: ${bwraps.skipped}`] : [];
	const pastas = toolCandidates("pasta", sources);
	const triedPasta: { tool: SandboxTool; reason: string }[] = [];
	let network: CommandNetwork | undefined;
	let pastaTool: SandboxTool | undefined;
	for (const candidate of pastas.candidates) {
		const result = runPasta(tool.path, candidate.path);
		if (result.ok) {
			network = result;
			pastaTool = candidate;
			break;
		}
		triedPasta.push({ tool: candidate, reason: result.reason });
	}
	if (pastas.unusable && pastas.skipped !== undefined) notes.push(`pi-term's bundled pasta is not used: ${pastas.skipped}`);
	let net: string;
	if (network === undefined || pastaTool === undefined) {
		const pastaNote = pastas.skipped === undefined ? [] : [`pi-term's bundled pasta: ${pastas.skipped}`];
		const reasons = triedPasta.length === 0 ? [noPasta(pastas.refused)] : triedPasta.length === 1 ? [triedPasta[0].reason] : failures(triedPasta);
		network = { ok: false, reason: [...reasons, ...(triedPasta.length === 0 ? pastaNote : [])].join("; ") };
		net = network.reason;
	} else {
		const pastaWhy = pastaTool.origin === "system" ? "the system's" : bundledWhy("pasta", triedPasta, sources.choice, pastas.refused);
		net = `each command in its own network namespace through pasta ${pastaTool.path} (${pastaWhy})`;
	}
	const log = [`sandbox: bubblewrap ${tool.path} (${why}); ${net}`, ...notes].join("; ");
	return { ok: true, bwrap: tool.path, tool, network, ...(pastaTool !== undefined && network.ok && { pastaTool }), log };
}

/**
 * The probe with one bubblewrap (`bwrap`), or each copy on the PATH when none is given (`probeSandbox`), and pasta from
 * the PATH. pi-term's bundled copies need the runner's state folder to run from (`sandboxUnavailable`). On WSL (`wsl`),
 * pasta and its helpers are never taken from a Windows drive (`findProgram`).
 */
export function probeBubblewrap(bwrap?: string, seccomp?: Buffer, wsl?: Pick<WslInfo, "drives" | "automountRoot">): SandboxProbe {
	return probeSandbox({ seccomp, sources: { wsl }, ...(bwrap !== undefined && { bwraps: [{ path: bwrap, origin: "system" }] }) });
}

/**
 * The probe the runner runs for `policy`, and install.sh before it starts the runner (runner/sandbox-probe.ts), so both
 * choose alike: the copies install.sh's --sandbox-tools allows (`toolsChoice`, from `stateDir`), none from a folder
 * commands may write (`commandWritable`) or on a Windows drive, pi-term's run from the state folder (`bundledRunFrom`),
 * and on WSL 2 under the vsock filter. `readOnly` tries pi-term's where they were downloaded to, and writes nothing
 * (`pt doctor`). The rest of `extra` is for tests: probe runners and who may own a system copy.
 */
export function probeForPolicy(
	policy: AccessPolicy,
	stateDir: string | undefined,
	extra: { readonly run?: ProbeRunners; readonly owners?: readonly number[]; readonly readOnly?: boolean } = {},
): SandboxProbe {
	const choice = stateDir === undefined ? "auto" : toolsChoice(stateDir);
	const runFrom = stateDir === undefined ? undefined : bundledRunFrom(stateDir);
	const sources: ToolSources = { wsl: policy.wsl, choice, writable: commandWritable(policy), runFrom, ...(extra.owners !== undefined && { owners: extra.owners }), ...(extra.readOnly && { bundled: (tool: ToolName) => bundledTool(tool, undefined, { wsl: policy.wsl }) }) };
	return probeSandbox({ seccomp: policy.wsl !== undefined ? vsockFilter() : undefined, sources, run: extra.run });
}

/**
 * What the probe depends on in a policy: the folders commands may write, and on WSL where the Windows drives are
 * mounted. A policy that changes either probes again, so a launcher found before is looked at afresh (a folder now
 * on a Windows drive, say).
 */
export const probeKey = (policy: AccessPolicy) => JSON.stringify([commandWritable(policy), policy.wsl?.automountRoot ?? null, policy.wsl?.drives ?? null]);

let probed: SandboxProbe | undefined;
/** `probeKey` when the probe ran. */
let probedFor: string | undefined;

/**
 * Why someone other than this user or root could change the folder the shell wrapper is in (`<stateDir>/sandbox`), or
 * undefined. pi runs the wrapper by that path for every command, and the runner's checked copies of pi-term's tools
 * are beside it (`bundledRunFrom`), so every folder exec goes through must pass `folderProblem`: the real path's, and
 * those holding a symlink on the way. A folder that is not there yet is made by the runner, as its own.
 */
export function stateFolderProblem(stateDir: string, owners: FolderOwners = {}): string | undefined {
	const dir = join(stateDir, "sandbox");
	let places: string[];
	try {
		places = [realOf(dir), ...(symlinkHops(dir)?.links.map(dirname) ?? [])];
	} catch (error) {
		return `the runner's state folder cannot be read (${error instanceof Error ? error.message : error})`;
	}
	const rules = ownersFor(owners);
	for (const [i, place] of places.entries()) {
		const problem = folderProblem(place, rules, i === 0 ? 1 : 0);
		if (problem !== undefined && !problem.missing) {
			return `${problem.reason}, so someone else could replace the shell wrapper commands run through (${join(dir, "bash")}): make it this user's (or root's) and not writable by group or others (chmod go-w)`;
		}
	}
	return undefined;
}

/** Environment variables that look like credentials are not passed to shell commands. */
export function scrubbedEnv(env: NodeJS.ProcessEnv): Record<string, undefined> {
	const removed: Record<string, undefined> = {};
	for (const key of Object.keys(env)) {
		if (/^(PI_TERM_|CF_ACCESS_|CLOUDFLARE_)|TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY/i.test(key)) removed[key] = undefined;
	}
	return removed;
}

/** Runs as root to become the commands' user, with their PATH already set: by its full path, never one of theirs. */
const SETPRIV = "/usr/bin/setpriv";

/** How to start a confined process: the command and the arguments before the program's own. */
export type Confinement = { readonly command: string; readonly args: readonly string[] };

/**
 * What rules the sandbox out on Linux before any probe: WSL 1, or a state folder someone else could change
 * (`stateFolderProblem`). The runner (`sandboxUnavailable`) and install.sh's probe (runner/sandbox-probe.ts) both ask
 * it first, so install.sh never reports a sandbox the runner then refuses.
 */
export function sandboxRuledOut(policy: AccessPolicy, stateDir: string | undefined): string | undefined {
	if (policy.wsl?.version === 1) return WSL1_UNSUPPORTED;
	return stateDir === undefined ? undefined : stateFolderProblem(stateDir, { wsl: policy.wsl });
}

/**
 * Why commands and the file helper cannot be confined on this machine, or undefined when they can. They are never run
 * unconfined instead: on Linux the sandbox is bubblewrap, probed once (`probeForPolicy`), and again when the policy
 * changes the folders commands may write or, on WSL, the drives (`probeKey`). pi-term's bundled copies run from the
 * state folder (`bundledRunFrom`), which, with the shell wrapper's, no one else may be able to change
 * (`stateFolderProblem`).
 */
export function sandboxUnavailable(policy: AccessPolicy, stateDir?: string): string | undefined {
	if (process.platform === "darwin" || policy.shell === "container") return undefined;
	if (process.platform !== "linux") return `the sandbox needs macOS or Linux, not ${process.platform}`;
	const ruledOut = sandboxRuledOut(policy, stateDir);
	if (ruledOut !== undefined) return ruledOut;
	const key = probeKey(policy);
	if (probed === undefined || probedFor !== key) {
		probed = probeForPolicy(policy, stateDir);
		probedFor = key;
	}
	return probed.ok ? undefined : probed.reason;
}

/** WSL 1 runs Linux programs without a Linux kernel: no namespaces, so no bubblewrap. */
export const WSL1_UNSUPPORTED =
	"WSL 1 has no Linux kernel namespaces, so bubblewrap cannot run; convert this distro to WSL 2 (in Windows: wsl.exe --set-version <distro> 2)";

/**
 * On WSL, the folders that are on a Windows drive (the runner's code, a granted folder): slow through the drive's file
 * server, and with permissions WSL makes up, so the sandbox's read-only mounts are the only thing keeping commands out.
 */
export function windowsDriveWarnings(policy: AccessPolicy, repo = CODE_ROOT): string[] {
	const wsl = policy.wsl;
	if (wsl === undefined) return [];
	const warnings: string[] = [];
	const advice = "slow, and its file permissions are not real; keep it in the Linux file system (such as ~/code) instead";
	if (onWindowsDrive(canonical(repo), wsl)) warnings.push(`the runner's code (${repo}) is on a Windows drive: ${advice}`);
	for (const folder of policy.summary.folders) {
		if (onWindowsDrive(canonical(expandHome(folder.path)), wsl)) warnings.push(`the granted folder ${folder.path} is on a Windows drive: ${advice}`);
	}
	return warnings;
}

/** The host's resolv.conf, which pasta forwards DNS by (and whose search domains commands keep). */
const HOST_RESOLV_CONF = "/etc/resolv.conf";

const readText = (path: string) => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
};

/**
 * On WSL, the Windows drives as detection finds them now (`windowsDrives`): one mounted since, at a letter or anywhere
 * else (`mount -t drvfs E: /media/usb`), changes it, so the policy reloads and a grant above the drive stops reaching
 * it. Commands already running keep the mounts they started with; a mount made below one of their mounts reaches them.
 */
export function wslDriveStamp(
	automountRoot: string,
	mountinfo = readText("/proc/self/mountinfo"),
	directory = (path: string) => hostFacts.directory(path),
): string {
	return windowsDrives(mountinfo, automountRoot, directory).join("\0");
}

/** A real path as the hello and the log show it. */
const tilded = (path: string) => (within(path, canonical(home)) ? `~${path.slice(canonical(home).length)}` : path);

/** How often repos are looked through for others inside them. */
const WHOLE_LOOK_MS = 30_000;
/** How often, while commands run, what they put in the user's repos is looked at. */
const PLANTED_MS = 2_000;
/** How many repos that aren't guarded the hello names. */
const MOST_NAMED = 100;

/** The policy for this machine, reloaded when the config file changes, with the sandbox files kept in step. */
export class AccessControl {
	private current: AccessPolicy;
	private stamp: string | undefined;
	private denied = "";
	/** Counts policy loads, so a process confined under an older policy can be replaced. */
	generation = 0;
	/** The shell commands run through: sandbox-exec with the generated profile (bwrap on Linux), then bash. */
	readonly shellPath: string;
	private readonly profilePath: string;
	private readonly helperProfilePath: string;
	/** On WSL 2, the seccomp filter commands run under (`vsockFilter`). */
	private readonly seccompPath: string;
	/** On Linux with pasta, the resolv.conf commands see, and the host's it was made from. */
	private readonly resolvPath: string;
	private hostResolv: string | undefined | null = null;
	private resolvError: string | undefined;
	private hostPorts: readonly number[] = [];
	/** On Linux, the file helper's bubblewrap arguments for the current policy. */
	private helperBwrap: readonly string[] = [];
	/** On Linux, why a protected path could not be given a placeholder to mask, which leaves the sandbox unusable. */
	private placeholderFailure: string | undefined;
	private uncreatable: ReadonlySet<string> = new Set();
	/** On Linux, what commands' bubblewrap mounts from the host, and those of it that some policy let commands move. */
	private bound: readonly string[] = [];
	private movable: readonly string[] = [];
	private readonly planted = new Planted();
	private watch: ReturnType<typeof setInterval> | undefined;
	/** A command ended since the last whole look. */
	private ranSince = false;
	/** `found`: the repos that appeared while it ran and would run something. */
	private readonly running = new Set<{ readonly reach: Reach; readonly bound: ReadonlySet<string>; readonly cwd: string; readonly since: number; readonly found: string[] }>();
	/** When repos were last looked for, and how long that holds. */
	private looked = { at: 0, lasts: 0, whole: 0 };
	onChange: (summary: AccessSummary) => void = () => {};
	readonly file: string;
	private readonly stateDir: string;
	/** What machine this is, read again at every load (the drives change). */
	private readonly detect: () => HostPlatform;

	constructor(file: string, stateDir: string, detect: () => HostPlatform = () => detectPlatform()) {
		this.file = file;
		this.stateDir = stateDir;
		this.detect = detect;
		const sandboxDir = join(stateDir, "sandbox");
		this.profilePath = join(sandboxDir, "shell.sb");
		this.helperProfilePath = join(sandboxDir, "files.sb");
		this.shellPath = join(sandboxDir, "bash");
		this.resolvPath = join(sandboxDir, "resolv.conf");
		this.seccompPath = join(sandboxDir, "vsock.bpf");
		this.current = this.load();
	}

	get summary(): AccessSummary {
		return this.policy().summary;
	}

	/** Force an immediate reload of the access config (e.g. after an in-process grant edit) and notify `onChange`. */
	reload(): AccessSummary {
		this.current = this.load();
		this.onChange(this.current.summary);
		return this.current.summary;
	}

	/** The current policy; re-read if the file changed since the last call. */
	policy(): AccessPolicy {
		if (this.fileStamp() !== this.stamp || this.denyStamp(this.current) !== this.denied) {
			this.current = this.load();
			this.onChange(this.current.summary);
		} else if (this.usesPasta(this.current)) this.writeResolv();
		return this.current;
	}

	check(path: string, mode: "read" | "write"): string | undefined {
		return denial(mode === "write" ? this.guard() : this.policy(), path, mode, this.file);
	}

	/** A protected path inside `path`, which therefore may not be moved or deleted. */
	protectedInside(path: string): string | undefined {
		return protectedInside(this.guard(true), path);
	}

	/**
	 * The current policy with git's own files as they are now: before a command, a write or a move. Repos are looked for
	 * again once the last look has lasted (`look`), or `now`; when what is guarded changed, the sandbox is written anew.
	 */
	guard(now = false): AccessPolicy {
		const policy = this.policy();
		if (!now && performance.now() < this.looked.at + this.looked.lasts) return policy;
		const looked = this.look(policy, now);
		const paths = (git: GitGuards | undefined) => JSON.stringify(git && [git.dirs, git.files, git.pins]);
		if (paths(looked.git) !== paths(policy.git)) {
			// The file helper keeps the profile it started with.
			this.generation++;
			this.writeSandbox(looked);
		}
		this.current = looked;
		// Left in a folder that was closed, or by a runner that was killed.
		if (process.platform === "linux" && this.running.size === 0) releaseGitFiles(looked.git);
		this.lookForPlanted();
		if (JSON.stringify(looked.summary) !== JSON.stringify(policy.summary) || JSON.stringify([...(looked.git?.unguarded ?? [])]) !== JSON.stringify([...(policy.git?.unguarded ?? [])])) this.onChange(looked.summary);
		return this.current;
	}

	/**
	 * Whether git's own files are kept from the agent in the user's folders, and what isn't, for the hello: some repos, or
	 * without `repos` none at all. Nothing where commands have a container of their own.
	 */
	get gitGuard(): Partial<Pick<RunnerHello, "guardsGit" | "gitGuard">> {
		const { git, shell } = this.policy();
		if (shell !== "sandbox") return {};
		if (git === undefined || this.sandboxUnavailable() !== undefined) return { gitGuard: { off: "sandbox" } };
		const left = new Map<string, Unguarded | "planted">([...git.unguarded, ...[...this.planted.left].map((at) => [git.trees.find((tree) => tree.at !== at && within(at, tree.at))?.at ?? at, "planted"] as const)]);
		if (left.size === 0) return { guardsGit: true };
		const off = (["planted", "windows", "many"] as const).find((why) => [...left.values()].includes(why))!;
		// Too many to name: then none is said to be guarded.
		const repos = [...left.keys()].flatMap((path) => this.asOpened(path));
		const planted = [...this.planted.left].map((path) => this.asOpened(path)[0]!).slice(0, MOST_NAMED);
		const named = { off, ...(planted.length > 0 && { planted }) };
		return repos.length > MOST_NAMED ? { gitGuard: named } : { guardsGit: true, gitGuard: { ...named, repos } };
	}

	/** A real path as the server knows it: under each opened folder it is in, as the config names that, symlink or not. */
	private asOpened(path: string): string[] {
		const names = this.current.summary.folders.flatMap(({ path: name }) => {
			const real = canonical(expandHome(name));
			return within(path, real) ? [`${name.replace(/\/+$/, "")}${path.slice(real === "/" ? 0 : real.length)}`] : [];
		});
		return names.length > 0 ? [...new Set(names)] : [tilded(path)];
	}

	/**
	 * Notes the repos commands put in the user's own that would run something (runner/git-planted.ts), for each command
	 * that ran as one appeared: which of them made it can't be told.
	 */
	private lookForPlanted(): void {
		const git = this.current?.git;
		if (git === undefined) return;
		const left = this.planted.left.size;
		const found = this.running.size > 0 ? this.planted.check(git, [...this.running]) : this.planted.settle(git);
		for (const { at, since } of found) {
			for (const command of this.running) if (command.since <= since) command.found.push(tilded(at));
			console.log(`${new Date().toISOString()} warning: a git repo appeared in ${at} while a command ran, and its settings or hooks run something. Look at it before you use git there`);
		}
		if (found.length > 0 || left !== this.planted.left.size) this.onChange(this.current.summary);
	}

	/** Whether `path` is in a folder the user opened, PiTerm's own left out. */
	inOpened(path: string): boolean {
		return this.policy().git?.opened(canonical(path)) ?? false;
	}

	/** `policy` with the repos there are now. */
	private look(policy: AccessPolicy, whole = true): AccessPolicy {
		const began = performance.now();
		whole ||= began > this.looked.whole + WHOLE_LOOK_MS;
		const notes = process.env.PI_TERM_NOTES;
		// On Linux a new command mounts by name, which one that runs since before could turn into a symlink meanwhile. It
		// can write in that repo anyway, so the repo waits until it has ended.
		const held = (paths: readonly string[]) => process.platform === "linux" && [...this.running].some(({ reach, bound }) => paths.some((path) => !bound.has(path) && plantable(path, [reach])));
		const git = findGuards(policy, { notes, known: this.current?.git?.repos, found: whole ? undefined : policy.git?.found, links: this.planted?.links, held });
		const now = performance.now();
		// So that looking takes a twentieth of the time at most.
		if (whole) this.ranSince = false;
		this.looked = { at: now, lasts: Math.min(5_000, 20 * (now - began)), whole: whole ? now : this.looked.whole };
		const folders = policy.summary.folders.map(({ path, access, note }): AccessFolder => {
			const use = folderUse(path, notes);
			const projects = git?.projects.get(canonical(expandHome(path)));
			return { path, access, ...(note !== undefined && { note }), ...(use !== undefined ? { use } : projects !== undefined && access === "read-write" && { projects }) };
		});
		return { ...policy, git, summary: { ...policy.summary, folders } };
	}

	/** For a timer: looks for repos in all of the opened folders soon after a command, and else now and then. */
	keepLooking(): void {
		this.guard(this.ranSince);
	}

	/**
	 * Notes that a command runs under the current policy, in `cwd`; call what it returns once that has ended, for the
	 * folders of the repos that appeared meanwhile and would run something from the user's git.
	 */
	commandStarted(cwd: string): () => string[] {
		// File times come from a coarser clock, which is behind.
		const command = { reach: reachOf(this.current), bound: new Set(this.bound), cwd: canonical(cwd), since: Date.now() - 20, found: [] };
		if (this.running.size === 0) {
			this.lookForPlanted();
			this.planted.started();
		}
		this.running.add(command);
		this.watch ??= setInterval(() => this.lookForPlanted(), PLANTED_MS).unref();
		const { git } = this.current;
		if (process.platform === "linux") holdGitFiles(git);
		return () => {
			try {
				this.lookForPlanted();
			} finally {
				this.running.delete(command);
				this.ranSince = true;
				if (this.running.size === 0) {
					clearInterval(this.watch);
					this.watch = undefined;
					this.planted.ended();
				}
			}
			if (git?.waiting || this.current.git?.waiting) this.looked.lasts = 0;
			if (process.platform === "linux" && this.running.size === 0) for (const each of new Set([git, this.current.git])) releaseGitFiles(each);
			return command.found;
		};
	}

	/**
	 * Why no command may start now, or undefined when one may. bubblewrap finds the folders it mounts by name, each time:
	 * a command from before a change of the config, in which one of them isn't held in place, could swap it for a
	 * symlink at that moment. Seatbelt needs no such care, as its rules name real paths.
	 */
	unsettled(): string | undefined {
		this.policy();
		const loose = this.bound.find((path) => [...this.running].some(({ reach, bound }) => !bound.has(path) && plantable(path, [reach])));
		return loose && `the access config changed, and a command from before it is still running that could redirect ${loose}. Wait for it to end, or stop it`;
	}

	/** What the policy leaves out, and on WSL, the runner's code or granted folders that are on a Windows drive. */
	warnings(): string[] {
		const policy = this.policy();
		const unguarded = [...(policy.git?.unguarded ?? [])];
		const many = unguarded.filter(([, why]) => why === "many").map(([path]) => tilded(path));
		const drives = unguarded.length - many.length;
		return [
			...(policy.skipped ?? []),
			...windowsDriveWarnings(policy),
			...(many.length > 0 ? [`too many repos to keep git's settings and hooks from commands in ${many.length} of them, so tasks work in copies of those: ${many.slice(0, 5).join(", ")}${many.length > 5 ? ", ..." : ""}`] : []),
			...(drives > 0 ? [`git's settings and hooks can't be kept from commands on a Windows drive, so tasks work in copies of the ${drives} repo${drives === 1 ? "" : "s"} there`] : []),
		];
	}

	/** Why commands and the file helper cannot be confined here, or undefined when they can. */
	sandboxUnavailable(): string | undefined {
		const policy = this.policy();
		return sandboxUnavailable(policy, this.stateDir) ?? (policy.shell === "sandbox" ? this.placeholderFailure : undefined);
	}

	/**
	 * Ports on the host's loopback that commands may reach (as the same port on their own): the runner's git proxy.
	 * Only on Linux with pasta; elsewhere commands share the host's loopback, or (without pasta) have no network.
	 */
	forwardHostPorts(ports: readonly number[]): void {
		this.hostPorts = [...ports];
		this.writeSandbox(this.current);
	}

	/**
	 * On Linux, one line for the runner's log: which bubblewrap and pasta commands run through, the system's or pi-term's
	 * bundled copies, and why (`probeSandbox`); or nothing where there is no sandbox to describe.
	 */
	sandboxDescription(): string | undefined {
		const policy = this.policy();
		if (process.platform !== "linux" || policy.shell !== "sandbox" || this.sandboxUnavailable() !== undefined || !probed?.ok) return undefined;
		return probed.log;
	}

	/** On Linux, why commands get no network (they still run, in a network namespace with only loopback). */
	networkUnavailable(): string | undefined {
		const policy = this.policy();
		if (process.platform !== "linux" || policy.shell !== "sandbox" || this.sandboxUnavailable() !== undefined || !probed?.ok) return undefined;
		return probed.network.ok ? undefined : probed.network.reason;
	}

	private usesPasta(policy: AccessPolicy): boolean {
		return process.platform === "linux" && policy.shell === "sandbox" && probed?.ok === true && probed.network.ok;
	}

	/**
	 * Keeps the commands' resolv.conf in step with the host's (a new network or VPN changes its search domains). A new
	 * file, not an edit: running commands keep the one bound into them.
	 */
	private writeResolv(): void {
		const host = readText(HOST_RESOLV_CONF);
		if (host === this.hostResolv) return;
		const temp = `${this.resolvPath}.${process.pid}.tmp`;
		try {
			writeFileSync(temp, sandboxResolvConf(host), { mode: 0o644 });
			renameSync(temp, this.resolvPath);
			this.hostResolv = host;
			this.resolvError = undefined;
		} catch (error) {
			// A full or read-only state folder: commands keep the last one written, and the next call tries again.
			rmSync(temp, { force: true });
			if (this.resolvError !== String(error)) {
				this.resolvError = String(error);
				console.log(`${new Date().toISOString()} commands keep their previous resolv.conf: ${error}`);
			}
		}
	}

	/**
	 * How to run a node program under the same confinement as shell commands: the macOS sandbox or bubblewrap (these
	 * also let node and the runner's own code load), or the commands' user in a container. With no sandbox, the reason
	 * instead: the program does not run.
	 */
	nodeConfinement(): Confinement | { readonly unavailable: string } {
		const policy = this.guard();
		if (process.platform === "darwin") return { command: "/usr/bin/sandbox-exec", args: ["-f", this.helperProfilePath, process.execPath] };
		if (policy.shell === "container") {
			const user = policy.shellUser;
			if (!user) return { command: process.execPath, args: [] };
			return { command: SETPRIV, args: [`--reuid=${user}`, `--regid=${user}`, "--init-groups", process.execPath] };
		}
		const unavailable = sandboxUnavailable(policy, this.stateDir) ?? this.placeholderFailure ?? this.unsettled();
		if (unavailable !== undefined || !probed?.ok) return { unavailable: unavailable ?? "no sandbox" };
		return { command: probed.bwrap, args: [...this.helperBwrap, "--", process.execPath] };
	}

	private fileStamp(): string | undefined {
		try {
			const stat = statSync(this.file);
			return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
		} catch {
			return undefined;
		}
	}

	/**
	 * On Linux, which protected and read-only paths exist: bubblewrap masks and binds what is there when the policy
	 * loads, so a credential folder created later (`aws configure`) under a read-only grant reloads it, as does a
	 * read-only folder that appears or goes away, or a mounted folder that a symlink has replaced, which bubblewrap
	 * would follow. On WSL, so does a Windows drive mounted since (`wslDriveStamp`):
	 * `drives`, at a load, are the ones the policy was built from, so one mounted while it loads still differs.
	 */
	private denyStamp(policy: AccessPolicy, drives = policy.wsl && wslDriveStamp(policy.wsl.automountRoot)): string {
		if (process.platform !== "linux" || policy.shell !== "sandbox") return "";
		const there = [...policy.deny, ...policy.readOnly].map((path) => (pathKind(path) === "missing" ? 0 : 1));
		const moved = this.movable.map((path) => (follow(path).real === path ? 0 : 1));
		const stamp = [...there, ...moved].join("");
		return drives === undefined ? stamp : `${stamp}:${drives}`;
	}

	private load(): AccessPolicy {
		this.stamp = this.fileStamp();
		this.generation++;
		let text: string | undefined;
		try {
			text = readFileSync(this.file, "utf8");
		} catch {
			text = undefined;
		}
		const host = this.detect();
		const policy = this.look(policyFrom(text, this.file, this.stateDir, host));
		this.writeSandbox(policy);
		this.denied = this.denyStamp(policy, host.wsl?.drives.join("\0"));
		return policy;
	}

	/**
	 * Creates the placeholders `denyPlaceholders` names (private to the user). One the runner may not create, commands
	 * may not either (same user), so it is left out of the masks, and the reload covers it should it appear; any other
	 * failure is the reason the sandbox is unavailable.
	 */
	private createPlaceholders(policy: AccessPolicy): string | undefined {
		const builtIn = builtInDeny(this.stateDir).map((path) => canonical(expandHome(path)));
		const uncreatable = new Set<string>();
		this.uncreatable = uncreatable;
		for (const { path, file } of denyPlaceholders(policy, builtIn)) {
			try {
				if (file) {
					mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
					writeFileSync(path, "", { flag: "wx", mode: 0o600 });
				} else mkdirSync(path, { recursive: true, mode: 0o700 });
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "EEXIST") continue;
				if (code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "ENOTDIR") {
					uncreatable.add(path);
					continue;
				}
				return `cannot create ${path} to keep it hidden from commands: ${error instanceof Error ? error.message : error}`;
			}
		}
		return gitPlaceholders(policy.git);
	}

	private writeSandbox(policy: AccessPolicy): void {
		mkdirSync(dirname(this.profilePath), { recursive: true, mode: 0o700 });
		// Before any command runs with it.
		rememberReach(policy, this.stateDir);
		this.bound = [];
		const temp = `${this.profilePath}.${process.pid}.tmp`;
		writeFileSync(temp, seatbeltProfile(policy), { mode: 0o600 });
		renameSync(temp, this.profilePath);
		// node itself, and the runner code and packages the helper loads.
		const runtime = [dirname(dirname(process.execPath)), ...CODE_READS];
		const extraReads = [...new Set([...runtime, ...runtime.map(canonical)])];
		const helperPolicy = { ...policy, toolWritePaths: [], keychain: undefined };
		writeFileSync(temp, seatbeltProfile(helperPolicy, extraReads), { mode: 0o600 });
		renameSync(temp, this.helperProfilePath);
		const quoted = quote(this.profilePath);
		const user = policy.shellUser;
		let command: string;
		let lasting: readonly string[] = [];
		// Before the access config's variables: on Linux with pasta, the loader's are unset first (`LOADER_SCRUB`).
		let scrub = "";
		if (process.platform === "darwin") command = `exec /usr/bin/sandbox-exec -f ${quoted} /bin/bash "$@"`;
		else if (policy.shell === "container") {
			command = user ? `exec ${SETPRIV} --reuid=${user} --regid=${user} --init-groups /bin/bash "$@"` : `exec /bin/bash "$@"`;
		} else {
			// The agent's /tmp: shared by its commands and the file helper, apart from the host's (and its sockets).
			const tmp = join(dirname(this.profilePath), "tmp");
			let unavailable = sandboxUnavailable(policy, this.stateDir);
			if (unavailable === undefined && probed?.ok) {
				mkdirSync(tmp, { recursive: true, mode: 0o700 });
				unavailable = this.placeholderFailure = this.createPlaceholders(policy);
			} else this.placeholderFailure = undefined;
			if (unavailable !== undefined || !probed?.ok) {
				// The runner refuses commands before this; should one get here anyway, it fails rather than runs unconfined.
				command = `echo ${quote(`shell unavailable on this machine: ${unavailable ?? "no sandbox"}`)} >&2; exit 126`;
			} else {
				const uncreatable = this.uncreatable;
				this.helperBwrap = bwrapArgs(helperPolicy, { extraReads, tmp, chdir: "/", uncreatable, hostNetwork: true });
				let pasta: BwrapOptions["pasta"];
				if (probed.network.ok) {
					scrub = LOADER_SCRUB;
					this.hostResolv = null;
					this.writeResolv();
					pasta = { resolvConf: this.resolvPath, uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
				}
				// On WSL 2, commands also run under the vsock filter, and without Windows folders on their PATH.
				let seccomp: string | undefined;
				if (policy.wsl !== undefined) {
					writeFileSync(temp, vsockFilter(), { mode: 0o600 });
					renameSync(temp, this.seccompPath);
					seccomp = this.seccompPath;
				}
				const args = bwrapArgs(policy, { tmp, uncreatable, pasta, ...(seccomp !== undefined && { seccomp: SECCOMP_FD }) });
				this.bound = boundBy(args);
				// Those for git's own files are looked at again before each command anyway.
				lasting = policy.git === undefined ? this.bound : boundBy(bwrapArgs({ ...policy, git: undefined }, { tmp, uncreatable, pasta }));
				command = `${policy.wsl !== undefined ? sandboxPathFilter(policy.wsl) : ""}${shellCommand(probed.bwrap, args, probed.network, this.hostPorts, seccomp)}`;
			}
		}
		// A policy that couldn't read them denies everything.
		const reaches = lasting.length > 0 && policy.summary.error === undefined ? pastReaches(this.stateDir) : [];
		this.movable = lasting.filter((path) => plantable(path, reaches));
		const exports = Object.entries(policy.shellEnv).map(([name, value]) => `export ${name}=${quote(value)}\n`);
		// Put in place whole: a command may be starting from it.
		writeFileSync(temp, `#!/bin/sh\n${scrub}${exports.join("")}${command}\n`, { mode: 0o700 });
		chmodSync(temp, 0o700);
		renameSync(temp, this.shellPath);
	}
}
