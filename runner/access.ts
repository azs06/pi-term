import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { RUNNER_BROWSER_DIR } from "../src/runner/protocol.ts";

/** This checkout (or the image's copy): the file helper runs from it, so its sandbox may read it. */
const RUNNER_ROOT = resolve(import.meta.dirname, "..");

/**
 * Which folders the agent may touch on this machine, from a config file the cloud cannot change. Everything not
 * granted is denied: file methods are checked here, and shell commands run under a macOS sandbox built from the same
 * policy. The file is re-read when it changes, so an edit applies to the next tool call.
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
 * as `"shellUser"` so they cannot read the runner's credentials. It has no effect on macOS.
 */

export type FolderAccess = "read" | "read-write";
export type AccessSummary = { readonly folders: readonly { path: string; access: FolderAccess; note?: string }[]; readonly error?: string };

type Root = { readonly path: string; readonly write: boolean };

export type AccessPolicy = {
	/** Granted folders, canonical. */
	readonly grants: readonly Root[];
	/** Always denied, canonical; beats any grant. */
	readonly deny: readonly string[];
	/**
	 * Never written, even inside a read-write grant, and never moved with a folder above it: the runner's own data (the
	 * screenshot browser), which the runner trusts when it opens it to commands. Each is canonical up to its parent, but
	 * not followed itself, so the rule names the entry even if it is a symlink.
	 */
	readonly readOnly: readonly string[];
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
	/** How commands are confined: the macOS sandbox, or (on Linux, in a container) nothing beyond a separate user. */
	readonly shell: "sandbox" | "container";
	readonly shellUser?: string;
	readonly summary: AccessSummary;
};

const home = homedir();

const KEYCHAINS = "~/Library/Keychains";

/** Credentials and keys, denied even inside a grant as broad as `~`. The runner itself still reads what it needs. */
export function builtInDeny(stateDir: string): string[] {
	return [
		stateDir,
		"~/.pi",
		"~/.ssh",
		"~/.gnupg",
		KEYCHAINS,
		"~/Library/Preferences/.wrangler",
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
	];
}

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
 * The runner's own data folder, where runner/install.sh keeps the screenshot browser. No command or file method may
 * write in it (see `readOnly`); canonical up to its parent, the folder itself not followed.
 */
function runnerData(): string {
	const data = join(home, dirname(RUNNER_BROWSER_DIR));
	return join(canonical(dirname(data)), basename(data));
}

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
		} else out += c;
	}
	return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

function denyAll(error: string, stateDir: string): AccessPolicy {
	return {
		grants: [],
		deny: builtInDeny(stateDir).map((path) => canonical(expandHome(path))),
		readOnly: [runnerData()],
		toolPaths: [],
		toolWritePaths: [],
		shellEnv: {},
		scratch: [],
		shell: "sandbox",
		summary: { folders: [], error },
	};
}

/** Builds the policy from the config text. Anything malformed denies everything, with the reason. */
export function policyFrom(text: string | undefined, file: string, stateDir: string): AccessPolicy {
	if (text === undefined) return denyAll(`no access config: create ${file} to grant folders`, stateDir);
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
		return denyAll(`${file} is not valid JSON: ${error instanceof Error ? error.message : error}`, stateDir);
	}
	const strings = (value: unknown, field: string): string[] => {
		if (value === undefined) return [];
		if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item)) throw new Error(`"${field}" must be a list of paths`);
		return value as string[];
	};
	try {
		if (!Array.isArray(config.folders)) throw new Error(`"folders" must be a list`);
		const folders = config.folders.map((entry) => {
			const { path, access, note } = (entry ?? {}) as { path?: unknown; access?: unknown; note?: unknown };
			if (typeof path !== "string" || !path) throw new Error(`every folder needs a "path"`);
			if (access !== "read" && access !== "read-write") throw new Error(`folder "${path}": "access" must be "read" or "read-write"`);
			if (note !== undefined && (typeof note !== "string" || note.length > 200)) throw new Error(`folder "${path}": "note" must be text of at most 200 characters`);
			const absolute = expandHome(path);
			if (!absolute.startsWith("/")) throw new Error(`folder "${path}" must be absolute or start with ~/`);
			return { path, access: access as FolderAccess, note: note || undefined, root: { path: canonical(absolute), write: access === "read-write" } };
		});
		const absolute = (path: string) => {
			const expanded = expandHome(path);
			if (!expanded.startsWith("/")) throw new Error(`path "${path}" must be absolute or start with ~/`);
			return canonical(expanded);
		};
		const deny = [...builtInDeny(stateDir), ...strings(config.deny, "deny")].map(absolute);
		const readOnly = [runnerData()];
		const browser = screenshotBrowserGrant(home, stateDir);
		const toolPaths = [...[...DEFAULT_TOOL_PATHS, ...strings(config.toolPaths, "toolPaths")].map(absolute), ...(browser !== undefined ? [browser] : [])];
		const toolWritePaths = strings(config.toolWritePaths, "toolWritePaths").map((path) => {
			const real = absolute(path);
			const inside = deny.find((denied) => within(real, denied));
			if (inside !== undefined) throw new Error(`"toolWritePaths": ${path} is protected (${inside}); commands may not write there`);
			const kept = readOnly.find((root) => within(real, root));
			if (kept !== undefined) throw new Error(`"toolWritePaths": ${path} is the runner's own and read-only (${kept}); commands may not write there`);
			return real;
		});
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
		return {
			grants: folders.map((folder) => folder.root),
			deny,
			readOnly,
			toolPaths,
			toolWritePaths,
			keychain: config.keychain === true ? keychains : undefined,
			shellEnv: Object.fromEntries(Object.entries(shellEnv as Record<string, string>).map(([name, value]) => [name, expandHome(value)])),
			scratch: [...new Set([canonical(tmpdir()), canonical("/tmp")])],
			shell: config.shell === "container" ? "container" : "sandbox",
			shellUser: config.shellUser as string | undefined,
			summary: { folders: folders.map(({ path, access, note }) => ({ path, access, ...(note !== undefined && { note }) })) },
		};
	} catch (error) {
		return denyAll(`${file}: ${error instanceof Error ? error.message : error}`, stateDir);
	}
}

