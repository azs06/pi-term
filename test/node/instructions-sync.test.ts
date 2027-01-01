import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { InstructionsWatch } from "../../runner/instructions.ts";
import { dropConflict, instructionsConflicts, instructionsReplaced, isPartial, readInstructions, setInstructions, storeInstructions } from "../../src/instructions.ts";
import { type InstructionsFrame, INSTRUCTIONS_FILE, instructionsHash, MAX_INSTRUCTIONS_CHARS } from "../../src/runner/protocol.ts";

// The standing instructions: the server's copy is the one of record (src/instructions.ts), each machine keeps it as a
// file (runner/instructions.ts). Here the real code of both, joined as the AgentDO joins them.

function kvStore() {
	const map = new Map<string, unknown>();
	return {
		get: (key: string) => map.get(key),
		put: (key: string, value: unknown) => void map.set(key, structuredClone(value)),
		delete: (key: string) => map.delete(key),
		list: ({ prefix = "" }: { prefix?: string } = {}) => [...map].filter(([key]) => key.startsWith(prefix)),
	} as unknown as SyncKvStorage;
}

let dir: string;
let kv: SyncKvStorage;
let machines: Map<string, { watch: InstructionsWatch; file: string; online: boolean; old: boolean }>;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "instructions-sync-"));
	kv = kvStore();
	machines = new Map();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** As AgentDO.sendInstructions: the server's copy to the connected machines new enough to take it. */
function sendDown({ only, except }: { only?: string; except?: string } = {}) {
	const kept = readInstructions(kv);
	const text = kept?.text ?? "";
	for (const [id, machine] of machines) {
		if ((only !== undefined && id !== only) || id === except || !machine.online || machine.old) continue;
		if (isPartial(kept) && id !== kept?.runnerId) continue;
		machine.watch.apply({ type: "instructions-set", text, hash: instructionsHash(text) }, (frame) => report(id, frame));
	}
}
function report(id: string, frame: InstructionsFrame) {
	const sent = machines.get(id)!.old ? { type: frame.type, text: frame.text, mtime: frame.mtime } : frame;
	if (machines.get(id)!.old && frame.missing) return;
	const { changed, send } = storeInstructions(kv, id, sent as InstructionsFrame);
	if (send) sendDown({ only: id });
	if (changed) sendDown({ except: id });
}
function machine(id: string, { old = false } = {}) {
	const home = join(dir, id);
	const file = join(home, "workspace", INSTRUCTIONS_FILE);
	const watch = new InstructionsWatch(join(home, "workspace"), { check: () => undefined }, () => {}, join(home, "state", "instructions-base"));
	machines.set(id, { watch, file, online: true, old });
	return {
		file,
		/** What the runner does on connect and after any change. */
		check: () => machines.get(id)!.online && watch.check((frame) => report(id, frame)),
		edit: (text: string) => {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, text);
		},
		read: () => (existsSync(file) ? readFileSync(file, "utf8") : undefined),
		offline: () => void (machines.get(id)!.online = false),
		online: () => {
			machines.get(id)!.online = true;
			watch.reset();
			watch.check((frame) => report(id, frame));
		},
	};
}
const server = () => readInstructions(kv)?.text;

it("takes a file edited by hand and gives it to the other machines", () => {
	const [mac, pi] = [machine("mac"), machine("pi")];
	mac.edit("- Answer briefly.");
	mac.check();
	pi.check();
	expect(server()).toBe("- Answer briefly.");
	expect(pi.read()).toBe("- Answer briefly.");
	// And the other way, from the version it was given.
	pi.edit("- Answer briefly.\n- In Bangla.");
	pi.check();
	expect(server()).toBe("- Answer briefly.\n- In Bangla.");
	expect(mac.read()).toBe("- Answer briefly.\n- In Bangla.");
	expect(instructionsConflicts(kv)).toEqual([]);
});

it("gives a change made in Settings to every machine, the offline one when it is back", () => {
	const [mac, pi] = [machine("mac"), machine("pi")];
	mac.edit("one");
	mac.check();
	pi.check();
	pi.offline();
	setInstructions(kv, "two", "app");
	sendDown();
	expect(mac.read()).toBe("two");
	expect(pi.read()).toBe("one");
	pi.online();
	expect(pi.read()).toBe("two");
	expect(server()).toBe("two");
});

