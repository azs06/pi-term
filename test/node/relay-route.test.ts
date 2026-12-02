import { describe, expect, it } from "vitest";
import { type CodeInput, type CodeMachine, claudeCodeOrder, type RelayInput, type RelayMachine, relayOrder } from "../../src/runner/relay-route.ts";

/*
 * The relay order and claude_code's machine (docs/multi-device.md, Relay order): pure, so every case is pinned here;
 * test/machines-relay.test.ts covers the same through the AgentDO.
 */

/** The Mac (primary), a work laptop, a home Linux box and a Restricted office machine, all serving unless said. */
function relay(extra: Partial<RelayInput> = {}, serves: Record<string, boolean> = {}, accounts: Record<string, string> = {}): RelayInput {
	const up = { mac: true, work: true, linux: true, office: true, ...serves };
	const machine = (id: string, relayCap = true): RelayMachine => ({ id, relay: relayCap, serves: up[id as keyof typeof up], ...(accounts[id] !== undefined && { account: accounts[id] }) });
	return { machines: [machine("mac"), machine("work"), machine("linux"), machine("office", false)], primary: "mac", ...extra };
}

describe("relayOrder", () => {
	it("one Mac and the cloud: the Mac while it serves, else nothing (the API chain), as before machines", () => {
		const one = (serves: boolean, chat?: string): RelayInput => ({ machines: [{ id: "mac", relay: true, serves }], primary: "mac", ...(chat && { chat }) });
		expect(relayOrder(one(true))).toEqual(["mac"]);
		expect(relayOrder(one(true, "cloud"))).toEqual(["mac"]);
		expect(relayOrder(one(true, "mac"))).toEqual(["mac"]);
		expect(relayOrder(one(false))).toEqual([]);
		expect(relayOrder(one(false, "cloud"))).toEqual([]);
		// A restricted Mac never relays, as macServes refused it.
		expect(relayOrder({ machines: [{ id: "mac", relay: false, serves: true }], primary: "mac" })).toEqual([]);
		// No primary (the Mac connected with no token listed): still nothing invented.
		expect(relayOrder({ machines: [] })).toEqual([]);
	});

	it("the chat's machine first, then the primary, then the others in paired order; never a Restricted one", () => {
		expect(relayOrder(relay({ chat: "linux" }))).toEqual(["linux", "mac", "work"]);
		expect(relayOrder(relay({ chat: "mac" }))).toEqual(["mac", "work", "linux"]);
		// A chat on the cloud machine, or one no chat is known for (a first request): the primary first.
		expect(relayOrder(relay({ chat: "cloud" }))).toEqual(["mac", "work", "linux"]);
		expect(relayOrder(relay())).toEqual(["mac", "work", "linux"]);
		// A Restricted chat machine is passed over too.
		expect(relayOrder(relay({ chat: "office" }))).toEqual(["mac", "work", "linux"]);
	});

	it("passes over machines that don't serve the model now", () => {
		expect(relayOrder(relay({ chat: "linux" }, { linux: false, mac: false }))).toEqual(["work"]);
		expect(relayOrder(relay({}, { mac: false, work: false, linux: false }))).toEqual([]);
	});

	it("keeps the machine that answered last first while it serves, whatever the chat's machine", () => {
		expect(relayOrder(relay({ chat: "mac", sticky: { machine: "linux" } }))).toEqual(["linux", "mac", "work"]);
		// Gone: the order as without it.
		expect(relayOrder(relay({ chat: "mac", sticky: { machine: "linux" } }, { linux: false }))).toEqual(["mac", "work"]);
		// One since restricted is never kept.
		expect(relayOrder(relay({ sticky: { machine: "office" } }))).toEqual(["mac", "work", "linux"]);
	});

	it("puts the others on the chat's account first: the one it last used, else its machine's, else the primary's", () => {
		const accounts = { mac: "A", work: "B", linux: "A" };
		// The primary asleep: the machine on its account before the paired order.
		expect(relayOrder(relay({}, { mac: false }, accounts))).toEqual(["linux", "work"]);
		// The account last used wins over the primary's.
		expect(relayOrder(relay({ sticky: { machine: "gone", account: "B" } }, { mac: false }, { ...accounts, linux: "A" }))).toEqual(["work", "linux"]);
		// The chat's machine's account, then the primary's.
		expect(relayOrder(relay({ chat: "office" }, { mac: false }, { ...accounts, office: "B" }))).toEqual(["work", "linux"]);
		// Unknown accounts: paired order.
		expect(relayOrder(relay({}, { mac: false }))).toEqual(["work", "linux"]);
	});
});

/** The Mac (primary, signed in), a work laptop (signed in), a Linux box (signed out), a Restricted office machine. */
function code(extra: Partial<CodeInput> = {}, online: Record<string, boolean> = {}, states: Partial<Record<string, CodeMachine["state"] | "none">> = {}): CodeInput {
	const up = { mac: true, work: true, linux: true, office: true, ...online };
	const state = { mac: "ok", work: "ok", linux: "signed-out", office: "ok", ...states } as Record<string, CodeMachine["state"] | "none">;
	const machine = (id: string, cap = true): CodeMachine => ({ id, claudeCode: cap, online: up[id as keyof typeof up], ...(state[id] !== "none" && { state: state[id] as CodeMachine["state"] }) });
	return { machines: [machine("mac"), machine("work"), machine("linux"), machine("office", false)], primary: "mac", ...extra };
}

