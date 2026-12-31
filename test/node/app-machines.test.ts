// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { chatMachineLine, findMachine, machineLines, moveText, parseMachines, placeNamed, StatusLines } from "../../cli/machines.ts";
import { machineMedia } from "../../public/app/lib/markdown.ts";
import { answerPath, emptyState, loginTitle, machineLabel, reduce, viaWords } from "../../public/app/state.js";
import { canMove, chipText, currentPlace, deriveMachines, placeOptions, projectMachines, showsMachineChip, usageMachineNamer, versionLabel, wherePlaces } from "../../public/app/ui/machines/machines.ts";
import { renderUsage } from "../../public/app/usage.js";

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

/** The chat's sheet: its places, and whether Move can be pressed for one. */
const places = (runners: Parameters<typeof wherePlaces>[0], machine: Parameters<typeof currentPlace>[0]) => wherePlaces(runners, machine, { session: machine.session === true });
const movable = (runners: Parameters<typeof wherePlaces>[0], machine: Parameters<typeof currentPlace>[0], picked: string | undefined) => canMove(places(runners, machine), currentPlace(machine), picked);

/** A state as the app holds it after a snapshot and the chat's `machine` frame. */
function stateWith(runners: object[], machine: object | null = VIEW) {
	const state = reduce(emptyState(), { type: "snapshot", conversationId: 1, snapshot: { type: "snapshot", entries: [], agent: { model: { provider: "openai", modelId: "gpt-6.1-sol" } } }, truncated: 0, runners, choices: CHOICES });
	return machine === null ? state : reduce(state, { type: "machine", conversationId: 1, machine });
}

describe("the runners list", () => {
	it("reads as it did with one Mac and the cloud machine", () => {
		expect(deriveMachines([MAC, CLOUD], true, NOW)).toEqual([
			{ id: "mac", name: "Mac", hostname: "MacBook-Pro", state: "online", label: "online" },
			{ id: "cloud", name: "Sandbox", hostname: "cloud", state: "online", label: "online" },
		]);
	});

	it("with several machines, says which is primary or Restricted, each one's platform, and when one asleep was last seen (omitting never-connected)", () => {
		const never = { runnerId: "new", hostname: "new", name: "New one", online: false, models: [], state: "never" as const };
		expect(deriveMachines([MAC, LINUX, OFFICE, never, CLOUD], true, NOW)).toEqual([
			{ id: "mac", name: "Mac", hostname: "MacBook-Pro", state: "online", label: "online", primary: true, platform: "macOS" },
			{ id: "box", name: "Linux box", hostname: "box.lan", state: "offline", label: "asleep", platform: "Linux", seen: "last seen 3h ago" },
			{ id: "office", name: "Office PC", hostname: "OFFICE-PC", state: "online", label: "online", restricted: true, platform: "Windows (WSL)" },
			{ id: "cloud", name: "Sandbox", hostname: "cloud", state: "online", label: "online" },
		]);
		expect(machineLabel([MAC, LINUX], "box")).toBe("Linux box");
		expect(machineLabel([{ ...MAC, name: "Studio" }], "mac")).toBe("Studio");
		expect(machineLabel([MAC], "mac")).toBe("Mac");
	});
});

