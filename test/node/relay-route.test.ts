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
		expect(relayOrder(relay({ chat: "office" }))).toEqual(["mac", "work", "linux"]);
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
	it("tries a machine that said it is signed in before one that couldn't say", () => {
		const { primary: _primary, ...none } = code({}, {}, { mac: "none" });
		expect(claudeCodeOrder(none)).toEqual({ kind: "try", machines: ["work", "mac"] });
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
});
