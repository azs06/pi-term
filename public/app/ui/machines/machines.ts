/*
 * With one machine of the user's (the Mac) and the cloud machine, every word here matches what the app said before
 * machines had names (docs/multi-device.md)
 */
import { ago, machineLabel, ownMachines, severalMachines } from "../../state.js";
import type { Git } from "../../store/projects.ts";
import type { ChatMachine, Runner } from "../../store/types.ts";

/** A machine's platform in words, from its hello's `os` (src/runner/protocol.ts RUNNER_OSES). */
export function platformLabel(os: string | undefined): string | undefined {
	if (os === "darwin") return "macOS";
	if (os === "linux") return "Linux";
	if (os === "wsl") return "Windows (WSL)";
	return os || undefined;
}

/** A machine's version in words, with the newest release when it runs an older one. */
export function versionLabel(runner: Runner): string | undefined {
	return runner.version && [runner.version, runner.newVersion && `${runner.newVersion} available`].filter(Boolean).join(" · ");
}

/** The state of one of the user's machines in words, for a list that shows it. */
export function machineState(runner: Runner): string {
	return runner.needsUpdate ? "Needs update" : runner.online ? "online" : runner.state === "never" ? "never connected" : "asleep";
}

export type MachineEntry = {
	id: string;
	name: string;
	hostname?: string;
	state: "online" | "offline" | "unknown";
	/** The state in words: online, disconnected, stopped (the cloud machine), checking (the app is offline). */
	label: string;
	primary?: boolean;
	restricted?: boolean;
	platform?: string;
	/** "Needs update", or "last seen 3h ago" for one of several machines that is disconnected and has been seen. */
	seen?: string;
};

/**
 * The Machines list: only paired local machines that have connected at least once (never-connected tokens are hidden
 * here, staying in Settings → Machines), followed by the cloud machine. When no local machine has ever connected, the
 * list shows Cloud alone ("stopped" while on standby, "online" while awake) instead of a phantom Mac.
 */
export function deriveMachines(runners: readonly Runner[], connected: boolean, now = Date.now()): MachineEntry[] {
	const seenOwn = ownMachines([...runners]).filter((runner) => runner.online || runner.state !== "never");
	const cloud = runners.find((runner) => runner.runnerId === "cloud");
	if (seenOwn.length === 0) {
		const state = !connected ? "unknown" : cloud?.online ? "online" : "offline";
		const label = !connected ? "checking" : cloud?.online ? "online" : "stopped";
		return [{ id: "cloud", name: "Cloud", ...(cloud?.hostname !== undefined && { hostname: cloud.hostname }), state, label }];
	}
	const several = seenOwn.length > 1;
	const listed: Runner[] = cloud ? [...seenOwn, cloud] : seenOwn;
	return listed.map((runner) => {
		const id = runner.runnerId;
		const state = !connected ? "unknown" : runner.online ? "online" : "offline";
		const label = !connected ? "checking" : runner.online ? "online" : id === "cloud" ? "stopped" : runner.needsUpdate ? machineState(runner) : "disconnected";
		const entry: MachineEntry = { id, name: machineLabel([...runners], id), hostname: runner.hostname, state, label, ...(state === "offline" && runner.needsUpdate && { seen: label }) };
		if (!several || id === "cloud") return entry;
		return {
			...entry,
			...(runner.primary && { primary: true }),
			...(runner.restricted && { restricted: true }),
			...(platformLabel(runner.os) && { platform: platformLabel(runner.os) }),
			...(state === "offline" && !runner.needsUpdate && runner.lastSeenAt !== undefined && { seen: `last seen ${ago(runner.lastSeenAt, now)}` }),
		};
	});
}

/** For Usage's By machine: a machine's name by its runner id, while several machines of the user's are paired; else none. */
export function usageMachineNamer(runners: readonly Runner[]): ((runnerId: string) => string) | undefined {
	if (!severalMachines([...runners])) return undefined;
	return (runnerId) => machineLabel([...runners], runnerId);
}

/**
 * Whether a chat gets a machine chip: only while several machines of the user's are paired, as names appear only then,
 * and never for an agent that runs nothing on a machine. An agent set to the cloud has one as soon as its chat could
 * be moved anywhere else.
 */
export function showsMachineChip(runners: readonly Runner[], machine: ChatMachine | null | undefined): boolean {
	return machine !== null && machine !== undefined && machine.locked !== "tools" && (severalMachines([...runners]) || (machine.place === "cloud" && (machine.cloud === true || ownMachines([...runners]).length > 0)));
}