describe("the machine chip and sheet", () => {
	it("shows a chip wherever there is a place besides Auto, saying Auto and where that is now, or the machine used", () => {
		expect(showsMachineChip([MAC, CLOUD], VIEW)).toBe(true);
		expect(showsMachineChip([], VIEW)).toBe(true);
		expect(showsMachineChip([MAC, LINUX, CLOUD], VIEW)).toBe(true);
		expect(showsMachineChip([], { ...VIEW, cloud: undefined })).toBe(false);
		expect(showsMachineChip([{ ...LINUX, state: "never" }], { ...VIEW, cloud: undefined })).toBe(false);
		expect(showsMachineChip([MAC, LINUX, CLOUD], null)).toBe(false);
		expect(chipText([MAC, LINUX], VIEW)).toEqual({ name: "Auto", note: "Mac", state: "online" });
		expect(chipText([MAC, LINUX], { ...VIEW, pref: "pin" })).toEqual({ name: "Mac", state: "online" });
		expect(chipText([{ ...MAC, online: false }], { ...VIEW, machine: "cloud", why: "asleep" })).toEqual({ name: "Auto", note: "Sandbox", state: "online" });
		expect(chipText([{ ...MAC, online: false }], { ...VIEW, why: "offline" })).toEqual({ name: "Auto", note: "Mac asleep", state: "offline" });
		expect(chipText([MAC, LINUX], { ...VIEW, machine: "cloud", home: "box", work: "box", why: "asleep", pref: "pin" })).toEqual({ name: "Sandbox", note: "Linux box asleep", state: "online" });
	});

	it("has the sandbox's state on the chip of a chat that uses it", () => {
		const there = { ...VIEW, machine: "cloud", home: "cloud", work: "cloud", pref: "pin" as const };
		const chip = (state: "ready" | "asleep" | "starting" | "restoring" | "failed") => chipText([MAC], { ...there, sandbox: { state } });
		expect(chip("ready")).toEqual({ name: "Sandbox", state: "online" });
		expect(chip("asleep")).toEqual({ name: "Sandbox", note: "asleep", state: "offline" });
		expect(chip("starting")).toEqual({ name: "Sandbox", note: "starting", state: "starting" });
		expect(chip("restoring")).toEqual({ name: "Sandbox", note: "restoring", state: "starting" });
		expect(chip("failed")).toEqual({ name: "Sandbox", note: "didn't start", state: "failed" });
		expect(chipText([{ ...MAC, online: false }], { ...VIEW, machine: "cloud", why: "asleep", sandbox: { state: "starting" } })).toEqual({ name: "Auto", note: "Sandbox starting", state: "starting" });
	});

	it("is Auto for an agent set to the cloud, and offers it as the way back from a machine", () => {
		const there = { ...VIEW, machine: "cloud.workspace", home: "cloud.workspace", work: "cloud.workspace", place: "cloud" as const };
		expect(chipText([MAC, LINUX], there)).toEqual({ name: "Auto", state: "online" });
		expect(currentPlace(there)).toBe("auto");
		expect(places([MAC, LINUX, CLOUD], there)[0]).toMatchObject({ id: "auto", name: "Auto", detail: "Cloud first. Uses a machine or the sandbox when needed." });
		expect(places([], { ...there, cloud: undefined })[0]!.detail).toBe("Works in the cloud.");
		const moved = { ...VIEW, pref: "pin" as const, place: "cloud" as const };
		expect(currentPlace(moved)).toBe("runner:mac");
		expect(movable([MAC, LINUX, CLOUD], moved, "auto")).toBe(true);
		expect([showsMachineChip([MAC], there), showsMachineChip([], { ...there, cloud: true }), showsMachineChip([], { ...there, cloud: undefined }), showsMachineChip([MAC], VIEW)]).toEqual([true, true, false, true]);
	});

	it("offers Auto, the runners (awake first, by name) and the sandbox, and refuses a Restricted one to a coding session", () => {
		const options = places([MAC, LINUX, OFFICE, CLOUD], VIEW);
		expect(options.map((o) => [o.id, o.group, o.name, o.detail, o.disabled ?? ""])).toEqual([
			["auto", "auto", "Auto", "Mac while it's awake, else the sandbox.", ""],
			["runner:mac", "runner", "Mac", "Online", ""],
			["runner:office", "runner", "Office PC", "Online, Restricted", ""],
			["runner:box", "runner", "Linux box", "Asleep", ""],
			["sandbox", "sandbox", "Sandbox", "Ready", ""],
		]);
		// A chat with no machine of its own is on Auto: the default machine's own row can be picked, to put the chat on it.
		expect(currentPlace(VIEW)).toBe("auto");
		expect(movable([MAC, LINUX, CLOUD], VIEW, "runner:mac")).toBe(true);
		const pinned = { ...VIEW, pref: "pin" as const };
		expect(currentPlace(pinned)).toBe("runner:mac");
		expect(movable([MAC, LINUX, CLOUD], pinned, "auto")).toBe(true);
		const onSession = { ...VIEW, session: true as const };
		const session = places([MAC, LINUX, OFFICE, CLOUD], onSession);
		expect(session.map((o) => o.id)).toEqual(["runner:mac", "runner:office", "runner:box", "sandbox"]);
		expect(currentPlace(onSession)).toBe("runner:mac");
		expect(session.find((o) => o.id === "runner:office")).toMatchObject({ disabled: "Restricted: no GitHub for a coding session", settings: true });
		// One whose sandbox never came up has no checkout to stay with: Auto too.
		const failed = { ...onSession, machine: "cloud", home: "cloud", work: "cloud", pref: "pin" as const, sandbox: { state: "failed" as const, at: 1, reason: "no capacity" } };
		expect(places([MAC], failed)[0]!.id).toBe("auto");
		expect(places([MAC], { ...failed, handoff: true as const })[0]!.id).toBe("runner:mac");
		const locked = places([MAC, LINUX, CLOUD], { ...VIEW, machine: "cloud", work: "cloud", why: "project", locked: "project" });
		expect(locked.every((o) => o.disabled === "A project is open")).toBe(true);
		expect(places([MAC, LINUX], { ...VIEW, cloud: undefined }).map((o) => o.id)).toEqual(["auto", "runner:mac", "runner:box"]);
		expect(places([MAC, LINUX], { ...VIEW, cloud: undefined })[0]?.detail).toBe("Mac while it's awake.");
	});

	it("lists the sandbox in every state, pickable", () => {
		const row = (state: "ready" | "asleep" | "starting" | "restoring" | "failed") => places([MAC], { ...VIEW, sandbox: { state } }).at(-1);
		expect((["ready", "asleep", "starting", "restoring", "failed"] as const).map((state) => [row(state)!.detail, row(state)!.disabled])).toEqual([
			["Ready", undefined],
			["Asleep, starts in 2 to 3 minutes", undefined],
			["Starting, 2 to 3 minutes", undefined],
			["Restoring its files", undefined],
			["Last start failed", undefined],
		]);
		// No word of it yet, nor a runner of its own connected.
		expect(places([MAC], VIEW).at(-1)).toMatchObject({ detail: "Starts when needed" });
	});

	it("leaves out a runner that never connected, unless the chat is on it", () => {
		const never = { ...LINUX, state: "never" as const };
		expect(places([MAC, never], VIEW).map((o) => o.id)).toEqual(["auto", "runner:mac", "sandbox"]);
		expect(places([MAC, never], { ...VIEW, machine: "cloud", home: "box", work: "box", pref: "pin" }).map((o) => o.id)).toContain("runner:box");
	});
});

