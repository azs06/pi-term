#!/usr/bin/env node
/**
 * pi-term runner: keeps an outbound WebSocket to the AgentDO and executes its tool calls on this machine.
 *
 *   node runner/main.ts           run (as launchd does); `--pair` pairs this machine first (runner/pair.ts)
 *
 *   PI_TERM_URL     Worker URL (default: runner.json's; `--pair` needs it)
 *   PI_TERM_RUNNER  runner id (default: runner.json's, else "mac" on macOS for a credential paired before runner.json
 *                   existed; required elsewhere)
 *   PI_TERM_AGENT   agent name (default: runner.json's, else "root")
 *   PI_TERM_RELAY   comma-separated pi providers whose models this runner relays (default "openai,openai-codex,zai"; "" for none)
 *   PI_TERM_HOSTNAME  the name the agent sees for this machine (default: the hostname)
 *   PI_TERM_NOTES   the workspace folder kept in sync with the other machines (default ~/workspace)
 *   PI_TERM_HOME    state directory (default ~/.config/pi-term): holds `runner-token`, `runner.json` (this machine's id
 *                   and name, once paired through the web), `access.jsonc` (the folders the agent may use; everything
 *                   else is denied), and the single-instance lock
 *   credential      PI_TERM_RUNNER_TOKEN, or <PI_TERM_HOME>/runner-token (from `--pair`, or `pt runner-token`)
 */
import { execFileSync } from "node:child_process";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import { existsSync, rmSync } from "node:fs";
import { connect as connectSocket, createServer } from "node:net";
import { homedir, hostname, platform } from "node:os";
import { join } from "node:path";
import { type FromRunner, type GitIdentity, parseFrame, PROTOCOL, type RunnerHello, type RunnerOs, type RunnerSandbox, type ToRunner, UPDATE_REQUIRED, WORKSPACE_FOLDER } from "../src/runner/protocol.ts";
import { AccessControl, type AccessSummary, expandHome } from "./access.ts";
import { COPIES_FOLDER, openCopiesFolder, removeGrant } from "./grant.ts";
import { describeWsl, hostPlatform, runnerOs, runnerSandbox } from "./platform.ts";
import { GitProxy, gitConfigEnv } from "./git-proxy.ts";
import { InstructionsWatch } from "./instructions.ts";
import { WorkspaceFolderSync, workspaceSyncChoice } from "./workspace-sync.ts";
import { SkillsSync, SkillsWatch, workerSkills } from "./skills.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { confinedFiles } from "./confined-files.ts";
import { helperFiles, MediaSync, workerMedia } from "./media.ts";
import { NotesSync } from "./notes.ts";
import { RelayWatch } from "./relay.ts";
import { ACCESS_TOKEN, accessHeaders, finishPairing, identity, pair, workerAddress, writePrivate } from "./pair.ts";
import { claudeCodeStatus } from "./claude-code.ts";
import { type RelayStatus, RunnerServer, relayStatus, setShellEnv } from "./server.ts";
import { CHECKOUT, CODE_ROOT } from "./root.ts";
import { answerPeer, newSecret, RUNNER_SECRET, RUNNER_SOCK, type RunnerStatus } from "./status.ts";
import { VERSION } from "./version.ts";

const HEARTBEAT_MS = 25_000;
/** No pong for this long means the socket is dead (typically after the Mac slept); reconnect. */
const DEAD_AFTER_MS = 70_000;
/** Node's WebSocket has no handshake timeout; a stalled connect (e.g. right after wake) would otherwise hang forever. */
const CONNECT_TIMEOUT_MS = 15_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
/** Another live process holds this runner id (close code 4000): wait long, or the two would evict each other forever. */
const REPLACED_RETRY_MS = 5 * 60_000;
/** The Worker no longer works with this runner (UPDATE_REQUIRED): only an update, or an older Worker again, changes that. */
const UPDATE_RETRY_MS = 15 * 60_000;