/**
 * The chip's words: the machine the chat's tools use now, and when that isn't its own, whose stand-in it is. A fallback
 * approved stays after its own machine wakes: it is then "instead of" that one, not while it sleeps.
 */
export function chipText(runners: readonly Runner[], machine: ChatMachine): { name: string; note?: string; state: "online" | "offline" } {
	if (machine.machine === WORKSPACE) return { name: "Cloud workspace", state: "online" };
	const name = machine.machine === "cloud" ? "Cloud machine" : machineLabel([...runners], machine.machine);
	const online = machine.machine === "cloud" || runners.some((r) => r.runnerId === machine.machine && r.online);
	const home = machineLabel([...runners], machine.home);
	const homeAwake = runners.some((r) => r.runnerId === machine.home && r.online);
	const old = (id: string) => runners.some((r) => r.runnerId === id && r.needsUpdate);
	const note =
		machine.why === "asleep" || (machine.why === "fallback" && machine.home !== machine.machine)
			? machine.why === "fallback" && homeAwake
				? `instead of ${home}`
				: `${home} ${old(machine.home) ? "needs update" : "asleep"}`
			: machine.why === "unfit"
				? machine.home !== machine.machine
					? `${home} has no checkout folder`
					: "no checkout folder"
				: machine.why === "project"
					? "project open"
					: machine.why === "offline"
						? old(machine.machine)
							? "needs update"
							: "asleep"
						: undefined;
	return { name, ...(note && { note }), state: online ? "online" : "offline" };
}

/** Where an agent set to the cloud runs its tools (src/workspace/paths.ts). */
export const WORKSPACE = "cloud.workspace";

/** The sheet's "Automatic" choice, as the server's move takes it (use_machine "auto"). */
export const AUTO_MACHINE = "auto";

/**
 * "Where it works" for an agent or Main, as [value, label]: the cloud, the primary machine whichever it is, and each
 * machine by name once there are several. `current`: what it is set to, listed though that machine is gone.
 */
export function placeOptions(runners: readonly Runner[], current: string): [string, string][] {
	const own = ownMachines([...runners]).filter((r) => !r.restricted);
	const primary = primaryOf(own);
	const options: [string, string][] = [
		["cloud", "Cloud workspace"],
		["", primary === undefined ? "Primary machine (none paired)" : `Primary machine (${machineLabel([...runners], primary)})`],
		...(own.length > 1 ? own.map((r): [string, string] => [r.runnerId, machineLabel([...runners], r.runnerId)]) : []),
	];
	if (!options.some(([id]) => id === current)) {
		const paired = ownMachines([...runners]).find((r) => r.runnerId === current);
		options.push([current, paired === undefined ? "A machine that is gone" : `${machineLabel([...runners], current)}${paired.restricted ? " (Restricted)" : ""}`]);
	}
	return options;
}

/** The primary among the user's Personal machines: the one chosen, else the Mac, else the first paired. */
function primaryOf(personal: readonly Runner[]): string | undefined {
	return personal.find((r) => r.primary)?.runnerId ?? (personal.some((r) => r.runnerId === "mac") ? "mac" : personal[0]?.runnerId);
}

export type SheetOption = {
	id: string;
	name: string;
	/** Why it can't be picked now, if it can't. */
	disabled?: string;
	/** It is where the chat is (its own machine). */
	current: boolean;
	primary: boolean;
	restricted: boolean;
	state: string;
	/** Its runner's version (`versionLabel`). */
	version?: string;
	/** Picking it asks the user first (a move the agent would need a card for): not the primary, not the cloud machine. */
	asks: boolean;
};

/**
 * The machine sheet's choices: each of the user's machines, then the cloud machine when there is one. The machine the
 * chat is on is marked; a Restricted machine is refused for a coding session, and one asleep while the chat's work on
 * the cloud machine must be copied to it; nothing is offered while a project or a helper holds the chat. Only a
 * Personal machine is primary (a move there asks nothing): with only Restricted ones paired, every move asks.
 *
 * First comes "Automatic" (id "auto"), while there is a primary and the chat is no coding session: the chat follows the
 * primary, and goes to the cloud machine by itself while that sleeps. It is where a chat with no machine of its own is
 * (`pref: "primary"`), so the primary's own row can then be picked: that puts the chat on it, where it stays while it
 * sleeps too (src/runner/routing.ts staysHome).
 */