it("overwrites neither side when both changed: the machine keeps its file, and the server keeps both", () => {
	const [mac, pi] = [machine("mac"), machine("pi")];
	mac.edit("one");
	mac.check();
	pi.check();
	pi.offline();
	pi.edit("one, as the pi has it");
	setInstructions(kv, "one, as Settings has it", "app");
	sendDown();
	pi.online();
	expect(pi.read()).toBe("one, as the pi has it");
	expect(server()).toBe("one, as Settings has it");
	expect(mac.read()).toBe("one, as Settings has it");
	expect(instructionsConflicts(kv)).toMatchObject([{ machine: "pi", text: "one, as the pi has it" }]);

	// `pt rules push` on the pi: its file stands, everywhere, and what it replaced is kept.
	setInstructions(kv, "one, as the pi has it", "pi");
	sendDown();
	expect(server()).toBe("one, as the pi has it");
	expect(mac.read()).toBe("one, as the pi has it");
	expect(instructionsConflicts(kv)).toEqual([]);
	expect(instructionsReplaced(kv).map((each) => each.text)).toEqual(["one, as Settings has it", "one"]);
	// The pi's next edit is one from the version it now has, not another conflict.
	pi.edit("one, as the pi has it, and more");
	pi.check();
	expect(server()).toBe("one, as the pi has it, and more");
	expect(instructionsConflicts(kv)).toEqual([]);
});

it("settles a conflict for the server's copy when the machine's file is made the same (pt rules pull)", () => {
	const mac = machine("mac");
	mac.edit("one");
	mac.check();
	mac.offline();
	mac.edit("mine");
	setInstructions(kv, "theirs", "app");
	mac.online();
	expect(instructionsConflicts(kv)).toHaveLength(1);
	mac.edit("theirs");
	mac.check();
	expect(instructionsConflicts(kv)).toEqual([]);
	mac.edit("theirs, then mine");
	mac.check();
	expect(server()).toBe("theirs, then mine");
});

it("puts back a file that was deleted, and never empties the server for it", () => {
	const mac = machine("mac");
	mac.edit("keep me");
	mac.check();
	rmSync(mac.file);
	mac.check();
	expect(server()).toBe("keep me");
	expect(mac.read()).toBe("keep me");
	// Emptied on purpose is an edit like any other.
	mac.edit("");
	mac.check();
	expect(server()).toBe("");
});

it("gives a new machine the server's copy, and takes the first machine's file when the server has none", () => {
	const mac = machine("mac");
	mac.check();
	expect(mac.read()).toBeUndefined();
	setInstructions(kv, "from Settings", "app");
	const pi = machine("pi");
	pi.check();
	expect(pi.read()).toBe("from Settings");
	mac.online();
	expect(mac.read()).toBe("from Settings");
});

it("keeps what a machine had across a restart of its runner", () => {
	const mac = machine("mac");
	mac.edit("one");
	mac.check();
	// A new process: only the files are left.
	const again = machine("mac");
	again.offline();
	setInstructions(kv, "two", "app");
	again.online();
	expect(again.read()).toBe("two");
});

it("sends the beginning of a too-long file to no other machine", () => {
	const [mac, pi] = [machine("mac"), machine("pi")];
	pi.edit("short");
	pi.check();
	mac.check();
	const long = "x".repeat(MAX_INSTRUCTIONS_CHARS + 500);
	mac.edit(long);
	mac.check();
	expect(readInstructions(kv)).toMatchObject({ partial: true });
	expect(pi.read()).toBe("short");
	expect(mac.read()).toBe(long);
	expect(() => setInstructions(kv, long, "app")).toThrow("16000 characters at most");
});

it("goes on deciding by time for a machine whose runner is from before", () => {
	const [old, mac] = [machine("probook", { old: true }), machine("mac")];
	mac.edit("one");
	mac.check();
	old.edit("from the old runner");
	// Decided by the file's time against when the server took the last: written in the same instant, a file's time can
	// read a little earlier than the clock's, so this one is plainly later.
	utimesSync(old.file, new Date(), new Date(Date.now() + 2_000));
	old.check();
	expect(server()).toBe("from the old runner");
	// The new machine is given it; the old one is never sent anything.
	expect(mac.read()).toBe("from the old runner");
	setInstructions(kv, "from Settings", "app");
	sendDown();
	expect(old.read()).toBe("from the old runner");
	expect(mac.read()).toBe("from Settings");
});

it("keeps instructions cleared in Settings cleared when a machine comes back with the old file", () => {
	const [mac, pi] = [machine("mac"), machine("pi")];
	mac.edit("one");
	mac.check();
	pi.check();
	pi.offline();
	setInstructions(kv, "", "app");
	sendDown();
	pi.online();
	expect(server()).toBe("");
	expect(pi.read()).toBe("");
	expect(mac.read()).toBe("");
});

