/** The checkout a release is made in: git there, and whether the agent could change it. */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import { type AccessPolicy, canonical, commandWritable, policyFrom, within } from "../runner/access.ts";

/** The environment for git, npm and the build: settings meant for others, and node_modules/.bin on the PATH, stay out. */
export function cleanEnv(): NodeJS.ProcessEnv {
	const kept = ["HOME", "LANG", "TERM", "TMPDIR", "SSH_AUTH_SOCK", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS"];
	const path = (process.env.PATH ?? "").split(delimiter).filter((folder) => folder.startsWith("/") && !folder.includes("node_modules"));
	return { ...Object.fromEntries(kept.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]])), PATH: path.join(delimiter) };
}

/** Leaves the folders the agent may write in out of this process's PATH, or git, npm or gh could be its own. */
export function keepPathSafe(stateDir: string): void {
	const open = commandWritable(readPolicy(stateDir));
	const safe = (folder: string) => ![folder, canonical(folder)].some((each) => open.some((root) => within(each, root)));
	process.env.PATH = (process.env.PATH ?? "").split(delimiter).filter(safe).join(delimiter);
}

function readPolicy(stateDir: string): AccessPolicy {
	const file = join(stateDir, "access.jsonc");
	const access = existsSync(file) ? readFileSync(file, "utf8") : undefined;
	const policy = policyFrom(access, file, stateDir);
	if (access !== undefined && policy.summary.error !== undefined) throw new Error(policy.summary.error);
	return policy;
}

export function gitIn(folder: string) {
	return (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd: folder, env: cleanEnv(), encoding: "utf8", maxBuffer: 1e8 });
}

/**
 * Why a release can't be made in this checkout: the agent may write in it, or in its git folder, which is elsewhere for
 * a worktree. Ask before any other git command: a repo's own config can name programs that `git status` runs.
 */
export function checkoutProblem(root: string, stateDir: string): string | undefined {
	const policy = readPolicy(stateDir);
	const places = [root, gitIn(root)("rev-parse", "--path-format=absolute", "--git-common-dir").trim()].map((place) => realpathSync(place));
	const open = commandWritable(policy).find((folder) => places.some((place) => within(place, folder) || within(folder, place)));
	return open === undefined ? undefined : `the agent may write in ${open}, and so change this checkout, which makes what every machine runs. Use a clone it has no grant for`;
}
