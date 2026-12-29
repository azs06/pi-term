/**
 * What a running runner says of itself, and does for `pt update`, on its socket, which is also its lock (runner/main.ts).
 *
 * Whoever connects is told its status and disconnected: so `pt runtime` (cli/runtime.ts) knows that a runner is up,
 * which, and whether PiTerm hears it, whatever launchd or systemd say. On macOS that may be one of the agent's commands
 * too: Seatbelt's rules here are for files. So the two requests, `drain` and `stop`, need the secret the runner makes at
 * each start and keeps in its state folder, which no command can read.
 *
 * A request is one line, `<secret> drain` or `<secret> stop`. A drain is held by its connection: the runner says what
 * still runs, a JSON list a line, until the list is empty; it takes work again once the connection closes, so also when
 * the pt that asked is killed.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import type { ClaudeCodeState, SignInReports } from "../src/runner/protocol.ts";

export const RUNNER_SOCK = "runner.sock";
export const RUNNER_SECRET = "runner-secret";
export const newSecret = () => randomBytes(32).toString("hex");

export type RunnerStatus = {
	readonly pid: number;
	readonly version: string;
	/** The folder its code is in: a release's, or a checkout. */
	readonly root: string;
	readonly runnerId: string;
	readonly url: string;
	readonly connected: boolean;
	/** Why it isn't connected, as its log has it. */
	readonly trouble?: string;
	/** The sign-ins it relays models with, and Claude Code's, as it last checked them for PiTerm (`pt doctor`). */
	readonly signIns?: SignInReports;
	readonly claudeCode?: ClaudeCodeState;
};

/** What the runner does for who has its secret. */
export type Control = {
	readonly secret: string;
	/** Takes no new work until the function this returns is called. */
	readonly drain: () => () => void;
	/** What still runs. */
	readonly busy: () => readonly string[];
	readonly stop: () => void;
};

/** How long a peer has to ask for something. A pt from before there were requests waits this long for its answer. */
const REQUEST_MS = 200;
/** A drain ends after this long also when its connection doesn't close: the pt that asked may be stopped (Ctrl-Z). */
const DRAIN_MS = 5 * 60_000;

/**
 * Serves one connection, of a server with `allowHalfOpen`. One without the secret is told the status and cut off within
 * a second, whatever it does: a command could else hold every descriptor.
 */
export function answerPeer(peer: Socket, status: () => RunnerStatus, control: Control, drainMs = DRAIN_MS): void {
	// One that only looked whether anything answers is gone before it is told.
	peer.on("error", () => {});
	const limit = setTimeout(() => peer.destroy(), 1_000);
	peer.once("close", () => {
		clearTimeout(limit);
		clearTimeout(quiet);
	});
	let text = "";
	let asked = false;
	const settle = () => {
		asked = true;
		clearTimeout(quiet);
		peer.off("data", read).off("end", tell).resume();
	};
	const tell = () => {
		if (asked) return;
		settle();
		if (!peer.destroyed) peer.end(JSON.stringify(status()), () => peer.destroy());
	};
	const read = (chunk: Buffer) => {
		text += chunk.toString("latin1");
		if (text.length > 200) return tell();
		const [, given, request] = /^(\w+) (drain|stop)\n/.exec(text) ?? [];
		if (given === undefined) return text.includes("\n") ? tell() : undefined;
		if (given.length !== control.secret.length || !timingSafeEqual(Buffer.from(given), Buffer.from(control.secret))) return tell();
		settle();
		clearTimeout(limit);
		if (request === "stop") peer.end("[]\n", () => control.stop());
		else holdDrain(peer, control, drainMs);
	};
	// After a pause of the event loop its timers come first: what arrived meanwhile is read before this gives up on it.
	const quiet = setTimeout(() => setImmediate(tell), REQUEST_MS);
	peer.on("data", read).once("end", tell);
}

function holdDrain(peer: Socket, control: Control, drainMs: number): void {
	const resume = control.drain();
	let told: string | undefined;
	const tell = () => {
		const busy = JSON.stringify(control.busy());
		if (busy !== told) peer.write(`${busy}\n`);
		told = busy;
	};
	const timers = [setInterval(tell, 200), setTimeout(() => peer.destroy(), drainMs)] as const;
	peer.once("end", () => peer.destroy());
	peer.once("close", () => {
		clearInterval(timers[0]);
		clearTimeout(timers[1]);
		resume();
	});
	tell();
}

