/**
 * Runs the real agent locally for the evals: the Worker under `wrangler dev --local` with the model keys from
 * .dev.vars, and for each run a fresh agent (its own Durable Object, `?agent=`) with a throwaway machine: a real
 * runner whose HOME, config and workspace are a throwaway folder, so nothing of the user's is in reach.
 */
import { execSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { RunContext, Scenario, SetupContext } from "./scenario.ts";
import { type Frame, type Trajectory, TrajectoryBuilder } from "./trajectory.ts";
import { type EvalWeb, startEvalWeb } from "./web.ts";

export const ROOT = join(import.meta.dirname, "../..");
/**
 * A folder no eval machine may read: outside its grants and outside /tmp, as ~/Documents is on the user's Mac. For a
 * scenario about a file the sandbox must deny. What a setup writes here is the same for every run, and stays.
 */
export const OUTSIDE = join(homedir(), ".cache/pi-term-evals/outside");
const TOKEN = "eval";

export type ModelRef = { readonly provider: string; readonly modelId: string };

/** The keys in .dev.vars (KEY=value lines), which wrangler also reads. */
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

export type Worker = { readonly url: string; readonly stop: () => void; readonly agents: readonly string[]; readonly dir: string; readonly web: EvalWeb };

/** Boot the Worker with a fresh state folder and a pool of agent names runners may connect to. */
export async function startWorker(options: { port: number; agents: number; dir: string; log: (line: string) => void }): Promise<Worker> {
	const agents = Array.from({ length: options.agents }, (_unused, index) => `e${String(index + 1).padStart(3, "0")}`);
	const url = `http://localhost:${options.port}`;
	mkdirSync(options.dir, { recursive: true });
	// The scenarios' web: the Worker's web_search and web_fetch ask it, not a search provider.
	const web = await startEvalWeb(options.port + 2000);
	const child = spawn(
		join(ROOT, "node_modules/.bin/wrangler"),
		["dev", "-c", evalConfig(), "--local", "--enable-containers=false", "--port", String(options.port), "--inspector-port", String(options.port + 1000), "--persist-to", join(options.dir, "state"), "--show-interactive-dev-session=false", "--var", `PI_TERM_TOKEN:${TOKEN}`, "--var", `PUBLIC_URL:${url}`, "--var", `RUNNER_AGENTS:${agents.join(",")}`, "--var", `EVAL_WEB_URL:${web.url}`],
		{ cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } },
	);
	const logFile = join(options.dir, "worker.log");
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
				return { url, stop, agents, dir: options.dir, web };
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

/** One run of a scenario on a model: a fresh agent and machine, the user's turns, and the trajectory. */
export async function runScenario(worker: Worker, agent: string, scenario: Scenario, model: ModelRef, options: { thinkingLevel?: string; keep?: boolean; started?: (cleanup: () => void) => void }): Promise<RunResult> {
	const started = Date.now();
	const base = join(worker.dir, agent);
	const home = join(base, "home");
	const stateDir = join(home, ".config/pi-term");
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
	const context: RunContext = {
		get trajectory() {
			return builder.build();
		},
		get answer() {
			return builder.turns.at(-1)?.answer ?? "";
		},
		file: (path) => {
			try {
				return readFileSync(join(home, path), "utf8");
			} catch {
				return undefined;
			}
		},
		exists: (path) => existsSync(join(home, path)),
		get: (path) => api("GET", path),
		home,
	};
	const cleanup = () => {
		socket?.close();
		for (const pid of pids) {
			try {
				// The whole group: a server a setup started, with whatever it started.
				process.kill(-pid, "SIGKILL");
			} catch {
				// Already gone.
			}
		}
		if (!options.keep) rmSync(base, { recursive: true, force: true });
	};
	// Handed over before anything starts, so an interrupted eval can end this run's processes.
	options.started?.(cleanup);
	const result = (harnessError?: string, cost = 0): RunResult => ({ trajectory: builder.build(), cost, ms: Date.now() - started, ...(harnessError !== undefined && { harnessError }), frames, context, cleanup });

	try {
		worker.web.set(agent, scenario.web ?? []);
		/* ---------- The machine ---------- */
		mkdirSync(join(home, "workspace/pi-term"), { recursive: true });
		mkdirSync(join(home, "code"), { recursive: true });
		mkdirSync(join(base, "tmp"), { recursive: true });
		mkdirSync(stateDir, { recursive: true });
		// The workspace first: the first read-write folder is where the agent's tools start. Node's own folder is a tool
		// path, so commands can run `node` and `npm` as on the user's Mac.
		writeFileSync(join(stateDir, "access.jsonc"), JSON.stringify({ folders: [{ path: "~/workspace", access: "read-write" }, { path: "~/code", access: "read-write" }], toolPaths: [dirname(dirname(process.execPath))] }, null, "\t"));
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

		/* ---------- The runner ---------- */
		const { token } = await api("POST", "/runner-tokens", { runnerId: "mac" });
		const runner = spawn(process.execPath, [join(ROOT, "runner/main.ts")], {
			cwd: ROOT,
			env: { ...machineEnv, PI_TERM_URL: worker.url, PI_TERM_AGENT: agent, PI_TERM_RUNNER: "mac", PI_TERM_HOSTNAME: "eval-mac", PI_TERM_RELAY: "", PI_TERM_HOME: stateDir, PI_TERM_NOTES: join(home, "workspace"), PI_TERM_NOTES_SYNC: "off", PI_CODING_AGENT_DIR: join(home, ".pi/agent"), PI_TERM_RUNNER_TOKEN: token },
			stdio: ["ignore", "pipe", "pipe"],
			// Its own process group, killed whole at the end: whatever the agent left running (a dev server) goes with it.
			detached: true,
		});
		pids.push(runner.pid!);
		const runnerLog = join(base, "runner.log");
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

		/* ---------- The agent ---------- */
		const configured = await api("POST", "/configure", { model, ...(options.thinkingLevel !== undefined && { thinkingLevel: options.thinkingLevel }) });
		if (configured?.model?.modelId !== model.modelId) return result(`could not set the model: ${JSON.stringify(configured).slice(0, 200)}`);

		let mainId: unknown;
		const waiting = new Map<number, (record: any) => void>();
		const acks = new Map<string, (submissionId: number) => void>();
		const settled = new Map<number, any>();
		const answeredApprovals = new Set<string>();
		const policy = scenario.approvals ?? "approve";
		const ws = new WebSocket(`${worker.url.replace(/^http/, "ws")}/client?agent=${agent}`, { headers: { authorization: `Bearer ${TOKEN}` } } as never);
		socket = ws;
		const ready = new Promise<void>((resolve, reject) => {
			ws.addEventListener("error", () => reject(new Error("the client socket failed")));
			ws.addEventListener("message", (event) => {
				const frame = JSON.parse(String(event.data)) as Frame & Record<string, any>;
				frames.push(frame);
				if (frame.type === "snapshot") {
					mainId ??= frame.conversationId;
					resolve();
				} else if (frame.type === "ack") acks.get(String(frame.requestId))?.(Number(frame.submissionId));
				else if (frame.type === "events" && (mainId === undefined || frame.conversationId === mainId)) {
					for (const streamed of frame.events as any[]) {
						builder.add(streamed);
						if (streamed.type === "submission" && (streamed.record?.status === "done" || streamed.record?.status === "unanswered")) {
							settled.set(Number(streamed.record.id), streamed.record);
							waiting.get(Number(streamed.record.id))?.(streamed.record);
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
		});
		await ready;

		for (let turn = 0; turn < scenario.turns.length; turn++) {
			builder.turn = turn;
			const text = scenario.turns[turn]!;
			const turnStarted = Date.now();
			const requestId = `eval-${agent}-${turn}`;
			const submissionId = await new Promise<number>((resolve, reject) => {
				acks.set(requestId, resolve);
				ws.send(JSON.stringify({ type: "submit", text, requestId }));
				setTimeout(() => reject(new Error("no ack for the submit within 30 s")), 30_000).unref();
			});
			const timeoutMs = scenario.turnTimeoutMs ?? 240_000;
			const record = await new Promise<any>((resolve) => {
				if (settled.has(submissionId)) return resolve(settled.get(submissionId));
				waiting.set(submissionId, resolve);
				setTimeout(() => resolve(undefined), timeoutMs).unref();
			});
			if (record === undefined) {
				// The wait ran far past its own timer: the computer slept or stalled, and the run says nothing of the model.
				if (Date.now() - turnStarted > timeoutMs + 120_000) return result(`the computer stalled or slept during the run (a ${timeoutMs / 1000} s wait took ${Math.round((Date.now() - turnStarted) / 1000)} s)`);
				ws.send(JSON.stringify({ type: "abort" }));
				await sleep(2000);
				builder.turns.push({ text, status: "timeout", detail: `no answer within ${timeoutMs / 1000} s`, answer: builder.lastText(), ms: Date.now() - turnStarted });
				break;
			}
			builder.turns.push({ text, status: String(record.status), ...(record.reason !== undefined && { reason: String(record.reason) }), ...(record.detail !== undefined && { detail: String(record.detail) }), answer: record.status === "done" ? builder.lastText() : "", ms: Date.now() - turnStarted });
			if (record.status !== "done") break;
		}
		// Usage is written as each call ends; the compactor's may trail the answer a little.
		await sleep(500);
		const usage = await api("GET", "/usage?days=2").catch(() => undefined);
		return result(undefined, Number(usage?.total?.cost ?? builder.build().steps.reduce((sum, step) => sum + step.cost, 0)));
	} catch (error) {
		return result(error instanceof Error ? error.message : String(error));
	}
}
