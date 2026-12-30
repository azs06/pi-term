/**
 * `pt machines` and the attached `/machine` (docs/multi-device.md, PR4): the user's machines as GET /runners lists them,
 * a chat's machine (GET /conversations/<id>/machine), and the words for a move or a new primary. Kept apart from client.ts,
 * which signs in and connects as soon as it loads, so tests can import it.
 */

/** A machine as GET /runners lists it (src/agent-do.ts, `runnerStatuses` and its hello). */
export type MachineRow = {
	readonly runnerId: string;
	readonly hostname?: string;
	readonly name?: string;
	readonly online?: boolean;
	readonly primary?: boolean;
	readonly state?: "online" | "asleep" | "never";
	readonly os?: string;
	readonly lastSeenAt?: number;
	readonly restricted?: boolean;
	readonly version?: string;
	readonly newVersion?: string;
	readonly needsUpdate?: true;
};

/** Where a chat runs, as the server says it (src/clients.ts ChatMachine); only what `pt` reads. */
export type ChatMachineView = { readonly machine: string; readonly home: string; readonly work: string; readonly why: string; readonly handoff?: true; readonly locked?: string; readonly place?: "cloud"; readonly own?: string };

/** The server's answer to a move (src/agent-do.ts moveChat). */
export type MoveAnswer = { readonly moved?: string; readonly ask?: { readonly what: string; readonly detail: string }; readonly handoff?: true; readonly error?: string };

/** `pt machines [list] | primary <machine> | move <machine> [--yes]`. */
export type MachinesCommand = { readonly kind: "list" } | { readonly kind: "primary"; readonly machine: string } | { readonly kind: "move"; readonly machine: string; readonly yes: boolean };

export const MACHINES_USAGE = "usage: pt [--chat <chat>] machines [primary <runner> | move <runner> [--yes]]";

export function parseMachines(args: readonly string[]): MachinesCommand {
	const yes = args.includes("--yes") || args.includes("-y");
	const words = args.filter((arg) => arg !== "--yes" && arg !== "-y");
	const [verb, ...rest] = words;
	if (verb === undefined || verb === "list") {
		if (rest.length > 0 || yes) throw new Error(MACHINES_USAGE);
		return { kind: "list" };
	}
	const machine = rest.join(" ").trim();
	if ((verb !== "primary" && verb !== "move") || machine === "") throw new Error(MACHINES_USAGE);
	if (verb === "primary") {
		if (yes) throw new Error(MACHINES_USAGE);
		return { kind: "primary", machine };
	}
	return { kind: "move", machine, yes };
}

/** A machine's name as the app gives it: "Sandbox" for the cloud machine, the name the user gave it, "Mac", its hostname, its id. */
export function machineName(row: MachineRow): string {
	if (row.runnerId === "cloud") return "Sandbox";
	if (row.name) return row.name;
	if (row.runnerId === "mac") return "Mac";
	return row.hostname || row.runnerId;
}

function ago(at: number, now: number): string {
	const minutes = Math.max(0, Math.round((now - at) / 60_000));
	if (minutes < 1) return "just now";
	return minutes < 60 ? `${minutes}m ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
}

const PLATFORMS: Record<string, string> = { darwin: "macOS", linux: "Linux", wsl: "Windows (WSL)" };

export function machineLines(rows: readonly MachineRow[], chat?: ChatMachineView, now = Date.now()): string[] {
	if (rows.length === 0) return ["no runners paired (pt runner-token <id> pairs one)"];
	return rows.map((row) => {
		const id = row.runnerId === machineName(row) ? "" : ` (${row.runnerId})`;
		const state = row.online ? "online" : row.needsUpdate ? "needs update" : row.runnerId === "cloud" ? "stopped" : row.state === "never" ? "never connected" : "asleep";
		const marks = [row.primary ? "default" : "", row.restricted ? "restricted" : "", row.os ? (PLATFORMS[row.os] ?? row.os) : "", row.version ? `${row.version}${row.newVersion ? ` (${row.newVersion} available: pt update)` : ""}` : "", !row.online && !row.needsUpdate && row.lastSeenAt !== undefined && row.state !== "never" ? `last seen ${ago(row.lastSeenAt, now)}` : ""].filter(Boolean);
		// An agent without files and shell (locked "tools") has no machine of its own to mark.
		const here = chat?.work === row.runnerId && chat.locked !== "tools" ? "*" : " ";
		return `${here} ${machineName(row)}${id}  ${state}${marks.length > 0 ? `  ${marks.join(", ")}` : ""}`;
	});
}

/**
 * The chat's machine in a line: where its tools run, and, when that isn't its own, why: an open project, or its own
 * asleep (a fallback approved stays after that one wakes: then it is "instead of" it), as the app's chip says.
 */
export function chatMachineLine(rows: readonly MachineRow[], chat: ChatMachineView): string {
	if (chat.locked === "tools") return "this agent has no files and shell tools, so it isn't moved";
	const named = (id: string) => placeNamed(id, false)?.name ?? machineName(rows.find((row) => row.runnerId === id) ?? { runnerId: id });
	const old = rows.some((row) => row.runnerId === chat.home && row.needsUpdate);
	const awake = rows.some((row) => row.runnerId === chat.home && row.online);
	const standIn =
		chat.why === "project"
			? " (a project is open)"
			: chat.why === "unfit"
				? chat.machine !== chat.home
					? ` (${named(chat.home)} has no checkout folder)`
					: " (no checkout folder)"
				: chat.machine !== chat.home && (chat.why === "asleep" || chat.why === "fallback")
					? chat.why === "fallback" && awake
						? ` (instead of ${named(chat.home)})`
						: ` (${named(chat.home)} ${old ? "needs an update" : "is asleep"})`
					: "";
	return `this chat's tools run ${chat.machine === "cloud" || chat.machine === "cloud.workspace" ? "in" : "on"} ${named(chat.machine)}${standIn}`;
}

