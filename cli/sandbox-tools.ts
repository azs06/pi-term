/**
 * `pt runtime sandbox` (Linux and WSL): the bubblewrap and pasta that the agent's commands run in. The machine's own when
 * they work, else pi-term's static builds, which runner/sandbox-tools.json pins and which need no sudo. Where AppArmor
 * keeps those from running (Ubuntu 23.10 and later), it prints the sudo command that installs the pi-term-sandbox package.
 * The runner's own probe says which copies work, so pt looks none up, and runs none, by rules of its own.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { bundledRunFrom } from "../runner/access.ts";
import { writePrivate } from "../runner/pair.ts";
import { sandboxChoice } from "../runner/root.ts";
import { sandboxReport } from "../runner/sandbox-report.ts";
import { assetName, SANDBOX_TOOLS_DIR, sandboxToolsManifest, type SandboxToolsManifest, toolArch, type ToolsChoice, toolsChoice } from "../runner/sandbox-tools.ts";
import { download, noteChange, removeDownloads, staging } from "./download.ts";
import type { Host } from "./service.ts";

/** What this machine is, which tests make up. */
export type Machine = {
	readonly manifest: SandboxToolsManifest;
	readonly arch: string;
	/** AppArmor lets only programs with a profile make a sandbox. */
	readonly restricted: boolean;
	readonly apt: boolean;
	/** The copies the runner would use, as runner/sandbox-report.ts has them. */
	readonly probe: (stateDir: string) => readonly string[];
};

/** Its lines, by key. */
export const readReport = (lines: readonly string[]): Record<string, string | undefined> => Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));

function thisMachine(path: string | undefined): Machine {
	const restriction = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
	return {
		manifest: sandboxToolsManifest(),
		arch: process.arch,
		restricted: existsSync(restriction) && readFileSync(restriction, "utf8").trim() === "1",
		apt: existsSync("/usr/bin/apt-get"),
		probe: (stateDir) => asService(path, () => sandboxReport(stateDir)),
	};
}

/** Runs `probe` where the service's runner would: in / and with the service's PATH, which decide what programs it finds. */
function asService<T>(path: string | undefined, probe: () => T): T {
	const before = { path: process.env.PATH, folder: process.cwd() };
	process.chdir("/");
	if (path !== undefined) process.env.PATH = path;
	try {
		return probe();
	} finally {
		process.chdir(before.folder);
		if (before.path === undefined) delete process.env.PATH;
		else process.env.PATH = before.path;
	}
}

export type SandboxResult = {
	/** A runner that is up must start again to use what is there now. */
	readonly changed: boolean;
	/** Why the agent can run nothing here, and what helps. Undefined: it can. */
	readonly problem?: string;
};

/** Sees that this machine has a sandbox: `choice` as `--sandbox-tools` takes it, else the one kept. `path`: the service's PATH. */
export async function setUpSandbox(host: Host, stateDir: string, choice: ToolsChoice | undefined, path?: string, machine: Machine = thisMachine(path)): Promise<SandboxResult> {
	const kept = toolsChoice(stateDir);
	const chosen = choice ?? kept;
	const answer = join(stateDir, "sandbox-tools");
	if (chosen === "auto") rmSync(answer, { force: true });
	else if (chosen !== kept) writePrivate(answer, `${chosen}\n`);
	let changed = chosen !== kept;
	if (changed) noteChange(stateDir);
	let failed: string | undefined;
	const fetchTools = async () => {
		try {
			changed = (await downloadTools(host, stateDir, machine)) || changed;
		} catch (error) {
			if (host.interrupted?.()) throw error;
			failed = (error as Error).message;
		}
	};
	if (chosen === "system") changed = removeTools(host, stateDir) || changed;
	if (chosen === "bundled") await fetchTools();
	const probe = () => readReport(machine.probe(stateDir));
	let found = probe();
	if (chosen === "auto" && !machine.restricted && (found.bwrap === undefined || found.pasta === undefined)) {
		await fetchTools();
		found = probe();
	}
	const whose = (from: string | undefined) => (from === "bundled" ? "pi-term's" : "the system's");
	const { bwrap, pasta } = found;
	if (bwrap !== undefined) host.say(`Sandbox: bubblewrap ${bwrap} (${whose(found.bwrap_from)}).`);
	if (bwrap !== undefined && pasta !== undefined) {
		host.say(`Network for commands: pasta ${pasta} (${whose(found.pasta_from)}).`);
		if (failed !== undefined) host.say(`Warning: pi-term's sandbox tools are not installed: ${failed}`);
		return { changed };
	}
	const [program, packaged] = bwrap === undefined ? ["bubblewrap", "bubblewrap"] : ["pasta", "passt"];
	const reason = (bwrap === undefined ? found.bwrap_error : found.pasta_error) ?? "no reason given";
	const helps = async () => {
		if (machine.restricted) return packageHelp(host, machine);
		if (failed !== undefined) return `pi-term's copy is not there: ${failed}. To try again: pt runtime sandbox`;
		if (chosen === "system") {
			// The runner's reason may say it already.
			return reason.includes(sandboxChoice("auto")) ? "" : `Install it (sudo apt install ${packaged}, or sudo dnf install ${packaged}), or let pt download pi-term's: pt runtime sandbox auto`;
		}
		return bwrap === undefined ? "It needs user namespaces: look at sysctl user.max_user_namespaces and kernel.unprivileged_userns_clone" : "It needs /dev/net/tun and user namespaces";
	};
	const help = await helps();
	const problem = `no ${program} here works${machine.restricted ? "" : ` (${reason})`}.${help && `\n${help}`}`;
	if (bwrap === undefined) return { changed, problem };
	host.say(`Warning: the agent's commands have no network on this machine: ${problem}`);
	return { changed };
}

