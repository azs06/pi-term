#!/usr/bin/env node
/**
 * pt: talk to your pi-term agent from a terminal.
 *
 *   pt                     attach: print the conversation, stream new activity, type to send
 *   pt send <message>      send one message, stream the run, exit when it finishes
 *   pt status              paired runners and the current model
 *   pt runner-token <id>   mint a runner credential (saved to ~/.config/pi-term/runner-token for this Mac);
 *                          --replace to re-pair a machine that is connected, --restricted for tools only
 *   pt revoke-runner <id>  revoke a runner credential and disconnect it
 *
 * While attached: a plain line sends (or steers, while the agent is working); /queue <text> sends after the current
 * task; /stop aborts; /model <provider/id> switches model; /quit exits.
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
import { answerPath, emptyState, macRunner, reduce, toolSummary, transcript } from "../public/app/state.js";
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

function open(onMessage: (message: any, session: Session) => void): Session {
	const socket = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/client`, { headers } as never);
	const session: Session = { socket, state: emptyState(), ready: undefined as never };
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

/* ---------- Commands ---------- */

function statusLine(state: any): string {
	const mac = macRunner(state);
	const macText = mac?.online ? `Mac online (${mac.hostname})` : "Mac asleep";
	// Who answers now: the chosen model (on the Mac, for a relayed one), or a fallback while the Mac can't run it.
	const path = answerPath(state);
	const model = path.kind === "mac" ? `${path.label} via Mac` : path.kind === "fallback" ? `${path.label} → ${path.standIn ?? "fallback"} (${path.why})` : path.label;
	return `${macText} · ${model}${state.busy ? " · working" : ""}`;
}

async function attach(): Promise<void> {
	const printer = new LivePrinter();
	let attached = false;
	const session = open((message, current) => {
		const state = current.state;
		if (message.type === "snapshot") {
			const items: Item[] = transcript(state);
			const recent = items.slice(-40);
			if (!attached) {
				if (items.length > recent.length) console.log(dim(`… ${items.length - recent.length} earlier items`));
				for (const item of recent) printItem(item);
				console.log(dim(`\n${statusLine(state)}`));
				attached = true;
			} else printer.line(dim(`(resynced) ${statusLine(state)}`));
		} else if (message.type === "events") {
			for (const event of message.events) current.state = printer.event(current.state, event);
		} else if (message.type === "runners") {
			printer.line(dim(statusLine(state)));
		} else if (message.type === "error") {
			printer.line(red(message.message));
		} else if (message.type === "notice") {
			printer.line(amber(message.message));
		}
		if (!inputClosed) rl.prompt(true);
	});
	let inputClosed = false;
	const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "› " });
	// Handlers go on before the first snapshot, so input typed (or piped) while connecting is not lost.
	rl.on("line", async (line) => {
		const text = line.trim();
		await session.ready;
		if (!text) return inputClosed || rl.prompt();
		const [command, ...rest] = text.split(" ");
		const argument = rest.join(" ");
		if (command === "/quit" || command === "/exit") return rl.close();
		if (command === "/stop") sendMessage(session, { type: "abort" });
		else if (command === "/queue") sendMessage(session, { type: "submit", text: argument, requestId: crypto.randomUUID() });
		else if (command === "/model") {
			const [provider, ...id] = argument.split("/");
			sendMessage(session, { type: "configure", model: { provider, modelId: id.join("/") } });
		} else if (command === "/status") printer.line(statusLine(session.state));
		else sendMessage(session, { type: "submit", text, steer: session.state.busy, requestId: crypto.randomUUID() });
	});
	rl.on("close", async () => {
		inputClosed = true;
		await session.ready.catch(() => {});
		session.socket.close();
		process.exit(0);
	});
	await session.ready;
	rl.prompt();
	session.socket.addEventListener("close", () => {
		printer.line(red("disconnected"));
		process.exit(1);
	});
}

async function sendOnce(text: string): Promise<void> {
	const printer = new LivePrinter();
	const requestId = crypto.randomUUID();
	// Other clients' runs stream on the same socket; only our submission's final status ends this command. The ack can
	// arrive after that status, so outcomes are remembered by submission until the ack names ours.
	let submissionId: number | undefined;
	const outcomes = new Map<number, number>();
	const settle = (id: number, code: number) => {
		if (id === submissionId) process.exit(code);
		if (submissionId === undefined && !outcomes.has(id)) outcomes.set(id, code);
	};
	const session = open((message, current) => {
		if (message.type === "ack" && message.requestId === requestId) {
			submissionId = message.submissionId;
			const code = outcomes.get(message.submissionId);
			if (code !== undefined) process.exit(code);
		}
		if (message.type === "error" && message.requestId === requestId) {
			console.error(red(message.message));
			process.exit(1);
		}
		if (message.type !== "events") return;
		for (const event of message.events) {
			current.state = printer.event(current.state, event);
			const outcome = submissionOutcome(event);
			if (outcome !== undefined) settle(outcome.id, outcome.code);
		}
	});
	await session.ready;
	sendMessage(session, { type: "submit", text, requestId });
}

async function main(): Promise<void> {
	const [command = "attach", ...args] = process.argv.slice(2);
	if (command === "attach") return attach();
	if (command === "send") {
		if (args.length === 0) throw new Error("usage: pt send <message>");
		return sendOnce(args.join(" "));
	}
	if (command === "status") {
		const runners = await api<any[]>("/runners");
		for (const runner of runners) {
			// A server that lists paired machines also names them and says which is primary; an older one lists only connected ones.
			const name = runner.name && runner.name !== runner.runnerId ? ` (${runner.name})` : "";
			const state = runner.state ? `  ${runner.state}${runner.primary ? ", primary" : ""}${runner.restricted ? ", restricted" : ""}` : "";
			const host = runner.hostname ? `  ${runner.hostname}` : "";
			console.log(`${runner.runnerId}${name}${state}${host}  heartbeat ${runner.lastHeartbeat ?? "none yet"}  relays ${runner.models?.length ?? 0} models`);
		}
		if (runners.length === 0) console.log("no runners connected");
		return;
	}
	if (command === "runner-token") {
		const flags = new Set(args.filter((arg) => arg.startsWith("--")));
		const unknown = [...flags].filter((flag) => flag !== "--replace" && flag !== "--restricted");
		if (unknown.length > 0) throw new Error(`unknown option ${unknown.join(", ")} (usage: pt runner-token <id> [--replace] [--restricted])`);
		const runnerId = args.find((arg) => !arg.startsWith("--")) ?? "mac";
		// The cloud machine's credential is minted by the agent each time it starts; a minted one would impersonate it.
		if (runnerId === "cloud") throw new Error(`"cloud" is the cloud machine's own id; pick another name for this machine`);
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
		console.log(`minted a ${restricted ? "restricted " : ""}credential for runner "${runnerId}" and saved it to ${path}`);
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