it("takes a second edit made before the machine heard its first was taken, with no conflict", () => {
	// The machine's reports as it sends them when the server's answer to the first hasn't arrived: both from "one".
	storeInstructions(kv, "mac", { type: "instructions", text: "one", mtime: 1, base: "" });
	const base = instructionsHash("one");
	expect(storeInstructions(kv, "mac", { type: "instructions", text: "two", mtime: 2, base })).toMatchObject({ changed: true });
	expect(storeInstructions(kv, "mac", { type: "instructions", text: "three", mtime: 3, base })).toMatchObject({ changed: true });
	expect(server()).toBe("three");
	expect(instructionsConflicts(kv)).toEqual([]);
	// Not when the server's changed in between: that is both changed.
	setInstructions(kv, "from the app", "app");
	expect(storeInstructions(kv, "mac", { type: "instructions", text: "four", mtime: 4, base })).toEqual({ changed: false, send: false });
	expect(instructionsConflicts(kv).map((c) => c.text)).toEqual(["four"]);
});

it("doesn't list a dismissed version again until that file changes", () => {
	const mac = machine("mac");
	mac.edit("one");
	mac.check();
	mac.offline();
	setInstructions(kv, "two", "app");
	mac.edit("one, mine");
	mac.online();
	expect(instructionsConflicts(kv)).toHaveLength(1);
	dropConflict(kv, "mac");
	mac.offline();
	mac.online();
	expect(instructionsConflicts(kv)).toEqual([]);
	expect(mac.read()).toBe("one, mine");
	mac.edit("one, mine, more");
	mac.check();
	expect(instructionsConflicts(kv).map((c) => c.text)).toEqual(["one, mine, more"]);
});

it("never writes over a too-long file, whose end the server doesn't have", () => {
	const mac = machine("mac");
	const long = "x".repeat(MAX_INSTRUCTIONS_CHARS + 50);
	mac.edit(long);
	mac.check();
	setInstructions(kv, "short", "app");
	sendDown();
	expect(mac.read()).toBe(long);
	mac.offline();
	mac.online();
	expect(mac.read()).toBe(long);
});

it("gives a cut file from a runner that doesn't say so to no other machine", () => {
	const [old, pi] = [machine("old", { old: true }), machine("pi")];
	pi.check();
	old.edit("x".repeat(MAX_INSTRUCTIONS_CHARS + 50));
	old.check();
	expect(isPartial(readInstructions(kv))).toBe(true);
	sendDown();
	expect(pi.read()).toBeUndefined();
});

it("writes the server's copy through no link left where its temporary file might go", () => {
	const mac = machine("mac");
	mac.edit("one");
	mac.check();
	const victim = join(dir, "victim");
	writeFileSync(victim, "untouched");
	symlinkSync(victim, `${mac.file}.part`);
	setInstructions(kv, "two", "app");
	sendDown();
	expect(mac.read()).toBe("two");
	expect(readFileSync(victim, "utf8")).toBe("untouched");
});

// ---- pt rules (cli/instructions.ts)

it("pt finds this machine's file, refuses to push one that isn't there or is too long, and keeps what a pull replaces", async () => {
	const { fileToPush, instructionsPath, pairedId, pullInto } = await import("../../cli/instructions.ts");
	expect(instructionsPath({}, "/home/ada")).toBe(`/home/ada/workspace/${INSTRUCTIONS_FILE}`);
	expect(instructionsPath({ PI_TERM_NOTES: "~/notes" }, "/home/ada")).toBe(`/home/ada/notes/${INSTRUCTIONS_FILE}`);
	expect(instructionsPath({ PI_TERM_NOTES: "/srv/notes" }, "/home/ada")).toBe(`/srv/notes/${INSTRUCTIONS_FILE}`);
	const file = join(dir, "workspace", INSTRUCTIONS_FILE);
	expect(() => fileToPush(file)).toThrow("nothing to push");
	expect(pullInto(file, "theirs")).toBeUndefined();
	expect(readFileSync(file, "utf8")).toBe("theirs");
	expect(fileToPush(file)).toBe("theirs");
	const kept = pullInto(file, "theirs, newer")!;
	expect(readFileSync(kept, "utf8")).toBe("theirs");
	expect(readFileSync(file, "utf8")).toBe("theirs, newer");
	expect(pullInto(file, "theirs, newer")).toBeUndefined();
	// A second pull's copy takes no earlier one's place.
	const second = pullInto(file, "newest")!;
	expect(second).not.toBe(kept);
	expect([readFileSync(kept, "utf8"), readFileSync(second, "utf8")]).toEqual(["theirs", "theirs, newer"]);
	writeFileSync(file, "x".repeat(MAX_INSTRUCTIONS_CHARS + 1));
	expect(() => fileToPush(file)).toThrow("16000 at most");
	expect(pairedId(dir)).toBeUndefined();
	writeFileSync(join(dir, "runner.json"), JSON.stringify({ id: "pi" }));
	expect(pairedId(dir)).toBe("pi");
});
