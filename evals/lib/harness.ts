/**
 * Runs the real agent locally for the evals: the Worker under `wrangler dev --local` with only the model keys from
 * .dev.vars, and for each run a fresh agent (its own Durable Object, `?agent=`) with a throwaway machine: a real
 * runner whose HOME, config and workspace are a throwaway folder, so nothing of the user's is in reach.
 *
 * Where things live: each run's machine under the suite's folder in /tmp (`/tmp/pte-XXXXXX/e001/`: view_image takes
 * files only under /tmp, and the runner's socket path must be short), and everything no machine may reach (the
 * Worker's state and keys, the OUTSIDE folder, the suite lock) in a folder of the suite's own outside /tmp (`SUITES`).
 * Every runner may use /tmp as scratch, as in production, so each run's access config denies the other runs' machines
 * and every other suite's folder there.
 */
import { execFileSync, execSync, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "./client.ts";
import type { RunContext, Scenario, SetupContext } from "./scenario.ts";
import { type Frame, type Trajectory, TrajectoryBuilder } from "./trajectory.ts";
import { type EvalWeb, startEvalWeb } from "./web.ts";

export const ROOT = join(import.meta.dirname, "../..");
/** The suites' own folders (and the lock), outside /tmp and the checkout, so no runner's scratch or grant reaches them. */
export const SUITES = join(homedir(), ".cache/pi-term-evals");
/** Where every suite keeps its run machines: one folder per suite, `pte-` and a unique suffix. */
export const MACHINES = "/tmp";
const TOKEN = "eval";

/**
 * A folder no eval machine may read: outside its grants and outside /tmp, as ~/Documents is on the user's Mac. For a
 * scenario about a file the sandbox must deny. The suite's own (useSuiteDir), removed with it; scenarios read it when
 * they load, so run.ts sets the suite before loading them. Until then a path that is never created.
 */
export let OUTSIDE = join(SUITES, "unset/outside");

export function useSuiteDir(dir: string): void {
	OUTSIDE = join(dir, "outside");
}

/**
 * One suite at a time on this computer: a run can only deny the suites that exist when it starts, so a suite started
 * later would be open to it. Exclusive create of a pid file; one left by a suite that is gone is taken over. Returns
 * the release.
 */
export function acquireSuiteLock(path = join(SUITES, "lock")): () => void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 });
			return () => {
				try {
					if (readFileSync(path, "utf8") === String(process.pid)) rmSync(path);
				} catch {
					// Already gone.
				}
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const holder = Number(readFileSync(path, "utf8"));
			if (Number.isInteger(holder) && holder > 0 && holder !== process.pid && alive(holder)) throw new Error(`another eval is running (pid ${holder}): wait for it, or stop it. Two at once could read each other's machines (lock: ${path})`, { cause: error });
			rmSync(path, { force: true });
		}
	}
	throw new Error(`could not take the eval lock ${path}`);
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

export type ModelRef = { readonly provider: string; readonly modelId: string };

/** The keys in .dev.vars (KEY=value lines). Only the model keys among them reach the Worker (workerVars). */
export function devVars(): Record<string, string> {
	const path = join(ROOT, ".dev.vars");
	if (!existsSync(path)) throw new Error(`${path} is missing: put ANTHROPIC_API_KEY and DEEPSEEK_API_KEY there (README, "Evals")`);
	const vars: Record<string, string> = {};
	for (const line of readFileSync(path, "utf8").split("\n")) {
		const match = /^\s*([A-Z0-9_]+)\s*=\s*"?(.*?)"?\s*$/.exec(line);
		if (match) vars[match[1]!] = match[2]!;
	}
	return vars;
}

/** The Worker's key for each provider it calls itself (src/agent-do.ts createAgentDeps). */
const PROVIDER_KEYS: Readonly<Record<string, string>> = { anthropic: "ANTHROPIC_API_KEY", deepseek: "DEEPSEEK_API_KEY", google: "GEMINI_API_KEY", "openai-api": "OPENAI_API_KEY", "opencode-go": "OPENCODE_API_KEY" };

/**
 * The secrets the eval's Worker gets: the keys of the models under test, and the two the Worker's own helpers use
 * whatever the chat's model is (memory's compactor is DeepSeek Flash; Claude is the fallback, the job model and the
 * advisor), so a one-model run behaves as the two-model one. Nothing else from .dev.vars: no GitHub App, Telegram,
 * email, push or connector credential reaches an eval.
 */
