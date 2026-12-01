// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { chatMachineLine, findMachine, machineLines, moveText, parseMachines } from "../../cli/machines.ts";
import { machineMedia } from "../../public/app/lib/markdown.ts";
import { answerPath, emptyState, loginTitle, machineLabel, pathNote, reduce, viaWords } from "../../public/app/state.js";
import { chipText, deriveMachines, sheetOptions, showsMachineChip, usageMachineNamer } from "../../public/app/ui/machines/machines.ts";
import { renderUsage } from "../../public/app/usage.js";

/*
 * Machines in the app and in pt (docs/multi-device.md, PR4): the Machines list, a chat's machine chip and sheet, the
 * server-sent relay path, the copy that names machines only once several are paired, Usage's By machine, and
 * `pt machines`. With one Mac and the cloud machine every word stays as it was.
 */

const NOW = Date.UTC(2026, 11, 1, 12);
const MAC = { runnerId: "mac", hostname: "MacBook-Pro", online: true, models: ["openai/gpt-6.1-sol"], primary: true, state: "online" as const, os: "darwin" };
const CLOUD = { runnerId: "cloud", hostname: "cloud", online: true, models: [] };
const LINUX = { runnerId: "box", hostname: "box.lan", name: "Linux box", online: false, models: [], state: "asleep" as const, os: "linux", lastSeenAt: NOW - 3 * 3_600_000 };
const OFFICE = { runnerId: "office", hostname: "OFFICE-PC", name: "Office PC", online: true, models: [], state: "online" as const, os: "wsl", restricted: true };
const CHOICES = [
	{ value: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol", viaMac: true, fallbacks: ["Claude Sonnet 5.5"] },
	{ value: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5", viaMac: false },
];
const VIEW = { machine: "mac", home: "mac", work: "mac", why: "home", pref: "primary" as const, cloud: true as const, relay: { "openai/gpt-6.1-sol": "mac" } };

/** A state as the app holds it after a snapshot and the chat's `machine` frame. */
function stateWith(runners: object[], machine: object | null = VIEW) {
	const state = reduce(emptyState(), { type: "snapshot", conversationId: 1, snapshot: { type: "snapshot", entries: [], agent: { model: { provider: "openai", modelId: "gpt-6.1-sol" } } }, truncated: 0, runners, choices: CHOICES });
	return machine === null ? state : reduce(state, { type: "machine", conversationId: 1, machine });
}

describe("the Machines list", () => {
	it("reads as it did with one Mac and the cloud machine", () => {
		expect(deriveMachines([MAC, CLOUD], true, NOW)).toEqual([
			{ id: "mac", name: "Mac", hostname: "MacBook-Pro", state: "online", label: "online" },
			{ id: "cloud", name: "Cloud", hostname: "cloud", state: "online", label: "online" },
		]);
	});

	it("with several machines, says which is primary or Restricted, each one's platform, and when one asleep was last seen", () => {
		const never = { runnerId: "new", hostname: "new", name: "New one", online: false, models: [], state: "never" as const };
		expect(deriveMachines([MAC, LINUX, OFFICE, never, CLOUD], true, NOW)).toEqual([
			{ id: "mac", name: "Mac", hostname: "MacBook-Pro", state: "online", label: "online", primary: true, platform: "macOS" },
			{ id: "box", name: "Linux box", hostname: "box.lan", state: "offline", label: "asleep", platform: "Linux", seen: "last seen 3h ago" },
			{ id: "office", name: "Office PC", hostname: "OFFICE-PC", state: "online", label: "online", restricted: true, platform: "Windows (WSL)" },
			{ id: "new", name: "New one", hostname: "new", state: "offline", label: "never connected" },
			{ id: "cloud", name: "Cloud", hostname: "cloud", state: "online", label: "online" },
		]);
		// A machine named by the user is called that everywhere; the Mac without a name stays "Mac".
		expect(machineLabel([MAC, LINUX], "box")).toBe("Linux box");
		expect(machineLabel([{ ...MAC, name: "Studio" }], "mac")).toBe("Studio");
		expect(machineLabel([MAC], "mac")).toBe("Mac");
	});
});

describe("the machine chip and sheet", () => {
	it("shows no chip with one Mac and the cloud machine, and one naming the chat's machine with several", () => {
		expect(showsMachineChip([MAC, CLOUD], VIEW)).toBe(false);
		expect(showsMachineChip([MAC, LINUX, CLOUD], VIEW)).toBe(true);
		expect(showsMachineChip([MAC, LINUX, CLOUD], null)).toBe(false);
		expect(chipText([MAC, LINUX], VIEW)).toEqual({ name: "Mac", state: "online" });
		// Its machine asleep, the chat goes to the cloud machine: the chip says so.
		expect(chipText([MAC, LINUX], { ...VIEW, machine: "cloud", home: "box", work: "box", why: "asleep", pref: "pin" })).toEqual({ name: "Cloud", note: "Linux box asleep", state: "online" });
	});

	it("offers each machine and the cloud machine, marks the chat's, and refuses a Restricted one to a coding session", () => {
		const options = sheetOptions([MAC, LINUX, OFFICE, CLOUD], VIEW);
		expect(options.map((o) => [o.id, o.current, o.primary, o.restricted, o.asks, o.disabled ?? ""])).toEqual([
			["mac", true, true, false, false, ""],
			["box", false, false, false, true, ""],
			["office", false, false, true, true, ""],
			["cloud", false, false, false, false, ""],
		]);
		const session = sheetOptions([MAC, LINUX, OFFICE, CLOUD], { ...VIEW, session: true });
		expect(session.find((o) => o.id === "office")?.disabled).toBe("Restricted: no GitHub for a coding session");
		// An open project holds the chat on the cloud machine: nothing can be picked.
		const locked = sheetOptions([MAC, LINUX, CLOUD], { ...VIEW, machine: "cloud", work: "cloud", why: "project", locked: "project" });
		expect(locked.every((o) => o.disabled === "A project is open")).toBe(true);
		// No cloud machine that keeps its work: it isn't offered.
		expect(sheetOptions([MAC, LINUX], { ...VIEW, cloud: undefined }).map((o) => o.id)).toEqual(["mac", "box"]);
	});
});

describe("the relay path", () => {
	it("is the server's for the chat: the machine it names relays, and none means the fallback answers", () => {
		const work = { ...LINUX, online: true, models: ["openai/gpt-6.1-sol"] };
		// The server says the Linux box relays for this chat, though the Mac lists the model too.
		expect(answerPath(stateWith([MAC, work, CLOUD], { ...VIEW, relay: { "openai/gpt-6.1-sol": "box" } }))).toEqual({ kind: "mac", label: "GPT-6.1 Sol", machine: "box", via: "Linux box" });
		// None relays it (null): the fallback answers, though a machine lists it.
		expect(answerPath(stateWith([MAC, work, CLOUD], { ...VIEW, relay: { "openai/gpt-6.1-sol": null } }))).toMatchObject({ kind: "fallback", standIn: "Claude Sonnet 5.5", state: "not relayed" });
		// A Restricted machine awake changes nothing: the one Personal machine is asleep, and named.
		expect(answerPath(stateWith([{ ...MAC, online: false }, OFFICE, CLOUD], { ...VIEW, relay: { "openai/gpt-6.1-sol": null } }))).toMatchObject({ kind: "fallback", why: "your Mac is asleep", state: "Mac asleep" });
		// A server too old to say: predicted as before.
		expect(answerPath(stateWith([MAC, CLOUD], null))).toEqual({ kind: "mac", label: "GPT-6.1 Sol" });
	});

	it("reads as before with one Mac and the cloud machine", () => {
		expect(answerPath(stateWith([MAC, CLOUD]))).toEqual({ kind: "mac", label: "GPT-6.1 Sol" });
		expect(viaWords("mac", [MAC, CLOUD])).toBe("via Mac");
		expect(loginTitle("mac", [MAC, CLOUD], "Claude Sonnet 5.5")).toBe("your ChatGPT login on the Mac; while the Mac can't, Claude Sonnet 5.5 answers");
		const asleep = answerPath(stateWith([{ ...MAC, online: false }, CLOUD], { ...VIEW, relay: { "openai/gpt-6.1-sol": null } }));
		expect(asleep).toEqual({ kind: "fallback", label: "GPT-6.1 Sol", standIn: "Claude Sonnet 5.5", why: "your Mac is asleep", state: "Mac asleep" });
		const broken = stateWith([MAC, CLOUD], { ...VIEW, relay: { "openai/gpt-6.1-sol": null } });
		broken.choices = [{ ...CHOICES[0], signIn: { state: "failing", reason: "refresh failed: 401" } }, CHOICES[1]];
		expect(pathNote(answerPath(broken))).toBe("Your ChatGPT sign-in on the Mac has expired, so Claude Sonnet 5.5 answers until you sign in to ChatGPT again on the Mac (run `pi` and log in). The Mac said: refresh failed: 401.");
	});

	it("names the relaying machine in the picker's words once several are paired, never the Mac for another", () => {
		stateWith([MAC, LINUX, CLOUD]);
		expect(viaWords("box", [MAC, LINUX])).toBe("via Linux box");
		expect(viaWords(null, [MAC, LINUX])).toBe("via your machines");
		expect(loginTitle(undefined, [MAC, LINUX], "Claude Sonnet 5.5")).toBe("your ChatGPT login on your machines; while none can, Claude Sonnet 5.5 answers");
		const broken = stateWith([MAC, LINUX, CLOUD], { ...VIEW, relay: { "openai/gpt-6.1-sol": null } });
		broken.choices = [{ ...CHOICES[0], signIn: { state: "signed-out" } }, CHOICES[1]];
		expect(answerPath(broken)).toMatchObject({ why: "you're signed out of ChatGPT in pi on your machines", until: "until you sign in to ChatGPT again on one of your machines (run `pi` and log in)" });
		stateWith([MAC, CLOUD]);
	});

	it("keeps a chat's machine only for that chat: dropped when another opens, kept through its own snapshot again", () => {
		let state = stateWith([MAC, LINUX]);
		expect(state.machine).toMatchObject({ machine: "mac" });
		// Another chat's frame, still in flight after a switch, is not this one's.
		state = reduce(state, { type: "machine", conversationId: 9, machine: { ...VIEW, machine: "box" } });
		expect(state.machine).toMatchObject({ machine: "mac" });
		state = reduce(state, { type: "snapshot", conversationId: 1, snapshot: { type: "snapshot", entries: [] }, truncated: 0, runners: [MAC, LINUX], choices: CHOICES });
		expect(state.machine).toMatchObject({ machine: "mac" });
		state = reduce(state, { type: "opened", conversationId: 7, kind: "thread", title: "t" });
		expect(state.machine).toBeNull();
	});
});

describe("media tagged with its machine", () => {
	it("reads the machine and the path from a tagged embed, and nothing from an untagged one", () => {
		expect(machineMedia("/file?runner=box&path=%2Fhome%2Fme%2Fshot.png")).toEqual({ runner: "box", path: "/home/me/shot.png" });
		expect(machineMedia("/file?path=%2Ftmp%2Fa.png")).toBeUndefined();
		expect(machineMedia("https://example.com/a.png")).toBeUndefined();
	});
});

describe("Usage by machine", () => {
	const totals = { calls: 3, input: 3000, output: 300, cacheRead: 0, cacheWrite: 0, cost: 0, listCost: 0.3 };
	const report = { total: totals, models: [{ model: "openai/gpt-6.1-sol", ...totals }], days: ["2026-12-01"], daily: [], sources: [], machines: [{ machine: "box", ...totals, calls: 2, listCost: 0.2 }, { machine: "mac", ...totals, calls: 1, listCost: 0.1 }], since: null, countedDays: 1 };

	it("lists what each machine relayed, by its name, only with several machines", () => {
		const lead = document.createElement("div");
		const rail = document.createElement("div");
		renderUsage(lead, rail, report, { days: 30, metric: "cost", day: "2026-12-01" }, undefined, usageMachineNamer([MAC, LINUX]));
		const section = [...rail.querySelectorAll("section")].find((s) => s.textContent?.includes("By machine"));
		expect([...(section?.querySelectorAll("tbody tr") ?? [])].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent))).toEqual([
			["Linux box", "2", "3.3k", "", "≈ $0.20", ""],
			["Mac", "1", "3.3k", "", "≈ $0.10", ""],
		]);
		expect(lead.querySelector(".usage-note")?.textContent).toContain("your machines' own logins");
		// One machine of the user's: no such table, and the note says the Mac as before.
		const alone = document.createElement("div");
		const aloneRail = document.createElement("div");
		renderUsage(alone, aloneRail, report, { days: 30, metric: "cost", day: "2026-12-01" }, undefined, usageMachineNamer([MAC, CLOUD]));
		expect(aloneRail.textContent).not.toContain("By machine");
		expect(alone.querySelector(".usage-note")?.textContent).toContain("your Mac's own login");
	});
});

