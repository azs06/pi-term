import { describe, expect, it } from "vitest";
import { type Decision, decideMachine, declined, effectivePref, fallbackTiming, homeMachine, type MachinePref, type RoutingInput, staysHome } from "../../src/runner/routing.ts";

const now = 1_000_000_000_000;
const HOUR = 3_600_000;

/** Two of the user's machines and the cloud machine: the Mac (primary) asleep unless said, the work laptop awake. */
function input(extra: Partial<RoutingInput> = {}, online: Record<string, boolean> = {}): RoutingInput {
	const awake = { mac: false, work: true, office: false, ...online };
	return {
		machines: [
			{ id: "mac", personal: true, online: awake.mac },
			{ id: "work", personal: true, online: awake.work },
			{ id: "office", personal: false, online: awake.office },
		],
		primary: "mac",
		cloud: "available",
		keepsCloud: true,
		project: false,
		attended: true,
		now,
		cloudIdleMs: 24 * HOUR,
		...extra,
	};
}

const pick = (decision: Decision) => ({ machine: decision.machine, why: decision.why, ...(decision.ask && { ask: decision.ask.from }) });

describe("decideMachine", () => {
	it("uses the chat's own machine while it is awake: the primary, or the one it is pinned to", () => {
		expect(pick(decideMachine(input({}, { mac: true })))).toEqual({ machine: "mac", why: "home" });
		expect(pick(decideMachine(input({ pref: { kind: "pin", machine: "work", at: now } }, { mac: true })))).toEqual({ machine: "work", why: "home" });
	});

	it("offers another awake Personal machine on a card while the chat's own sleeps, never a Restricted one", () => {
		expect(pick(decideMachine(input()))).toEqual({ machine: "work", why: "fallback", ask: "mac" });
		// Only the Restricted office machine is awake: no card, the cloud machine.
		expect(pick(decideMachine(input({}, { work: false, office: true })))).toEqual({ machine: "cloud", why: "asleep" });
		// A pin's fallback card remembers the pin, to come back to.
		expect(decideMachine(input({ pref: { kind: "pin", machine: "mac", at: now } })).ask).toEqual({ from: "mac", pinned: true });
	});

	it("never asks without someone there to answer: a job, a scheduled check or a helper goes to the cloud machine", () => {
		expect(pick(decideMachine(input({ attended: false })))).toEqual({ machine: "cloud", why: "asleep" });
		expect(pick(decideMachine(input({ job: {} })))).toEqual({ machine: "cloud", why: "asleep" });
		// A job naming its machine waits for it, asleep or not.
		expect(pick(decideMachine(input({ job: { only: "mac" } })))).toEqual({ machine: "mac", why: "job" });
		// With no cloud machine, the primary (its calls fail offline).
		expect(pick(decideMachine(input({ job: {}, cloud: "none" })))).toEqual({ machine: "mac", why: "offline" });
	});

	it("keeps a chat put on a machine there while it sleeps: a card offers another machine or the cloud, and nothing moves unasked", () => {
		const pin: MachinePref = { kind: "pin", machine: "work", at: now };
		const asleep = { work: false };
		// Nobody to ask (a scheduled check, a run whose machine went away): it stays, and its tools fail.
		expect(pick(decideMachine(input({ pref: pin, attended: false }, asleep)))).toEqual({ machine: "work", why: "offline" });
		expect(pick(decideMachine(input({ pref: pin, attended: false }, { work: false, mac: true })))).toEqual({ machine: "work", why: "offline" });
		// Someone there: another awake Personal machine first, else the cloud machine, each on a card.
		expect(pick(decideMachine(input({ pref: pin }, { work: false, mac: true })))).toEqual({ machine: "mac", why: "fallback", ask: "work" });
		expect(decideMachine(input({ pref: pin }, asleep))).toEqual({ machine: "cloud", home: "work", why: "fallback", ask: { from: "work", pinned: true } });
		// No cloud machine to offer: it stays.
		expect(pick(decideMachine(input({ pref: pin, cloud: "unavailable" }, asleep)))).toEqual({ machine: "work", why: "offline" });
		// The cloud card waiting is the same offer until answered; declined, the pin is back and the chat stays.
		const pending: MachinePref = { kind: "pending", machine: "cloud", from: "work", pinned: true, card: "c1", at: now };
		expect(pick(decideMachine(input({ pref: pending }, asleep)))).toEqual({ machine: "cloud", why: "fallback", ask: "work" });
		expect(pick(decideMachine(input({ pref: declined(pending), attended: false }, asleep)))).toEqual({ machine: "work", why: "offline" });
		// Approved, the chat's work is on the cloud machine, and stays there.
		const approved: MachinePref = { kind: "fallback", machine: "cloud", from: "work", pinned: true, since: now, usedAt: now };
		expect(pick(decideMachine(input({ pref: approved, attended: false }, asleep)))).toEqual({ machine: "cloud", why: "kept" });
		// A pin on the primary is one too; a chat with no preference still goes to the cloud machine by itself.
		expect(pick(decideMachine(input({ pref: { kind: "pin", machine: "mac", at: now }, attended: false }, { work: false })))).toEqual({ machine: "mac", why: "offline" });
		expect(pick(decideMachine(input({ attended: false }, { work: false })))).toEqual({ machine: "cloud", why: "asleep" });
		expect(staysHome(input({ pref: pin }))).toBe(true);
		expect(staysHome(input({}))).toBe(false);
		expect(staysHome(input({ pref: { kind: "pin", machine: "cloud", at: now } }))).toBe(false);
		expect(staysHome(input({ pref: { kind: "pin", machine: "gone", at: now } }))).toBe(false);
	});

	it("answers a pending card with the card's machine, so a call approved meanwhile is asked where the run will go", () => {
		const pending: MachinePref = { kind: "pending", machine: "work", from: "mac", card: "machine-fallback:1:5", at: now - 30_000 };
		expect(pick(decideMachine(input({ pref: pending })))).toEqual({ machine: "work", why: "fallback", ask: "mac" });
		// Unattended (machineOf's view for a run under way has no card): the cloud machine, as the unanswered card ends.
		expect(pick(decideMachine(input({ pref: pending, attended: false })))).toEqual({ machine: "cloud", why: "asleep" });
		// Long past its two minutes (a restart that never came back to it), it counts no more.
		expect(effectivePref({ pref: { ...pending, at: now - fallbackTiming.pendingMs - 1 }, now, cloudIdleMs: 24 * HOUR, keepsCloud: true })).toBeUndefined();
		// The chat's own machine wakes while the card waits: the card's offer still stands, since approving it sends the run
		// there.
		expect(pick(decideMachine(input({ pref: pending }, { mac: true })))).toEqual({ machine: "work", why: "fallback", ask: "mac" });
		// The card's machine went to sleep while it waits: as with no card, its own machine once awake.
		expect(pick(decideMachine(input({ pref: pending }, { mac: true, work: false })))).toEqual({ machine: "mac", why: "home" });
	});

	it("keeps an approved fallback where it went, even once the chat's own machine wakes, until it expires", () => {
		const fallback: MachinePref = { kind: "fallback", machine: "work", from: "mac", since: now - HOUR, usedAt: now - HOUR };
		expect(pick(decideMachine(input({ pref: fallback }, { mac: true })))).toEqual({ machine: "work", why: "fallback" });
		// A day unused, or three days since: back to the Mac.
		expect(pick(decideMachine(input({ pref: { ...fallback, usedAt: now - 25 * HOUR } }, { mac: true })))).toEqual({ machine: "mac", why: "home" });
		expect(pick(decideMachine(input({ pref: { ...fallback, since: now - 73 * HOUR, usedAt: now - HOUR } }, { mac: true })))).toEqual({ machine: "mac", why: "home" });
		// Its machine asleep too: the chat's own machine if awake.
		expect(pick(decideMachine(input({ pref: fallback }, { mac: true, work: false })))).toEqual({ machine: "mac", why: "home" });
	});

	it("keeps a chat whose work is on the cloud machine there, even while it can't start; a move there never expires", () => {
		const cloudFallback: MachinePref = { kind: "fallback", machine: "cloud", from: "mac", since: now - 96 * HOUR, usedAt: now - HOUR };
		// No cap since it went there (the owner's decision): four days on, used an hour ago, it stays.
		expect(pick(decideMachine(input({ pref: cloudFallback }, { mac: true })))).toEqual({ machine: "cloud", why: "kept" });
		expect(pick(decideMachine(input({ pref: cloudFallback, cloud: "unavailable" }, { mac: true })))).toEqual({ machine: "cloud", why: "kept" });
		expect(pick(decideMachine(input({ pref: { ...cloudFallback, usedAt: now - 25 * HOUR } }, { mac: true })))).toEqual({ machine: "mac", why: "home" });
		// Without ~/cloud kept, nothing holds it there.
		expect(pick(decideMachine(input({ pref: cloudFallback, keepsCloud: false }, { mac: true })))).toEqual({ machine: "mac", why: "home" });
		const moved: MachinePref = { kind: "pin", machine: "cloud", at: now - 400 * HOUR };
		expect(pick(decideMachine(input({ pref: moved }, { mac: true })))).toEqual({ machine: "cloud", why: "kept" });
		expect(homeMachine(input({ pref: moved }))).toBe("cloud");
	});

	it("puts an open project on the cloud machine over any pin, but not while it can't start", () => {
		expect(pick(decideMachine(input({ project: true, pref: { kind: "pin", machine: "work", at: now } }, { mac: true })))).toEqual({ machine: "cloud", why: "project" });
		expect(pick(decideMachine(input({ project: true, cloud: "unavailable" }, { mac: true })))).toEqual({ machine: "mac", why: "home" });
	});

	it("sends a helper where the chat it works for runs now, while that machine is there", () => {
		expect(pick(decideMachine(input({ attended: false, parent: "work" }, { mac: true })))).toEqual({ machine: "work", why: "parent" });
		expect(pick(decideMachine(input({ attended: false, parent: "cloud" }, { mac: true })))).toEqual({ machine: "cloud", why: "parent" });
		// Its chat's machine went away: as its chat would choose, with no card.
		expect(pick(decideMachine(input({ attended: false, parent: "work" }, { mac: true, work: false })))).toEqual({ machine: "mac", why: "home" });
	});

	it("falls back to the primary for a pin on a machine no longer paired, and to the Mac's id with none paired", () => {
		expect(homeMachine(input({ pref: { kind: "pin", machine: "gone", at: now } }))).toBe("mac");
		expect(homeMachine({ ...input(), machines: [], primary: undefined })).toBe("mac");
	});

	it("never takes a Restricted machine called mac for the primary: a chat or job that follows the primary doesn't land on it", () => {
		const only = (extra: Partial<RoutingInput> = {}): RoutingInput => ({ ...input(extra), primary: undefined, machines: [{ id: "mac", personal: false, online: true }] });
		expect(pick(decideMachine(only()))).toEqual({ machine: "cloud", why: "asleep" });
		expect(pick(decideMachine(only({ job: {} })))).toEqual({ machine: "cloud", why: "asleep" });
		// The cloud machine can't start: the run waits for it, still not on the Restricted machine. With none at all, it is all there is.
		expect(pick(decideMachine(only({ cloud: "unavailable" })))).toEqual({ machine: "cloud", why: "offline" });
		expect(pick(decideMachine(only({ cloud: "unavailable", job: {} })))).toEqual({ machine: "cloud", why: "offline" });
		expect(pick(decideMachine(only({ cloud: "none" })))).toEqual({ machine: "mac", why: "offline" });
		// Once the user moved the chat there, it is the chat's machine.
		expect(pick(decideMachine(only({ pref: { kind: "pin", machine: "mac", at: now } })))).toEqual({ machine: "mac", why: "home" });
		// The Mac of an install from before machines had tokens still stands in.
		expect(pick(decideMachine({ ...input(), primary: undefined, machines: [{ id: "mac", personal: true, online: true }] }))).toEqual({ machine: "mac", why: "home" });
	});

	it("gives back the pin a declined card fell back from, else nothing", () => {
		expect(declined({ kind: "pending", machine: "work", from: "mac", card: "c", at: now })).toBeUndefined();
		expect(declined({ kind: "pending", machine: "work", from: "office", pinned: true, card: "c", at: now })).toEqual({ kind: "pin", machine: "office", at: now });
		expect(effectivePref({ pref: { kind: "fallback", machine: "work", from: "office", pinned: true, since: now - 80 * HOUR, usedAt: now }, now, cloudIdleMs: 24 * HOUR, keepsCloud: true })).toEqual({ kind: "pin", machine: "office", at: now - 80 * HOUR });
	});

	it("skips an unfit online machine for an unpinned session, and keeps a pinned session's home with why='unfit'", () => {
		const unfitPrimary = (extra: Partial<RoutingInput> = {}, workOnline = false, workUnfit = false): RoutingInput => ({
			...input(extra),
			machines: [
				{ id: "mac", personal: true, online: true, unfit: true },
				{ id: "work", personal: true, online: workOnline, ...(workUnfit ? { unfit: true } : {}) },
				{ id: "office", personal: false, online: true, unfit: true },
			],
		});
		// Unpinned session on unfit primary with only cloud fit -> routes to cloud with why: "unfit" (not "asleep").
		expect(decideMachine(unfitPrimary())).toEqual({ machine: "cloud", home: "mac", why: "unfit" });
		// Another fit Personal machine awake -> offers it on a card flagged unfit.
		expect(decideMachine(unfitPrimary({}, true, false))).toEqual({ machine: "work", home: "mac", why: "fallback", ask: { from: "mac", unfit: true } });
		// Unattended (e.g. prediction or helper) skips card and goes straight to cloud.
		expect(decideMachine(unfitPrimary({ attended: false }, true, false))).toEqual({ machine: "cloud", home: "mac", why: "unfit" });
		// No cloud and no other fit machine -> stays on primary with why: "unfit".
		expect(decideMachine(unfitPrimary({ cloud: "none" }))).toEqual({ machine: "mac", home: "mac", why: "unfit" });
		// Existing pinned session on an unfit online machine keeps its pin and never auto-moves or shows a sleep card.
		const pinned: MachinePref = { kind: "pin", machine: "mac", at: now };
		expect(decideMachine(unfitPrimary({ pref: pinned }, true, false))).toEqual({ machine: "mac", home: "mac", why: "unfit" });
		expect(decideMachine(unfitPrimary({ pref: pinned, attended: false }, true, false))).toEqual({ machine: "mac", home: "mac", why: "unfit" });
		// Existing pinned session on an unfit ASLEEP machine still offers the normal asleep fallback card when attended.
		const unfitAsleep = (extra: Partial<RoutingInput> = {}): RoutingInput => ({
			...input(extra),
			machines: [
				{ id: "mac", personal: true, online: false, unfit: true },
				{ id: "work", personal: true, online: false },
			],
		});
		expect(decideMachine(unfitAsleep({ pref: pinned }))).toEqual({ machine: "cloud", home: "mac", why: "fallback", ask: { from: "mac", pinned: true } });
		expect(decideMachine(unfitAsleep({ pref: pinned, attended: false }))).toEqual({ machine: "mac", home: "mac", why: "offline" });
	});
});