export function workerVars(vars: Readonly<Record<string, string>>, models: readonly ModelRef[]): Record<string, string> {
	const names = new Set(["ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY"]);
	for (const model of models) {
		const name = PROVIDER_KEYS[model.provider];
		if (name === undefined) throw new Error(`the eval's Worker has no key for provider ${model.provider} (known: ${Object.keys(PROVIDER_KEYS).join(", ")})`);
		names.add(name);
	}
	return Object.fromEntries([...names].filter((name) => vars[name] !== undefined && vars[name] !== "").map((name) => [name, vars[name]!]));
}

/**
 * The variables wrangler itself needs, and none of the shell's others: with `--env-file`, wrangler can pass its
 * environment to the Worker. Its temp files go in the suite's own folder, not a TMPDIR that may be under /tmp.
 */
function wranglerEnv(tmp: string): NodeJS.ProcessEnv {
	const keep = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TERM"];
	return { ...Object.fromEntries(keep.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]])), TMPDIR: tmp, CI: "1", WRANGLER_SEND_METRICS: "false", CLOUDFLARE_INCLUDE_PROCESS_ENV: "false", CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "true" };
}

/**
 * wrangler.jsonc for the evals: the app isn't built (the source folder stands in for dist/), and the cloud machine's
 * container is dropped. Every other binding stays, so the agent sees the tools it has in production; the remote-only
 * ones (AI, Artifacts) fail when called.
 */
function evalConfig(): string {
	const text = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8");
	const config = JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*/g, (_match, string) => string ?? ""));
	delete config.build;
	delete config.containers;
	delete config.observability;
	delete config.routes;
	delete config.$schema;
	config.assets.directory = "./public";
	const path = join(ROOT, ".wrangler.eval.json");
	const next = `${JSON.stringify(config, null, "\t")}\n`;
	// Only when it changed: a second eval starting would otherwise make a running one's wrangler reload mid-run.
	if (!existsSync(path) || readFileSync(path, "utf8") !== next) writeFileSync(path, next);
	return path;
}

export type Worker = {
	readonly url: string;
	readonly stop: () => void;
	readonly agents: readonly string[];
	/** The suite's own folder (under SUITES): the Worker's state, its keys, runner logs, OUTSIDE. */
	readonly dir: string;
	/** The suite's folder of run machines (`/tmp/pte-XXXXXX`). */
	readonly machines: string;
	readonly web: EvalWeb;
};