/** Why `path` may not be used for `mode`, or undefined when it may. `path` must be absolute. */
export function denial(policy: AccessPolicy, path: string, mode: "read" | "write", file: string): string | undefined {
	const real = canonical(path);
	const shown = path === real ? path : `${path} (${real})`;
	if (policy.deny.some((root) => within(real, root))) return `${shown} is protected; the agent cannot access it`;
	if (policy.scratch.some((root) => within(real, root))) return undefined;
	const grants = policy.grants.filter((grant) => within(real, grant.path));
	if (grants.length === 0) {
		if (policy.summary.error) return `${shown} is not accessible: ${policy.summary.error}`;
		if (policy.shell === "container") {
			return `${shown} is outside the folders this cloud machine has (${policy.summary.folders.map((f) => f.path).join(", ")})`;
		}
		return `${shown} is outside the folders granted to the agent; the user can add it to ${file}`;
	}
	if (mode === "write" && !grants.some((grant) => grant.write)) return `${shown} is read-only for the agent (granted "read" in ${file})`;
	if (mode === "write" && policy.readOnly.some((root) => within(real, root))) return `${shown} is read-only for the agent (the runner's own files)`;
	return undefined;
}

/**
 * A protected or read-only path inside `path`, which moving or deleting `path` would carry out from under its rule (the
 * rules name paths, so after `mv project elsewhere`, `elsewhere/private` would no longer be denied).
 */
export function protectedInside(policy: AccessPolicy, path: string): string | undefined {
	const real = canonical(path);
	return [...policy.deny, ...policy.readOnly].find((root) => root !== real && within(root, real));
}

/** SBPL string literal. */
const sb = (path: string) => JSON.stringify(path);

/**
 * The macOS sandbox profile for shell commands (and, with `extraReads`, for the file helper). Later rules override
 * earlier ones: every read is denied, then system folders, granted folders, tool paths, and the temp dirs are opened,
 * then protected paths are closed again. Writes are denied except in read-write grants and the temp dirs, never allowed
 * in read-only paths, and a folder holding a protected or read-only path cannot itself be moved or deleted. Commands
 * that hand work to a process outside the sandbox
 * (AppleScript, `open`, launchd, the keychain CLI) are refused, and the keychain service cannot be reached: reading it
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
	// Folders between a writable root and a protected or read-only path inside it: entries may be added to them, but they
	// stay put.
	const holders = new Set<string>();
	for (const denied of [...policy.deny, ...policy.readOnly]) {
		for (let dir = dirname(denied); dir !== denied && writable.some((root) => within(dir, root)); dir = dirname(dir)) {
			holders.add(dir);
			if (dir === "/") break;
		}
	}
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
		`(allow file-write* ${writable.map((path) => `(subpath ${sb(path)})`).join(" ")} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/") (regex #"^/dev/ttys"))`,
	];
	if (holders.size > 0) lines.push(`(deny file-write* ${[...holders].map((dir) => `(literal ${sb(dir)})`).join(" ")})`);
	if (policy.readOnly.length > 0) lines.push(`(deny file-write* ${policy.readOnly.map((path) => `(subpath ${sb(path)})`).join(" ")})`);
	// Only the keychains' own entry matches: the policy refuses the keychain when another protected path overlaps it.
	const denied = policy.deny.filter((path) => path !== policy.keychain);
	if (denied.length > 0) lines.push(`(deny file-read* file-write* ${denied.map((path) => `(subpath ${sb(path)})`).join(" ")})`);
	return `${lines.join("\n")}\n`;
}

/** Environment variables that look like credentials are not passed to shell commands. */
export function scrubbedEnv(env: NodeJS.ProcessEnv): Record<string, undefined> {
	const removed: Record<string, undefined> = {};
	for (const key of Object.keys(env)) {
		if (/^(PI_TERM_|CF_ACCESS_|CLOUDFLARE_)|TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY/i.test(key)) removed[key] = undefined;
	}
	return removed;
}

