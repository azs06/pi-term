/**
 * Where a chat's tools run (docs/multi-device.md, Routing): one pure decision, `decideMachine`, read both when a run
 * chooses its machine (src/agent-do.ts `choose`) and when something asks where it would run (`machineOf`, which
 * approvals and push destinations rely on). The two must agree, or a late approval asks again or runs on the wrong
 * machine, so neither looks at anything this doesn't.
 */

/** The cloud machine's runner id (src/cloud/box.ts), repeated so this stays importable outside the Worker. */
const CLOUD_RUNNER = "cloud";

/**
 * A chat's machine preference (its own: a helper follows the chat it works for, a job has none).
 * - `pin`: the user or the agent moved the chat to `machine` (use_machine, stay_on_cloud). It never expires. `used`, on
 *   the cloud machine: it was up then, or the chat's work was there already (else what is there is asked of the times:
 *   src/agent-do.ts `hasCloudWork`).
 * - `pending`: the chat's machine (`from`) was asleep and `machine` was awake, so a run waits on the fallback card
 *   `card`. Until it is answered the chat counts as going to `machine`: an approval asked meanwhile is asked there, and
 *   a run that approves the card runs there.
 * - `fallback`: the chat went to `machine` because `from` was asleep (an approved card, or the cloud machine). It stays
 *   there, even once `from` wakes, until it expires; `told`: the agent has heard that `from` is awake again.
 * `pinned` (on the last two): `from` was itself an explicit pin, which comes back when the fallback ends.
 *
 * A chat pinned to one of the user's machines was put there on purpose (the user's move, one they approved for the
 * agent, a coding session started there), and stays (the owner's decision, 2026-12-03): while that machine is asleep
 * it goes nowhere else unless the user says so on a card, and its tools fail meanwhile (`staysHome`). A chat with no
 * preference follows the primary, and goes to the cloud machine by itself while the primary is asleep.
 */
export type MachinePref =
	| { readonly kind: "pin"; readonly machine: string; readonly at: number; readonly used?: true }
	| { readonly kind: "pending"; readonly machine: string; readonly from: string; readonly pinned?: true; readonly card: string; readonly at: number }
	| { readonly kind: "fallback"; readonly machine: string; readonly from: string; readonly pinned?: true; readonly since: number; readonly usedAt: number; readonly told?: true };

/**
 * How long a fallback to another of the user's machines lasts: a day unused, three days at most (the plan's). A fallback
 * to the cloud machine lasts a day unused with no cap (the owner's later decision, `cloudTaskTiming` in src/agent-do.ts).
 * How long the fallback card waits, and how long a pending card counts after that (a restart mid-wait asks it again).
 * Tests shorten them.
 */
export const fallbackTiming = { idleMs: 24 * 3_600_000, maxMs: 72 * 3_600_000, cardMs: 2 * 60_000, pendingMs: 5 * 60_000 };

/** One of the user's machines as routing sees it: Personal (every power) or Restricted, whether it is awake, and whether it is unfit for this chat (e.g. a coding session on a machine without a writable checkout folder). */
export type RoutedMachine = { readonly id: string; readonly personal: boolean; readonly online: boolean; readonly unfit?: boolean };

export type RoutingInput = {
	/** The chat's stored preference, expired or not (`effectivePref` applies the expiry). */
	readonly pref?: MachinePref;
	/** The user's paired machines, never the cloud machine: the primary first, then in the order they were paired. */
	readonly machines: readonly RoutedMachine[];
	/** The primary machine; undefined with none paired, when "mac" stands in (an install before machines had tokens). */
	readonly primary?: string;
	/** The cloud machine: none here, usable, or marked unavailable after a failed start. */
	readonly cloud: "none" | "available" | "unavailable";
	/** ~/cloud is kept between starts: only then does a chat's work stay on the cloud machine. */
	readonly keepsCloud: boolean;
	/** The main chat's open project keeps this conversation on the cloud machine. */
	readonly project: boolean;
	/** A scheduled job's run, and the one machine it names, if it names one ("mac" or another id). */
	readonly job?: { readonly only?: string };
	/** Someone is there to answer a fallback card: the user's own turn in a chat (never a job, a scheduled check, or a helper). */
	readonly attended: boolean;
	/** A helper's run: the machine the chat it works for uses now, which it goes to while that machine is usable. */
	readonly parent?: string;
	readonly now: number;
	readonly cloudIdleMs: number;
};

