/**
 * pt: talk to your pi-term agent from a terminal. Loaded by cli/pt.ts, and connects as it loads.
 *
 *   pt                     attach: print the conversation, stream new activity, type to send
 *   pt send <message>      send one message, stream the run, exit when it finishes
 *   pt --chat <chat> …     the same in another chat: an agent by name, a chat's id, main, new (a thread) or temp;
 *                          `pt --chat Writer "…"` sends. PI_TERM_CHAT sets it too (the flag wins).
 *   pt login [address]     sign in: approve the code it shows in the app (cli/login.ts); `pt logout` signs out
 *   pt onboard [address]   make this machine one of your PiTerm's (cli/onboard.ts)
 *   pt grant, pt runtime   this machine's folders for the agent, and its runner (cli/grant.ts, cli/runtime.ts)
 *   pt doctor              what is right and wrong with pt and this machine's runner (cli/doctor.ts)
 *   pt status              paired runners and the current model
 *   pt machines            your machines (a * on the chat's), its state, primary and Restricted, platform, version, last seen;
 *                          `machines primary <machine>` makes one the primary, `machines move <machine> [--yes]` moves
 *                          the chat (--chat picks which) as the app's machine sheet does, asking first where it would
 *   pt pair <code>         approve a machine's pairing code (from `pt onboard` or `./runner/install.sh --pair` on it), as Settings → Add
 *                          machine does: --personal or --restricted (one is required), --name <name>, --id <id>,
 *                          --replace to re-pair a machine already paired (it names the machine it replaces first),
 *                          --yes to approve without asking; answering no refuses the code, as the app's Not mine does
 *   pt runner-token <id>   mint a runner credential (saved to ~/.config/pi-term/runner-token for this Mac);
 *                          --replace to re-pair a machine that is connected, --restricted for tools only
 *   pt revoke-runner <id>  revoke a runner credential and disconnect it
 *   pt backup [file]       download a backup of the install (src/backup/export.ts)
 *   pt restore <file>      put a backup into a new install (src/backup/restore.ts)
 *   pt rules [push | pull]  show the standing instructions; make this machine's file, or the server's copy, the one that stands
 *
 * While attached: a plain line sends (or steers, while the agent is working); /queue <text> sends after the current
 * task; /stop aborts; /model <provider/id> switches model; /agents lists your agents; /agent <name> switches to one's
 * chat, /main back; /chats lists the chats, /chat <chat> opens one (as --chat takes it); /machine lists your machines and
 * where the chat runs, /machine <machine> [--yes] moves the chat; /quit exits. The prompt names the chat a line goes to.
 *
 * PI_TERM_URL is your Worker's address, e.g. https://pi.example.com, else the one of `pt login`. There is no default: pt
 * stops with a message until there is one.
 *
 * Where it connects and how it signs in: cli/auth.ts. A CLI login reaches only /cli, so `pair`, `runner-token`,
 * `revoke-runner`, `backup`, `restore`, `rules` and `machines primary` need another sign-in.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
// @ts-expect-error plain JS module shared with the browser
import { answerPath, emptyState, inFocus, machineLabel, macRunner, reduce, severalMachines, transcript } from "../public/app/state.js";
import { VERSION } from "../runner/version.ts";
import { UPDATE_REQUIRED } from "../src/runner/protocol.ts";
import { saveBackup } from "./backup.ts";
import { fileToPush, type InstructionsView, instructionsPath, pairedId, pullInto } from "./instructions.ts";
import { sendRestore } from "./restore.ts";
import { askCli, authFor, deviceId, endedText, LOGIN_CLOSED, readLogin, savedAddress, stateDirOf } from "./auth.ts";
import { type AgentRow, agentLines, agentState, ChatFocus, chatLabel, chatTarget, composing, connectPlan, gateFor, MAIN_CHAT, type OpenGate, parseArgs, promptFor, resolveAgent } from "./chat.ts";
import { type ChatMachineView, chatMachineLine, findMachine, type MachineRow, machineLines, machineName, MACHINES_USAGE, type MoveAnswer, placeNamed, moveText, parseMachines, StatusLines } from "./machines.ts";
import { submissionOutcome } from "./outcome.ts";
import { pairCode, parsePair } from "./pair.ts";
import { type Item, itemText, LivePrinter } from "./printer.ts";

const stateDir = stateDirOf(process.env);
// No default: a fresh install must not talk to someone else's Worker. Point it at yours.
const auth = authFor(process.env, stateDir);
if (auth === undefined) {
	console.error("PI_TERM_URL is not set. Point it at your PiTerm Worker, e.g. export PI_TERM_URL=https://pi.example.com, or run: pt login https://pi.example.com");
	process.exit(1);
}
const baseUrl = auth.url;
/** Someone who has used `pt login` is told to again; anyone else, what they have always used. */
const signIn = savedAddress(stateDir) === undefined ? `cloudflared access login ${baseUrl}` : `pt login ${baseUrl}`;

