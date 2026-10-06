import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * Which folders the agent may touch on this machine, from a config file the cloud cannot change. Everything not
 * granted is denied: file methods are checked here, and shell commands run under a macOS sandbox built from the same
 * policy. The file is re-read when it changes, so an edit applies to the next tool call.
 *
 *   {
 *     "folders": [{ "path": "~/notes", "access": "read-write" }, { "path": "~/Documents/ref", "access": "read" }],
 *     "deny": ["~/notes/private"],      // carve-outs inside granted folders
 *     "toolPaths": ["~/.deno"]          // extra read-only paths commands need (toolchains); added to the defaults
 *   }
 *
 * In a cloud container, `"shell": "container"` runs commands without the macOS sandbox (the container is the sandbox),
 * as `"shellUser"` so they cannot read the runner's credentials. It has no effect on macOS.
 */

export type FolderAccess = "read" | "read-write";
export type AccessSummary = { readonly folders: readonly { path: string; access: FolderAccess }[]; readonly error?: string };

type Root = { readonly path: string; readonly write: boolean };

export type AccessPolicy = {
	/** Granted folders, canonical. */
	readonly grants: readonly Root[];
	/** Always denied, canonical; beats any grant. */
	readonly deny: readonly string[];
	/** Read-only paths shell commands need (toolchains, git config), canonical. Not open to the file methods. */
	readonly toolPaths: readonly string[];
	/** Read-write scratch every process shares (the temp dirs), canonical. */
	readonly scratch: readonly string[];
	/** How commands are confined: the macOS sandbox, or (on Linux, in a container) nothing beyond a separate user. */
	readonly shell: "sandbox" | "container";
	readonly shellUser?: string;
	readonly summary: AccessSummary;
};

const home = homedir();

/** Credentials and keys, denied even inside a grant as broad as `~`. The runner itself still reads what it needs. */
export function builtInDeny(stateDir: string): string[] {
	return [
		stateDir,
		"~/.pi",
		"~/.ssh",
		"~/.gnupg",
		"~/Library/Keychains",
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
		toolPaths: [],
		scratch: [],
		shell: "sandbox",
		summary: { folders: [], error },
	};
}

/** Builds the policy from the config text. Anything malformed denies everything, with the reason. */
export function policyFrom(text: string | undefined, file: string, stateDir: string): AccessPolicy {
	if (text === undefined) return denyAll(`no access config: create ${file} to grant folders`, stateDir);
	let config: { folders?: unknown; deny?: unknown; toolPaths?: unknown; shell?: unknown; shellUser?: unknown };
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
			const { path, access } = (entry ?? {}) as { path?: unknown; access?: unknown };
			if (typeof path !== "string" || !path) throw new Error(`every folder needs a "path"`);
			if (access !== "read" && access !== "read-write") throw new Error(`folder "${path}": "access" must be "read" or "read-write"`);
			const absolute = expandHome(path);
			if (!absolute.startsWith("/")) throw new Error(`folder "${path}" must be absolute or start with ~/`);
			return { path, access: access as FolderAccess, root: { path: canonical(absolute), write: access === "read-write" } };
		});
		const absolute = (path: string) => {
			const expanded = expandHome(path);
			if (!expanded.startsWith("/")) throw new Error(`path "${path}" must be absolute or start with ~/`);
			return canonical(expanded);
		};
		const deny = [...builtInDeny(stateDir), ...strings(config.deny, "deny")].map(absolute);
		const toolPaths = [...DEFAULT_TOOL_PATHS, ...strings(config.toolPaths, "toolPaths")].map(absolute);
		if (config.shell !== undefined && config.shell !== "sandbox" && config.shell !== "container") {
			throw new Error(`"shell" must be "sandbox" or "container"`);
		}
		if (config.shellUser !== undefined && (typeof config.shellUser !== "string" || !/^[a-z_][a-z0-9_-]*$/.test(config.shellUser))) {
			throw new Error(`"shellUser" must be a user name`);
		}
		return {
			grants: folders.map((folder) => folder.root),
			deny,
			toolPaths,
			scratch: [...new Set([canonical(tmpdir()), canonical("/tmp")])],
			shell: config.shell === "container" ? "container" : "sandbox",
			shellUser: config.shellUser as string | undefined,
			summary: { folders: folders.map(({ path, access }) => ({ path, access })) },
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
	return undefined;
}

