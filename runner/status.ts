/**
 * What a running runner says of itself. Whoever connects to its socket, which is also its lock (runner/main.ts), is told
 * at once and disconnected: so `pt runtime` (cli/runtime.ts) knows that a runner is up, which, and whether PiTerm hears
 * it, whatever launchd or systemd say. It takes no requests and holds no secret.
 */
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import type { ClaudeCodeState, SignInReports } from "../src/runner/protocol.ts";

export const RUNNER_SOCK = "runner.sock";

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

/** Tells `peer`, and hangs up whether or not it does: on macOS a command may connect too, and could hold every descriptor. */
export function tellStatus(peer: Socket, status: RunnerStatus): void {
	// One that only looked whether anything answers is gone before it is told.
	peer.on("error", () => {});
	peer.setTimeout(1_000, () => peer.destroy());
	peer.end(JSON.stringify(status), () => peer.destroy());
}

/** "silent": a runner from before it said anything. "busy": one that has the socket and doesn't answer, as while it tries its sandbox at the start. */
export type Answer = RunnerStatus | "silent" | "busy";

/** What the runner whose state is in `stateDir` answers; undefined when none is up. */
export function askRunner(stateDir: string): Promise<Answer | undefined> {
	return new Promise((resolve) => {
		const socket = connect(join(stateDir, RUNNER_SOCK));
		let up = false;
		let late = false;
		let text = "";
		socket.setTimeout(2_000, () => {
			late = true;
			socket.destroy();
		});
		socket.once("connect", () => (up = true));
		socket.on("data", (chunk) => (text += chunk));
		// "close" follows.
		socket.on("error", () => {});
		socket.once("close", () => {
			if (!up) return resolve(undefined);
			try {
				resolve(JSON.parse(text) as RunnerStatus);
			} catch {
				resolve(late ? "busy" : "silent");
			}
		});
	});
}