/** How to start a confined process: the command and the arguments before the program's own. */
export type Confinement = { readonly command: string; readonly args: readonly string[] };

/** The policy for this machine, reloaded when the config file changes, with the sandbox files kept in step. */
export class AccessControl {
	private current: AccessPolicy;
	private stamp: string | undefined;
	/** Counts policy loads, so a process confined under an older policy can be replaced. */
	generation = 0;
	/** The shell commands run through: sandbox-exec with the generated profile, then bash. */
	readonly shellPath: string;
	private readonly profilePath: string;
	private readonly helperProfilePath: string;
	onChange: (summary: AccessSummary) => void = () => {};
	readonly file: string;
	private readonly stateDir: string;

	constructor(file: string, stateDir: string) {
		this.file = file;
		this.stateDir = stateDir;
		const sandboxDir = join(stateDir, "sandbox");
		this.profilePath = join(sandboxDir, "shell.sb");
		this.helperProfilePath = join(sandboxDir, "files.sb");
		this.shellPath = join(sandboxDir, "bash");
		this.current = this.load();
	}

	get summary(): AccessSummary {
		return this.policy().summary;
	}

	/** The current policy; re-read if the file changed since the last call. */
	policy(): AccessPolicy {
		if (this.fileStamp() !== this.stamp) {
			this.current = this.load();
			this.onChange(this.current.summary);
		}
		return this.current;
	}

	check(path: string, mode: "read" | "write"): string | undefined {
		return denial(this.policy(), path, mode, this.file);
	}

	/** A protected path inside `path`, which therefore may not be moved or deleted. */
	protectedInside(path: string): string | undefined {
		return protectedInside(this.policy(), path);
	}

	/**
	 * How to run a node program under the same confinement as shell commands: the macOS sandbox (this profile also
	 * lets node and the runner's own code load), or the commands' user in a container. Unconfined elsewhere, where the
	 * runner refuses shell commands but still serves files.
	 */
	nodeConfinement(): Confinement {
		const policy = this.policy();
		if (process.platform === "darwin") return { command: "/usr/bin/sandbox-exec", args: ["-f", this.helperProfilePath, process.execPath] };
		if (policy.shell === "container" && policy.shellUser) {
			const user = policy.shellUser;
			return { command: "setpriv", args: [`--reuid=${user}`, `--regid=${user}`, "--init-groups", process.execPath] };
		}
		return { command: process.execPath, args: [] };
	}

	private fileStamp(): string | undefined {
		try {
			const stat = statSync(this.file);
			return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
		} catch {
			return undefined;
		}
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
		const policy = policyFrom(text, this.file, this.stateDir);
		this.writeSandbox(policy);
		return policy;
	}

	private writeSandbox(policy: AccessPolicy): void {
		mkdirSync(dirname(this.profilePath), { recursive: true, mode: 0o700 });
		const temp = `${this.profilePath}.${process.pid}.tmp`;
		writeFileSync(temp, seatbeltProfile(policy), { mode: 0o600 });
		renameSync(temp, this.profilePath);
		// node itself, and the runner code and packages the helper loads.
		const runtime = [dirname(dirname(process.execPath)), ...["runner", "src", "node_modules", "package.json"].map((part) => join(RUNNER_ROOT, part))];
		const helperPolicy = { ...policy, toolWritePaths: [], keychain: undefined };
		writeFileSync(temp, seatbeltProfile(helperPolicy, [...new Set([...runtime, ...runtime.map(canonical)])]), { mode: 0o600 });
		renameSync(temp, this.helperProfilePath);
		const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
		const quoted = quote(this.profilePath);
		const user = policy.shellUser;
		const command =
			policy.shell === "container" && process.platform !== "darwin"
				? user
					? `exec setpriv --reuid=${user} --regid=${user} --init-groups /bin/bash "$@"`
					: `exec /bin/bash "$@"`
				: `exec /usr/bin/sandbox-exec -f ${quoted} /bin/bash "$@"`;
		const exports = Object.entries(policy.shellEnv).map(([name, value]) => `export ${name}=${quote(value)}\n`);
		writeFileSync(this.shellPath, `#!/bin/sh\n${exports.join("")}${command}\n`, { mode: 0o700 });
		chmodSync(this.shellPath, 0o700);
	}
}
