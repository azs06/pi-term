/**
 * `pt onboard`: makes this machine one of a PiTerm's (docs/pt-cli/phase-2.md, section 5). It pairs it, writes its grants
 * and installs its runner's service. What can fail, or needs an answer, comes before the pairing: no code is approved for
 * a machine that then can't run. Run again at any point, it goes on with what is still missing. It is no login, which
 * would let this machine approve what the agent asks: `pt login` has its own code.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { plantedOn, policyFrom } from "../runner/access.ts";
import { applyGrants, COPIES_FOLDER, openCopiesFolder, unmakeable } from "../runner/grant.ts";
import { accessHeaders, finishPairing, keepAccessAddress, LOST_PAIRING, pair, pairingWaits, readPaired, RUNNER_JSON, RUNNER_TOKEN, workerAddress } from "../runner/pair.ts";
import { runnerOs } from "../runner/platform.ts";
import { CHECKOUT } from "../runner/root.ts";
import type { ToolsChoice } from "../runner/sandbox-tools.ts";
import { askRunner } from "../runner/status.ts";
import { askHere, saidYes, SIGNALS } from "./ask.ts";
import { readLogin, savedAddress, stateDirOf } from "./auth.ts";
import { type Build, browserAnswer, browserBuild, removeBrowser } from "./browser.ts";
import { runnerIsOlder } from "./download.ts";
import { planGrant } from "./grant.ts";
import { checkInstall, checkMachine, granted, type Identity, install, saidBy, saveIdentity, tryBrowser, warnOfAccess, whoItIs } from "./runtime.ts";
import { type Machine, setUpSandbox } from "./sandbox-tools.ts";
import { dataProblem, type Host, readService, runtimeHome, thisHost } from "./service.ts";

export const ONBOARD_USAGE = `usage: pt onboard [address] [--grant <path>]... [--grant-read <path>]... [--no-service] [--re-pair] [--yes]
                  [--browser | --no-browser]                    (macOS)
                  [--sandbox-tools=auto|system|bundled]         (Linux and WSL)`;

export type OnboardCommand = {
	readonly address?: string;
	readonly grants: readonly { readonly path: string; readonly read: boolean }[];
	readonly browser?: boolean;
	readonly tools?: ToolsChoice;
	readonly service: boolean;
	readonly rePair: boolean;
	readonly yes: boolean;
};

export function parseOnboard(args: readonly string[]): OnboardCommand {
	let address: string | undefined;
	let browser: boolean | undefined;
	let tools: ToolsChoice | undefined;
	const grants: { path: string; read: boolean }[] = [];
	const flags = new Set<string>();
	for (let at = 0; at < args.length; at++) {
		const arg = args[at];
		const [, name, value] = /^(--(?:grant|grant-read|sandbox-tools))(?:=(.*))?$/s.exec(arg) ?? [];
		if (name !== undefined) {
			const given = value ?? args[++at];
			if (!given || (value === undefined && given.startsWith("-"))) throw new Error(`${name} needs a ${name === "--sandbox-tools" ? "choice: auto, system or bundled" : "path"}`);
			if (name !== "--sandbox-tools") grants.push({ path: given, read: name === "--grant-read" });
			else if (given === "auto" || given === "system" || given === "bundled") tools = given;
			else throw new Error("--sandbox-tools takes auto, system or bundled");
		} else if (arg === "--browser" || arg === "--no-browser") {
			if (browser !== undefined && browser !== (arg === "--browser")) throw new Error("--browser or --no-browser, not both");
			browser = arg === "--browser";
		} else if (["--no-service", "--re-pair", "--yes", "-y"].includes(arg)) flags.add(arg);
		else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}\n${ONBOARD_USAGE}`);
		else if (address === undefined) address = arg;
		else throw new Error(`one address only\n${ONBOARD_USAGE}`);
	}
	return {
		...(address !== undefined && { address }),
		grants,
		...(browser !== undefined && { browser }),
		...(tools !== undefined && { tools }),
		service: !flags.has("--no-service"),
		rePair: flags.has("--re-pair"),
		yes: flags.has("--yes") || flags.has("-y"),
	};
}

export type OnboardIo = {
	/** Missing without a terminal to ask in. */
	readonly ask?: (question: string) => Promise<string>;
	/** For tests: what a Linux machine is. */
	readonly machine?: Machine;
	/** Another browser than the pinned one. */
	readonly build?: Build;
};