/**
 * Where a run goes. `machine`: where its tools run; with `ask`, the run first waits on a fallback card offering
 * `machine`, and unless the user approves goes to the cloud machine (else `home`), or stays on `home` when it was put
 * there on purpose (`staysHome`). `home`: the chat's own machine (its pin, else the primary). `why`:
 * - `job`: a job that names its machine; `parent`: a helper on its chat's machine; `project`: an open project;
 * - `kept`: the chat's work is on the cloud machine (a pin or a fallback there), even while it can't start;
 * - `home`: its own machine, awake; `fallback`: an approved fallback, or one on offer (`ask`);
 * - `asleep`: its machine is asleep, so the cloud machine; `unfit`: its machine cannot host this chat (no checkout folder);
 * - `offline`: no machine is usable, or the chat stays on its own asleep one, so `home`, whose calls fail.
 */
export type Decision = {
	readonly machine: string;
	readonly home: string;
	readonly why: "job" | "parent" | "project" | "kept" | "home" | "fallback" | "asleep" | "unfit" | "offline";
	readonly ask?: { readonly from: string; readonly pinned?: true; readonly unfit?: true };
};

/** The machine a chat with nothing pinned uses: the primary, else "mac" (which an old runner connects as). */
export const PRIMARY_STANDIN = "mac";

/**
 * The preference as it stands now: a fallback past its time gives way to what was pinned before it (or nothing), and a
 * pending card the run stopped waiting on long since does too. A fallback to the cloud machine also needs ~/cloud kept.
 */
export function effectivePref(input: Pick<RoutingInput, "pref" | "now" | "cloudIdleMs" | "keepsCloud">): MachinePref | undefined {
	const { pref, now } = input;
	if (pref === undefined || pref.kind === "pin") return pref;
	const underneath: MachinePref | undefined = pref.pinned ? { kind: "pin", machine: pref.from, at: pref.kind === "pending" ? pref.at : pref.since } : undefined;
	if (pref.kind === "pending") return now - pref.at < fallbackTiming.pendingMs ? pref : underneath;
	if (pref.machine === CLOUD_RUNNER) return input.keepsCloud && now - pref.usedAt < input.cloudIdleMs ? pref : underneath;
	return now - pref.usedAt < fallbackTiming.idleMs && now - pref.since < fallbackTiming.maxMs ? pref : underneath;
}

/** The chat's own machine: what it is pinned to (or fell back from), else the primary. */
export function homeMachine(input: Pick<RoutingInput, "pref" | "primary" | "machines" | "now" | "cloudIdleMs" | "keepsCloud">): string {
	const pref = effectivePref(input);
	const primary = input.primary ?? PRIMARY_STANDIN;
	if (pref === undefined) return primary;
	const own = pref.kind === "pin" ? pref.machine : pref.from;
	// A pin on a machine removed since (revoke clears them; this covers a race) goes back to the primary.
	return own === CLOUD_RUNNER || input.machines.some((m) => m.id === own) ? own : primary;
}

/**
 * Whether the chat was put on one of the user's machines on purpose (a pin there, or a fallback from one): it then
 * stays, and only the user's answer on a card takes a run anywhere else while that machine is asleep.
 */
export function staysHome(input: Pick<RoutingInput, "pref" | "primary" | "machines" | "now" | "cloudIdleMs" | "keepsCloud">): boolean {
	const pref = effectivePref(input);
	if (pref === undefined || !(pref.kind === "pin" || pref.pinned === true)) return false;
	const own = pref.kind === "pin" ? pref.machine : pref.from;
	// One of the user's machines still paired, or the Mac of an install from before machines had tokens (asleep, it is
	// not listed at all).
	return own !== CLOUD_RUNNER && (input.machines.some((m) => m.id === own) || (input.primary === undefined && own === PRIMARY_STANDIN));
}