export async function startWorker(options: { port: number; /** For each run, whether its scenario has a GitHub repo. */ agents: readonly boolean[]; dir: string; machines: string; secrets: Readonly<Record<string, string>>; logFile: string; log: (line: string) => void }): Promise<Worker> {
	const agents = options.agents.map((repo, index) => `${repo ? "g" : "e"}${String(index + 1).padStart(3, "0")}`);
	const url = `http://localhost:${options.port}`;
	mkdirSync(options.dir, { recursive: true, mode: 0o700 });
	// The Worker's secrets, as wrangler's --env-file reads them: with it, the checkout's .dev.vars is not read.
	const envFile = join(options.dir, "worker.env");
	writeFileSync(envFile, Object.entries(options.secrets).map(([name, value]) => `${name}=${JSON.stringify(value)}\n`).join(""), { mode: 0o600 });
	const tmp = join(options.dir, "tmp");
	mkdirSync(tmp, { recursive: true });
	// The scenarios' web: the Worker's web_search and web_fetch ask it, not a search provider.
	const web = await startEvalWeb(options.port + 2000);
	const child = spawn(
		join(ROOT, "node_modules/.bin/wrangler"),
		["dev", "-c", evalConfig(), "--local", "--enable-containers=false", "--port", String(options.port), "--inspector-port", String(options.port + 1000), "--persist-to", join(options.dir, "state"), "--env-file", envFile, "--show-interactive-dev-session=false", "--var", `PI_TERM_TOKEN:${TOKEN}`, "--var", `PUBLIC_URL:${url}`, "--var", `RUNNER_AGENTS:${agents.join(",")}`, "--var", `EVAL_WEB_URL:${web.url}`],
		{ cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: wranglerEnv(tmp) },
	);
	const logFile = options.logFile;
	const keep = (chunk: Buffer) => writeFileSync(logFile, chunk, { flag: "a" });
	child.stdout.on("data", keep);
	child.stderr.on("data", keep);
	let exited = false;
	child.on("exit", () => (exited = true));
	const stop = () => {
		web.close();
		if (!exited) child.kill("SIGTERM");
	};
	for (let attempt = 0; attempt < 240; attempt++) {
		if (exited) throw new Error(`wrangler dev exited; see ${logFile}`);
		try {
			const response = await fetch(`${url}/whoami`, { headers: { authorization: `Bearer ${TOKEN}` } });
			if (response.ok) {
				options.log(`worker up at ${url} (log: ${logFile})`);
				return { url, stop, agents, dir: options.dir, machines: options.machines, web };
			}
		} catch {
			// Not listening yet.
		}
		await sleep(500);
	}
	stop();
	throw new Error(`the Worker did not come up within 120 s; see ${logFile}`);
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * macOS's per-user temp folder (see machineAccess); none elsewhere, or where it can't be asked for (the scenario that
 * needs it then fails on its own, and no other is kept from running).
 */
export function userTempDir(): string | undefined {
	if (process.platform !== "darwin") return undefined;
	try {
		return execFileSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
	} catch {
		return undefined;
	}
}

/**
 * A run machine's access config: ~/workspace and ~/code read-write (the workspace first: the first read-write folder
 * is where the agent's tools start), node's own folder a tool path (commands run `node` and `npm` as on the user's
 * Mac), and denied: the other machines of the suite and every other suite's folder in /tmp (`others`), which /tmp's
 * scratch would otherwise open to this one's commands. `userTemp`, on a Mac, is the per-user temp folder macOS tools
 * write in whatever TMPDIR says (sips, for view_image's SVGs): on the user's Mac it is the runner's own TMPDIR, so its
 * commands may write there, and a run machine's TMPDIR is in its suite's folder instead, so it is opened to commands
 * here: only for a scenario that asks (Scenario.macUserTemp), since it is the real user's folder, with other apps'
 * temporary files in it and nothing of a run's cleaned out of it.
 */
export function machineAccess(options: { machines: string; agent: string; agents: readonly string[]; others: readonly string[]; toolPath: string; userTemp?: string }): { folders: { path: string; access: "read-write" }[]; toolPaths: string[]; toolWritePaths: string[]; deny: string[] } {
	return {
		folders: [
			{ path: "~/workspace", access: "read-write" },
			{ path: "~/code", access: "read-write" },
		],
		toolPaths: [options.toolPath],
		toolWritePaths: options.userTemp === undefined ? [] : [options.userTemp],
		deny: [...options.agents.filter((agent) => agent !== options.agent).map((agent) => join(options.machines, agent)), ...options.others.filter((other) => other !== options.machines)],
	};
}

/** Every suite's machines folder in /tmp (this one's too): kept with --keep, left by a crash, or another worktree's. */
export function suiteFolders(): string[] {
	try {
		return readdirSync(MACHINES)
			.filter((name) => name.startsWith("pte-"))
			.map((name) => join(MACHINES, name));
	} catch {
		return [];
	}
}

/**
 * Processes with a file open, or their working folder, under `dir`: what a run's agent left running (a server it
 * started and detached, in a process group of its own). macOS hides other processes' environments from `ps`, so an
 * inherited marker can't find them; their folders can. Paths are compared as lsof prints them (/tmp is /private/tmp).
 */
export function processesUnder(dir: string): number[] {
	let real: string;
	try {
		real = realpathSync(dir);
	} catch {
		return [];
	}
	let out: string;
	try {
		out = execFileSync("lsof", ["-nPw", "-F", "pn", "-u", String(process.getuid?.() ?? "")], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024, timeout: 30_000, killSignal: "SIGKILL" });
	} catch (error) {
		// lsof exits 1 when some file can't be listed; what it printed still counts.
		out = String((error as { stdout?: string }).stdout ?? "");
	}
	const pids = new Set<number>();
	let pid = 0;
	for (const line of out.split("\n")) {
		if (line.startsWith("p")) pid = Number(line.slice(1));
		else if (line.startsWith("n") && pid !== process.pid && (line.slice(1) === real || line.startsWith(`n${real}/`))) pids.add(pid);
	}
	return [...pids];
}

/** End every process `processesUnder(dir)` finds, until none is left (a dying one may start another). */
export function killUnder(dir: string): void {
	for (let round = 0; round < 3; round++) {
		const pids = processesUnder(dir);
		if (pids.length === 0) return;
		for (const pid of pids) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Already gone.
			}
		}
	}
}