/** How long the closing words wait for the runner to connect. */
const CONNECT_MS = 10_000;
/** How long an answer on its way is waited for after a Ctrl-C: it may hold the credential, given out once. */
const LAST_ANSWER_MS = 5_000;

export async function onboard(command: OnboardCommand, host: Host & { readonly foreign?: string }, io: OnboardIo = {}): Promise<void> {
	const { say } = host;
	const mac = host.platform.os === "darwin";
	const stopHere = () => {
		if (host.interrupted?.()) throw new Error("interrupted");
	};
	if (!mac && command.browser !== undefined) throw new Error("--browser and --no-browser are for macOS. Elsewhere the screenshot tool uses a Chromium on the PATH");
	if (mac && command.tools !== undefined) throw new Error("--sandbox-tools is for Linux and WSL. macOS has a sandbox of its own");
	if (mac && command.browser) browserBuild();
	if (command.service && host.foreign !== undefined) throw new Error(`${host.foreign}. Without the service: --no-service`);
	await checkMachine(host, command.service, true);
	const problem = dataProblem(host.home);
	if (problem !== undefined) throw new Error(problem);

	const old = readService(host);
	const stateDir = runtimeHome(host, old);
	const usual = join(host.home, ".config/pi-term");
	// The usual one is protected whatever is granted. Another may have been a folder like any other until now.
	const link = stateDir === usual ? undefined : (plantedOn(stateDir, usual) ?? plantedOn(stateDir, stateDir));
	if (link !== undefined) throw new Error(`${stateDir} is found through the symlink ${link}, which the agent could have made. Name the real folder in PI_TERM_HOME`);
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	chmodSync(stateDir, 0o700);
	finishPairing(stateDir);
	const service = command.service ? await checkInstall(host) : undefined;

	const accessFile = join(stateDir, "access.jsonc");
	const fresh = !existsSync(accessFile);
	const { error } = policyFrom(fresh ? `{ "folders": [{ "path": "~/workspace", "access": "read-write" }] }` : readFileSync(accessFile, "utf8"), accessFile, stateDir).summary;
	if (error !== undefined) throw new Error(`the agent could use nothing here until this is fixed: ${error}`);

	const token = join(stateDir, RUNNER_TOKEN);
	const paired = existsSync(token) && readFileSync(token, "utf8").trim() !== "";
	const again = paired && command.rePair;
	const { url, self } = whichPiTerm(command, host, stateDir, paired && !again);
	if (again && !command.service && old?.kind === "checkout") throw new Error("the service there now is runner/install.sh's and names this machine itself, so a new pairing has to replace it: leave out --no-service");

	const { ask } = io;
	if (again) {
		say(`This machine is paired already${self === undefined ? "" : ` as "${self.id}" with ${self.url}`}. That goes on until the new pairing is here.`);
		if (!command.yes) {
			if (ask === undefined) throw new Error("nothing changed: pass --yes to replace the pairing");
			const answer = await ask("Pair it again? [y/N] ");
			stopHere();
			if (!saidYes(answer)) throw new Error("nothing changed");
		}
	}
	const wanted = [...command.grants];
	if (fresh && wanted.length === 0 && ask !== undefined) {
		for (const path of await askFolders(ask, say)) wanted.push({ path, read: false });
		stopHere();
	}
	const grants: (() => void)[] = [];
	const { checkout = CHECKOUT } = old ?? {};
	for (const { path, read } of wanted) {
		grants.push(await planGrant({ kind: "add", paths: [path], read, yes: command.yes, short: false }, { stateDir, home: host.home, env: host.env, checkout, say, warn: say, ...(ask && { ask }) }));
		stopHere();
	}
	let browser = mac ? (command.browser ?? browserAnswer(stateDir)) : undefined;
	if (mac && browser === undefined && ask !== undefined) {
		browser = saidYes(await ask("Let the agent take screenshots of web pages? It needs a headless browser of its own (105 MB). [y/N] "));
		stopHere();
		// Kept, so that it isn't asked again.
		if (!browser) removeBrowser({ ...host, say: () => {} }, stateDir);
	}
	if (fresh) {
		const why = unmakeable(join(host.home, "workspace"));
		if (why !== undefined) throw new Error(`the agent needs the folder ~/workspace: ${why}`);
	}
	if (!mac) {
		const sandbox = await setUpSandbox(host, stateDir, command.tools, service?.path, io.machine);
		if (sandbox.problem !== undefined && !(paired && !again)) throw new Error(`not paired: the agent couldn't run anything on this machine: ${sandbox.problem}`);
		if (sandbox.problem !== undefined) say(`Warning: the agent can't run anything on this machine: ${sandbox.problem}`);
	}
	stopHere();

	keepAccessAddress(stateDir, old?.env.PI_TERM_URL, host.env.PI_TERM_URL, url);
	let isPaired = paired && !again;
	try {
		if (!isPaired) await pairHere(host, stateDir, url, again);
		isPaired = true;
		// pair() saves the address; a machine paired before it did, or by `pt runner-token`, lacks it.
		const known = { ...host, env: { ...host.env, PI_TERM_URL: url } };
		const now = whoItIs(known, stateDir, old);
		stopHere();
		if (!existsSync(accessFile)) {
			mkdirSync(join(host.home, "workspace"), { recursive: true });
			applyGrants(accessFile, [{ path: "~/workspace", access: "read-write" }], stateDir, host.home, checkout);
			say(`Granted ~/workspace (read-write).${grants.length === 0 ? " For more: pt grant <folder>" : ""}`);
		}
		openCopies(host, stateDir, checkout, fresh);
		while (grants.length > 0) {
			grants[0]!();
			grants.shift();
			wanted.shift();
		}
		if (browser) await tryBrowser(host, stateDir, io.build);
		else if (command.browser === false) removeBrowser(host, stateDir);
		else if (mac && browser === undefined) say("The agent can't take screenshots of web pages. To let it: pt runtime browser install");
		stopHere();
		if (command.service) {
			await install(known, again);
			await connected(host, stateDir, now.url);
		} else {
			saveIdentity(stateDir, now);
			warnOfAccess(host, granted(stateDir));
			say(`This machine is "${now.id}" at ${now.url}.`);
			if ((await askRunner(stateDir)) === undefined) say("To start its runner: pt runtime run");
			else if (again || runnerIsOlder(stateDir)) say(`Its runner goes on as it was until it starts again${old === undefined ? "" : ": pt runtime restart"}.`);
		}
		next(host, stateDir, now.url);
	} catch (cause) {
		if (!isPaired && !pairingWaits(stateDir)) throw cause;
		// What was asked for and isn't kept anywhere yet.
		const left = [
			...(isPaired && (saidBy(host, stateDir, readService(host))?.PI_TERM_URL ?? readPaired(stateDir).paired?.url) === undefined ? [inShell(url)] : []),
			...wanted.flatMap(({ path, read }) => [read ? "--grant-read" : "--grant", inShell(path)]),
			...(wanted.length > 0 && command.yes ? ["--yes"] : []),
			...(browser !== undefined && browser !== browserAnswer(stateDir) ? [browser ? "--browser" : "--no-browser"] : []),
			...(command.service ? [] : ["--no-service"]),
		];
		throw new Error(`${(cause as Error).message}\n${isPaired ? "This machine is paired, and stays so. " : ""}To go on from here: ${["pt onboard", ...left].join(" ")}`, { cause });
	}
}

