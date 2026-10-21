#!/usr/bin/env node
/**
 * pt: talk to your pi-term agent from a terminal.
 *
 *   pt                     attach: print the conversation, stream new activity, type to send
 *   pt send <message>      send one message, stream the run, exit when it finishes
 *   pt --chat <chat> …     the same in another chat: an agent by name, a chat's id, main, new (a thread) or temp;
 *                          `pt --chat Writer "…"` sends. PI_TERM_CHAT sets it too (the flag wins).
 *   pt status              connected runners and the current model
 *   pt runner-token <id>   mint a runner credential (saved to ~/.config/pi-term/runner-token for this Mac)
 *   pt revoke-runner <id>  revoke a runner credential and disconnect it
 *
 * While attached: a plain line sends (or steers, while the agent is working); /queue <text> sends after the current
 * task; /stop aborts; /model <provider/id> switches model; /agents lists your agents; /agent <name> switches to one's
 * chat, /main back; /chats lists the chats, /chat <chat> opens one (as --chat takes it); /quit exits. The prompt names
 * the chat a line goes to.
 *
 * Auth, first match wins: CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET (an Access service token); the service token
 * saved by scripts/setup-access.ts; a `cloudflared access login` session for the URL; the bearer token in
 * ~/.config/pi-term/token (before Access is set up).
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
// @ts-expect-error plain JS module shared with the browser
import { answerPath, emptyState, inFocus, macRunner, reduce, toolSummary, transcript } from "../public/app/state.js";
import { type AgentRow, agentLines, agentState, chatLabel, chatTarget, connectPlan, MAIN_CHAT, OpenGate, parseArgs, promptFor, resolveAgent } from "./chat.ts";
import { submissionOutcome } from "./outcome.ts";

const baseUrl = (process.env.PI_TERM_URL ?? "https://pi.soikat.dev").replace(/\/$/, "");
const stateDir = process.env.PI_TERM_HOME ?? join(homedir(), ".config/pi-term");

const tty = process.stdout.isTTY;
const style = (code: string) => (text: string) => (tty ? `\x1b[${code}m${text}\x1b[0m` : text);
const dim = style("2");
const bold = style("1");
const amber = style("33");
const red = style("31");

function authHeaders(): Record<string, string> {
	const { CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } = process.env;
	if (id && secret) return { "cf-access-client-id": id, "cf-access-client-secret": secret };
	try {
		// Written by scripts/setup-access.ts.
		const saved = JSON.parse(readFileSync(join(stateDir, "access-service-token.json"), "utf8"));
		if (saved.clientId && saved.clientSecret) return { "cf-access-client-id": saved.clientId, "cf-access-client-secret": saved.clientSecret };
	} catch {
		// No saved service token.
	}
	try {
		const token = execFileSync("cloudflared", ["access", "token", `-app=${baseUrl}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		if (token.startsWith("ey")) return { "cf-access-token": token };
	} catch {
		// No cloudflared session for this URL; fall back to the bearer token.
	}
	try {
		return { authorization: `Bearer ${readFileSync(join(stateDir, "token"), "utf8").trim()}` };
	} catch {
		return {};
	}
}

const headers = authHeaders();

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
	const response = await fetch(`${baseUrl}${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) }, redirect: "manual" });
	if (response.status === 401 || response.status === 403 || response.status === 302) {
		throw new Error(`not signed in to ${baseUrl}. Run: cloudflared access login ${baseUrl}`);
	}
	if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
	return (await response.json()) as T;
}

/* ---------- Printing ---------- */

type Item = { kind: string; id: string | number; text?: string; name?: string; args?: unknown; result?: string; isError?: boolean; reactions?: { emoji: string; user: boolean; agent: boolean }[] };

function printItem(item: Item): void {
	if (item.kind === "user") console.log(`\n${bold("you")}  ${item.text}`);
	else if (item.kind === "assistant") console.log(`\n${item.text}`);
	else if (item.kind === "thinking") console.log(dim(`\n(thinking) ${(item.text ?? "").slice(0, 200)}${(item.text ?? "").length > 200 ? "…" : ""}`));
	else if (item.kind === "tool") {
		console.log(`${dim("│")} ${amber(item.name ?? "tool")} ${toolSummary(item.name, item.args)}`);
		const result = (item.result ?? "").trimEnd();
		if (result) console.log(dim(result.split("\n").slice(-6).map((line) => `│   ${line}`).join("\n")));
		if (item.isError) console.log(red("│   (failed)"));
	} else if (item.kind === "divider") console.log(dim(`\n── ${item.text} ──`));
	else if (item.kind === "error") console.log(red(`\n${item.text}`));
	if (item.reactions?.length) console.log(dim(item.reactions.map((r) => `${r.emoji} ${[r.user && "you", r.agent && "agent"].filter(Boolean).join(", ")}`).join("  ")));
}