/** "silent": a runner from before it said anything. "busy": one that has the socket and doesn't answer, as while it tries its sandbox at the start. */
export type Answer = RunnerStatus | "silent" | "busy";

/** What the runner whose state is in `stateDir` answers; undefined when none is up. `reachMs`: as `reach` has it. */
export async function askRunner(stateDir: string, reachMs = 0): Promise<Answer | undefined> {
	const socket = await reach(stateDir, reachMs);
	if (typeof socket !== "object") return undefined;
	return new Promise((resolve) => {
		let late = false;
		let text = "";
		socket.setTimeout(2_000, () => {
			late = true;
			socket.destroy();
		});
		socket.on("data", (chunk) => (text += chunk));
		// "close" follows.
		socket.on("error", () => {});
		socket.once("close", () => {
			try {
				resolve(JSON.parse(text) as RunnerStatus);
			} catch {
				resolve(late ? "busy" : "silent");
			}
		});
		// Nothing is asked for, so the answer comes at once.
		socket.end();
	});
}

/**
 * A connection to the runner. "none": there is no socket. "refused": nothing took it, in `forMs`; so it is when a runner
 * that is gone left its socket, but on macOS also while a command connects faster than the runner accepts.
 */
async function reach(stateDir: string, forMs: number): Promise<Socket | "none" | "refused"> {
	for (const until = Date.now() + forMs; ; ) {
		const socket = connect(join(stateDir, RUNNER_SOCK));
		const code = await new Promise<string | undefined>((resolve) => {
			socket.once("connect", () => resolve(undefined));
			socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "?"));
		});
		if (code === undefined) return socket;
		if (code === "ENOENT") return "none";
		if (Date.now() >= until) return "refused";
		await new Promise((done) => setTimeout(done, 20));
	}
}

function secretOf(stateDir: string): string | undefined {
	try {
		return readFileSync(join(stateDir, RUNNER_SECRET), "utf8").trim();
	} catch {
		return undefined;
	}
}

export type Drain = {
	/** What still runs, as last told. */
	readonly busy: () => readonly string[];
	/** Whether the runner takes no new work: false once it, or the connection, is gone. */
	readonly held: () => boolean;
	/** Lets the runner take work again. */
	readonly end: () => void;
};

/** How long pt tries to get through to a runner that may be up. */
export const REACH_MS = 3_000;

/**
 * Has the runner take no new work. Undefined: there is none, or it is from before there were requests. "refused": it may
 * be there, but doesn't answer.
 */
export async function drainRunner(stateDir: string, reachMs = REACH_MS): Promise<Drain | "refused" | undefined> {
	for (let tries = 0; tries < 3; tries++) {
		// Read each time: one that is just starting makes its own.
		if (tries > 0) await new Promise((done) => setTimeout(done, 100));
		const secret = secretOf(stateDir);
		if (secret === undefined) return undefined;
		const socket = await reach(stateDir, reachMs);
		if (typeof socket !== "object") return socket === "none" ? undefined : socket;
		const drain = await new Promise<Drain | "refused" | undefined>((resolve) => {
			let text = "";
			let busy: readonly string[] | undefined;
			let held = true;
			const late = setTimeout(() => {
				resolve("refused");
				socket.destroy();
			}, 5_000);
			socket.on("data", (chunk) => {
				const lines = (text += chunk).split("\n");
				text = lines.pop()!;
				try {
					for (const line of lines) busy = JSON.parse(line) as readonly string[];
				} catch {
					socket.destroy();
				}
				if (busy === undefined) return;
				clearTimeout(late);
				resolve({ busy: () => busy!, held: () => held, end: () => socket.destroy() });
			});
			socket.on("error", () => {});
			socket.once("close", () => {
				clearTimeout(late);
				held = false;
				resolve(undefined);
			});
			socket.write(`${secret} drain\n`);
		});
		if (drain !== undefined) return drain;
	}
	return undefined;
}

/** Asks the runner to stop, as one that no service runs is. False: it can't be asked. */
export async function stopRunner(stateDir: string): Promise<boolean> {
	const secret = secretOf(stateDir);
	const socket = secret === undefined ? undefined : await reach(stateDir, REACH_MS);
	if (typeof socket !== "object") return false;
	return new Promise((resolve) => {
		let text = "";
		socket.setTimeout(5_000, () => socket.destroy());
		socket.on("data", (chunk) => (text += chunk));
		socket.on("error", () => {});
		socket.once("close", () => resolve(text === "[]\n"));
		socket.write(`${secret} stop\n`);
	});
}