export const inShell = (path: string) => (/^[\w~./@%+=:,-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`);

/** Opens the folder for task copies, once on a machine, and says so. That it can't be is no reason to stop. */
export function openCopies(host: Pick<Host, "home" | "say">, stateDir: string, checkout: string | undefined, always = false): void {
	try {
		if (openCopiesFolder(join(stateDir, "access.jsonc"), stateDir, host.home, checkout, always)) host.say(`Granted ${COPIES_FOLDER} (read-write), for the copies that tasks work in.`);
	} catch (error) {
		host.say(`Warning: could not open ${COPIES_FOLDER} for task copies: ${(error as Error).message}`);
	}
}

/** The words of a line, as a shell takes them apart: a space in a path is quoted, or has a backslash before it. */
export const pathWords = (line: string): string[] => [...line.matchAll(/(?:"[^"]*"|'[^']*'|\\.|[^\s"'\\])+|["'\\]/g)].map(([word]) => word.replaceAll(/"([^"]*)"|'([^']*)'|\\(.)/g, "$1$2$3"));

/** The folders of the user's code, if any. A word that is no path is no answer: it would name a folder to make. */
async function askFolders(ask: NonNullable<OnboardIo["ask"]>, say: Host["say"]): Promise<string[]> {
	for (;;) {
		const answer = (await ask("Where is your code? One folder or several. The agent may change what is in them. [~/code ~/work, Enter: skip] ")).trim();
		if (/^(no?|skip)?$/i.test(answer)) return [];
		const paths = pathWords(answer);
		const wrong = paths.find((path) => !/^~|\//.test(path));
		if (wrong === undefined) return paths;
		say(`"${wrong}" is no path: give one like ~/code.`);
	}
}

/** The address to pair with, or the one this machine is paired with, and, where that can be told, as whom. */
function whichPiTerm({ address, rePair }: OnboardCommand, host: Host, stateDir: string, keep: boolean): { readonly url: string; readonly self?: Identity } {
	const old = readService(host);
	const given = address === undefined ? undefined : workerAddress(address);
	const { paired, error } = readPaired(stateDir);
	if (error !== undefined && keep) throw new Error(`${error}. Correct it, or pair this machine again: pt onboard --re-pair`);
	const saved = (saidBy(host, stateDir, old)?.PI_TERM_URL ?? paired?.url)?.replace(/\/$/, "");
	if (keep && saved !== undefined && given !== undefined && given !== URL.parse(saved)?.origin) {
		// One given for a machine paired before addresses were saved may have been mistyped.
		const mend = paired?.url === undefined ? "" : `. If it never was, correct "url" in ${join(stateDir, RUNNER_JSON)}`;
		throw new Error(`this machine is paired with ${saved}, not ${given}. To move it there: pt onboard ${given} --re-pair${mend}`);
	}
	// Where pt is logged in may be another PiTerm, which must not get the credential of a machine that is paired.
	const elsewhere = given ?? saved ?? (keep ? undefined : savedAddress(stateDirOf(host.env))) ?? (host.env.PI_TERM_URL?.trim() || undefined);
	if (elsewhere === undefined) throw new Error(`${keep ? "this machine is paired, but with which PiTerm isn't saved here." : "which PiTerm?"} Give its address: pt onboard https://pi.example.com`);
	const url = keep && saved !== undefined ? saved : workerAddress(elsewhere);
	if (!keep && !rePair) return { url };
	try {
		return { url, self: whoItIs({ ...host, env: { ...host.env, PI_TERM_URL: keep ? url : saved } }, stateDir, old) };
	} catch (cause) {
		// One that is about to be replaced needn't make sense.
		if (keep) throw cause;
		return { url };
	}
}

async function pairHere(host: Host, stateDir: string, url: string, again: boolean): Promise<void> {
	const { say, signal, interrupted } = host;
	const before = again ? readPaired(stateDir).paired : undefined;
	/** An ask after the code whose answer hasn't come: an approval gives the credential out with it, once. */
	let unanswered = false;
	try {
		const now = await pair({
			url,
			agent: host.env.PI_TERM_AGENT ?? "root",
			stateDir,
			host: host.env.PI_TERM_HOSTNAME ?? hostname(),
			os: runnerOs(),
			headers: accessHeaders(host.env, stateDir, url),
			// What is there without a credential pairs with nothing.
			replace: true,
			say: (line) => void (interrupted?.() || say(line)),
			sleep: async (ms) => {
				await new Promise<void>((done) => {
					if (signal?.aborted) return done();
					const timer = setTimeout(done, ms);
					signal?.addEventListener("abort", () => (clearTimeout(timer), done()), { once: true });
				});
				if (interrupted?.()) throw new Error("interrupted");
			},
			fetch: async (input, init) => {
				const poll = String(input).split("?")[0]!.endsWith("/poll");
				const late = new AbortController();
				const stop = () => (poll ? setTimeout(() => late.abort(), LAST_ANSWER_MS).unref() : late.abort());
				if (signal?.aborted) stop();
				signal?.addEventListener("abort", stop, { once: true });
				unanswered = poll;
				try {
					const response = await fetch(input, { ...init, signal: AbortSignal.any([late.signal, ...(init?.signal ? [init.signal] : [])]) });
					const text = await response.text();
					unanswered = false;
					return new Response(text || null, { status: response.status, headers: response.headers });
				} finally {
					signal?.removeEventListener("abort", stop);
				}
			},
		});
		if (before !== undefined && (before.id !== now.id || (before.url !== undefined && before.url !== now.url))) say(`"${before.name ?? before.id}" stays listed at ${before.url ?? "its PiTerm"}, in Settings → Machines. Remove it there.`);
	} catch (cause) {
		const { message } = cause as Error;
		if (pairingWaits(stateDir)) throw cause;
		const cut = unanswered && interrupted?.() === true;
		// Approved in this machine's place, its old credential ended as the new one was given out.
		const theOld = cut || message.includes(LOST_PAIRING) ? "If it was approved as this same machine, its old pairing has ended too: pt onboard --re-pair." : "The pairing there was is as it was.";
		throw new Error([`${again ? "not paired again" : "not paired"}: ${interrupted?.() ? "interrupted" : message}.`, ...(cut ? [`${LOST_PAIRING}.`] : []), ...(again ? [theOld] : [])].join(" "), { cause });
	}
}

/** Waits a little for the runner to connect. It goes on trying by itself, so that it hasn't is no failure. */
async function connected(host: Host, stateDir: string, url: string): Promise<void> {
	for (let waited = 0; ; waited += 250) {
		const answer = await askRunner(stateDir);
		if (typeof answer === "object" && answer.connected) return host.say(`Connected to ${url}.`);
		if (waited < CONNECT_MS && !host.interrupted?.()) {
			await host.sleep(250);
			continue;
		}
		const why = typeof answer === "object" && answer.trouble !== undefined ? `: ${answer.trouble}` : "";
		return host.say(answer === undefined ? "Its runner has stopped again. Why: pt runtime logs" : `Its runner is up, but not connected yet${why}. It keeps trying: pt runtime status`);
	}
}

function next(host: Host, stateDir: string, url: string): void {
	// A login on a Restricted machine could approve what the agent asks on the others.
	if (readPaired(stateDir).paired?.restricted) return;
	if (readLogin(stateDirOf(host.env))?.url !== URL.parse(url)?.origin) host.say(`To chat from here too: pt login ${url}`);
}

export async function run(args: readonly string[]): Promise<void> {
	let stopped: number | undefined;
	const stopping = new AbortController();
	const stop = (code: number) => {
		stopped ??= code;
		stopping.abort();
	};
	const host = thisHost((line) => console.log(line), () => stopped !== undefined, stopping.signal);
	// Nor may writing to a terminal that closed end pt halfway.
	for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
	// What is under way ends, or is undone, first.
	for (const [signal, code] of SIGNALS) process.on(signal, () => stop(code));
	try {
		await onboard(parseOnboard(args), host, process.stdin.isTTY ? { ask: (question) => askHere(question, () => stop(130)) } : {});
		process.exitCode = stopped ?? 0;
	} catch (error) {
		console.error((error as Error).message);
		process.exitCode = stopped ?? 1;
	}
}
