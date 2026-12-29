/**
 * `pt grant`: the folders the agent may use on this machine, in access.jsonc (runner/grant.ts changes it; the runner
 * reads it again by itself). docs/runner.md says what a grant means.
 */
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { canonical, follow, policyFrom, within } from "../runner/access.ts";
import { applyGrants, expandWithHome, normalizeGrantPath, removeGrant, tildePath } from "../runner/grant.ts";
import { hostPlatform } from "../runner/platform.ts";
import { CHECKOUT } from "../runner/root.ts";
import { askHere, saidYes } from "./ask.ts";
import { DATA, readService, runtimeHome } from "./service.ts";

export const GRANT_USAGE = `usage: pt grant [list]
       pt grant [add] <path> [--read] [--note <text>] [--yes]
       pt grant remove <path>`;

export type GrantCommand =
	| { readonly kind: "list" }
	| { readonly kind: "add"; readonly path: string; readonly read: boolean; readonly note?: string; readonly yes: boolean; readonly short: boolean }
	| { readonly kind: "remove"; readonly path: string };

/** The first word is a command when it is one, even beside a folder of that name: `./list` is the folder. */
export function parseGrant(args: readonly string[]): GrantCommand {
	const words: string[] = [];
	let read = false;
	let yes = false;
	let note: string | undefined;
	for (let at = 0; at < args.length; at++) {
		const arg = args[at];
		if (arg === "--read") read = true;
		else if (arg === "--yes" || arg === "-y") yes = true;
		else if (arg === "--note" || arg.startsWith("--note=")) {
			note = (arg === "--note" ? args[++at] : arg.slice("--note=".length))?.trim();
			if (!note || note.length > 200) throw new Error("--note needs a text of at most 200 characters");
		} else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}\n${GRANT_USAGE}`);
		else words.push(arg);
	}
	const plain = !read && !yes && note === undefined;
	const [verb = "list", ...rest] = words;
	if (verb === "list") {
		if (rest.length > 0 || !plain) throw new Error(GRANT_USAGE);
		return { kind: "list" };
	}
	if (verb === "remove" || verb === "rm") {
		if (rest.length !== 1 || !plain) throw new Error(GRANT_USAGE);
		return { kind: "remove", path: rest[0] };
	}
	const short = verb !== "add";
	const paths = short ? words : rest;
	if (paths.length !== 1) throw new Error(GRANT_USAGE);
	return { kind: "add", path: paths[0], read, yes, short, ...(note !== undefined && { note }) };
}

/** What the user's shells run as they start, outside the sandbox. */
function startupFiles(home: string, env: GrantIo["env"]): string[] {
	const zsh = [".zshenv", ".zprofile", ".zshrc", ".zlogin", ".zlogout"];
	const set = (folder: string | undefined, names: readonly string[]) => (folder?.startsWith("/") ? names.map((name) => join(folder, name)) : []);
	return [
		...[...zsh, ".bashrc", ".bash_profile", ".bash_login", ".profile", ".bash_logout", ".config/fish/config.fish"].map((name) => join(home, name)),
		...set(env.ZDOTDIR, zsh),
		...set(env.XDG_CONFIG_HOME, ["fish/config.fish"]),
	];
}

/** Where the user's terminal finds programs: one added there may be run in place of the system's. */
function programFolders(home: string, env: GrantIo["env"]): string[] {
	const path = (env.PATH ?? "").split(delimiter).filter((folder) => folder.startsWith("/") && !folder.endsWith("/node_modules/.bin"));
	return [join(home, ".local/bin"), ...path];
}

/** Whether `target` holds `path`, or a symlink on the way there, which could be pointed elsewhere. */
function holds(target: string, path: string): boolean {
	const { real, links } = follow(path);
	return [real, ...links].some((place) => within(place, target));
}

export type GrantIo = {
	readonly stateDir: string;
	readonly home: string;
	readonly env: Readonly<Record<string, string | undefined>>;
	/** The code the runner runs from, when that is a checkout: never the agent's to write. */
	readonly checkout?: string;
	readonly say: (line: string) => void;
	readonly warn: (line: string) => void;
	readonly ask?: (question: string) => Promise<string>;
};

/** The folder a path names, every symlink followed, and as it is saved: absolute or `~/...`. */
function named(given: string, home: string): { readonly target: string; readonly path: string } {
	// As from an unset variable: it would else mean the folder pt runs in.
	if (given === "") throw new Error("the path is empty");
	const target = canonical(resolve(expandWithHome(given, home)));
	const path = tildePath(target, home);
	if (normalizeGrantPath(path) !== path) throw new Error(`can't grant ${JSON.stringify(path)}: its name ends with a space`);
	return { target, path };
}

/** A path as the user knows it, its symlinks not followed. */
const tildeName = (path: string, home: string) => (path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path);

