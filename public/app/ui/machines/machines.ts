/*
 * With one machine of the user's (the Mac) and the cloud machine, every word here matches what the app said before
 * machines had names (docs/multi-device.md)
 */
import { ago, machineLabel, ownMachines, severalMachines } from "../../state.js";
import type { Git } from "../../store/projects.ts";
import type { ChatMachine, Runner, SandboxView } from "../../store/types.ts";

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
	/** The state in words: online, asleep, checking (the app is offline). */
	label: string;
	primary?: boolean;
	restricted?: boolean;
	platform?: string;
	/** "Needs update", or "last seen 3h ago" for one of several machines that is asleep and has been seen. */
	seen?: string;
};

/**
 * The sidebar's list: only paired local machines that have connected at least once (never-connected tokens are hidden
 * here, staying in Settings → Machines), followed by the sandbox. When no local machine has ever connected, the
 * list shows the sandbox alone ("asleep" while on standby, "online" while awake) instead of a phantom Mac.
 */
export function deriveMachines(runners: readonly Runner[], connected: boolean, now = Date.now()): MachineEntry[] {
	const seenOwn = ownMachines([...runners]).filter((runner) => runner.online || runner.state !== "never");
	const cloud = runners.find((runner) => runner.runnerId === "cloud");
	if (seenOwn.length === 0) {
		const state = !connected ? "unknown" : cloud?.online ? "online" : "offline";
		const label = !connected ? "checking" : cloud?.online ? "online" : "asleep";
		return [{ id: "cloud", name: "Sandbox", ...(cloud?.hostname !== undefined && { hostname: cloud.hostname }), state, label }];
	}
	const several = seenOwn.length > 1;
	const listed: Runner[] = cloud ? [...seenOwn, cloud] : seenOwn;
	return listed.map((runner) => {
		const id = runner.runnerId;
		const state = !connected ? "unknown" : runner.online ? "online" : "offline";
		const label = !connected ? "checking" : runner.online ? "online" : id !== "cloud" && runner.needsUpdate ? machineState(runner) : "asleep";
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

/** For Usage's By runner: a machine's name by its runner id, while several machines of the user's are paired; else none. */
export function usageMachineNamer(runners: readonly Runner[]): ((runnerId: string) => string) | undefined {
	if (!severalMachines([...runners])) return undefined;
	return (runnerId) => machineLabel([...runners], runnerId);
}

/** A place as `where` says it (src/runner/where.ts): "auto", "sandbox" or "runner:<id>". */
export const AUTO = "auto";
export const SANDBOX = "sandbox";
export const runnerPlace = (runnerId: string): string => `runner:${runnerId}`;

/** Where an agent set to the cloud runs its tools (src/workspace/paths.ts). */
const WORKSPACE = "cloud.workspace";

/** A place's mark, always beside its state in words. */
export type PlaceDot = "online" | "offline" | "starting" | "failed";

/** What the picker lists for one place (PlacePicker.tsx). */
export type PlaceOption = {
	/** The `where` to send: "auto", "sandbox" or "runner:<id>". */
	id: string;
	group: "auto" | "runner" | "sandbox";
	name: string;
	/** Its state in words, or what it does. */
	detail: string;
	dot?: PlaceDot;
	/** Why it can't be picked now, shown in place of `detail`. */
	disabled?: string;
	/** What stops it is set in Settings → Machines: the picker links there. */
	settings?: true;
};

/** What the chat's machine would say, for something not made yet. */
export type PlaceContext = {
	/** It is a coding session, or will be: its place must hold a checkout and reach GitHub. */
	session: boolean;
	/** The "Where it works" of the agent it will be: "cloud", "" (the default machine) or a runner's id. Left out: "cloud". A session doesn't go by it. */
	place?: string;
	/** The sandbox as last seen; false when there is none to pick. Left out: listed, with its state unknown. */
	sandbox?: SandboxView | false;
	/** The runners that can't hold this project's checkout, when that is known; else each runner's own `canHostSessions`. */
	unfit?: readonly string[];
};

const SANDBOX_STATE: Record<SandboxView["state"], { detail: string; dot: PlaceDot }> = {
	ready: { detail: "Ready", dot: "online" },
	asleep: { detail: "Asleep, starts in 2 to 3 minutes", dot: "offline" },
	starting: { detail: "Starting, 2 to 3 minutes", dot: "starting" },
	restoring: { detail: "Restoring its files", dot: "starting" },
	failed: { detail: "Last start failed", dot: "failed" },
};

/** Auto in words: what the agent is set to, and what stands in for it. */
function autoDetail(runner: string | undefined, cloud: boolean, runners: boolean, sandbox: boolean): string {
	if (cloud) {
		const uses = [runners && "a machine", sandbox && "the sandbox"].filter(Boolean).join(" or ");
		return uses ? `Cloud first. Uses ${uses} when needed.` : "Works in the cloud.";
	}
	if (runner === undefined) return sandbox ? "Uses the sandbox." : "No machine to use.";
	return `${runner} while it's awake${sandbox ? ", else the sandbox" : ""}.`;
}

/**
 * The places a chat or a coding session can be put, in the picker's order: Auto, the user's runners (awake first, by
 * name), the sandbox. `machine` is the chat's; none for something not made yet, which `context` describes. One that
 * can't be picked stays listed with the reason. A session already made has no Auto: it stays where its checkout is.
 */
export function wherePlaces(runners: readonly Runner[], machine: ChatMachine | null | undefined, context: PlaceContext): PlaceOption[] {
	const session = machine?.session ?? context.session;
	const at = machine ? currentPlace(machine) : undefined;
	const all = [...runners];
	const paired = ownMachines(all);
	// One that never connected is only a token yet (as in deriveMachines).
	const own = paired.filter((r) => r.online || r.state !== "never" || runnerPlace(r.runnerId) === at);
	const name = (id: string) => machineLabel(all, id);
	const unfit = machine ? machine.unfit : context.unfit;
	const locked = machine?.locked === "project" ? "A project is open" : machine?.locked === "helper" ? "A helper follows its chat" : machine?.locked === "tools" ? "This agent has no files and shell tools" : undefined;
	const refused = (runner: Runner): Pick<PlaceOption, "disabled" | "settings"> => {
		if (locked) return { disabled: locked };
		if (session && runner.restricted) return { disabled: "Restricted: no GitHub for a coding session", settings: true };
		if (session && (unfit !== undefined ? unfit.includes(runner.runnerId) : runner.canHostSessions === false)) return { disabled: "No folder for coding sessions", settings: true };
		// A session is made with its checkout, and a hand-off copies files there: both need it awake.
		if (runner.online || !((session && !machine) || machine?.handoff)) return {};
		if (runner.needsUpdate) return { disabled: "Needs update", settings: true };
		return { disabled: machine?.handoff ? "Asleep: the sandbox's work is copied to it first" : "Asleep" };
	};

	const view = machine ? machine.sandbox : context.sandbox || undefined;
	const hasSandbox = machine ? machine.cloud === true : context.sandbox !== false;
	const inCloud = machine ? machine.place === "cloud" : !session && (context.place ?? "cloud") === "cloud";
	const follows = (!session && (machine ? machine.own : context.place)) || primaryOf(paired.filter((r) => !r.restricted));
	const runner = inCloud ? undefined : paired.find((r) => r.runnerId === follows);
	const options: PlaceOption[] = [];

	// A session stays where its checkout is, but one whose sandbox never came up has none yet.
	if (!machine?.session || (at === SANDBOX && machine.sandbox?.state === "failed" && !machine.handoff)) {
		// A new session goes past a runner that can't hold its checkout.
		const usable = runner !== undefined && !(session && refused(runner).settings && !runner.needsUpdate) ? name(runner.runnerId) : undefined;
		// Leaving the sandbox with work in it is a hand-off to that runner, which must be awake for it.
		const off = locked ? { disabled: locked } : machine && !inCloud && at !== AUTO ? (runner === undefined ? { disabled: "No machine to follow" } : refused(runner)) : {};
		options.push({ id: AUTO, group: "auto", name: "Auto", detail: autoDetail(usable, inCloud, paired.length > 0, hasSandbox), ...off });
	}

	const sorted = [...own].sort((a, b) => Number(b.online) - Number(a.online) || name(a.runnerId).localeCompare(name(b.runnerId)));
	for (const each of sorted) {
		const state = machineState(each);
		options.push({
			id: runnerPlace(each.runnerId),
			group: "runner",
			name: name(each.runnerId),
			detail: `${state[0]!.toUpperCase()}${state.slice(1)}${each.restricted ? ", Restricted" : ""}`,
			dot: each.online ? "online" : "offline",
			...refused(each),
		});
	}

	if (hasSandbox) {
		const awake = runners.some((r) => r.runnerId === "cloud" && r.online);
		const { detail, dot } = view ? SANDBOX_STATE[view.state] : awake ? SANDBOX_STATE.ready : { detail: "Starts when needed", dot: "offline" as const };
		options.push({ id: SANDBOX, group: "sandbox", name: "Sandbox", detail, dot, ...(locked && { disabled: locked }) });
	}
	return options;
}

/** Where a chat is, as the picker's value: where its work is, awake or not, or Auto when no place was chosen for it. */
export function currentPlace(machine: ChatMachine): string {
	if (machine.work === WORKSPACE) return AUTO;
	if (machine.pref === "primary" && !machine.session && machine.place !== "cloud") return AUTO;
	return machine.work === "cloud" ? SANDBOX : runnerPlace(machine.work);
}

/** Whether Move can be pressed: the place picked is still offered, and isn't where the chat is. */
export function canMove(options: readonly PlaceOption[], current: string | undefined, picked: string | undefined): boolean {
	const option = options.find((o) => o.id === picked);
	return option !== undefined && option.disabled === undefined && option.id !== current;
}

/**
 * Whether a chat gets the chip: wherever there is a place besides Auto to choose, and never for an agent that runs
 * nothing on a machine.
 */
export function showsMachineChip(runners: readonly Runner[], machine: ChatMachine | null | undefined): boolean {
	return machine !== null && machine !== undefined && machine.locked !== "tools" && (machine.cloud === true || ownMachines([...runners]).some((r) => r.online || r.state !== "never"));
}

/** Where the chat's tools run now, and why that isn't the place it has. */
export function runsOn(runners: readonly Runner[], machine: ChatMachine): { name: string; why?: string } {
	if (machine.machine === WORKSPACE) return { name: "the cloud" };
	const name = machine.machine === "cloud" ? "Sandbox" : machineLabel([...runners], machine.machine);
	const home = machineLabel([...runners], machine.home);
	const homeAwake = runners.some((r) => r.runnerId === machine.home && r.online);
	const old = (id: string) => runners.some((r) => r.runnerId === id && r.needsUpdate);
	const why =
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
	return { name, ...(why && { why }) };
}

/** The chip's words for a sandbox that isn't simply ready. */
const SANDBOX_NOTE: Partial<Record<SandboxView["state"], string>> = { starting: "starting", restoring: "restoring", failed: "didn't start" };

/**
 * The chip's words: Auto with where that is now, else the machine the chat's tools use now, and when that isn't its own,
 * whose stand-in it is. A fallback approved stays after its own machine wakes: it is then "instead of" that one, not
 * while it sleeps.
 */
export function chipText(runners: readonly Runner[], machine: ChatMachine): { name: string; note?: string; state: PlaceDot } {
	const auto = currentPlace(machine) === AUTO;
	if (machine.machine === WORKSPACE) return { name: "Auto", state: "online" };
	const { name, why } = runsOn(runners, machine);
	const sandbox = machine.machine === "cloud" ? machine.sandbox?.state : undefined;
	const online = machine.machine === "cloud" ? sandbox !== "asleep" : runners.some((r) => r.runnerId === machine.machine && r.online);
	const state: PlaceDot = sandbox === undefined ? (online ? "online" : "offline") : SANDBOX_STATE[sandbox].dot;
	const doing = sandbox && SANDBOX_NOTE[sandbox];
	if (auto) {
		// Off its runner, the runner's sleep is in the sheet; on it, there is nowhere else to say it.
		const said = doing ?? (online || machine.machine === "cloud" ? undefined : why);
		return { name: "Auto", note: said ? `${name} ${said}` : name, state };
	}
	const note = doing ?? why ?? (sandbox === "asleep" ? "asleep" : undefined);
	return { name, ...(note && { note }), state };
}

/** What the sheet shows of the sandbox being started, or not started: nothing while there is nothing to say. */
export type SandboxStart = { state: "starting" | "restoring" | "ready" } | { state: "failed"; reason: string };

/**
 * A chat's sandbox start, for its sheet. `asked`: it was started from the sheet, `at` being the failure shown before:
 * until the server's frame about the new start comes, what it said before (asleep, that failure) isn't news.
 */
export function sandboxStart(machine: ChatMachine, asked?: { at?: number; seen: boolean }): SandboxStart | undefined {
	const view = machine.sandbox;
	if (asked === undefined && currentPlace(machine) !== SANDBOX) return undefined;
	if (asked && !asked.seen && (view === undefined || view.state === "asleep" || (view.state === "failed" && view.at === asked.at))) return { state: "starting" };
	if (view?.state === "starting" || view?.state === "restoring") return { state: view.state };
	if (view?.state === "ready") return asked && { state: "ready" };
	if (view?.state === "failed") return { state: "failed", reason: view.reason?.split("\n").find((line) => line.trim())?.trim() || "The sandbox didn't start." };
	return undefined;
}

/**
 * "Where it works" for an agent or Main, as [value, label]: Auto (the cloud), the default machine whichever it is, and each
 * runner by name once there are several. `current`: what it is set to, listed though that runner is gone.
 */
export function placeOptions(runners: readonly Runner[], current: string): [string, string][] {
	const own = ownMachines([...runners]).filter((r) => !r.restricted);
	const primary = primaryOf(own);
	const options: [string, string][] = [
		["cloud", "Auto"],
		["", primary === undefined ? "Default machine (none paired)" : `Default machine (${machineLabel([...runners], primary)})`],
		...(own.length > 1 ? own.map((r): [string, string] => [r.runnerId, machineLabel([...runners], r.runnerId)]) : []),
	];
	if (!options.some(([id]) => id === current)) {
		const paired = ownMachines([...runners]).find((r) => r.runnerId === current);
		options.push([current, paired === undefined ? "A machine that is gone" : `${machineLabel([...runners], current)}${paired.restricted ? " (Restricted)" : ""}`]);
	}
	return options;
}

/** The default machine (stored as the primary) among the user's Personal machines: the one chosen, else the Mac, else the first paired. */
function primaryOf(personal: readonly Runner[]): string | undefined {
	return personal.find((r) => r.primary)?.runnerId ?? (personal.some((r) => r.runnerId === "mac") ? "mac" : personal[0]?.runnerId);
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