describe("claudeCodeOrder", () => {
	it("one Mac: the Mac, signed in or too old to say, while it is connected; nothing otherwise", () => {
		const one = (online: boolean, state?: CodeMachine["state"]): CodeInput => ({ machines: [{ id: "mac", claudeCode: true, online, ...(state && { state }) }], primary: "mac", chat: "mac" });
		expect(claudeCodeOrder(one(true))).toEqual({ kind: "try", machines: ["mac"] });
		expect(claudeCodeOrder(one(true, "ok"))).toEqual({ kind: "try", machines: ["mac"] });
		expect(claudeCodeOrder(one(false))).toEqual({ kind: "try", machines: [] });
		// A chat on the cloud machine still uses the Mac (the primary): never the cloud machine.
		expect(claudeCodeOrder({ ...one(true), chat: "cloud" })).toEqual({ kind: "try", machines: ["mac"] });
	});

	it("one Mac whose hello says it isn't signed in: still the Mac, named, resumed or not, so its command checks the login live as before", () => {
		const one = (state: CodeMachine["state"], extra: Partial<CodeInput> = {}): CodeInput => ({ machines: [{ id: "mac", claudeCode: true, online: true, state }], primary: "mac", chat: "mac", ...extra });
		for (const state of ["signed-out", "other", "missing"] as const) {
			expect(claudeCodeOrder(one(state))).toEqual({ kind: "try", machines: ["mac"] });
			expect(claudeCodeOrder(one(state, { chat: "cloud" }))).toEqual({ kind: "try", machines: ["mac"] });
			expect(claudeCodeOrder(one(state, { asked: "mac" }))).toEqual({ kind: "try", machines: ["mac"], only: "asked" });
			expect(claudeCodeOrder(one(state, { resume: {} }))).toEqual({ kind: "try", machines: ["mac"], only: "resume" });
		}
		// With several, the same for the chat's machine and the primary, after any machine signed in.
		expect(claudeCodeOrder(code({ chat: "linux" }, { mac: false, work: false }))).toEqual({ kind: "try", machines: ["linux"] });
		expect(claudeCodeOrder(code({ chat: "mac" }, {}, { mac: "signed-out" }))).toEqual({ kind: "try", machines: ["work", "mac"] });
		expect(claudeCodeOrder(code({ asked: "linux", chat: "linux" }))).toEqual({ kind: "try", machines: ["linux"], only: "asked" });
	});

	it("the chat's machine, the primary, then any connected machine signed in", () => {
		expect(claudeCodeOrder(code({ chat: "work" }))).toEqual({ kind: "try", machines: ["work", "mac"] });
		expect(claudeCodeOrder(code({ chat: "work" }, { mac: false }))).toEqual({ kind: "try", machines: ["work"] });
		expect(claudeCodeOrder(code({ chat: "mac" }, { mac: false }))).toEqual({ kind: "try", machines: ["work"] });
		// Signed out on the chat's machine: passed over for one signed in, and tried last (its command checks the login live).
		expect(claudeCodeOrder(code({ chat: "linux" }))).toEqual({ kind: "try", machines: ["mac", "work", "linux"] });
		expect(claudeCodeOrder(code({ chat: "linux" }, { mac: false }, { linux: "none", work: "none" }))).toEqual({ kind: "try", machines: ["linux"] });
		// Restricted: never, even as the chat's machine.
		expect(claudeCodeOrder(code({ chat: "office" }, { mac: false, work: false }))).toEqual({ kind: "try", machines: [] });
	});

	it("runs only on the machine named, and says why it can't", () => {
		expect(claudeCodeOrder(code({ asked: "work", chat: "mac" }))).toEqual({ kind: "try", machines: ["work"], only: "asked" });
		// Asleep: still only it (the AgentDO finds it doesn't answer and says so).
		expect(claudeCodeOrder(code({ asked: "work" }, { work: false }))).toEqual({ kind: "try", machines: ["work"], only: "asked" });
		expect(claudeCodeOrder(code({ asked: "cloud" }))).toEqual({ kind: "refused", why: "cloud" });
		expect(claudeCodeOrder(code({ asked: "office" }))).toEqual({ kind: "refused", why: "restricted", machine: "office" });
		expect(claudeCodeOrder(code({ asked: "linux" }))).toEqual({ kind: "refused", why: "state", machine: "linux", state: "signed-out" });
		// Asleep, a machine last signed out is tried like any asleep one, so the call says it is offline: its sign-in may be
		// current by the time it wakes, and what it said before it slept is no reason to give.
		expect(claudeCodeOrder(code({ asked: "linux" }, { linux: false }))).toEqual({ kind: "try", machines: ["linux"], only: "asked" });
		expect(claudeCodeOrder(code({ resume: { machine: "linux" } }, { linux: false }))).toEqual({ kind: "try", machines: ["linux"], only: "resume" });
		expect(claudeCodeOrder(code({ unknownAsked: true }))).toEqual({ kind: "refused", why: "unknown" });
	});

	it("resumes a session only on its own machine, whatever was named; one from before machines on the Mac", () => {
		expect(claudeCodeOrder(code({ resume: { machine: "work" }, asked: "mac", chat: "mac" }))).toEqual({ kind: "try", machines: ["work"], only: "resume" });
		expect(claudeCodeOrder(code({ resume: { machine: "work" } }, { work: false }))).toEqual({ kind: "try", machines: ["work"], only: "resume" });
		expect(claudeCodeOrder(code({ resume: {} }))).toEqual({ kind: "try", machines: ["mac"], only: "resume" });
		expect(claudeCodeOrder(code({ resume: { machine: "gone" } }))).toEqual({ kind: "refused", why: "unknown", machine: "gone" });
	});
});