describe("the places of something not made yet", () => {
	it("offers a new chat Auto as its agent is set, and any runner", () => {
		const auto = (place?: string) => wherePlaces([MAC, LINUX], undefined, { session: false, ...(place !== undefined && { place }) })[0]!.detail;
		expect([auto(), auto("cloud"), auto(""), auto("box")]).toEqual([
			"Cloud first. Uses a machine or the sandbox when needed.",
			"Cloud first. Uses a machine or the sandbox when needed.",
			"Mac while it's awake, else the sandbox.",
			"Linux box while it's awake, else the sandbox.",
		]);
		expect(wherePlaces([MAC, LINUX], undefined, { session: false }).every((o) => o.disabled === undefined)).toBe(true);
		expect(wherePlaces([], undefined, { session: false }).map((o) => [o.id, o.detail])).toEqual([
			["auto", "Cloud first. Uses the sandbox when needed."],
			["sandbox", "Starts when needed"],
		]);
		expect(wherePlaces([MAC], undefined, { session: false, sandbox: false }).map((o) => o.id)).toEqual(["auto", "runner:mac"]);
	});

	it("offers a new session Auto, and only a runner awake that can hold its checkout", () => {
		const old = { ...LINUX, runnerId: "old", name: "Old", needsUpdate: true as const };
		const options = wherePlaces([{ ...MAC, canHostSessions: false }, LINUX, OFFICE, old], undefined, { session: true, sandbox: { state: "asleep" } });
		expect(options.map((o) => [o.id, o.disabled ?? "", o.settings ?? false])).toEqual([
			["auto", "", false],
			["runner:mac", "No folder for coding sessions", true],
			["runner:office", "Restricted: no GitHub for a coding session", true],
			["runner:box", "Asleep", false],
			["runner:old", "Needs update", true],
			["sandbox", "", false],
		]);
		expect(options[0]!.detail).toBe("Uses the sandbox.");
		// The project has a folder of its own there.
		const granted = wherePlaces([{ ...MAC, canHostSessions: false }], undefined, { session: true, unfit: [] });
		expect(granted.map((o) => o.disabled)).toEqual([undefined, undefined, undefined]);
		expect(granted[0]!.detail).toBe("Mac while it's awake, else the sandbox.");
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
			"  Mac (mac)  online  default, macOS",
			"* Linux box (box)  asleep  Linux, last seen 3h ago",
			"  Office PC (office)  online  restricted, Windows (WSL)",
			"  Sandbox (cloud)  online",
		]);
		expect(chatMachineLine(rows, { ...VIEW, machine: "cloud", home: "box", work: "box", why: "asleep" })).toBe("this chat's tools run in the sandbox (Linux box is asleep)");
	});

	it("finds a machine as use_machine does, and says what a move answered", () => {
		expect(findMachine(rows, "LINUX BOX")?.runnerId).toBe("box");
		expect(findMachine(rows, "office-pc")?.runnerId).toBe("office");
		expect(findMachine(rows, "primary")?.runnerId).toBe("mac");
		expect(findMachine(rows, "toaster")).toBeUndefined();
		// As the list names it, unless a runner has that name.
		expect(findMachine(rows, "Sandbox")?.runnerId).toBe("cloud");
		expect(findMachine([...rows, { runnerId: "sb", name: "sandbox" }], "sandbox")?.runnerId).toBe("sb");
		expect([placeNamed("Cloud", true), placeNamed("auto", true), placeNamed("auto", false), placeNamed("mac", true)]).toEqual([
			{ runnerId: "cloud", name: "the sandbox" },
			{ runnerId: "cloud.workspace", name: "the cloud" },
			{ runnerId: "auto", name: "the default machine" },
			undefined,
		]);
		expect(placeNamed("auto", false, "Raspberry")).toEqual({ runnerId: "auto", name: "Raspberry" });
		expect(moveText({ ask: { what: "Move this chat to Linux box?", detail: "Files don't move." } }, "Linux box", "pt machines move box --yes")).toBe("Move this chat to Linux box?\nFiles don't move.\nTo move it, run again with --yes: pt machines move box --yes");
		expect(moveText({ moved: "box" }, "Linux box", "")).toBe("moved: this chat uses Linux box from its next run");
		expect(moveText({ handoff: true }, "Mac", "")).toContain("asked the agent to move this chat to Mac");
	});
});