const stateDir = process.env.PI_TERM_HOME ?? join(homedir(), ".config/pi-term");
// Pairing mode: get a credential through the web, then exit (install.sh --pair goes on to install the service).
if (process.argv.includes("--pair")) {
	try {
		const named = process.env.PI_TERM_URL?.trim();
		if (!named) throw new Error("which PiTerm? Set its address: PI_TERM_URL=https://pi.example.com");
		const url = workerAddress(named);
		await pair({
			url,
			agent: process.env.PI_TERM_AGENT ?? "root",
			stateDir,
			host: process.env.PI_TERM_HOSTNAME ?? hostname(),
			os: runnerOs(),
			headers: accessHeaders(process.env, stateDir, url),
		});
		console.log("start the runner with `node runner/main.ts`, or install it as a service with `./runner/install.sh`");
		process.exit(0);
	} catch (error) {
		console.error(`pairing failed: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
}
finishPairing(stateDir);
const self = identity(process.env, stateDir, { macDefault: platform() === "darwin" });
if ("unpaired" in self) {
	console.error(self.unpaired);
	process.exit(78); // EX_CONFIG: restarting cannot fix it (the systemd unit's RestartPreventExitStatus)
}
if (self.warning) console.warn(self.warning);
const { url: baseUrl, runnerId, agent, token } = self;
/** The name the user gave this machine when pairing it, for the log. */
const pairedName = self.name;
/** Non-empty when cloud/entrypoint.sh fell back to the baked-in runner instead of the Worker's live bundle. */
const bundleFallback = process.env.PI_TERM_RUNNER_FALLBACK?.trim() || undefined;
if (bundleFallback !== undefined) console.warn(`running baked-in runner (bundle fallback: ${bundleFallback})`);
const relayProviders = (process.env.PI_TERM_RELAY ?? "openai,openai-codex,zai").split(",").filter(Boolean);

/** Lets the runner through Access even without a /runner bypass. */
const throughAccess = () => accessHeaders(process.env, stateDir, baseUrl);
if (existsSync(join(stateDir, ACCESS_TOKEN)) && Object.keys(throughAccess()).length === 0) {
	console.warn(`${ACCESS_TOKEN} doesn't say it is for ${baseUrl}, so it isn't sent there. If Cloudflare Access needs it, add that address to the file as "url"`);
}

/** Whether PiTerm hears this runner now, and why not, for who asks at the lock's socket (runner/status.ts). */
let link: Pick<RunnerStatus, "connected" | "trouble"> = { connected: false };
/** What it last found of the relay's sign-ins; nothing until the relay is there. */
let offers = (): Pick<RunnerStatus, "signIns" | "claudeCode"> => ({});
/** The connection there is now, or none. */
let serving: { readonly server: RunnerServer; readonly unsent: () => boolean } | undefined;
/** What still runs, and what holds back the runner's own work; nothing until it is there. */
let busy = (): string[] => [];
let pause = (_on: boolean) => {};
/** How many hold the runner drained (runner/status.ts): new work is refused, as it is about to be restarted. */
let drains = 0;
function drain(): () => void {
	if (drains++ === 0) {
		log("taking no new work: pt is about to restart this runner");
		pause(true);
	}
	return () => {
		if (--drains > 0) return;
		log("taking work again");
		pause(false);
	};
}

/** Ends the runner, and what `pt update --now` didn't wait for: on macOS its commands would go on, with nobody to tell. */
function stop(): void {
	serving?.server.close();
	process.exit(0);
}

// Before anything writes the sandbox files: on Linux the shell wrapper names this process's git proxy port, so a second
// runner started by mistake must exit before it replaces the live one's.
await acquireLock(join(stateDir, RUNNER_SOCK));
try {
	// `pt update` does it too, but the pt that runs then may be one from before it did.
	if (openCopiesFolder(join(stateDir, "access.jsonc"), stateDir)) log(`opened ${COPIES_FOLDER} for the copies that tasks work in`);
} catch (error) {
	log(`warning: could not open ${COPIES_FOLDER}: ${error instanceof Error ? error.message : error}`);
}
const access = new AccessControl(join(stateDir, "access.jsonc"), stateDir);

/** Frames go to whichever connection is current. */
let sendCurrent: (frame: FromRunner) => void = () => {};
const notesDir = expandHome(process.env.PI_TERM_NOTES ?? `~/${WORKSPACE_FOLDER}`);
// Videos in the workspace go to R2, read and written by the confined file helper; so are notes kept before a stop.
const helped = helperFiles((method, args) => confinedFiles(access).helper().call(method, "/", args, BACKGROUND_CONTEXT));
const media = new MediaSync(
	notesDir,
	join(stateDir, "notes-media.json"),
	helped,
	workerMedia(baseUrl, { agent, runner: runnerId }, () => ({ ...throughAccess(), authorization: `Bearer ${token}` })),
	(path, mode) => access.check(path, mode),
);
/** This machine's name, as the app shows it and as workspace conflict copies name it. */
const machineName = process.env.PI_TERM_HOSTNAME ?? hostname();
const notes = new NotesSync(notesDir, join(stateDir, "notes.git"), access, (frame) => sendCurrent(frame), log, media, helped, undefined, machineName);
/**
 * PI_TERM_NOTES_SYNC=off: the workspace is a plain folder, never synced, whatever the agent sends. For a runner whose
 * workspace must stay its own (the evals' throwaway machines, evals/): a sync would wait for credentials, or push
 * fixtures into a real notes repo.
 */
if (process.env.PI_TERM_NOTES_SYNC === "off") notes.off = "workspace sync is off on this machine (PI_TERM_NOTES_SYNC=off)";
const instructions = new InstructionsWatch(notesDir, access, log, join(stateDir, "instructions-base"));
/**
 * The same folder, kept in step with the cloud workspace (docs/workspace-sync.md): experimental, and only on a machine
 * where the owner turned it on (PI_TERM_WORKSPACE_SYNC=on) and the notes sync off, since only one may own the folder.
 * Otherwise the folder is never listed to the server, nor written by it, and the hello doesn't say it could be.
 */
const workspaceSyncOn = workspaceSyncChoice(process.env, notes.off !== undefined);
if (workspaceSyncOn.why !== undefined) log(workspaceSyncOn.why);
const workspaceSync = new WorkspaceFolderSync(notesDir, join(stateDir, "workspace-sync.json"), access, log, [join(stateDir, "notes.git")], runnerId);
const skills = new SkillsWatch(notesDir, access, log);
const skillsSync = new SkillsSync(
	notesDir,
	join(stateDir, "skills-sync.json"),
	access,
	workerSkills(baseUrl, { agent, runner: runnerId }, () => ({ ...throughAccess(), authorization: `Bearer ${token}` })),
	log,
	() => {
		notes.touched();
		skills.check(sendCurrent);
	},
	machineName,
);
// pi's own auth file (PI_CODING_AGENT_DIR, else ~/.pi/agent): only its stamp is read here, never its contents.
const authPath = join(process.env.PI_CODING_AGENT_DIR ? expandHome(process.env.PI_CODING_AGENT_DIR) : join(homedir(), ".pi/agent"), "auth.json");
const relay = new RelayWatch(
	authPath,
	async (say) => {
		const [status, claudeCode] = await Promise.all([
			relayStatus(relayProviders, say).catch((error): RelayStatus => {
				// pi's runtime didn't load: that says nothing of the logins, so each keeps what was last known of it.
				say(`could not list relay models: ${String(error)}`);
				return { models: [], signIns: {}, unsure: Object.fromEntries(relayProviders.map((provider) => [provider, "pi's model runtime didn't load"])) };
			}),
			// Whether claude_code can run here (the Worker chooses a machine for it by this); undefined keeps the last.
			claudeCodeStatus(undefined, access.policy().shellEnv, access.policy().wsl).catch(() => undefined),
		]);
		return { ...status, ...(claudeCode !== undefined && { claudeCode }) };
	},
	log,
);
busy = () => [
	...(serving?.server.busy() ?? []),
	...(serving?.unsent() ? ["an answer on its way"] : []),
	...(notes.busy ? ["the workspace sync"] : []),
	...(skillsSync.busy ? ["the skills sync"] : []),
	...(relay.busy ? ["a check of the sign-ins"] : []),
];
pause = (on) => {
	for (const sync of [notes, skillsSync]) {
		if (on) sync.pause();
		else sync.resume();
	}
	relay.pause(on, sendCurrent);
};
offers = () => ({ signIns: relay.current.signIns, claudeCode: relay.current.claudeCode });

/** The user's git identity, so notes commits are theirs on every machine (the cloud machine has none of its own). */
function gitIdentity(): GitIdentity | undefined {
	try {
		const get = (key: string) => execFileSync("git", ["config", "--global", key], { encoding: "utf8" }).trim();
		const name = get("user.name");
		const email = get("user.email");
		return name && email ? { name, email } : undefined;
	} catch {
		return undefined;
	}
}
const git = gitIdentity();

/** The OS family, so the agent knows what commands work here; WSL is Linux to node, but not to the user. */
const os: RunnerOs = runnerOs();

/** What confines shell commands, as access.ts runs them (runnerSandbox). */
function sandbox(): RunnerSandbox {
	return runnerSandbox(os, access.policy().shell, access.sandboxUnavailable());
}

/** The first read-write folder (else the first folder, else home), so tools start somewhere they may work. */
function defaultCwd(summary: AccessSummary): string {
	const folder = summary.folders.find((f) => f.access === "read-write") ?? summary.folders[0];
	return folder ? expandHome(folder.path) : homedir();
}

let accessLogged = "";
function logAccess(summary: AccessSummary): void {
	const lines = [
		summary.error ? `access: everything denied (${summary.error})` : `access: ${summary.folders.map((f) => `${f.path} (${f.access})`).join(", ") || "no folders granted"}`,
		...access.warnings().map((warning) => `warning: ${warning}`),
	];
	// It is told of each new repo in them too.
	if (accessLogged === (accessLogged = lines.join("\n"))) return;
	for (const line of lines) log(line);
}

const socketUrl = `${baseUrl.replace(/^http/, "ws")}/runner?agent=${encodeURIComponent(agent)}&runner=${encodeURIComponent(runnerId)}&protocol=${PROTOCOL}`;

function log(message: string): void {
	console.log(`${new Date().toISOString()} ${message}`);
}

/**
 * One runner per machine: a Unix socket acts as the lock. A stale socket file left by a crash is detected (nothing
 * accepts on it) and replaced. Exits 0 when another runner is live, which launchd's KeepAlive does not restart. Whoever
 * connects is told this runner's status, and pt may ask it for more (runner/status.ts).
 */
function acquireLock(path: string): Promise<void> {
	const control = { secret: newSecret(), drain, busy: () => busy(), stop };
	return new Promise((done) => {
		const resolve = () => {
			// Only now: the one there belongs to the runner that has the lock.
			try {
				writePrivate(join(stateDir, RUNNER_SECRET), `${control.secret}\n`);
			} catch (error) {
				log(`warning: pt update can't wait for this runner's work: ${error}`);
			}
			done();
		};
		const server = createServer({ allowHalfOpen: true }, (peer) => {
			answerPeer(peer, () => ({ pid: process.pid, version: VERSION, root: CODE_ROOT, runnerId, url: baseUrl, ...link, ...offers() }), control);
		});
		server.once("error", () => {
			const probe = connectSocket(path);
			probe.once("connect", () => {
				log(`another runner is already running (lock ${path}); exiting`);
				process.exit(0);
			});
			probe.once("error", () => {
				rmSync(path, { force: true });
				server.listen(path, () => resolve());
			});
		});
		server.listen(path, () => resolve());
		server.unref();
	});
}

let backoff = BACKOFF_MIN_MS;
/** The log has said that an update is required; it is said once, not at every retry. */
let updateLogged = false;

function connect(): void {
	log(`connecting to ${baseUrl}`);
	const socket = new WebSocket(socketUrl, { headers: { ...throughAccess(), authorization: `Bearer ${token}` } } as never);
	const send = (frame: FromRunner) => {
		if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
	};
	sendCurrent = send;
	const server = new RunnerServer(send, access, {
		beforeCall: () => notes.ready(),
		afterChange: () => {
			notes.touched();
			workspaceSync.touched();
			instructions.check(send);
			if (skills.check(send)) void skillsSync.sync();
		},
		draining: () => drains > 0,
	});
	serving = { server, unsent: () => socket.bufferedAmount > 0 };
	let lastPong = Date.now();
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let ended = false;
	/** This connection is over: stop its work and connect again after `delay`. Runs once per connection. */
	const end = (delay: number) => {
		if (ended) return;
		ended = true;
		clearTimeout(connectTimer);
		if (heartbeat !== undefined) clearInterval(heartbeat);
		server.close();
		serving = undefined;
		notes.disconnected();
		workspaceSync.disconnected();
		skillsSync.disconnected();
		relay.disconnected();
		backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
		setTimeout(connect, delay);
	};
	/**
	 * Give up on a socket that has gone quiet. Its close event cannot be waited for: on a dead connection (after the Mac
	 * slept, or the network changed) it can take many minutes to arrive, and the runner would stay offline until then.
	 */
	const abandon = (reason: string) => {
		const delay = Math.round(backoff * (0.5 + Math.random() / 2));
		link = { connected: false, trouble: reason };
		log(`${reason}; reconnecting in ${delay}ms`);
		try {
			socket.close(4001, reason);
		} catch {
			// Already closing.
		}
		end(delay);
	};
	const connectTimer = setTimeout(() => abandon(`connect timed out after ${CONNECT_TIMEOUT_MS}ms`), CONNECT_TIMEOUT_MS);

	socket.addEventListener("open", async () => {
		clearTimeout(connectTimer);
		backoff = BACKOFF_MIN_MS;
		lastPong = Date.now();
		const listed = await relay.refresh();
		if (ended || socket.readyState !== WebSocket.OPEN) return; // closed while listing; a retry is already scheduled
		const hello = (summary: AccessSummary): RunnerHello => {
			// The latest relay check, which a hello sent again (an access change) carries too.
			const { models, signIns, accounts, claudeCode } = relay.current;
			relay.helloSent(relay.current);
			return {
				type: "hello",
				runnerId,
				hostname: machineName,
				platform: platform(),
				os,
				sandbox: sandbox(),
				home: homedir(),
				version: VERSION,
				protocol: PROTOCOL,
				models,
				signIns,
				...(accounts !== undefined && { relayAccounts: accounts }),
				...(claudeCode !== undefined && { claudeCode }),
				access: summary,
				...access.gitGuard,
				defaultCwd: defaultCwd(summary),
				workspace: notesDir,
				git,
				checks: true,
				readers: true,
				skillsSync: true,
				instructionsSync: true,
				...(workspaceSyncOn.on && { workspaceSync: true }),
				...(bundleFallback !== undefined && { bundleFallback }),
			};
		};
		notes.connected();
		send(hello(access.summary));
		link = { connected: true };
		instructions.reset();
		instructions.check(send);
		if (workspaceSyncOn.on) workspaceSync.connected(send);
		skills.reset();
		skills.check(send);
		// An edited access config reaches the agent's prompt without a reconnect.
		access.onChange = (summary) => {
			logAccess(summary);
			send(hello(summary));
		};
		log(`connected to ${baseUrl} as ${pairedName ? `${pairedName} ("${runnerId}")` : `"${runnerId}"`} (relaying ${listed.models.length} models)`);
		heartbeat = setInterval(() => {
			if (Date.now() - lastPong > DEAD_AFTER_MS) {
				abandon("heartbeat lost");
				return;
			}
			socket.send("ping");
		}, HEARTBEAT_MS);
	});

	socket.addEventListener("message", (event) => {
		lastPong = Date.now(); // any traffic proves the socket is alive
		if (event.data === "pong") return;
		const frame = parseFrame<ToRunner>(event.data as string);
		if (frame === undefined) return;
		if (frame.type === "notes") return notes.configure(frame);
		if (frame.type === "notes-keep") return notes.keepNow(frame);
		if (frame.type === "skills-sync") return void skillsSync.sync();
		if (frame.type === "instructions-set") return instructions.apply(frame, send);
		if (frame.type === "workspace-sync-reply" || frame.type === "workspace-put-reply" || frame.type === "workspace-file") return workspaceSync.receive(frame);
		// Answered here, not by the server: a call waits for a notes sync first, and this must not.
		if (frame.type === "check") return send({ type: "result", id: frame.id, ok: true, value: null });
		if (frame.type === "reset-sessions") {
			log("dropping model session caches (something was forgotten)");
			return cleanupSessionResources();
		}
		if (frame.type === "access-grant") {
			try {
				// A server from before that was the device's alone still asks.
				if (frame.action === "add") throw new Error("Open folders on the device: pt grant <folder>");
				if (frame.action === "remove") {
					const res = removeGrant(access.file, frame.path, stateDir, undefined, undefined, { narrowOnly: true });
					const summary = access.reload();
					return send({ type: "result", id: frame.id, ok: true, value: { ...res, access: summary } });
				}
				return send({ type: "result", id: frame.id, ok: false, error: { kind: "file", code: "invalid", message: "unknown access-grant action" } });
			} catch (error) {
				return send({
					type: "result",
					id: frame.id,
					ok: false,
					error: { kind: "file", code: "permission_denied", message: error instanceof Error ? error.message : String(error) },
				});
			}
		}
		if (frame.type === "call") log(`call ${frame.id} ${frame.method}`);
		void server.handle(frame);
	});

	socket.addEventListener("close", (event) => {
		if (ended) return; // an abandoned socket closing late: its replacement is already on the way
		if (event.code === 4003) {
			log(`this runner's credential was revoked; ${CHECKOUT === undefined ? "run: pt onboard --re-pair" : "remove its runner-token and runner.json and pair it again (`node runner/main.ts --pair`), or mint a new one with `pt runner-token`, and restart"}`);
			process.exit(0); // a clean exit, so launchd does not restart it into the same refusal
		}
		if (event.code === UPDATE_REQUIRED) {
			if (!updateLogged) log(`this runner (${VERSION}) is too old for ${baseUrl}; run: pt update. Until then it tries again every ${UPDATE_RETRY_MS / 60_000} minutes`);
			updateLogged = true;
			link = { connected: false, trouble: "it is too old, and needs an update" };
			return end(UPDATE_RETRY_MS);
		}
		const replaced = event.code === 4000;
		const delay = replaced ? REPLACED_RETRY_MS : Math.round(backoff * (0.5 + Math.random() / 2));
		const why = `disconnected (${event.code}${event.reason ? ` ${event.reason}` : ""})`;
		link = { connected: false, trouble: replaced ? `another machine connected as "${runnerId}"` : why };
		log(`${why}; retrying in ${delay}ms`);
		if (replaced) log(`another machine connected as "${runnerId}"; give each machine its own PI_TERM_RUNNER`);
		end(delay);
	});

	socket.addEventListener("error", () => {
		// "close" follows and schedules the reconnect (or the heartbeat gives up on the socket first).
	});
}

