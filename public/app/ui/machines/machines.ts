/*
 * The user's machines as the app shows them (docs/multi-device.md, PR4): the sidebar's Machines list, a chat's machine
 * chip and its sheet, and Usage's By machine. Pure, so the node tests read them. With one machine of the user's (the
 * Mac) and the cloud machine, every word here is what the app said before machines had names.
 */
import { ago, machineLabel, ownMachines, severalMachines } from "../../state.js";
import type { ChatMachine, Runner } from "../../store/types.ts";

/** A machine's platform in words, from its hello's `os` (src/runner/protocol.ts RUNNER_OSES). */
export function platformLabel(os: string | undefined): string | undefined {
	if (os === "darwin") return "macOS";
	if (os === "linux") return "Linux";
	if (os === "wsl") return "Windows (WSL)";
	return os || undefined;
}

export type MachineEntry = {
	id: string;
	name: string;
	hostname?: string;
	state: "online" | "offline" | "unknown";
	/** The state in words: online, asleep, never connected, stopped (the cloud machine), checking (the app is offline). */
	label: string;
	primary?: boolean;
	restricted?: boolean;
	platform?: string;
	/** "last seen 3h ago", for one of several machines that is asleep and has been seen. */
	seen?: string;
};

/**
 * The Machines list: the Mac first, always (a missing one reads as asleep, as before machines had tokens), then the
 * others in the server's order (the primary first), then the cloud machine. With one machine of the user's, each row is
 * as it was (name, hostname, state); with several, a row also says which is primary or Restricted, its platform, and
 * when one asleep was last seen.
 */
export function deriveMachines(runners: readonly Runner[], connected: boolean, now = Date.now()): MachineEntry[] {
	const mac = runners.find((runner) => runner.runnerId === "mac");
	const others = runners.filter((runner) => runner.runnerId !== "mac");
	const several = severalMachines([...runners]);
	const listed: { runner: Runner | undefined; id: string }[] = [{ runner: mac, id: "mac" }, ...others.map((runner) => ({ runner, id: runner.runnerId }))];
	// The Mac stays first while it is paired; a server listing several with another as primary puts that one first.
	if (several && mac === undefined) listed.shift();
	return listed.map(({ runner, id }) => {
		const state = !connected ? "unknown" : runner?.online ? "online" : "offline";
		const never = runner?.state === "never";
		const label = !connected ? "checking" : runner?.online ? "online" : id === "cloud" ? "stopped" : never ? "never connected" : "asleep";
		const entry: MachineEntry = { id, name: machineLabel([...runners], id), hostname: runner?.hostname, state, label };
		if (!several || id === "cloud") return entry;
		return {
			...entry,
			...(runner?.primary && { primary: true }),
			...(runner?.restricted && { restricted: true }),
			...(platformLabel(runner?.os) && { platform: platformLabel(runner?.os) }),
			...(state === "offline" && !never && runner?.lastSeenAt !== undefined && { seen: `last seen ${ago(runner.lastSeenAt, now)}` }),
		};
	});
}

/** For Usage's By machine: a machine's name by its runner id, while several machines of the user's are paired; else none. */
export function usageMachineNamer(runners: readonly Runner[]): ((runnerId: string) => string) | undefined {
	if (!severalMachines([...runners])) return undefined;
	return (runnerId) => machineLabel([...runners], runnerId);
}

/** Whether a chat gets a machine chip: only while several machines of the user's are paired, as names appear only then. */
export function showsMachineChip(runners: readonly Runner[], machine: ChatMachine | null | undefined): boolean {
	return machine !== null && machine !== undefined && severalMachines([...runners]);
}

/** The chip's words: the machine the chat's tools use now, and when that isn't its own, whose stand-in it is. */
export function chipText(runners: readonly Runner[], machine: ChatMachine): { name: string; note?: string; state: "online" | "offline" } {
	const name = machine.machine === "cloud" ? "Cloud" : machineLabel([...runners], machine.machine);
	const online = machine.machine === "cloud" || runners.some((r) => r.runnerId === machine.machine && r.online);
	const home = machineLabel([...runners], machine.home);
	const note =
		machine.why === "asleep" || (machine.why === "fallback" && machine.home !== machine.machine)
			? `${home} asleep`
			: machine.why === "project"
				? "project open"
				: machine.why === "offline"
					? "asleep"
					: undefined;
	return { name, ...(note && { note }), state: online ? "online" : "offline" };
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
	/** Picking it asks the user first (a move the agent would need a card for): not the primary, not the cloud machine. */
	asks: boolean;
};

/**
 * The machine sheet's choices: each of the user's machines, then the cloud machine when there is one. The machine the
 * chat is on is marked; a Restricted machine is refused for a coding session; nothing is offered while a project or a
 * helper holds the chat.
 */
export function sheetOptions(runners: readonly Runner[], machine: ChatMachine): SheetOption[] {
	const own = ownMachines([...runners]);
	const primary = own.find((r) => r.primary)?.runnerId ?? (own.some((r) => r.runnerId === "mac") ? "mac" : own[0]?.runnerId);
	const where = machine.work;
	const locked = machine.locked === "project" ? "A project is open" : machine.locked === "helper" ? "A helper follows its chat" : undefined;
	const options: SheetOption[] = own.map((runner) => ({
		id: runner.runnerId,
		name: machineLabel([...runners], runner.runnerId),
		...((locked ?? (machine.session && runner.restricted)) && { disabled: locked ?? "Restricted: no GitHub for a coding session" }),
		current: runner.runnerId === where,
		primary: runner.runnerId === primary,
		restricted: runner.restricted === true,
		state: runner.online ? "online" : runner.state === "never" ? "never connected" : "asleep",
		asks: runner.runnerId !== primary,
	}));
	if (machine.cloud) {
		const cloud = runners.find((r) => r.runnerId === "cloud");
		options.push({ id: "cloud", name: "Cloud", ...(locked && { disabled: locked }), current: where === "cloud", primary: false, restricted: false, state: cloud?.online ? "online" : "stopped", asks: false });
	}
	return options;
}