/**
 * Prints live activity append-only. It applies each event to the shared reducer and prints only what is new since the
 * last event (the unprinted tail of an answer, a tool's new output), so streamed deltas, whole messages committed at
 * once, and replaced tool output all print correctly. Nothing is redrawn; scrollback stays a faithful log.
 */
class LivePrinter {
	private midLine = false;
	/** Characters of the live answer already printed, per content block. */
	private printedText = new Map<number, number>();
	private printedOutput = new Map<string, number>();

	write(text: string): void {
		if (!text) return;
		process.stdout.write(text);
		this.midLine = !text.endsWith("\n");
	}

	line(text: string): void {
		if (this.midLine) process.stdout.write("\n");
		console.log(text);
		this.midLine = false;
	}

	private flushText(message: any): void {
		(message?.content ?? []).forEach((block: any, index: number) => {
			if (block?.type !== "text" || typeof block.text !== "string") return;
			const printed = this.printedText.get(index) ?? 0;
			if (printed === 0 && block.text) this.write(this.midLine ? "\n\n" : "\n");
			this.write(block.text.slice(printed));
			this.printedText.set(index, block.text.length);
		});
	}

	private flushOutput(callId: string, output: string): void {
		const printed = this.printedOutput.get(callId) ?? 0;
		const fresh = output.length >= printed ? output.slice(printed) : output; // replaced wholesale: print it again
		if (fresh) this.write(dim(fresh.replace(/^(?=.)/gm, "│   ")));
		this.printedOutput.set(callId, output.length);
	}