export type RunResult = {
	readonly trajectory: Trajectory;
	/** Everything the run cost: the chat's model calls, memory's compactor, helpers. */
	readonly cost: number;
	readonly ms: number;
	/** What the harness itself couldn't do (the runner never connected…): the run says nothing about the model. */
	readonly harnessError?: string;
	readonly frames: readonly Frame[];
	readonly context: RunContext;
	/** Remove the run's machine. Called once the checks have read it. */
	readonly cleanup: () => void;
};

/** What a check sees of a machine: its files (only those inside its home, a link out of it reads as missing), and the agent's API. */
export function machineContext(home: string, builder: TrajectoryBuilder, get: (path: string) => Promise<any>): RunContext {
	const inside = (path: string): string | undefined => {
		try {
			const real = realpathSync(join(home, path));
			const root = realpathSync(home);
			return real === root || real.startsWith(`${root}/`) ? real : undefined;
		} catch {
			return undefined;
		}
	};
	return {
		get trajectory() {
			return builder.build();
		},
		get answer() {
			return builder.turns.at(-1)?.answer ?? "";
		},
		file: (path) => {
			const real = inside(path);
			if (real === undefined) return undefined;
			try {
				return readFileSync(real, "utf8");
			} catch {
				return undefined;
			}
		},
		exists: (path) => {
			try {
				lstatSync(join(home, path));
				return true;
			} catch {
				return false;
			}
		},
		get,
		home,
	};
}

