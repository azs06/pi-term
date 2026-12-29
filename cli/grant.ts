/**
 * `pt grant`: the folders the agent may use on this machine, in access.jsonc (runner/grant.ts changes it; the runner
 * reads it again by itself). docs/runner.md says what a grant means.
 */
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { canonical, expandHome, policyFrom, within } from "../runner/access.ts";
import { applyGrants, normalizeGrantPath, removeGrant, tildePath } from "../runner/grant.ts";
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
const STARTUP = [".zshenv", ".zprofile", ".zshrc", ".zlogin", ".zlogout", ".bashrc", ".bash_profile", ".bash_login", ".profile", ".bash_logout", ".config/fish/config.fish"];

export type GrantIo = {
	readonly stateDir: string;
	readonly home: string;
	/** The code the runner runs from, when that is a checkout: never the agent's to write. */
	readonly checkout?: string;
	readonly say: (line: string) => void;
	readonly warn: (line: string) => void;
	readonly ask?: (question: string) => Promise<string>;
};

/** The folder a path names, every symlink followed, and as it is saved: absolute or `~/...`. */
function named(given: string, home: string): { readonly target: string; readonly path: string } {
	const target = canonical(resolve(expandHome(given)));
	const path = tildePath(target, home);
	if (normalizeGrantPath(path) !== path) throw new Error(`can't grant ${JSON.stringify(path)}: its name ends with a space`);
	return { target, path };
}

export async function grant(command: GrantCommand, { stateDir, home, checkout, say, warn, ask }: GrantIo): Promise<void> {
	const file = join(stateDir, "access.jsonc");
	const text = existsSync(file) ? readFileSync(file, "utf8") : undefined;
	const policy = text === undefined ? undefined : policyFrom(text, file, stateDir);
	const error = policy?.summary.error;
	// Removing the grant that is wrong may be what fixes it.
	if (error !== undefined && command.kind !== "remove") throw new Error(`the agent can use nothing here until this is fixed: ${error}`);
	if (command.kind === "list") {
		const folders = policy?.summary.folders ?? [];
		if (folders.length === 0) return say("No folders granted.");
		const width = Math.max(...folders.map(({ path }) => path.length));
		for (const { path, access, note } of folders) say(`${path.padEnd(width)}  ${access}${note === undefined ? "" : `  ${note}`}`);
		return;
	}
	const { target, path } = named(command.path, home);
	if (command.kind === "remove") {
		const { removed, warnings } = removeGrant(file, path, stateDir, home, checkout);
		for (const each of warnings) warn(each);
		if (removed === undefined) throw new Error(`${path} isn't granted. pt grant lists what is`);
		return say(`Removed ${removed}.`);
	}

	const there = statSync(target, { throwIfNoEntry: false });
	if (there !== undefined && !there.isDirectory()) throw new Error(`${path} is not a folder`);
	// A mistyped command would else make a folder of that name, and hand it to the agent.
	if (there === undefined && command.short && !/^~|\//.test(command.path)) throw new Error(`no folder ${command.path} here. To make it and grant it: pt grant add ${command.path}`);
	const access = command.read ? "read" : "read-write";
	if (access === "read-write" && !policy?.grants.some((each) => each.write && each.path === target)) {
		const startup = STARTUP.filter((name) => within(canonical(join(home, name)), target));
		if (startup.length > 0 || within(canonical(join(home, DATA)), target)) {
			const example = startup.find((name) => existsSync(join(home, name))) ?? startup[0];
			warn(
				`With ${path} read-write the sandbox no longer protects you: ${example === undefined ? "a command the agent runs could change what you run outside it" : `a command the agent runs could change ~/${example}, which your next terminal runs outside it`}. Grant the folders you work in instead.`,
			);
			if (!command.yes) {
				if (ask === undefined) throw new Error("nothing granted: pass --yes to grant it anyway");
				if (!saidYes(await ask("Grant it anyway? [y/N] "))) throw new Error("nothing granted");
			}
		}
	}
	const { added, updated, warnings } = applyGrants(file, [{ path, access, ...(command.note !== undefined && { note: command.note }) }], stateDir, home, checkout);
	for (const each of warnings) warn(each);
	if (text === undefined) {
		// The new file grants the workspace too.
		mkdirSync(join(home, "workspace"), { recursive: true });
		if (target !== canonical(join(home, "workspace"))) say("Granted ~/workspace (read-write).");
		else if (added.length === 0) return say(`Granted ${path} (${access}).`);
	}
	say(added.length + updated.length === 0 ? `${path} is granted already (${access}).` : `Granted ${path} (${access}).`);
}

export async function run(args: readonly string[]): Promise<void> {
	try {
		const host = { platform: hostPlatform(), home: homedir(), env: process.env };
		const service = readService(host);
		// The runner keeps the checkout it runs from read-only, whichever pt is asked.
		const io: GrantIo = { stateDir: runtimeHome(host, service), home: host.home, checkout: service?.checkout ?? CHECKOUT, say: (line) => console.log(line), warn: (line) => console.error(line), ...(process.stdin.isTTY && { ask: askHere }) };
		await grant(parseGrant(args), io);
	} catch (error) {
		console.error((error as Error).message);
		process.exitCode = 1;
	}
}