	/** Apply one event to `state` and print what it adds. Returns the new state. */
	event(state: any, event: any): any {
		const next = reduce(state, { type: "events", events: [event] });
		switch (event.type) {
			case "message_update":
				this.flushText(next.live);
				break;
			case "message_end": {
				const message = event.entry?.model?.[0];
				if (event.entry?.kind === "pi.assistant") {
					this.flushText(message);
					this.printedText.clear();
					if (message?.stopReason === "error" && message.errorMessage) this.line(red(message.errorMessage));
				}
				break;
			}
			case "tool_execution_start":
				this.line(`${dim("│")} ${amber(event.toolName)} ${toolSummary(event.toolName, event.args)}`);
				break;
			case "tool_execution_update": {
				const tool = next.tools.get(event.toolCallId);
				if (tool) this.flushOutput(event.toolCallId, tool.output);
				break;
			}
			case "tool_execution_end": {
				const result = event.entry?.model?.[0];
				if (!this.printedOutput.has(event.toolCallId) && result) {
					const text = (result.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
					this.flushOutput(event.toolCallId, text.split("\n").slice(-8).join("\n"));
				}
				if (this.midLine) this.write("\n");
				if (result?.isError) this.line(red("│   (failed)"));
				this.printedOutput.delete(event.toolCallId);
				break;
			}
			case "run_end":
				this.line("");
				break;
			case "auto_retry_start":
				this.line(dim(`(retrying: ${event.errorMessage})`));
				break;
			case "submission":
				if (event.record?.status === "unanswered") this.line(red(event.record.detail ?? `not answered (${event.record.reason})`));
				break;
		}
		return next;
	}
}

/* ---------- Connection ---------- */

type Session = { socket: WebSocket; state: any; ready: Promise<void> };

/**
 * Connect, with `query` choosing the chat to stream first (`?c=<id>`), and `first` sent as soon as the socket is open
 * (an `open` for a new chat). `ready` once the first snapshot is in, whichever chat's it is.
 */
function open(onMessage: (message: any, session: Session) => void, query = "", first?: Record<string, unknown>): Session {
	const socket = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/client${query}`, { headers } as never);
	const session: Session = { socket, state: emptyState(), ready: undefined as never };
	if (first !== undefined) socket.addEventListener("open", () => sendMessage(session, first));
	session.ready = new Promise((resolve, reject) => {
		socket.addEventListener("message", (event) => {
			const message = JSON.parse(String(event.data));
			// Event batches are applied by the handler, one event at a time, so it can print each one's effect.
			if (message.type !== "events") session.state = reduce(session.state, message);
			if (message.type === "snapshot") resolve();
			onMessage(message, session);
		});
		socket.addEventListener("error", () => reject(new Error(`could not connect to ${baseUrl} (signed in?)`)));
	});
	return session;
}

function sendMessage(session: Session, message: Record<string, unknown>): void {
	session.socket.send(JSON.stringify(message));
}

/* ---------- Chats ---------- */

type Target = "main" | { readonly new: "thread" | "temp" } | { readonly id: number };

async function listAgents(): Promise<AgentRow[]> {
	return (await api<{ agents: AgentRow[] }>("/agents")).agents;
}

/** The chat a `--chat` (or `/chat`) value names: an agent's name is looked up in GET /agents. */
async function targetFor(chat: string | undefined): Promise<{ target: Target; agent?: AgentRow }> {
	if (chat === undefined) return { target: "main" };
	const target = chatTarget(chat);
	if (typeof target === "object" && "name" in target) {
		const agent = resolveAgent(target.name, await listAgents());
		return { target: { id: agent.conversationId }, agent };
	}
	return { target };
}

/** The `open` message for a chat. */
function openMessage(target: Target, requestId: string): Record<string, unknown> {
	return { type: "open", conversation: target === "main" ? "main" : "new" in target ? { new: target.new } : target.id, requestId };
}

/** Connect to a chat, with the gate that says when the server streams it. */
function connect(target: Target, onMessage: (message: any, session: Session, gate: OpenGate) => void): Session {
	const requestId = crypto.randomUUID();
	const plan = connectPlan(target);
	const gate = new OpenGate(target === "main" ? { main: true } : "new" in target ? { new: target.new, requestId } : { id: target.id });
	return open((message, session) => onMessage(message, session, gate), plan.query, plan.open === undefined ? undefined : openMessage(target, requestId));
}

function pausedNote(agent: AgentRow | undefined): string | undefined {
	return agent?.status === "paused" ? `${agent.name} is ${agentState(agent)}; it still answers you here` : undefined;
}

/* ---------- Commands ---------- */

function statusLine(state: any): string {
	const mac = macRunner(state);
	const macText = mac?.online ? `Mac online (${mac.hostname})` : "Mac asleep";
	// Who answers now: the chosen model (on the Mac, for a relayed one), or a fallback while the Mac can't run it.
	const path = answerPath(state);
	const why = path.until ? `${path.why}; it answers ${path.until}` : path.why;
	const model = path.kind === "mac" ? `${path.label} via Mac` : path.kind === "fallback" ? `${path.label} → ${path.standIn ?? "fallback"} (${why})` : path.label;
	const chat = chatLabel(state);
	return `${chat === "Main" ? "" : `${chat} · `}${macText} · ${model}${state.busy ? " · working" : ""}`;
}

async function attach(chat?: string): Promise<void> {
	const printer = new LivePrinter();
	const start = await targetFor(chat);
	const note = pausedNote(start.agent);
	if (note) console.log(dim(note));
	/** The chat whose transcript was printed last: a snapshot of another is a switch, of the same one a resync. */
	let shown: number | undefined;
	let lastError: string | undefined;
	let focused!: () => void;
	/** Lines typed before the chat asked for is streaming wait for it, so they go there. */
	const settled = new Promise<void>((resolve) => (focused = resolve));
	const session = connect(start.target, (message, current, gate) => {
		const state = current.state;
		if (!gate.settled) {
			const step = gate.frame(message);
			if (step.step === "wait") {
				// On the way to the chat asked for, only errors print: frames before it (the main chat's snapshot and
				// events, before a new chat opens) are another chat's.
				if (message.type === "error") {
					lastError = message.message;
					printer.line(red(message.message));
				}
				return;
			}
			focused();
			// The chat asked for can't be shown: say why (unless the server just did), and go on in the one it shows.
			if (step.step === "fail" && message.type !== "error" && step.reason !== lastError) printer.line(red(step.reason));
		}
		if (message.type === "snapshot") {
			const id = message.conversationId ?? state.focusId;
			if (id !== shown) {
				const items: Item[] = transcript(state);
				const recent = items.slice(shown === undefined ? -40 : -20);
				if (shown !== undefined) printer.line(dim(`\n── ${chatLabel(state)} ──`));
				if (items.length > recent.length) printer.line(dim(`… ${items.length - recent.length} earlier items`));
				for (const item of recent) printItem(item);
				console.log(dim(`\n${statusLine(state)}`));
				shown = id;
			} else printer.line(dim(`(resynced) ${statusLine(state)}`));
		} else if (message.type === "events") {
			if (inFocus(state, message)) for (const event of message.events) current.state = printer.event(current.state, event);
		} else if (message.type === "runners") {
			printer.line(dim(statusLine(state)));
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
	let inputClosed = false;
	const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: promptFor({}) });
	const switchTo = (target: Target, agent?: AgentRow) => {
		const paused = pausedNote(agent);
		if (paused) printer.line(dim(paused));
		sendMessage(session, openMessage(target, crypto.randomUUID()));
	};
	// Handlers go on before the first snapshot, so input typed (or piped) while connecting is not lost. Lines are handled
	// one after another, so a message typed after `/agent Writer` goes to Writer even while its lookup is under way.
	let handling = Promise.resolve();
	rl.on("line", (line) => {
		handling = handling.then(() => handle(line));
	});
	const handle = async (line: string) => {
		const text = line.trim();
		await session.ready;
		await settled;
		if (!text) {
			if (!inputClosed) rl.prompt();
			return;
		}
		const [command, ...rest] = text.split(" ");
		const argument = rest.join(" ");
		if (command === "/quit" || command === "/exit") return rl.close();
		try {
			if (command === "/stop") sendMessage(session, { type: "abort" });
			else if (command === "/queue") sendMessage(session, { type: "submit", text: argument, requestId: crypto.randomUUID() });
			else if (command === "/model") {
				const [provider, ...id] = argument.split("/");
				sendMessage(session, { type: "configure", model: { provider, modelId: id.join("/") } });
			} else if (command === "/status") printer.line(statusLine(session.state));
			else if (command === "/agents") for (const row of agentLines(await listAgents(), session.state.focusId)) printer.line(row);
			else if (command === "/agent") {
				if (!argument.trim()) throw new Error("usage: /agent <name>");
				const agent = resolveAgent(argument, await listAgents());
				switchTo({ id: agent.conversationId }, agent);
			} else if (command === "/main") switchTo("main");
			else if (command === "/chats") {
				for (const row of session.state.summaries as { id: number; kind: string; title: string; busy?: boolean; agent?: AgentRow & { paused?: boolean } }[]) {
					const name = row.kind === "main" ? "Main" : row.agent ? `${row.agent.avatar ? `${row.agent.avatar} ` : ""}${row.agent.name}` : row.title || "(untitled)";
					const state = [row.kind, row.agent?.paused ? "paused" : undefined, row.busy ? "working" : undefined].filter(Boolean).join(", ");
					printer.line(`${row.id === session.state.focusId ? "*" : " "} ${String(row.id).padStart(4)}  ${name}  ${dim(state)}`);
				}
			} else if (command === "/chat") {
				if (!argument.trim()) throw new Error("usage: /chat <id|main|new|temp|agent name>");
				const { target, agent } = await targetFor(argument);
				switchTo(target, agent);
			} else sendMessage(session, { type: "submit", text, steer: session.state.busy, requestId: crypto.randomUUID() });
		} catch (error) {
			printer.line(red(error instanceof Error ? error.message : String(error)));
			if (!inputClosed) rl.prompt();
		}
	};
	rl.on("close", async () => {
		inputClosed = true;
		await session.ready.catch(() => {});
		// Lines piped in before the end of input are sent first.
		await handling;
		session.socket.close();
		process.exit(0);
	});
	await session.ready;
	await settled;
	if (!inputClosed) rl.prompt();
	session.socket.addEventListener("close", () => {
		printer.line(red("disconnected"));
		process.exit(1);
	});
}

async function sendOnce(text: string, chat?: string): Promise<void> {
	const printer = new LivePrinter();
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
	const session = connect(start.target, (message, current, gate) => {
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
			console.log(`${runner.runnerId}  ${runner.hostname}  heartbeat ${runner.lastHeartbeat ?? "none yet"}  relays ${runner.models?.length ?? 0} models${signIns}`);
		}
		if (runners.length === 0) console.log("no runners connected");
		return;
	}
	if (command === "runner-token") {
		const runnerId = args[0] ?? "mac";
		const { token } = await api<{ token: string }>("/runner-tokens", { method: "POST", body: JSON.stringify({ runnerId }) });
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const path = join(stateDir, "runner-token");
		writeFileSync(path, `${token}\n`, { mode: 0o600 });
		chmodSync(path, 0o600);
		console.log(`minted a credential for runner "${runnerId}" and saved it to ${path}`);
		console.log("restart the runner to use it: launchctl kickstart -k gui/$(id -u)/com.pi-term.runner");
		return;
	}
	if (command === "revoke-runner") {
		if (!args[0]) throw new Error("usage: pt revoke-runner <id>");
		console.log(JSON.stringify(await api(`/runner-tokens?runner=${encodeURIComponent(args[0])}`, { method: "DELETE" })));
		return;
	}
	throw new Error(`unknown command "${command}" (attach, send, status, runner-token, revoke-runner)`);
}

main().catch((error) => {
	console.error(red(error instanceof Error ? error.message : String(error)));
	process.exit(1);
});