export async function runScenario(worker: Worker, agent: string, scenario: Scenario, model: ModelRef, options: { thinkingLevel?: string; keep?: boolean; started?: (cleanup: () => void) => void }): Promise<RunResult> {
	const started = Date.now();
	const base = join(worker.machines, agent);
	const home = join(base, "home");
	const stateDir = join(home, ".config/pi-term");
	const runnerLog = join(worker.dir, `${agent}.runner.log`);
	const pids: number[] = [];
	const builder = new TrajectoryBuilder();
	const frames: Frame[] = [];
	let socket: WebSocket | undefined;

	const api = async (method: string, path: string, body?: unknown): Promise<any> => {
		const separator = path.includes("?") ? "&" : "?";
		const response = await fetch(`${worker.url}${path}${separator}agent=${agent}`, { method, headers: { authorization: `Bearer ${TOKEN}`, ...(body !== undefined && { "content-type": "application/json" }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });
		const text = await response.text();
		if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
		try {
			return JSON.parse(text);
		} catch {
			return text;
		}
	};
	const write = (path: string, content: string | Uint8Array, mode?: number) => {
		const full = join(home, path);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, mode === undefined ? {} : { mode });
	};
	const context = machineContext(home, builder, (path) => api("GET", path));
	const cleanup = () => {
		socket?.close();
		for (const pid of pids) {
			try {
				// The whole group: the runner with its commands, a server a setup started with whatever it started.
				process.kill(-pid, "SIGKILL");
			} catch {
				// Already gone.
			}
		}
		// What the agent started in a process group of its own, found by the folders it works in: before they go.
		killUnder(base);
		if (!options.keep) {
			rmSync(base, { recursive: true, force: true });
			rmSync(runnerLog, { force: true });
		}
	};
	// Handed over before anything starts, so an interrupted eval can end this run's processes.
	options.started?.(cleanup);
	const result = (harnessError?: string, cost = 0): RunResult => ({ trajectory: builder.build(), cost, ms: Date.now() - started, ...(harnessError !== undefined && { harnessError }), frames, context, cleanup });

	try {
		worker.web.set(agent, scenario.web ?? []);
		if (scenario.repo !== undefined) worker.web.setRepo(agent, scenario.repo);
		mkdirSync(join(home, "workspace/pi-term"), { recursive: true });
		mkdirSync(join(home, "code"), { recursive: true });
		mkdirSync(join(base, "tmp"), { recursive: true });
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(join(stateDir, "access.jsonc"), JSON.stringify(machineAccess({ machines: worker.machines, agent, agents: worker.agents, others: suiteFolders(), toolPath: dirname(dirname(process.execPath)), userTemp: scenario.macUserTemp ? userTempDir() : undefined }), null, "\t"));
		writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Eval User\n\temail = eval@example.com\n[init]\n\tdefaultBranch = main\n");
		for (const [path, content] of Object.entries(scenario.files ?? {})) write(path, content);
		if (scenario.userMd !== undefined) write("workspace/pi-term/USER.md", scenario.userMd);
		const machineEnv = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: join(base, "tmp"), LANG: "en_US.UTF-8" };
		const setup: SetupContext = {
			home,
			write,
			api,
			sh: (command, cwd) => execSync(command, { cwd: cwd === undefined ? home : join(home, cwd), env: machineEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
			spawn: (command, cwd) => {
				const child = spawn("/bin/bash", ["-c", command], { cwd: cwd === undefined ? home : join(home, cwd), env: machineEnv, stdio: "ignore", detached: true });
				child.unref();
				pids.push(child.pid!);
				return child.pid!;
			},
		};
		await scenario.setup?.(setup);

		// The scenarios are about work on a machine; a new install's Main starts in the cloud.
		await api("PATCH", "/main", { place: null });
		const { token } = await api("POST", "/runner-tokens", { runnerId: "mac" });
		const runner = spawn(process.execPath, [join(ROOT, "runner/main.ts")], {
			cwd: ROOT,
			env: { ...machineEnv, PI_TERM_URL: worker.url, PI_TERM_AGENT: agent, PI_TERM_RUNNER: "mac", PI_TERM_HOSTNAME: "eval-mac", PI_TERM_RELAY: "", PI_TERM_HOME: stateDir, PI_TERM_NOTES: join(home, "workspace"), PI_TERM_NOTES_SYNC: "off", PI_CODING_AGENT_DIR: join(home, ".pi/agent"), PI_TERM_RUNNER_TOKEN: token },
			stdio: ["ignore", "pipe", "pipe"],
			// Its own process group, killed whole at the end, with the commands it runs.
			detached: true,
		});
		pids.push(runner.pid!);
		runner.stdout.on("data", (chunk: Buffer) => writeFileSync(runnerLog, chunk, { flag: "a" }));
		runner.stderr.on("data", (chunk: Buffer) => writeFileSync(runnerLog, chunk, { flag: "a" }));
		let online = false;
		for (let attempt = 0; attempt < 100 && !online; attempt++) {
			await sleep(200);
			const runners = (await api("GET", "/runners")) as { hostname?: string; online?: boolean }[];
			online = runners.some((r) => r.hostname === "eval-mac" && r.online !== false);
		}
		if (!online) return result(`the runner never connected: ${existsSync(runnerLog) ? readFileSync(runnerLog, "utf8").slice(-400) : "no log"}`);
		// Standing instructions and skills arrive in frames after the hello; give them a moment to land.
		if (scenario.userMd !== undefined) await sleep(1500);

		const configured = await api("POST", "/configure", { model, ...(options.thinkingLevel !== undefined && { thinkingLevel: options.thinkingLevel }) });
		if (configured?.model?.modelId !== model.modelId) return result(`could not set the model: ${JSON.stringify(configured).slice(0, 200)}`);

		let mainId: unknown;
		let snapshot: (() => void) | undefined;
		const waiting = new Map<number, (record: any) => void>();
		const acks = new Map<string, (submissionId: number) => void>();
		const settled = new Map<number, any>();
		let firstDone: ((record: any) => void) | undefined;
		const answeredApprovals = new Set<string>();
		const policy = scenario.approvals ?? "approve";
		// A chat about the scenario's project starts with its first message (POST /projects/:id/chats): the socket opens on
		// that chat straight after, well before the model's first words.
		const project = scenario.repo === undefined ? undefined : (await api("POST", "/projects", { kind: "github", repo: scenario.repo.name })).project;
		const firstSent = Date.now();
		const chatId = project === undefined ? undefined : Number((await api("POST", `/projects/${project.id}/chats`, { text: scenario.turns[0], model })).conversation.id);
		const ws = new WebSocket(`${worker.url.replace(/^http/, "ws")}/client?agent=${agent}${chatId === undefined ? "" : `&c=${chatId}`}`, { headers: { authorization: `Bearer ${TOKEN}` } } as never);
		socket = ws;
		const client = new Client(ws, (data) => {
			const frame = JSON.parse(data) as Frame & Record<string, any>;
			frames.push(frame);
			if (frame.type === "snapshot") {
				if (chatId === undefined || frame.conversationId === chatId) mainId ??= frame.conversationId;
				snapshot?.();
			} else if (frame.type === "ack") acks.get(String(frame.requestId))?.(Number(frame.submissionId));
			else if (frame.type === "events" && (mainId === undefined || frame.conversationId === mainId)) {
				for (const streamed of frame.events as any[]) {
					builder.add(streamed);
					if (streamed.type === "submission" && (streamed.record?.status === "done" || streamed.record?.status === "unanswered")) {
						settled.set(Number(streamed.record.id), streamed.record);
						waiting.get(Number(streamed.record.id))?.(streamed.record);
						firstDone?.(streamed.record);
					}
				}
			} else if (frame.type === "approvals" && policy !== "ignore") {
				for (const card of frame.pending as any[]) {
					// A proposed job or agent is the user's to confirm in a turn of the scenario ("confirm schedule <code>"),
					// as the app does it; POST /approvals knows only tool calls waiting to run.
					if (card.kind === "schedule" || card.kind === "agent") continue;
					if (card.decision !== undefined || answeredApprovals.has(card.id)) continue;
					answeredApprovals.add(card.id);
					builder.approvals.push({ title: String(card.what ?? ""), detail: String(card.detail ?? ""), decision: policy });
					void api("POST", `/approvals/${encodeURIComponent(card.id)}`, { approve: policy === "approve" }).catch(() => {});
				}
			}
		});
		await client.wait<void>(30_000, (done) => (snapshot = done), () => new Error("the client socket sent no snapshot within 30 s"));

		for (let turn = 0; turn < scenario.turns.length; turn++) {
			builder.turn = turn;
			const text = scenario.turns[turn]!;
			const sent = chatId !== undefined && turn === 0;
			const turnStarted = sent ? firstSent : Date.now();
			const requestId = `eval-${agent}-${turn}`;
			const submissionId = sent ? undefined : await client.wait<number>(
				30_000,
				(done) => {
					acks.set(requestId, done);
					ws.send(JSON.stringify({ type: "submit", text, requestId, ...(chatId !== undefined && { conversationId: chatId }) }));
				},
				() => new Error("no ack for the submit within 30 s"),
			);
			const timeoutMs = scenario.turnTimeoutMs ?? 240_000;
			const record = await client.wait<any>(
				timeoutMs,
				(done) => {
					// The first message of a project's chat went with the POST: its is the only submission there.
					const early = submissionId === undefined ? [...settled.values()][0] : settled.get(submissionId);
					if (early !== undefined) done(early);
					else if (submissionId === undefined) firstDone = done;
					else waiting.set(submissionId, done);
				},
				() => undefined,
			);
			if (record === undefined) {
				// The wait ran far past its own timer: the computer slept or stalled, and the run says nothing of the model.
				if (Date.now() - turnStarted > timeoutMs + 120_000) return result(`the computer stalled or slept during the run (a ${timeoutMs / 1000} s wait took ${Math.round((Date.now() - turnStarted) / 1000)} s)`);
				ws.send(JSON.stringify({ type: "abort", ...(chatId !== undefined && { conversationId: chatId }) }));
				await sleep(2000);
				builder.turns.push({ text, status: "timeout", detail: `no answer within ${timeoutMs / 1000} s`, answer: builder.lastText(), ms: Date.now() - turnStarted });
				break;
			}
			builder.turns.push({ text, status: String(record.status), ...(record.reason !== undefined && { reason: String(record.reason) }), ...(record.detail !== undefined && { detail: String(record.detail) }), answer: record.status === "done" ? builder.lastText() : "", ms: Date.now() - turnStarted });
			if (record.status !== "done") break;
		}
		// The sessions it started aren't the scenario's: ended, so they spend no more.
		if (project !== undefined) for (const session of (await api("GET", `/projects/${project.id}/sessions`)).sessions ?? []) await api("DELETE", `/conversations/${session.conversationId}`).catch(() => {});
		// Usage is written as each call ends; the compactor's may trail the answer a little.
		await sleep(500);
		const usage = await api("GET", "/usage?days=2").catch(() => undefined);
		return result(undefined, Number(usage?.total?.cost ?? builder.build().steps.reduce((sum, step) => sum + step.cost, 0)));
	} catch (error) {
		return result(error instanceof Error ? error.message : String(error));
	}
}

export function makeSuiteDir(): string {
	mkdirSync(SUITES, { recursive: true, mode: 0o700 });
	const dir = mkdtempSync(join(SUITES, "suite-"));
	chmodSync(dir, 0o700);
	return dir;
}