describe("review fixes (PR #318)", () => {
	it("shows no phantom Mac when no local machine has ever connected (Cloud alone)", () => {
		expect(deriveMachines([{ ...LINUX, online: true }, CLOUD], true, NOW).map((m) => [m.id, m.label])).toEqual([
			["box", "online"],
			["cloud", "online"],
		]);
		expect(deriveMachines([CLOUD], true, NOW).map((m) => [m.id, m.label])).toEqual([["cloud", "online"]]);
		expect(deriveMachines([], true, NOW).map((m) => [m.id, m.label])).toEqual([["cloud", "asleep"]]);
	});

	it("says an approved fallback is instead of the chat's machine once that one wakes, not that it sleeps", () => {
		const fallback = { ...VIEW, machine: "box", home: "mac", work: "box", why: "fallback", pref: "fallback" as const };
		const awakeBox = { ...LINUX, online: true };
		expect(chipText([{ ...MAC, online: false }, awakeBox], fallback)).toEqual({ name: "Linux box", note: "Mac asleep", state: "online" });
		expect(chipText([MAC, awakeBox], fallback)).toEqual({ name: "Linux box", note: "instead of Mac", state: "online" });
		expect(chatMachineLine([{ ...MAC, online: false }, awakeBox], fallback)).toBe("this chat's tools run on Linux box (Mac is asleep)");
		expect(chatMachineLine([MAC, awakeBox], fallback)).toBe("this chat's tools run on Linux box (instead of Mac)");
		// An open project keeps the chat on the cloud machine while its own is awake: that is why, not a machine asleep.
		expect(chatMachineLine([MAC, awakeBox, CLOUD], { ...VIEW, machine: "cloud", why: "project", locked: "project" })).toBe("this chat's tools run in the sandbox (a project is open)");
	});

	it("offers no free move to a Restricted machine when none is Personal", () => {
		const options = places([{ ...MAC, primary: false, restricted: true }, OFFICE, CLOUD], { ...VIEW, machine: "office", home: "office", work: "office", pref: "pin" });
		// Auto has none to follow, so it isn't a way around the question a named one asks.
		expect(options.map((o) => [o.id, o.disabled ?? ""])).toEqual([
			["auto", "No machine to follow"],
			["runner:mac", ""],
			["runner:office", ""],
			["sandbox", ""],
		]);
	});

	it("gives an agent that runs nothing on a machine no chip, nor anything to pick", () => {
		const tools = { ...VIEW, locked: "tools" as const };
		expect(showsMachineChip([MAC, LINUX, CLOUD], tools)).toBe(false);
		expect(places([MAC, LINUX, CLOUD], tools).every((o) => o.disabled === "This agent has no files and shell tools")).toBe(true);
		expect(chatMachineLine([MAC, LINUX], tools)).toBe("this agent has no files and shell tools, so it isn't moved");
	});

	it("reads the machines it is given, not the last listed, for the relay's words", () => {
		// The last runners listed had several machines.
		stateWith([MAC, LINUX, CLOUD]);
		expect(viaWords("mac", [MAC, CLOUD])).toBe("via Mac");
		expect(loginTitle("mac", [MAC, CLOUD], "Claude Sonnet 5.5")).toBe("your ChatGPT login on the Mac; while the Mac can't, Claude Sonnet 5.5 answers");
		const one = { ...emptyState(), choices: [{ ...CHOICES[0], signIn: { state: "signed-out" } }, CHOICES[1]], agent: { model: { provider: "openai", modelId: "gpt-6.1-sol" } }, runners: [MAC, CLOUD], machine: { ...VIEW, relay: { "openai/gpt-6.1-sol": null } } } as never;
		expect(answerPath(one)).toMatchObject({ why: "you're signed out of ChatGPT in pi on the Mac", until: "until you sign in to ChatGPT again on the Mac (run `pi` and log in)" });
		expect(answerPath(one)).not.toHaveProperty("said");
		stateWith([MAC, CLOUD]);
	});

	it("shows a project's other clones once a machine, and only on machines awake now", () => {
		const clone = { path: "~/src/app", github: "me/app", changes: [] };
		const git = {
			machine: "mac-host",
			runnerId: "mac",
			repos: [clone],
			github: [],
			others: [
				{ runnerId: "box", name: "Linux box", repos: [clone, { ...clone, path: "~/src/app-2" }] },
				{ runnerId: "office", name: "Office PC", repos: [clone] },
			],
		};
		const awakeBox = { ...LINUX, online: true };
		expect(projectMachines("me/app", git, [MAC, awakeBox, OFFICE], true)).toEqual({ local: MAC, elsewhere: [{ runnerId: "box", name: "Linux box" }, { runnerId: "office", name: "Office PC" }] });
		// The box went to sleep since /git was read, and the Mac /git read is asleep too: neither is active.
		expect(projectMachines("me/app", git, [{ ...MAC, online: false }, LINUX, OFFICE], true)).toEqual({ local: undefined, elsewhere: [{ runnerId: "office", name: "Office PC" }] });
		expect(projectMachines("me/app", git, [MAC, awakeBox, OFFICE], false)).toEqual({ local: undefined, elsewhere: [] });
	});

	it("prints a chat's status line in pt once its machine is known, and again when its machine frame changes it", () => {
		const lines = new StatusLines();
		// Several machines: the snapshot's line waits for the machine frame.
		expect(lines.shown("2 of your machines online · GPT", false)).toBeUndefined();
		expect(lines.machine("on Mac · GPT via Mac")).toBe("on Mac · GPT via Mac");
		// The same frame again prints nothing; one that moves the chat does, after runners printed the old place.
		expect(lines.machine("on Mac · GPT via Mac")).toBeUndefined();
		expect(lines.printed("on Mac · GPT via Mac")).toBe("on Mac · GPT via Mac");
		expect(lines.machine("on Linux box · GPT via Linux box")).toBe("on Linux box · GPT via Linux box");
		// A server that never sends it: the line owed, late; one printed already isn't again.
		expect(lines.shown("x", false)).toBeUndefined();
		expect(lines.late("x")).toBe("x");
		expect(lines.late("x")).toBeUndefined();
		expect(lines.shown("Mac online (MacBook-Pro) · GPT via Mac", true)).toBe("Mac online (MacBook-Pro) · GPT via Mac");
	});
});

