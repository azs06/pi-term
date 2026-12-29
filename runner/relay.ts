import { lstatSync } from "node:fs";
import type { RelayFrame } from "../src/runner/protocol.ts";
import type { RelayStatus } from "./server.ts";

/** Checked at least this often even when pi's auth file is unchanged: a login can stop refreshing on its own. */
export const RELAY_RECHECK_MS = 5 * 60_000;
/** After a check that couldn't tell (a timeout, the network), tried again this soon, doubling up to RELAY_RECHECK_MS. */
export const RELAY_RETRY_MS = 30_000;

/**
 * Keeps the relayed models, their providers' sign-ins and accounts, and Claude Code's state current. Checked for each
 * connection's hello, again when pi's auth file changes (signing in with `pi` brings the models back without a
 * restart) and every RELAY_RECHECK_MS (which is also how a `claude /login` reaches the Worker), and sent as a `relay` frame when the result differs from what the connection was last told. The file is polled by
 * its stamp, as InstructionsWatch polls USER.md. The check's log lines are kept to checks whose result changed, so a
 * login that stays broken says so once, not every five minutes. A provider whose check failed for a passing reason
 * (RelayStatus `unsure`) keeps the sign-in and models last known for it (`unknown`, for the server to resolve, if
 * none is known yet), and is checked again sooner, backing off.
 */
export class RelayWatch {
	private latest: RelayStatus = { models: [], signIns: {} };
	private paused = false;
	private readonly authPath: string;
	private readonly run: (log: (message: string) => void) => Promise<RelayStatus>;
	private readonly log: (message: string) => void;
	private readonly now: () => number;
	private stamp: string | undefined;
	/** When the next check is due though the file is unchanged, and the wait after the next unsure one. */
	private dueAt = Number.NEGATIVE_INFINITY;
	private retryMs = RELAY_RETRY_MS;
	/** The last result checked, and the last this connection was told (undefined: not connected, or no hello yet). */
	private checked: string | undefined;
	private sent: string | undefined;
	private running: Promise<RelayStatus> | undefined;

	constructor(
		authPath: string,
		run: (log: (message: string) => void) => Promise<RelayStatus>,
		log: (message: string) => void = () => {},
		now: () => number = Date.now,
	) {
		this.authPath = authPath;
		this.run = run;
		this.log = log;
		this.now = now;
	}

	/** The latest result, for a hello sent again (an access change). */
	get current(): RelayStatus {
		return this.paused ? { ...this.latest, models: [] } : this.latest;
	}

	/**
	 * While the runner is about to be restarted it offers no models. So the Worker holds what would wait for this machine
	 * (an agent's scheduled run), as while it is offline, where a refused request would end that run.
	 */
	pause(on: boolean, send: (frame: RelayFrame) => void): void {
		this.paused = on;
		this.tell(send);
	}

	private tell(send: (frame: RelayFrame) => void): void {
		const next = key(this.current);
		if (this.sent === undefined || next === this.sent) return;
		this.sent = next;
		send(relayFrame(this.current));
	}

	/** Check now; a check already under way is shared. */
	refresh(): Promise<RelayStatus> {
		this.running ??= this.check().finally(() => (this.running = undefined));
		return this.running;
	}

	/** Whether a check runs: it may be renewing a login, which a restart halfway could lose. */
	get busy(): boolean {
		return this.running !== undefined;
	}

	/** A hello carried `status`: later checks are measured against it. */
	helloSent(status: RelayStatus): void {
		this.sent = key(status);
	}

	/** The connection is gone: the next one's hello says it all. */
	disconnected(): void {
		this.sent = undefined;
	}

	/** Check again if pi's auth file changed or the timer is due, and send the result if it changed. */
	async poll(send: (frame: RelayFrame) => void): Promise<void> {
		if (this.running !== undefined) return;
		if (authStamp(this.authPath) === this.stamp && this.now() < this.dueAt) return;
		await this.refresh();
		this.tell(send);
	}

	private async check(): Promise<RelayStatus> {
		// Stamped before the check: a write while it runs (pi refreshing a token) is looked at next time.
		this.stamp = authStamp(this.authPath);
		const startedAt = this.now();
		const lines: string[] = [];
		const result = await this.run((message) => lines.push(message));
		const unsure = Object.keys(result.unsure ?? {});
		if (unsure.length > 0) {
			this.dueAt = startedAt + this.retryMs;
			this.retryMs = Math.min(this.retryMs * 2, RELAY_RECHECK_MS);
		} else {
			this.dueAt = startedAt + RELAY_RECHECK_MS;
			this.retryMs = RELAY_RETRY_MS;
		}
		const status = keepUnsure(this.latest, result);
		// Logged when the outcome changed, a passing failure counting as one: so it is said once, and so is its end.
		const next = `${key(status)}${JSON.stringify(unsure.sort())}`;
		if (next !== this.checked) for (const line of lines) this.log(line);
		this.checked = next;
		this.latest = status;
		return status;
	}
}

/**
 * `result`, with each provider it is unsure of as `last` had it: its sign-in and its models. With none known since the
 * runner started (its first check can't tell), the sign-in is `unknown` and there are no models: the server then keeps
 * what it stored for the provider, so a restart can't erase a failing login (or hide a working one) without a check.
 */
function keepUnsure(last: RelayStatus, result: RelayStatus): RelayStatus {
	const unsure = Object.keys(result.unsure ?? {});
	// Claude Code's check that couldn't tell keeps what the last one said.
	const claudeCode = result.claudeCode ?? last.claudeCode;
	const rest = { ...(claudeCode !== undefined && { claudeCode }) };
	if (unsure.length === 0) return { models: result.models, signIns: result.signIns, ...(result.accounts !== undefined && { accounts: result.accounts }), ...rest };
	const signIns = { ...result.signIns };
	const accounts: Record<string, string> = { ...result.accounts };
	for (const provider of unsure) {
		signIns[provider] = last.signIns[provider] ?? { state: "unknown" };
		const account = last.accounts?.[provider];
		if (account !== undefined) accounts[provider] = account;
	}
	const kept = last.models.filter((model) => unsure.some((provider) => model.startsWith(`${provider}/`)));
	return { models: [...result.models, ...kept], signIns, ...((result.accounts !== undefined || Object.keys(accounts).length > 0) && { accounts }), ...rest };
}

/** The frame that tells the Worker a new result: the hello's relay fields, under their hello names. */
export function relayFrame(status: RelayStatus): RelayFrame {
	return {
		type: "relay",
		models: status.models,
		signIns: status.signIns,
		...(status.accounts !== undefined && { relayAccounts: status.accounts }),
		...(status.claudeCode !== undefined && { claudeCode: status.claudeCode }),
	};
}

function key(status: RelayStatus): string {
	const sorted = <T>(record: Readonly<Record<string, T>> | undefined) => Object.keys(record ?? {}).sort().map((provider) => [provider, record?.[provider]]);
	return JSON.stringify([status.models, sorted(status.signIns), sorted(status.accounts), status.claudeCode ?? null]);
}

/** The auth file's identity and last write: a change means a login, a logout, or a refresh. */
function authStamp(path: string): string {
	try {
		const stat = lstatSync(path);
		return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
	} catch {
		return "missing";
	}
}