describe("pt machines", () => {
	const rows = [MAC, LINUX, OFFICE, CLOUD];

	it("reads its subcommands", () => {
		expect(parseMachines([])).toEqual({ kind: "list" });
		expect(parseMachines(["primary", "Linux", "box"])).toEqual({ kind: "primary", machine: "Linux box" });
		expect(parseMachines(["move", "office", "--yes"])).toEqual({ kind: "move", machine: "office", yes: true });
		expect(() => parseMachines(["move"])).toThrow(/usage: pt/);
		expect(() => parseMachines(["toaster"])).toThrow(/usage: pt/);
	});

	it("lists each machine with its state and marks, a * on the chat's", () => {
		expect(machineLines(rows, { ...VIEW, work: "box" }, NOW)).toEqual([
			"  Mac (mac)  online  primary, macOS",
			"* Linux box (box)  asleep  Linux, last seen 3h ago",
			"  Office PC (office)  online  restricted, Windows (WSL)",
			"  Cloud (cloud)  online",
		]);
		expect(chatMachineLine(rows, { ...VIEW, machine: "cloud", home: "box", work: "box", why: "asleep" })).toBe("this chat's tools run on the cloud machine (Linux box is asleep)");
	});

	it("finds a machine as use_machine does, and says what a move answered", () => {
		expect(findMachine(rows, "LINUX BOX")?.runnerId).toBe("box");
		expect(findMachine(rows, "office-pc")?.runnerId).toBe("office");
		expect(findMachine(rows, "primary")?.runnerId).toBe("mac");
		expect(findMachine(rows, "toaster")).toBeUndefined();
		expect(moveText({ ask: { what: "Move this chat to Linux box?", detail: "Files don't move." } }, "Linux box", "pt machines move box --yes")).toBe("Move this chat to Linux box?\nFiles don't move.\nTo move it, run again with --yes: pt machines move box --yes");
		expect(moveText({ moved: "box" }, "Linux box", "")).toBe("moved: this chat uses Linux box from its next run");
		expect(moveText({ handoff: true }, "Mac", "")).toContain("asked the agent to move this chat to Mac");
	});
});