/**
 * Which status lines an attached `pt` prints as frames come: a chat's first line waits for its `machine` frame while
 * several machines are paired (the line names the chat's machine, and its relay is the server's), and a `machine`
 * frame that changes the line prints it again (one after `runners` says where the chat now runs).
 */
export class StatusLines {
	private last: string | undefined;
	private owed = false;

	/** A new chat is shown: its line, now, or undefined while it waits for the chat's machine (`ready`: it is here). */
	shown(line: string, ready: boolean): string | undefined {
		this.owed = !ready;
		if (!ready) return undefined;
		this.last = line;
		return line;
	}

	/** Any line printed as it was before (a resync's, the machines'): kept as the one shown last. */
	printed(line: string): string {
		this.owed = false;
		this.last = line;
		return line;
	}

	/** The machine frame never came (a server too old to send it): the line owed, if it still is. */
	late(line: string): string | undefined {
		return this.owed ? this.printed(line) : undefined;
	}

	/**
	 * The chat's `machine` frame came: the line, when owed or changed by it. Not for " · working" alone: a run's frames
	 * come while it works, and a one-Mac user's line would print again mid-answer with nothing about a machine changed.
	 */
	machine(line: string): string | undefined {
		if (!this.owed && this.last !== undefined && steady(line) === steady(this.last)) return undefined;
		return this.printed(line);
	}
}

const steady = (line: string) => line.replace(/ · working$/, "");

/**
 * The machine a word names, as the server's use_machine reads it: "primary", "cloud", or a machine by id, name or
 * hostname (any case); "sandbox", as the list names it, unless a runner has that name. Undefined for none.
 */
export function findMachine(rows: readonly MachineRow[], asked: string): MachineRow | undefined {
	const wanted = asked.trim().toLowerCase();
	if (wanted === "primary") return rows.find((row) => row.primary);
	return rows.find((row) => row.runnerId === wanted) ?? rows.find((row) => row.name?.toLowerCase() === wanted) ?? rows.find((row) => row.hostname?.toLowerCase() === wanted) ?? (wanted === "sandbox" ? rows.find((row) => row.runnerId === "cloud") : undefined);
}

/** The words that name no paired machine: "auto" (the agent's own place; `own`: the machine it is set to, by name), "cloud", and the cloud workspace by its id. */
export function placeNamed(asked: string, inCloud: boolean, own?: string): { runnerId: string; name: string } | undefined {
	const wanted = asked.trim().toLowerCase();
	if (wanted === "cloud") return { runnerId: "cloud", name: "the sandbox" };
	if (wanted === "cloud.workspace") return { runnerId: wanted, name: "the cloud" };
	// Named outright, so a question answered later moves the chat there or nowhere, whatever its agent is set to by then.
	if (wanted === "auto" && inCloud) return placeNamed("cloud.workspace", inCloud);
	return wanted === "auto" ? { runnerId: wanted, name: own ?? "the default runner" } : undefined;
}

export function moveText(answer: MoveAnswer, asked: string, again: string): string {
	if (answer.ask) return `${answer.ask.what}\n${answer.ask.detail}\nTo move it, run again with --yes: ${again}`;
	if (answer.handoff) return `asked the agent to move this chat to ${asked}: its work in the sandbox is copied first, once you approve its card in the app`;
	return `moved: this chat uses ${asked} from its next run`;
}