describe("review fixes, round 2 (PR #318)", () => {
	it("keeps the sheet's Move off for a pick that stopped being offered while the sheet was open", () => {
		const view = { ...VIEW, machine: "cloud", home: "mac", work: "cloud", why: "kept", pref: "pin" as const };
		const awakeBox = { ...LINUX, online: true };
		expect(movable([MAC, awakeBox, CLOUD], view, "runner:box")).toBe(true);
		expect(movable([MAC, LINUX, CLOUD], { ...view, handoff: true }, "runner:box")).toBe(false);
		expect(movable([MAC, awakeBox, CLOUD], { ...view, locked: "project" }, "runner:box")).toBe(false);
		expect(movable([MAC, awakeBox, CLOUD], view, "sandbox")).toBe(false);
		expect(movable([MAC, awakeBox, CLOUD], view, undefined)).toBe(false);
	});

	it("marks no machine as the chat's in pt for an agent that runs nothing on one", () => {
		expect(machineLines([MAC, CLOUD], { ...VIEW, locked: "tools" }, NOW)).toEqual(["  Mac (mac)  online  default, macOS", "  Sandbox (cloud)  online"]);
	});

	it("says a relayed model isn't relayed, not that the machines sleep, when every machine is Restricted", () => {
		const restricted = [{ ...MAC, restricted: true, models: [] }, OFFICE, CLOUD];
		const unrelayed = { ...VIEW, relay: { "openai/gpt-6.1-sol": null } };
		expect(answerPath(stateWith(restricted, unrelayed))).toMatchObject({ kind: "fallback", state: "not relayed", why: "your machines are all Restricted, and a Restricted machine doesn't relay" });
		// Asleep too: waking one wouldn't help.
		expect(answerPath(stateWith([{ ...MAC, restricted: true, online: false, models: [] }, { ...OFFICE, online: false }, CLOUD], unrelayed))).toMatchObject({ state: "not relayed" });
		stateWith([MAC, CLOUD]);
	});

	it("doesn't print pt's status line again for a machine frame that changes nothing but the run working", () => {
		const lines = new StatusLines();
		expect(lines.shown("Mac asleep · GPT → Claude (your Mac is asleep)", true)).toBeDefined();
		// The run went to the cloud machine and its fallback was written: the frame changed, the machine's words didn't.
		expect(lines.machine("Mac asleep · GPT → Claude (your Mac is asleep) · working")).toBeUndefined();
		expect(lines.machine("on Linux box · GPT via Linux box · working")).toBe("on Linux box · GPT via Linux box · working");
	});

	it("describes an unfit session machine accurately in the chip, sheet, and pt status line", () => {
		const unfitMac = { ...MAC, canHostSessions: false };
		const fitBox = { ...LINUX, online: true, canHostSessions: true };
		const onCloud = { ...VIEW, machine: "cloud", home: "mac", work: "mac", why: "unfit", session: true as const };
		expect(chipText([unfitMac, CLOUD], onCloud)).toEqual({ name: "Sandbox", note: "Mac has no checkout folder", state: "online" });
		expect(chatMachineLine([unfitMac, CLOUD], onCloud)).toBe("this chat's tools run in the sandbox (Mac has no checkout folder)");
		const onMac = { ...VIEW, machine: "mac", home: "mac", work: "mac", why: "unfit", pref: "pin" as const, session: true as const };
		expect(chipText([unfitMac, CLOUD], onMac)).toEqual({ name: "Mac", note: "no checkout folder", state: "online" });
		expect(chatMachineLine([unfitMac, CLOUD], onMac)).toBe("this chat's tools run on Mac (no checkout folder)");
		const sessionOpts = places([unfitMac, fitBox, CLOUD], onMac);
		expect(sessionOpts.find((o) => o.id === "runner:mac")?.disabled).toBe("No folder for coding sessions");
		expect(sessionOpts.find((o) => o.id === "runner:box")?.disabled).toBeUndefined();
		expect(sessionOpts.find((o) => o.id === "sandbox")?.disabled).toBeUndefined();
		const normalOpts = places([unfitMac, fitBox, CLOUD], { ...VIEW, machine: "mac", home: "mac", work: "mac" });
		expect(normalOpts.find((o) => o.id === "runner:mac")?.disabled).toBeUndefined();
		// When server explicitly sends `unfit: []` for a session (e.g. project has a granted localPath on Mac),
		// Mac stays enabled even though its generic `canHostSessions` is false.
		const projectLocalOpts = places([unfitMac, CLOUD], { ...onMac, unfit: [] });
		expect(projectLocalOpts.find((o) => o.id === "runner:mac")?.disabled).toBeUndefined();
	});
});