export function decideMachine(input: RoutingInput): Decision {
	const online = (id: string) => input.machines.some((m) => m.id === id && m.online);
	const fit = (id: string) => input.machines.find((m) => m.id === id)?.unfit !== true;
	const usable = (id: string) => online(id) && fit(id);
	const cloudUsable = input.cloud === "available";
	const primary = input.primary ?? PRIMARY_STANDIN;
	// With no Personal machine paired there is no primary, and "mac" only stands in for the Mac of an install from
	// before machines had tokens: never for a Restricted machine that has that id, which a chat uses only once the user
	// moved it there (a pin). So a chat or job that follows the primary doesn't land on one unasked.
	const follows = (id: string) => usable(id) && (input.primary !== undefined || input.machines.some((m) => m.id === id && m.personal));
	// A job chooses each run: the machine it names (its tools wait for it, and report it offline), else the primary while
	// it is awake, else the cloud machine. Never a card: nobody is there to answer.
	if (input.job !== undefined) {
		if (input.job.only !== undefined) return { machine: input.job.only, home: input.job.only, why: "job" };
		if (follows(primary)) return { machine: primary, home: primary, why: "home" };
		if (cloudUsable) return { machine: CLOUD_RUNNER, home: primary, why: "asleep" };
		// (A Restricted stand-in while the cloud machine can't start: as for a chat, below.)
		return online(primary) && input.cloud === "unavailable" ? { machine: CLOUD_RUNNER, home: primary, why: "offline" } : { machine: primary, home: primary, why: "offline" };
	}
	const pref = effectivePref(input);
	const home = homeMachine(input);
	// A helper works where the chat it works for does, while that machine is there.
	if (input.parent !== undefined && (input.parent === CLOUD_RUNNER ? cloudUsable : usable(input.parent))) return { machine: input.parent, home, why: "parent" };
	// An open project keeps the chat on the cloud machine (it goes back there once a failed start is put right).
	if (input.project && cloudUsable) return { machine: CLOUD_RUNNER, home, why: "project" };
	// The chat's work is on the cloud machine: it stays, even while the machine can't start (its tools then fail, rather
	// than reach another machine's files at the same path).
	if (input.cloud !== "none" && pref !== undefined && pref.machine === CLOUD_RUNNER && pref.kind !== "pending") return { machine: CLOUD_RUNNER, home, why: "kept" };
	if (pref?.kind === "fallback" && usable(pref.machine)) return { machine: pref.machine, home, why: "fallback" };
	// Whether `home` is a pin of its own, to come back once the fallback ends.
	const pinned = pref !== undefined && (pref.kind === "pin" || pref.pinned === true);
	const unfitHome = home !== CLOUD_RUNNER && !fit(home);
	// A card already shown is the same offer until it is answered, even once `home` wakes meanwhile: approving it sends
	// the run to its machine, so an approval asked while it waits is asked there.
	if (input.attended && home !== CLOUD_RUNNER && pref?.kind === "pending" && (pref.machine === CLOUD_RUNNER ? cloudUsable : usable(pref.machine))) {
		return { machine: pref.machine, home, why: "fallback", ask: { from: home, ...(pinned && { pinned: true as const }), ...(unfitHome && online(home) && { unfit: true as const }) } };
	}
	if (home !== CLOUD_RUNNER && (pinned ? usable(home) : follows(home))) return { machine: home, home, why: "home" };
	// A chat pinned to an online machine that cannot host it (e.g. a coding session whose machine has no checkout folder)
	// stays pinned there and fails clearly until the user grants a folder or moves the chat. If that machine is asleep,
	// fall through to the normal asleep fallback card offer below.
	if (pinned && unfitHome && online(home)) return { machine: home, home, why: "unfit" };
	// Asleep or unfit: another awake fit Personal machine is offered on a card, and only while someone is there to answer
	// it. A chat put on its machine on purpose is offered the cloud machine the same way when no other is awake.
	const stays = staysHome(input);
	if (input.attended && home !== CLOUD_RUNNER) {
		const offered = input.machines.find((m) => m.id !== home && m.personal && m.online && !m.unfit)?.id ?? (stays && cloudUsable ? CLOUD_RUNNER : undefined);
		if (offered !== undefined) {
			return { machine: offered, home, why: "fallback", ask: { from: home, ...(pinned && { pinned: true as const }), ...(unfitHome && online(home) && { unfit: true as const }) } };
		}
	}
	// Put there on purpose, with nobody to ask (or nothing to offer): it stays, and its tools fail until the machine wakes.
	if (stays) return { machine: home, home, why: "offline" };
	if (cloudUsable) return { machine: CLOUD_RUNNER, home, why: unfitHome && online(home) ? "unfit" : "asleep" };
	if (unfitHome && online(home)) return { machine: home, home, why: "unfit" };
	// The stand-in is a Restricted machine (above) and the cloud machine can't start: the run waits for the cloud
	// machine (its tools fail, saying why) rather than land on the Restricted one. With no cloud machine at all there is
	// nowhere else, and it is used.
	if (!pinned && home !== CLOUD_RUNNER && online(home) && !follows(home) && input.cloud === "unavailable") return { machine: CLOUD_RUNNER, home, why: "offline" };
	return { machine: home === CLOUD_RUNNER ? primary : home, home, why: "offline" };
}

/** What a declined (or unanswered) fallback card leaves: the pin it fell back from, else nothing. */
export function declined(pref: MachinePref | undefined): MachinePref | undefined {
	if (pref === undefined || pref.kind === "pin") return pref;
	return pref.pinned ? { kind: "pin", machine: pref.from, at: pref.kind === "pending" ? pref.at : pref.since } : undefined;
}
