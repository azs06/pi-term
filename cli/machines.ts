/**
 * `pt machines` and the attached `/machine` (docs/multi-device.md, PR4): the user's machines as GET /runners lists them,
 * a chat's machine (GET /conversations/<id>/machine), and the words for a move or a new primary. Kept apart from pt.ts,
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
};

/** Where a chat runs, as the server says it (src/clients.ts ChatMachine); only what `pt` reads. */
export type ChatMachineView = { readonly machine: string; readonly home: string; readonly work: string; readonly why: string; readonly handoff?: true; readonly locked?: string };

/** The server's answer to a move (src/agent-do.ts moveChat). */
export type MoveAnswer = { readonly moved?: string; readonly ask?: { readonly what: string; readonly detail: string }; readonly handoff?: true; readonly error?: string };

/** `pt machines [list] | primary <machine> | move <machine> [--yes]`. */
export type MachinesCommand = { readonly kind: "list" } | { readonly kind: "primary"; readonly machine: string } | { readonly kind: "move"; readonly machine: string; readonly yes: boolean };

export const MACHINES_USAGE = "usage: pt [--chat <chat>] machines [primary <machine> | move <machine> [--yes]]";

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

/** A machine's name as the app's Machines list gives it: the name the user gave it, "Mac", "Cloud", its hostname, its id. */
export function machineName(row: MachineRow): string {
	if (row.name) return row.name;
	if (row.runnerId === "mac") return "Mac";
	if (row.runnerId === "cloud") return "Cloud";
	return row.hostname || row.runnerId;
}

/** "3h ago" from a time in ms. */
function ago(at: number, now: number): string {
	const minutes = Math.max(0, Math.round((now - at) / 60_000));
	if (minutes < 1) return "just now";
	return minutes < 60 ? `${minutes}m ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
}

const PLATFORMS: Record<string, string> = { darwin: "macOS", linux: "Linux", wsl: "Windows (WSL)" };

/**
 * One line per machine: a `*` on the one the chat's work is on (when a chat is given), its name and id, its state, and
 * whether it is primary or Restricted, its platform and when one asleep was last seen.
 */
export function machineLines(rows: readonly MachineRow[], chat?: ChatMachineView, now = Date.now()): string[] {
	if (rows.length === 0) return ["no machines paired (pt runner-token <id> pairs one)"];
	return rows.map((row) => {
		const id = row.runnerId === machineName(row) ? "" : ` (${row.runnerId})`;
		const state = row.online ? "online" : row.runnerId === "cloud" ? "stopped" : row.state === "never" ? "never connected" : "asleep";
		const marks = [row.primary ? "primary" : "", row.restricted ? "restricted" : "", row.os ? (PLATFORMS[row.os] ?? row.os) : "", !row.online && row.lastSeenAt !== undefined && row.state !== "never" ? `last seen ${ago(row.lastSeenAt, now)}` : ""].filter(Boolean);
		const here = chat?.work === row.runnerId ? "*" : " ";
		return `${here} ${machineName(row)}${id}  ${state}${marks.length > 0 ? `  ${marks.join(", ")}` : ""}`;
	});
}

/** The chat's machine in a line: where its tools run, and whose stand-in that is when it isn't its own. */
export function chatMachineLine(rows: readonly MachineRow[], chat: ChatMachineView): string {
	const named = (id: string) => (id === "cloud" ? "the cloud machine" : machineName(rows.find((row) => row.runnerId === id) ?? { runnerId: id }));
	const standIn = chat.machine !== chat.work && chat.machine !== chat.home ? ` (${named(chat.home)} is asleep)` : "";
	return `this chat's tools run on ${named(chat.machine)}${standIn}`;
}

/**
 * The machine a word names, as the server's use_machine reads it: "primary", "cloud", or a machine by id, name or
 * hostname (any case). Undefined for none.
 */
export function findMachine(rows: readonly MachineRow[], asked: string): MachineRow | undefined {
	const wanted = asked.trim().toLowerCase();
	if (wanted === "primary") return rows.find((row) => row.primary);
	return rows.find((row) => row.runnerId === wanted) ?? rows.find((row) => row.name?.toLowerCase() === wanted) ?? rows.find((row) => row.hostname?.toLowerCase() === wanted);
}

/** What a move answered, in a line (or the question it asks, and how to say yes). */
export function moveText(answer: MoveAnswer, asked: string, again: string): string {
	if (answer.ask) return `${answer.ask.what}\n${answer.ask.detail}\nTo move it, run again with --yes: ${again}`;
	if (answer.handoff) return `asked the agent to move this chat to ${asked}: its work on the cloud machine is copied first, once you approve its card in the app`;
	return `moved: this chat uses ${asked} from its next run`;
}