describe("a machine's version", () => {
	const OLD = { ...LINUX, version: "0.1.0", newVersion: "0.3.0", needsUpdate: true as const };

	it("is said with the newest release when it runs an older one, and not in the picker", () => {
		const runners = [{ ...MAC, version: "0.2.0", newVersion: "0.3.0" }, OLD, { ...OFFICE, version: "0.0.0-dev" }, { ...CLOUD, version: "0.2.0" }];
		expect(runners.map(versionLabel)).toEqual(["0.2.0 · 0.3.0 available", "0.1.0 · 0.3.0 available", "0.0.0-dev", "0.2.0"]);
		expect(places(runners, VIEW).map(({ id, detail }) => [id, detail])).toEqual([
			["auto", "Mac while it's awake, else the sandbox."],
			["runner:mac", "Online"],
			["runner:office", "Online, Restricted"],
			["runner:box", "Needs update"],
			["sandbox", "Ready"],
		]);
		// Its work can't be copied there, though it may well be awake.
		expect(places([MAC, OLD, CLOUD], { ...VIEW, handoff: true }).find((option) => option.id === "runner:box")?.disabled).toBe("Needs update");
	});

	it("needs an update in the Machines list, with one machine or several, and only while the app is connected", () => {
		expect(deriveMachines([{ ...OLD, name: "Mac", runnerId: "mac" }], true, NOW)).toEqual([expect.objectContaining({ id: "mac", state: "offline", label: "Needs update", seen: "Needs update" })]);
		expect(deriveMachines([MAC, OLD], true, NOW)[1]).toMatchObject({ state: "offline", label: "Needs update", seen: "Needs update" });
		expect(deriveMachines([MAC, OLD], false, NOW)[1]).toMatchObject({ state: "unknown", label: "checking" });
	});

	it("is why the chat's tools run elsewhere, not sleep", () => {
		const elsewhere = { ...VIEW, machine: "cloud", home: "box", work: "box", why: "asleep", pref: "pin" as const };
		expect(chipText([MAC, OLD, CLOUD], elsewhere)).toEqual({ name: "Sandbox", note: "Linux box needs update", state: "online" });
		expect(chipText([MAC, OLD, CLOUD], { ...elsewhere, machine: "box", why: "offline" })).toEqual({ name: "Linux box", note: "needs update", state: "offline" });
		expect(chatMachineLine([MAC, OLD, CLOUD], elsewhere)).toBe("this chat's tools run in the sandbox (Linux box needs an update)");
	});

	it("is in `pt machines`", () => {
		expect(machineLines([{ ...MAC, version: "0.3.0" }, OLD, CLOUD], undefined, NOW)).toEqual([
			"  Mac (mac)  online  default, macOS, 0.3.0",
			"  Linux box (box)  needs update  Linux, 0.1.0 (0.3.0 available: pt update)",
			"  Sandbox (cloud)  online",
		]);
	});
});

describe("where an agent works", () => {
	it("offers the cloud, the primary, and each machine by name once there are several", () => {
		expect(placeOptions([CLOUD], "")).toEqual([["cloud", "Auto"], ["", "Default machine (none paired)"]]);
		expect(placeOptions([MAC, CLOUD], "").map(([id]) => id)).toEqual(["cloud", ""]);
		const several = placeOptions([MAC, LINUX, CLOUD], LINUX.runnerId);
		expect(several.map(([id]) => id)).toEqual(["cloud", "", MAC.runnerId, LINUX.runnerId]);
		expect(placeOptions([MAC, CLOUD], "gone").at(-1)).toEqual(["gone", "A machine that is gone"]);
	});

	it("has Auto follow the machine its agent is set to", () => {
		const options = places([MAC, LINUX, CLOUD], { ...VIEW, pref: "primary", own: LINUX.runnerId });
		expect(options[0]).toMatchObject({ id: "auto" });
		expect(options[0]!.detail).toContain(placeOptions([MAC, LINUX], LINUX.runnerId).at(-1)![1]);
	});
});