const host = hostPlatform();
if (host.wsl !== undefined) log(describeWsl(host.wsl));
logAccess(access.summary);
if (platform() !== "darwin" && access.policy().shell !== "container") {
	const unavailable = access.sandboxUnavailable();
	// Which bubblewrap and pasta, the system's or pi-term's bundled copies, and why.
	if (unavailable !== undefined) log(`sandbox unavailable, so shell and file tools are refused: ${unavailable}`);
	else log(access.sandboxDescription() ?? "sandbox: bubblewrap");
}
// git in the agent's shell reaches GitHub through the Worker, which holds the GitHub App's token.
const gitProxy = new GitProxy(baseUrl, { agent, runner: runnerId }, () => ({ ...throughAccess(), authorization: `Bearer ${token}` }), log);
await gitProxy.start();
// On Linux each command has its own network namespace; the git proxy is the one host loopback port it may reach.
access.forwardHostPorts([gitProxy.localPort]);
setShellEnv(gitConfigEnv(gitProxy.base), (run) => gitConfigEnv(gitProxy.base, run));
// Edits apply on the next tool call anyway; this notices them while idle, so the agent's prompt stays current.
setInterval(() => access.keepLooking(), 5_000).unref();
// An edit by hand reaches the cloud workspace within about this long; one of the agent's goes at once.
setInterval(() => workspaceSync.poll(), 60_000).unref();
// Edits from the user's editor, or a notes pull, reach the agent within this long.
setInterval(() => {
	instructions.check(sendCurrent);
	if (skills.check(sendCurrent)) void skillsSync.sync();
	// A login with `pi` (or a broken one) reaches the picker without a restart; at least every five minutes regardless.
	if (drains === 0) void relay.poll(sendCurrent);
}, 15_000).unref();
connect();