export function sheetOptions(runners: readonly Runner[], machine: ChatMachine): SheetOption[] {
	const own = ownMachines([...runners]);
	const personal = own.filter((r) => !r.restricted);
	const primary = primaryOf(personal);
	// What "Automatic" follows: the machine the chat's agent is set to, else the primary.
	const auto = machine.own ?? primary;
	const where = machine.work;
	const locked = machine.locked === "project" ? "A project is open" : machine.locked === "helper" ? "A helper follows its chat" : machine.locked === "tools" ? "This agent has no files and shell tools" : undefined;
	const refused = (runner: Runner) =>
		machine.session && runner.restricted
			? "Restricted: no GitHub for a coding session"
			: machine.session && (machine.unfit !== undefined ? machine.unfit.includes(runner.runnerId) : runner.canHostSessions === false)
				? "No writable folder outside ~/workspace for coding sessions"
				: machine.handoff && !runner.online
					? runner.needsUpdate
						? machineState(runner)
						: "Asleep: the cloud machine's work is copied to it first"
					: undefined;
	// The chat has no machine of its own: it follows the primary ("Automatic" is where it is).
	const follows = machine.pref === "primary" && auto !== undefined && !machine.session && machine.place !== "cloud";
	const options: SheetOption[] = own.map((runner) => ({
		id: runner.runnerId,
		name: machineLabel([...runners], runner.runnerId),
		...((locked ?? refused(runner)) && { disabled: locked ?? refused(runner) }),
		current: runner.runnerId === where && !follows,
		primary: runner.runnerId === primary,
		restricted: runner.restricted === true,
		state: machineState(runner),
		...(versionLabel(runner) && { version: versionLabel(runner) }),
		asks: runner.runnerId !== primary,
	}));
	if (machine.place === "cloud") {
		options.unshift({ id: WORKSPACE, name: "Cloud workspace", ...(locked && { disabled: locked }), current: where === WORKSPACE, primary: false, restricted: false, state: "Files and Python, always on", asks: true });
	} else if (auto !== undefined && !machine.session) {
		const name = machineLabel([...runners], auto);
		const runner = own.find((r) => r.runnerId === auto);
		// Off the cloud machine it is the hand-off to the primary, as that machine's own row is.
		const off = locked ?? (runner === undefined ? undefined : refused(runner));
		options.unshift({ id: AUTO_MACHINE, name: "Automatic", ...(off && { disabled: off }), current: follows, primary: false, restricted: false, state: `${name} while it's awake${machine.cloud ? ", the cloud machine while it sleeps" : ""}`, asks: false });
	}
	if (machine.cloud) {
		const cloud = runners.find((r) => r.runnerId === "cloud");
		options.push({ id: "cloud", name: "Cloud machine", ...(locked && { disabled: locked }), current: where === "cloud", primary: false, restricted: false, state: `Git, npm and network, ${cloud?.online ? "online" : "starts when needed"}`, ...(cloud?.version && { version: versionLabel(cloud) }), asks: false });
	}
	return options;
}

/**
 * Whether the sheet's Move can be pressed for the machine picked: one still offered, and not where the chat is. A pick
 * the server would refuse (it became disabled while the sheet was open: a project opened, the machine slept) isn't.
 */
export function canMove(options: readonly SheetOption[], picked: string | undefined): boolean {
	const option = options.find((o) => o.id === picked);
	return option !== undefined && option.disabled === undefined && !option.current;
}

/**
 * A project's "Active on" badges: the machine GET /git read (`local`, while it is online: by its id when the server
 * says it, else any machine of the user's online), and each other machine with a clone of the repo, once
 * each, only while it is online now (one asleep since /git was read is left out).
 */
export function projectMachines(repo: string | undefined, git: Git | undefined, runners: readonly Runner[], connected: boolean): { local: Runner | undefined; elsewhere: { runnerId: string; name: string }[] } {
	const online = (id: string) => connected && runners.some((r) => r.runnerId === id && r.online);
	const local = !connected ? undefined : git?.runnerId ? runners.find((r) => r.runnerId === git.runnerId && r.online) : runners.find((r) => r.runnerId !== "cloud" && r.online);
	const elsewhere = new Map<string, string>();
	for (const other of git?.others ?? []) {
		if (repo && online(other.runnerId) && other.repos.some((clone) => clone.github === repo)) elsewhere.set(other.runnerId, other.name);
	}
	return { local, elsewhere: [...elsewhere].map(([runnerId, name]) => ({ runnerId, name })) };
}