export async function grant(command: GrantCommand, io: GrantIo): Promise<void> {
	const { stateDir, home, checkout, say, warn } = io;
	if (command.kind === "add") return (await planGrant(command, io))();
	const file = join(stateDir, "access.jsonc");
	const text = existsSync(file) ? readFileSync(file, "utf8") : undefined;
	const policy = text === undefined ? undefined : policyFrom(text, file, stateDir);
	const error = policy?.summary.error;
	// Removing the grant that is wrong may be what fixes it.
	if (error !== undefined && command.kind === "list") throw new Error(`the agent can use nothing here until this is fixed: ${error}`);
	if (command.kind === "list") {
		const folders = policy?.summary.folders ?? [];
		if (folders.length === 0) return say("No folders granted.");
		const width = Math.max(...folders.map(({ path }) => path.length));
		for (const { path, access, note } of folders) say(`${path.padEnd(width)}  ${access}${note === undefined ? "" : `  ${note}`}`);
		return;
	}
	const { path } = named(command.path, home);
	const { removed, warnings } = removeGrant(file, path, stateDir, home, checkout);
	for (const each of warnings) warn(each);
	if (removed === undefined) throw new Error(`${path} isn't granted. pt grant lists what is`);
	say(`Removed ${removed}.`);
}

/** Everything about a new grant that can fail or needs an answer. Returns what makes it. */
export async function planGrant(command: Extract<GrantCommand, { kind: "add" }>, { stateDir, home, env, checkout, say, warn, ask }: GrantIo): Promise<() => void> {
	const file = join(stateDir, "access.jsonc");
	const text = existsSync(file) ? readFileSync(file, "utf8") : undefined;
	const policy = text === undefined ? undefined : policyFrom(text, file, stateDir);
	if (policy?.summary.error !== undefined) throw new Error(`the agent can use nothing here until this is fixed: ${policy.summary.error}`);
	const { target, path } = named(command.path, home);
	const there = statSync(target, { throwIfNoEntry: false });
	if (there !== undefined && !there.isDirectory()) throw new Error(`${path} is not a folder`);
	// A mistyped command would else make a folder of that name, and hand it to the agent.
	if (there === undefined && command.short && !/^~|\//.test(command.path)) throw new Error(`no folder ${command.path} here. To make it and grant it: pt grant add ${command.path}`);
	const access = command.read ? "read" : "read-write";
	if (access === "read-write" && !policy?.grants.some((each) => each.write && each.path === target)) {
		const startup = startupFiles(home, env).filter((path) => holds(target, path));
		const programs = programFolders(home, env).find((path) => holds(target, path));
		const example = startup.find((path) => existsSync(path)) ?? startup[0];
		const could =
			example !== undefined
				? `change ${tildeName(example, home)}, which your next terminal runs outside it`
				: programs !== undefined
					? `put a program in ${tildeName(programs, home)}, where your terminal looks for them`
					: within(canonical(join(home, DATA)), target)
						? "change what you run outside it"
						: undefined;
		if (could !== undefined) {
			warn(`With ${path} read-write the sandbox no longer protects you: a command the agent runs could ${could}. Grant the folders you work in instead.`);
			if (!command.yes) {
				if (ask === undefined) throw new Error("nothing granted: pass --yes to grant it anyway");
				if (!saidYes(await ask("Grant it anyway? [y/N] "))) throw new Error("nothing granted");
			}
		}
	}
	const apply = (dryRun: boolean) => applyGrants(file, [{ path, access, ...(command.note !== undefined && { note: command.note }) }], stateDir, home, checkout, { dryRun });
	apply(true);
	return () => {
		const fresh = !existsSync(file);
		const { added, updated, warnings } = apply(false);
		for (const each of warnings) warn(each);
		if (fresh) {
			// The new file grants the workspace too.
			mkdirSync(join(home, "workspace"), { recursive: true });
			if (target !== canonical(join(home, "workspace"))) say("Granted ~/workspace (read-write).");
			else if (added.length === 0) return say(`Granted ${path} (${access}).`);
		}
		say(added.length + updated.length === 0 ? `${path} is granted already (${access}).` : `Granted ${path} (${access}).`);
	};
}

export async function run(args: readonly string[]): Promise<void> {
	try {
		const host = { platform: hostPlatform(), home: homedir(), env: process.env };
		const service = readService(host);
		// The runner keeps the checkout it runs from read-only, whichever pt is asked.
		const io: GrantIo = { stateDir: runtimeHome(host, service), home: host.home, env: process.env, checkout: service?.checkout ?? CHECKOUT, say: (line) => console.log(line), warn: (line) => console.error(line), ...(process.stdin.isTTY && { ask: askHere }) };
		await grant(parseGrant(args), io);
	} catch (error) {
		console.error((error as Error).message);
		process.exitCode = 1;
	}
}