const tty = process.stdout.isTTY;
const style = (code: string) => (text: string) => (tty ? `\x1b[${code}m${text}\x1b[0m` : text);
const dim = style("2");
const bold = style("1");
const amber = style("33");
const red = style("31");
const terminal = { write: (text: string) => void process.stdout.write(text), bold, dim, amber, red };

/** The CLI login requests go with, or, with none, the headers of another sign-in. */
let login = auth.login;
let headers = login === undefined ? auth.headers() : {};
let refused = `not signed in to ${baseUrl}. Run: ${signIn}`;
const origin = URL.parse(baseUrl)?.origin;
// Only the variables come before a login for this address, and `pt login` again would change nothing.
const envFirst = login === undefined && readLogin(stateDir)?.url === origin;
const envRefused = `${baseUrl} refused the service token in CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET. Correct them`;
if (envFirst) refused = `${envRefused}, or unset them to use your CLI login`;
if (login === undefined && Object.keys(headers).length === 0 && savedAddress(stateDir) === origin) {
	console.error(refused);
	process.exit(1);
}

/** A CLI login can't do `what`: go on with another sign-in, if there is one. */
function beyondLogin(what: string): void {
	const inApp = `Do it in the app: ${baseUrl}/#settings/runners`;
	if (envFirst) refused = `${envRefused}: a CLI login can't ${what}. ${inApp}`;
	if (login === undefined) return;
	const other = auth!.headers();
	if (Object.keys(other).length === 0) {
		// One that names no address isn't sent to the login's on a guess (cli/auth.ts), but the user can say it is for it.
		const unused = Object.keys(authFor({ ...process.env, PI_TERM_URL: baseUrl }, stateDir)!.headers()).length > 0;
		throw new Error(`a CLI login can't ${what}. ${inApp}${unused ? `, or set PI_TERM_URL=${baseUrl} to use the other sign-in pt has` : ""}`);
	}
	login = undefined;
	headers = other;
	refused = `a CLI login can't ${what}, and ${baseUrl} refused the other sign-in pt has. ${inApp}`;
}

/** Plain headers only: a Headers object or an entry list would not survive the spread over the defaults. */
type ApiInit = { method?: string; body?: string; headers?: Record<string, string> };