/** SBPL string literal. */
const sb = (path: string) => JSON.stringify(path);

/**
 * The macOS sandbox profile for shell commands. Later rules override earlier ones: reads of every home folder and
 * external volume are denied, then granted folders and tool paths are opened, then protected paths are closed again.
 * Writes are denied except in read-write grants and the temp dirs. Commands that hand work to a process outside the
 * sandbox (AppleScript, `open`, launchd, the keychain CLI) are refused, and the keychain service cannot be reached:
 * reading it is IPC, not a file read, and git's credential helper would otherwise hand out saved passwords.
 */
export function seatbeltProfile(policy: AccessPolicy): string {
	const readable = [...policy.grants.map((grant) => grant.path), ...policy.toolPaths];
	const ancestors = new Set<string>();
	for (const path of readable) {
		for (let dir = dirname(path); ; dir = dirname(dir)) {
			ancestors.add(dir);
			if (dir === "/") break;
		}
	}
	const writable = [...policy.grants.filter((grant) => grant.write).map((grant) => grant.path), ...policy.scratch];
	const lines = [
		"(version 1)",
		"(allow default)",
		"(deny appleevent-send)",
		'(deny process-exec (literal "/usr/bin/osascript") (literal "/usr/bin/open") (literal "/bin/launchctl") (literal "/usr/bin/security"))',
		'(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.security.keychaind"))',
		'(deny file-read* (subpath "/Users") (subpath "/Volumes"))',
	];
	// Directory entries along the way, so `cd`, realpath, and getcwd work; not their contents.
	if (ancestors.size > 0) lines.push(`(allow file-read-metadata ${[...ancestors].map((dir) => `(literal ${sb(dir)})`).join(" ")})`);
	if (readable.length > 0) lines.push(`(allow file-read* ${readable.map((path) => `(subpath ${sb(path)})`).join(" ")})`);
	lines.push("(deny file-write*)");
	lines.push(
		`(allow file-write* ${writable.map((path) => `(subpath ${sb(path)})`).join(" ")} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/") (regex #"^/dev/ttys"))`,
	);
	if (policy.deny.length > 0) lines.push(`(deny file-read* file-write* ${policy.deny.map((path) => `(subpath ${sb(path)})`).join(" ")})`);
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

/** The policy for this machine, reloaded when the config file changes, with the sandbox files kept in step. */
export class AccessControl {
	private current: AccessPolicy;
	private stamp: string | undefined;
	/** The shell commands run through: sandbox-exec with the generated profile, then bash. */
	readonly shellPath: string;
	private readonly profilePath: string;
	onChange: (summary: AccessSummary) => void = () => {};
	readonly file: string;
	private readonly stateDir: string;

	constructor(file: string, stateDir: string) {
		this.file = file;
		this.stateDir = stateDir;
		const sandboxDir = join(stateDir, "sandbox");
		this.profilePath = join(sandboxDir, "shell.sb");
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
		const quoted = `'${this.profilePath.replaceAll("'", `'\\''`)}'`;
		const user = policy.shellUser;
		const command =
			policy.shell === "container" && process.platform !== "darwin"
				? user
					? `exec setpriv --reuid=${user} --regid=${user} --init-groups /bin/bash "$@"`
					: `exec /bin/bash "$@"`
				: `exec /usr/bin/sandbox-exec -f ${quoted} /bin/bash "$@"`;
		writeFileSync(this.shellPath, `#!/bin/sh\n${command}\n`, { mode: 0o700 });
		chmodSync(this.shellPath, 0o700);
	}
}