/** The release's files, or those of the folder or address in PI_TERM_SANDBOX_TOOLS_URL, for a machine that is offline. Checked the same. */
function source({ env }: Host, file: string, url: string): string {
	const other = env.PI_TERM_SANDBOX_TOOLS_URL?.replace(/\/$/, "");
	return other ? `${other}/${file}` : url;
}

const sha256 = (path: string) => (lstatSync(path, { throwIfNoEntry: false })?.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : undefined);

/**
 * For a pt that `pt update` is about to switch to (cli/self-check.ts): where the runner uses pi-term's copies, the ones this
 * pt pins, beside those there are, which the machine may go back to.
 */
export async function addTools(host: Host, stateDir: string, machine: Machine = thisMachine(undefined)): Promise<void> {
	const root = join(host.home, SANDBOX_TOOLS_DIR);
	if (toolsChoice(stateDir) === "system" || !existsSync(root) || !readdirSync(root).some((name) => !name.startsWith("."))) return;
	// It looks at each file: a folder of theirs may be left from a download that was cut off.
	await downloadTools(host, undefined, machine);
}

/** pi-term's bwrap and pasta for this machine, where the runner looks for them. True: one was not there yet. Without `stateDir`, other versions stay. */
async function downloadTools(host: Host, stateDir: string | undefined, { manifest, arch }: Machine): Promise<boolean> {
	const cpu = toolArch(arch);
	if (cpu === undefined) throw new Error(`there are none for this processor (${arch})`);
	return staging(host.home, "sandbox-tools", async (stage, root) => {
		// As the runner has it: writable by no one else (runner/sandbox-tools.ts).
		chmodSync(join(root, ".."), (lstatSync(join(root, "..")).mode & 0o777) & ~0o022);
		chmodSync(root, 0o755);
		const folder = join(root, manifest.version);
		if (lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() === false) rmSync(folder);
		mkdirSync(folder, { recursive: true });
		chmodSync(folder, 0o755);
		let changed = false;
		for (const name of ["bwrap", "pasta"] as const) {
			const { sha256: expected, url } = manifest.tools[name].binaries[cpu];
			const target = join(folder, name);
			if (sha256(target) !== expected) {
				host.say(`Downloading pi-term's ${name} ${manifest.tools[name].upstream}...`);
				await download(host, source(host, assetName(name, cpu), url), join(stage, name), expected);
				chmodSync(join(stage, name), 0o755);
				if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) rmSync(target, { recursive: true });
				renameSync(join(stage, name), target);
				if (stateDir !== undefined) noteChange(stateDir);
				changed = true;
			}
			chmodSync(target, 0o755);
		}
		// pasta runs <itself>.avx2 where there is one.
		rmSync(join(folder, "pasta.avx2"), { recursive: true, force: true });
		for (const old of readdirSync(root).filter((each) => stateDir !== undefined && each !== manifest.version && join(root, each) !== stage)) rmSync(join(root, old), { recursive: true, force: true });
		return changed;
	});
}

/** Removes pi-term's tools, and the checked copies of them that the runner runs. True: something was there. */
export function removeTools(host: Host, stateDir: string): boolean {
	const removed = removeDownloads(host.home, "sandbox-tools");
	const copies = ["bwrap", "pasta", "pasta.avx2"].map((name) => join(bundledRunFrom(stateDir), name)).filter((path) => lstatSync(path, { throwIfNoEntry: false }));
	for (const copy of copies) rmSync(copy, { recursive: true, force: true });
	if (removed || copies.length > 0) {
		noteChange(stateDir);
		host.say("Removed pi-term's sandbox tools.");
	}
	return removed || copies.length > 0;
}

/**
 * What the printed command runs as root, with the package ($1) and its sha256 ($2): it checks and installs a copy in a
 * folder only root can write, so what can change the download can't change what is installed. As in runner/install.sh.
 */
const ROOT_INSTALL = `d="$(mktemp -d)" || exit 1; cp -- "$1" "$d/pi-term-sandbox.deb" && echo "$2  $d/pi-term-sandbox.deb" | sha256sum -c - && apt install "$d/pi-term-sandbox.deb"; s=$?; rm -rf "$d"; exit "$s"`;

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** The way out where AppArmor restricts sandboxes. A profile for a copy in the user's folder would let anything put there make one. */
async function packageHelp(host: Host, { manifest: { deb }, apt }: Machine): Promise<string> {
	const why = "AppArmor lets only programs with a profile make a sandbox here (kernel.apparmor_restrict_unprivileged_userns=1), so pi-term's own copies can't run.";
	if (!apt) return `${why} Give the system's bwrap and pasta profiles that allow userns`;
	if (!deb.sha256) return `${why} This pt has no package for it`;
	const install = (path: string) => `sudo sh -c ${quoted(ROOT_INSTALL)} sh ${path} ${deb.sha256}`;
	let run: string;
	try {
		run = await staging(host.home, "sandbox-tools", async (stage, root) => {
			await download(host, source(host, deb.file, deb.url), join(stage, deb.file), deb.sha256);
			chmodSync(join(stage, deb.file), 0o644);
			renameSync(join(stage, deb.file), join(root, deb.file));
			return install(quoted(join(root, deb.file)));
		});
	} catch (error) {
		if (host.interrupted?.()) throw error;
		run = `d="$(mktemp -d)" && curl -fsSLo "$d/${deb.file}" ${deb.url} && ${install(`"$d/${deb.file}"`)}`;
	}
	return `${why} The pi-term-sandbox package has Debian's bubblewrap and passt, with profiles for them. Install it, and run this again:\n  ${run}`;
}