async function api<T>(path: string, init: ApiInit = {}): Promise<T> {
	if (login !== undefined) return askCli<T>(login, path, init);
	const response = await fetch(`${baseUrl}${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) }, redirect: "manual" });
	if (response.status === 401 || response.status === 403 || response.status === 302) {
		throw new Error(refused);
	}
	if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
	return (await response.json()) as T;
}

function printItem(item: Item): void {
	const text = itemText(item, { bold, dim, amber, red });
	if (text !== undefined) console.log(text);
}

/** `connected` once the socket opened: a close before it is a connection that failed (signed out, unreachable). */
type Session = { socket: WebSocket; state: any; ready: Promise<void>; connected: boolean };

const cantConnect = () => `could not connect to ${baseUrl} (${envFirst ? "are CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET right?" : "signed in?"})`;

/** Why a socket never opened. A WebSocket client isn't shown the answer it got, so with a login pt asks who it is. */
async function whyNot(): Promise<string> {
	return askCli(login!, "/whoami", { signal: AbortSignal.timeout(10_000) }).then(
		() => `could not connect to ${baseUrl}`,
		(error: Error) => error.message,
	);
}

/**
 * Connect as this install's device, with `query` choosing the chat to stream first (`?c=<id>`), and `first` sent as soon
 * as the socket is open (an `open` for a new chat). `ready` once the first snapshot is in, whichever chat's it is.
 */
function open(onMessage: (message: any, session: Session) => void, query = "", first?: Record<string, unknown>): Session {
	const params = new URLSearchParams(query);
	params.set("device", deviceId(stateDir));
	params.set("kind", "pt");
	params.set("label", `pt on ${hostname()}`);
	params.set("version", VERSION);
	const to = login === undefined ? { url: baseUrl, headers } : { url: `${login.url}/cli`, headers: { authorization: `Bearer ${login.token}` } };
	const socket = new WebSocket(`${to.url.replace(/^http/, "ws")}/client?${params}`, { headers: to.headers } as never);
	const session: Session = { socket, state: emptyState(), ready: undefined as never, connected: false };
	socket.addEventListener("open", () => (session.connected = true));
	// Before the close listeners below, whose words are for a connection lost: this one would be refused again.
	socket.addEventListener("close", (event) => {
		const ended = login !== undefined && LOGIN_CLOSED.has(event.code);
		if (event.code !== UPDATE_REQUIRED && !ended) return;
		console.error(red(ended ? endedText(baseUrl) : event.reason));
		process.exit(1);
	});
	if (first !== undefined) socket.addEventListener("open", () => sendMessage(session, first));
	session.ready = new Promise((resolve, reject) => {
		socket.addEventListener("message", (event) => {
			// The answer to a keepalive ping, from the runtime rather than the agent.
			if (event.data === "pong") return;
			const message = JSON.parse(String(event.data));
			// Event batches are applied by the handler, one event at a time, so it can print each one's effect.
			if (message.type !== "events") session.state = reduce(session.state, message);
			if (message.type === "snapshot") resolve();
			onMessage(message, session);
		});
		// With a login, the close that follows asks why, and says so.
		if (login === undefined) socket.addEventListener("error", () => reject(new Error(cantConnect())));
	});
	return session;
}

function sendMessage(session: Session, message: Record<string, unknown>): void {
	session.socket.send(JSON.stringify(message));
}

type Target = "main" | { readonly new: "thread" | "temp" } | { readonly id: number };

async function listAgents(): Promise<AgentRow[]> {
	return (await api<{ agents: AgentRow[] }>("/agents")).agents;
}

async function targetFor(chat: string | undefined): Promise<{ target: Target; agent?: AgentRow }> {
	if (chat === undefined) return { target: "main" };
	const target = chatTarget(chat);
	if (typeof target === "object" && "name" in target) {
		const agent = resolveAgent(target.name, await listAgents());
		return { target: { id: agent.conversationId }, agent };
	}
	return { target };
}

function openMessage(target: Target, requestId: string): Record<string, unknown> {
	return { type: "open", conversation: target === "main" ? "main" : "new" in target ? { new: target.new } : target.id, requestId };
}

function connect(target: Target, onMessage: (message: any, session: Session, gate: OpenGate) => void): { session: Session; gate: OpenGate } {
	const requestId = crypto.randomUUID();
	const plan = connectPlan(target);
	const gate = gateFor(target, requestId, false);
	return { session: open((message, session) => onMessage(message, session, gate), plan.query, plan.open === undefined ? undefined : openMessage(target, requestId)), gate };
}

function pausedNote(agent: AgentRow | undefined): string | undefined {
	return agent?.status === "paused" ? `${agent.name} is ${agentState(agent)}; it still answers you here` : undefined;
}

function statusLine(state: any): string {
	const mac = macRunner(state);
	// With several machines of the user's: the one this chat's tools use (its `machine` frame), by name; else the Mac's state.
	const several = severalMachines(state.runners);
	const where = state.machine?.machine;
	const macText = several
		? where !== undefined
			? where === "cloud" ? "in the sandbox" : `on ${machineLabel(state.runners, where)}`
			: `${state.runners.filter((runner: MachineRow) => runner.runnerId !== "cloud" && runner.online).length} of your machines online`
		: mac?.online
			? `Mac online (${mac.hostname})`
			: mac?.needsUpdate
				? "Mac needs update"
				: "Mac asleep";
	// Who answers now: the chosen model (on a machine's login, for a relayed one), or a fallback while none can run it.
	const path = answerPath(state);
	const why = path.until ? `${path.why}; it answers ${path.until}` : path.why;
	const model = path.kind === "mac" ? `${path.label} via ${path.via ?? "Mac"}` : path.kind === "fallback" ? `${path.label} → ${path.standIn ?? "fallback"} (${why})` : path.label;
	const chat = chatLabel(state);
	return `${chat === "Main" ? "" : `${chat} · `}${macText} · ${model}${state.busy ? " · working" : ""}`;
}

/** A request whose refusal is the server's own words (`{error}`), not "path: 409 {…}". */
async function asked<T>(path: string, init: ApiInit): Promise<T> {
	try {
		return await api<T>(path, init);
	} catch (error) {
		const said = /^[^:]+: \d+ (.*)$/s.exec(error instanceof Error ? error.message : "")?.[1];
		let reason: string | undefined;
		try {
			reason = said === undefined ? undefined : (JSON.parse(said) as { error?: string }).error;
		} catch {
			// Not JSON: the error as it came.
		}
		throw reason === undefined ? error : new Error(reason);
	}
}

const machinePath = (id: number) => `/conversations/${id === MAIN_CHAT ? "main" : id}/machine`;

/**
 * The lines `pt machines` and `/machine` print for a chat: its machines and where it runs, or, with `move`, what moving
 * it there answered (src/agent-do.ts moveChat: moved, its question first, or the agent asked to hand off the cloud's work).
 */
async function machinesOf(conversationId: number, move: { machine: string; yes: boolean } | undefined, again: (machine: string) => string): Promise<string[]> {
	if (move === undefined) {
		const { machine, machines } = await api<{ machine: ChatMachineView | null; machines: MachineRow[] }>(machinePath(conversationId));
		return [...(machine ? [chatMachineLine(machines, machine)] : []), ...machineLines(machines, machine ?? undefined)];
	}
	const rows = await api<MachineRow[]>("/runners");
	// Where "auto" is depends on the chat's agent.
	const machine = move.machine.trim().toLowerCase() === "auto" ? (await api<{ machine: ChatMachineView | null }>(machinePath(conversationId))).machine : null;
	const own = machine?.own === undefined ? undefined : rows.find((row) => row.runnerId === machine.own);
	const found = findMachine(rows, move.machine);
	const named = placeNamed(move.machine, machine?.place === "cloud", own && machineName(own)) ?? (found && { runnerId: found.runnerId, name: machineName(found) });
	if (named === undefined) throw new Error(`no machine "${move.machine}" (${rows.map((row) => machineName(row)).join(", ") || "none paired"})`);
	const answer = await asked<MoveAnswer>(machinePath(conversationId), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ machine: named.runnerId, ...(move.yes && { approved: true }) }) });
	return [moveText(answer, named.name, again(named.runnerId === "cloud.workspace" ? named.runnerId : move.machine))];
}

async function attach(chat?: string): Promise<void> {
	const printer = new LivePrinter(terminal);
	const start = await targetFor(chat);
	const note = pausedNote(start.agent);
	if (note) console.log(dim(note));
	/** The chat whose transcript was printed last: a snapshot of another is a switch, of the same one a resync. */
	let shown: number | undefined;
	let lastError: string | undefined;
	/** Which status lines print: a chat's first waits for its machine frame, with several machines (StatusLines). */
	const status = new StatusLines();
	/** Which chat lines go to; made just below, before the socket's first frame can come. */
	let focus!: ChatFocus;
	const { session, gate } = connect(start.target, (message, current) => {
		const state = current.state;
		const step = focus.frame(message);
		if (step?.step === "wait") {
			// On the way to the chat asked for, only errors print: frames before it (the main chat's snapshot and events,
			// before a new chat opens; the last chat's, while a switch is under way) are another chat's.
			if (message.type === "error") {
				lastError = message.message;
				printer.line(red(message.message));
			}
			return;
		}
		// The chat asked for can't be shown: say why (unless the server just did), and go on in the one it shows.
		if (step?.step === "fail" && message.type !== "error" && step.reason !== lastError) printer.line(red(step.reason));
		if (message.type === "snapshot") {
			const id = message.conversationId ?? state.focusId;
			if (id !== shown) {
				const items: Item[] = transcript(state);
				const recent = items.slice(shown === undefined ? -40 : -20);
				if (shown !== undefined) printer.line(dim(`\n── ${chatLabel(state)} ──`));
				if (items.length > recent.length) printer.line(dim(`… ${items.length - recent.length} earlier items`));
				for (const item of recent) printItem(item);
				// With several machines the line names the chat's machine, which its `machine` frame (just after) says.
				const line = status.shown(statusLine(state), !severalMachines(state.runners) || state.machineOf === id);
				if (line !== undefined) console.log(dim(`\n${line}`));
				// A server that never sends it (one too old, or a frame that failed): the line as it is, a moment later.
				else
					setTimeout(() => {
						const late = status.late(statusLine(current.state));
						if (late !== undefined) printer.line(dim(late));
					}, 2_000).unref();
				// What the printer counted of the last chat's live answer isn't this one's.
				printer.shown(state);
				shown = id;
			} else {
				printer.resynced(state);
				printer.line(dim(`(resynced) ${status.printed(statusLine(state))}`));
			}
		} else if (message.type === "events") {
			if (inFocus(state, message)) for (const event of message.events) current.state = printer.event(current.state, event);
		} else if (message.type === "runners") {
			printer.line(dim(status.printed(statusLine(state))));
		} else if (message.type === "machine") {
			// Where the chat now runs (after a move, a new primary, a machine asleep): printed when it changes the line.
			const line = inFocus(state, message) && state.machineOf === message.conversationId ? status.machine(statusLine(state)) : undefined;
			if (line !== undefined) printer.line(dim(line));
		} else if (message.type === "error") {
			lastError = message.message;
			printer.line(red(message.message));
		} else if (message.type === "notice") {
			printer.line(amber(message.message));
		}
		if (inputClosed) return;
		rl.setPrompt(promptFor(current.state));
		// A snapshot follows `opened`, and the prompt with it.
		if (message.type !== "opened") rl.prompt(true);
	});
	focus = new ChatFocus(gate);
	// On from the start: a socket closed before the chat asked for is shown would leave every line waiting for it.
	session.socket.addEventListener("close", async () => {
		printer.line(red(session.connected ? "disconnected" : login === undefined ? cantConnect() : await whyNot()));
		process.exit(1);
	});
	let inputClosed = false;
	const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: promptFor({}) });
	// A line half typed when the chat moves unasked keeps its ticket (ChatFocus), so Writer's draft never reaches Main.
	focus.composing = composing(rl, process.stdin);
	const switchTo = async (target: Target, agent?: AgentRow) => {
		const paused = pausedNote(agent);
		if (paused) printer.line(dim(paused));
		const requestId = crypto.randomUUID();
		lastError = undefined;
		const switched = focus.open(gateFor(target, requestId, true));
		sendMessage(session, openMessage(target, requestId));
		await switched;
	};
	/** What names the chat a message is for, so one sent as the server moves this socket elsewhere goes nowhere. */
	const into = () => (focus.conversationId === MAIN_CHAT ? {} : { conversationId: focus.conversationId });
	// Handlers go on before the first snapshot, so input typed (or piped) while connecting is not lost. Lines are handled
	// one after another, and each waits for a switch before it, so a message typed after `/agent Writer` goes to Writer
	// even while its lookup and open are under way. Each line takes a ticket as it is typed: one typed before the chat
	// moved unasked (a switch that failed, the chat deleted) was meant for another chat and is not sent.
	// `/quit` is read as it is entered, outside that queue: a switch the server never answers can't hold it.
	let handling = Promise.resolve();
	let quitting = false;
	rl.on("line", (line) => {
		const word = line.trim().split(" ")[0];
		if (word === "/quit" || word === "/exit") {
			quitting = true;
			return rl.close();
		}
		const ticket = focus.ticket();
		handling = handling.then(() => handle(line, ticket));
	});
	const handle = async (line: string, ticket: number) => {
		const text = line.trim();
		const [command, ...rest] = text.split(" ");
		const argument = rest.join(" ");
		await session.ready;
		await focus.ready;
		if (!text) {
			if (!inputClosed) rl.prompt();
			return;
		}
		if (focus.stale(ticket)) {
			printer.line(red(`not sent, as it was typed for another chat: ${text}`));
			if (!inputClosed) rl.prompt();
			return;
		}
		try {
			if (command === "/stop") sendMessage(session, { type: "abort", ...into() });
			else if (command === "/queue") sendMessage(session, { type: "submit", text: argument, requestId: crypto.randomUUID(), ...into() });
			else if (command === "/model") {
				const [provider, ...id] = argument.split("/");
				sendMessage(session, { type: "configure", model: { provider, modelId: id.join("/") }, ...into() });
			} else if (command === "/status") printer.line(statusLine(session.state));
			else if (command === "/agents") for (const row of agentLines(await listAgents(), session.state.focusId)) printer.line(row);
			else if (command === "/agent")
				await focus.switching(async () => {
					if (!argument.trim()) throw new Error("usage: /agent <name>");
					const agent = resolveAgent(argument, await listAgents());
					await switchTo({ id: agent.conversationId }, agent);
				});
			else if (command === "/main") await focus.switching(() => switchTo("main"));
			else if (command === "/chats") {
				for (const row of session.state.summaries as { id: number; kind: string; title: string; busy?: boolean; agent?: AgentRow & { paused?: boolean } }[]) {
					const name = row.kind === "main" ? "Main" : row.agent ? `${row.agent.avatar ? `${row.agent.avatar} ` : ""}${row.agent.name}` : row.title || "(untitled)";
					const state = [row.kind, row.agent?.paused ? "paused" : undefined, row.busy ? "working" : undefined].filter(Boolean).join(", ");
					printer.line(`${row.id === session.state.focusId ? "*" : " "} ${String(row.id).padStart(4)}  ${name}  ${dim(state)}`);
				}
			} else if (command === "/machine" || command === "/machines") {
				const args = argument.split(" ").filter(Boolean);
				const yes = args.includes("--yes") || args.includes("-y");
				const asked = args.filter((arg) => arg !== "--yes" && arg !== "-y").join(" ");
				for (const line of await machinesOf(focus.conversationId ?? MAIN_CHAT, asked === "" ? undefined : { machine: asked, yes }, (machine) => `/machine ${machine} --yes`)) printer.line(line);
			} else if (command === "/chat")
				await focus.switching(async () => {
					if (!argument.trim()) throw new Error("usage: /chat <id|main|new|temp|agent name>");
					const { target, agent } = await targetFor(argument);
					await switchTo(target, agent);
				});
			else sendMessage(session, { type: "submit", text, steer: session.state.busy, requestId: crypto.randomUUID(), ...into() });
		} catch (error) {
			printer.line(red(error instanceof Error ? error.message : String(error)));
			if (!inputClosed) rl.prompt();
		}
	};
	rl.on("close", async () => {
		inputClosed = true;
		// Lines piped in before the end of input are sent first (each waits for the chat to be shown); `/quit` doesn't wait.
		if (!quitting) await handling.catch(() => {});
		session.socket.close();
		process.exit(0);
	});
	await session.ready;
	// Attached counts as watching (no notification for an answer printed here) while the server hears from us; a ping
	// is answered without waking the agent.
	setInterval(() => session.socket.readyState === WebSocket.OPEN && session.socket.send("ping"), 30_000).unref();
	await focus.ready;
	if (!inputClosed) rl.prompt();
}

async function sendOnce(text: string, chat?: string): Promise<void> {
	const printer = new LivePrinter(terminal);
	const start = await targetFor(chat);
	const note = pausedNote(start.agent);
	if (note) console.log(dim(note));
	const requestId = crypto.randomUUID();
	// Other clients' runs stream on the same socket; only our submission's final status ends this command. The ack can
	// arrive after that status, so outcomes are remembered by submission until the ack names ours.
	let submissionId: number | undefined;
	const outcomes = new Map<number, number>();
	const settle = (id: number, code: number) => {
		if (id === submissionId) process.exit(code);
		if (submissionId === undefined && !outcomes.has(id)) outcomes.set(id, code);
	};
	// Submitted only once the server streams the chat asked for (OpenGate), and to that chat by id, so a chat that is
	// gone, or a fallback to the main chat, sends nothing anywhere.
	let into: number | undefined;
	const { session } = connect(start.target, (message, current, gate) => {
		if (into === undefined) {
			const step = gate.frame(message);
			if (step.step === "fail") {
				console.error(red(`${step.reason}; nothing was sent`));
				process.exit(1);
			}
			if (step.step === "ready") {
				into = step.conversationId;
				sendMessage(current, { type: "submit", text, requestId, ...(into === MAIN_CHAT ? {} : { conversationId: into }) });
			}
			return;
		}
		if (message.type === "ack" && message.requestId === requestId) {
			submissionId = message.submissionId;
			const code = outcomes.get(message.submissionId);
			if (code !== undefined) process.exit(code);
		}
		if (message.type === "error" && message.requestId === requestId) {
			console.error(red(message.message));
			process.exit(1);
		}
		if (message.type !== "events" || !inFocus(current.state, message)) return;
		for (const event of message.events) {
			current.state = printer.event(current.state, event);
			const outcome = submissionOutcome(event);
			if (outcome !== undefined) settle(outcome.id, outcome.code);
		}
	});
	// A one-shot send is not someone watching: the user's other devices still get what they would without it.
	session.socket.addEventListener("open", () => sendMessage(session, { type: "presence", visible: false }));
	// On from connecting: our submission's outcome exits first, so a close that gets here means none came (or none was
	// sent, closed before the chat asked for was shown), never a success.
	session.socket.addEventListener("close", async () => {
		console.error(red(!session.connected ? `${login === undefined ? cantConnect() : await whyNot()}; nothing was sent` : into === undefined ? "disconnected; nothing was sent" : "disconnected before the answer finished"));
		process.exit(1);
	});
	await session.ready;
}

async function main(): Promise<void> {
	const { command, args, chat } = parseArgs(process.argv.slice(2), process.env);
	if (command === "attach") return attach(chat);
	if (command === "send") {
		if (args.length === 0) throw new Error("usage: pt [--chat <chat>] send <message>");
		return sendOnce(args.join(" "), chat);
	}
	if (command === "status") {
		const runners = await api<any[]>("/runners");
		for (const runner of runners) {
			// A relayed provider whose pi sign-in there is broken relays nothing until it is signed in again.
			const broken = Object.entries((runner.signIns ?? {}) as Record<string, { state: string; reason?: string }>).filter(([, signIn]) => signIn.state !== "ok");
			const signIns = broken.map(([provider, signIn]) => `  ${provider} ${signIn.state}${signIn.reason ? ` (${signIn.reason})` : ""}`).join("");
			// A server that lists paired machines also names them and says which is the default; an older one lists only connected ones.
			const name = runner.name && runner.name !== runner.runnerId ? ` (${runner.name})` : "";
			const state = runner.state ? `  ${runner.needsUpdate ? "needs update" : runner.state}${runner.primary ? ", default" : ""}${runner.restricted ? ", restricted" : ""}` : "";
			const host = runner.hostname ? `  ${runner.hostname}` : "";
			console.log(`${runner.runnerId}${name}${state}${host}  heartbeat ${runner.lastHeartbeat ?? "none yet"}  relays ${runner.models?.length ?? 0} models${signIns}`);
		}
		if (runners.length === 0) console.log("no machines connected");
		return;
	}
	if (command === "machines") {
		const parsed = parseMachines(args);
		if (parsed.kind === "primary") {
			beyondLogin("choose the default machine");
			const rows = await api<MachineRow[]>("/runners");
			const named = findMachine(rows, parsed.machine);
			if (named === undefined || named.runnerId === "cloud") throw new Error(`no machine "${parsed.machine}" of yours (${rows.filter((row) => row.runnerId !== "cloud").map((row) => machineName(row)).join(", ") || "none paired"})`);
			await asked("/runner-tokens", { method: "PATCH", body: JSON.stringify({ runnerId: named.runnerId, primary: true }) });
			console.log(`${machineName(named)} is the default machine now`);
			return;
		}
		const { target } = await targetFor(chat);
		if (typeof target === "object" && "new" in target) throw new Error(`${MACHINES_USAGE}\n(a new chat runs nowhere yet: name one that exists)`);
		const id = target === "main" ? MAIN_CHAT : target.id;
		const again = (machine: string) => `pt${chat === undefined ? "" : ` --chat ${JSON.stringify(chat)}`} machines move ${machine} --yes`;
		for (const line of await machinesOf(id, parsed.kind === "move" ? { machine: parsed.machine, yes: parsed.yes } : undefined, again)) console.log(line);
		return;
	}
	if (command === "pair") {
		const parsed = parsePair(args);
		beyondLogin("pair a machine");
		// JSON, as the approval routes take nothing else (src/runner/pairing.ts crossSiteRefusal).
		const post = <T>(path: string, body: unknown) => asked<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		const ask = (question: string) => {
			const rl = createInterface({ input: process.stdin, output: process.stdout });
			return new Promise<string>((resolve) => rl.question(question, resolve)).finally(() => rl.close());
		};
		await pairCode(parsed, { post, get: (path) => asked(path, {}), say: (line) => console.log(line), ...(process.stdin.isTTY && { ask }) });
		return;
	}
	if (command === "runner-token") {
		const flags = new Set(args.filter((arg) => arg.startsWith("--")));
		const unknown = [...flags].filter((flag) => flag !== "--replace" && flag !== "--restricted");
		if (unknown.length > 0) throw new Error(`unknown option ${unknown.join(", ")} (usage: pt runner-token <id> [--replace] [--restricted])`);
		const runnerId = args.find((arg) => !arg.startsWith("--")) ?? "mac";
		// The cloud machine's credential is minted by the agent each time it starts; a minted one would impersonate it.
		if (runnerId === "cloud") throw new Error(`"cloud" is the sandbox's own id; pick another name for this machine`);
		beyondLogin("mint a machine's credential");
		const body = { runnerId, ...(flags.has("--replace") && { replace: true }), ...(flags.has("--restricted") && { preset: "restricted" }) };
		const { token, caps } = await api<{ token: string; caps?: Record<string, boolean> }>("/runner-tokens", { method: "POST", body: JSON.stringify(body) }).catch((error: Error) => {
			if (/: 409 /.test(error.message) && !flags.has("--replace")) {
				throw new Error(`${error.message}\n"${runnerId}" is connected; pass --replace to re-pair it (the machine holding the old credential is disconnected)`);
			}
			throw error;
		});
		const restricted = caps !== undefined && !Object.values(caps).some(Boolean);
		// A server older than presets ignores `preset` and mints a credential with every power; trust only the caps it reports.
		if (flags.has("--restricted") && !restricted) {
			throw new Error(`the server did not mint a restricted credential for "${runnerId}" (it may predate restricted machines); nothing was saved. Revoke it with: pt revoke-runner ${runnerId}`);
		}
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const path = join(stateDir, "runner-token");
		writeFileSync(path, `${token}\n`, { mode: 0o600 });
		chmodSync(path, 0o600);
		// A machine paired through the web names itself in runner.json, which the runner reads before its default: the
		// new credential's id goes there too, or the runner would present it as the machine it was.
		const pairedPath = join(stateDir, "runner.json");
		if (existsSync(pairedPath)) {
			const before = (() => {
				try {
					return JSON.parse(readFileSync(pairedPath, "utf8")) as Record<string, unknown>;
				} catch {
					return {};
				}
			})();
			writeFileSync(pairedPath, `${JSON.stringify({ ...before, id: runnerId, ...(before.id !== runnerId && { name: undefined }), restricted: restricted || undefined }, null, 2)}\n`, { mode: 0o600 });
		}
		console.log(`minted a ${restricted ? "restricted " : ""}credential for machine "${runnerId}" and saved it to ${path}`);
		console.log("restart the runner to use it: pt runtime restart");
		return;
	}
	if (command === "backup") {
		beyondLogin("download a backup");
		const response = await fetch(`${baseUrl}/backup`, { headers, redirect: "manual" });
		if (response.status === 401 || response.status === 403 || response.status === 302) throw new Error(refused);
		if (!response.ok || response.body === null) throw new Error(`/backup: ${response.status} ${await response.text()}`);
		const named = /filename="([^"/\\]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "piterm-backup.jsonl.gz";
		const path = resolve(args[0] ?? named);
		const saved = await saveBackup(response.body, path);
		console.log(`saved ${path} (${saved.bytes} bytes: ${saved.rows} rows, ${saved.keys} settings, ${saved.files} files)`);
		if (saved.skipped > 0) console.log(`${saved.skipped} file${saved.skipped === 1 ? "" : "s"} couldn't be read and ${saved.skipped === 1 ? "is" : "are"} not in it`);
		return;
	}
	if (command === "rules") {
		const [what] = args;
		if (what !== undefined && what !== "push" && what !== "pull") throw new Error("usage: pt rules [push | pull]");
		beyondLogin("read or change the standing instructions");
		const path = instructionsPath(process.env);
		if (what === "push") {
			// This machine's file over the server's copy, and from there to every machine. What it replaces is kept there.
			const machine = pairedId(stateDir);
			await api("/instructions", { method: "PUT", body: JSON.stringify({ text: fileToPush(path), ...(machine !== undefined && { machine }) }) });
			console.log(`${path} is now the standing instructions everywhere`);
			return;
		}
		const view = await api<InstructionsView>("/instructions");
		if (what === "pull") {
			const kept = pullInto(path, view.text);
			console.log(`${path} is now the server's copy${kept === undefined ? "" : `; what it held is in ${kept}`}`);
			return;
		}
		process.stdout.write(view.text.endsWith("\n") || view.text === "" ? view.text : `${view.text}\n`);
		for (const conflict of view.conflicts) console.error(`${conflict.name} has another version, changed while the server's changed too. On that machine: pt rules push (its file stands) or pt rules pull (the server's does)`);
		return;
	}
	if (command === "restore") {
		if (!args[0]) throw new Error("usage: pt restore <backup file>");
		beyondLogin("restore a backup");
		const post = async (path: string, body?: string): Promise<unknown> => {
			const response = await fetch(`${baseUrl}${path}`, { method: "POST", headers, redirect: "manual", ...(body !== undefined && { body }) });
			if (response.status === 401 || response.status === 403 || response.status === 302) throw new Error(refused);
			const text = await response.text();
			if (!response.ok) throw new Error((JSON.parse(text.startsWith("{") ? text : "{}") as { error?: string }).error ?? text);
			return JSON.parse(text);
		};
		const counts = await sendRestore(resolve(args[0]), post, (lines) => process.stderr.write(`\rsent ${lines} lines`));
		process.stderr.write("\n");
		// The install starts again over the backup; it says so once it has.
		for (let tries = 0; tries < 30; tries++) {
			await new Promise((wait) => setTimeout(wait, 1_000));
			const state = await fetch(`${baseUrl}/restore`, { headers, redirect: "manual" }).then((response) => (response.ok ? (response.json() as Promise<{ pending: boolean; done: unknown }>) : undefined)).catch(() => undefined);
			if (state !== undefined && !state.pending && state.done !== null) {
				console.log(`restored ${counts.rows} rows, ${counts.keys} settings and ${counts.files} files into ${baseUrl}`);
				console.log("pair your machines and sign in to connectors and integrations again: a backup holds no keys");
				return;
			}
		}
		throw new Error(`the backup was sent, but ${baseUrl} hasn't said it started again over it. Look at it in the app`);
	}
	if (command === "revoke-runner") {
		if (!args[0]) throw new Error("usage: pt revoke-runner <id>");
		beyondLogin("revoke a machine's credential");
		console.log(JSON.stringify(await api(`/runner-tokens?runner=${encodeURIComponent(args[0])}`, { method: "DELETE" })));
		return;
	}
	throw new Error(`unknown command "${command}" (attach, send, status, machines, login, logout, grant, runtime, pair, runner-token, revoke-runner, backup, restore, rules)`);
}

main().catch((error) => {
	console.error(red(error instanceof Error ? error.message : String(error)));
	process.exit(1);
});
