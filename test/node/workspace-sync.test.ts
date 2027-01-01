import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, renameSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SKIPPED_DIRS, VIDEO_EXTENSIONS } from "../../runner/media.ts";
import { type Passed, syncTiming, WorkspaceFolderSync, workspaceSyncChoice } from "../../runner/workspace-sync.ts";
import { INSTRUCTIONS_FILE, type WorkspaceSyncAnswer, type WorkspaceSyncAsk } from "../../src/runner/protocol.ts";
import { RESTORE_BATCH, type SyncFiles, type SyncRecords, WorkspaceSync } from "../../src/workspace/sync.ts";
import { byBytes, conflictCopy, contentHash, folded, looksBare, SYNC_EXTENSIONS, SYNC_FILE_BYTES, SYNC_MARKER, SYNC_NAME_BYTES, SYNC_PATH_BYTES, SYNC_PASS_FILES, SYNC_SKIPPED_DIRS, syncable } from "../../src/runner/protocol.ts";

// The workspace sync (docs/workspace-sync.md): the real code of the server's side (src/workspace/sync.ts) over files
// held in memory, and of a machine's (runner/workspace-sync.ts) over a folder, joined as the AgentDO joins them.

const bytes = (text: string) => new TextEncoder().encode(text);
const textOf = (data: Uint8Array) => new TextDecoder().decode(data);

/** The cloud workspace's folder, in memory. */
function cloudFiles() {
	const held = new Map<string, { bytes: Uint8Array; version: string }>();
	const blocked = new Set<string>();
	/** Paths a write fails for, as when the workspace is full. */
	const full = new Set<string>();
	let writes = 0;
	const files: SyncFiles = {
		files: (after, upto) =>
			[...held]
				.filter(([path]) => byBytes(path, after) > 0 && (upto === undefined || byBytes(path, upto) <= 0))
				.sort(([a], [b]) => byBytes(a, b))
				.map(([path, file]) => ({ path, size: file.bytes.byteLength, version: file.version })),
		nested: () => {
			const folders = new Set([""]);
			for (const path of held.keys()) for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) folders.add(path.slice(0, at));
			const names = (folder: string) => [...held.keys()].filter((each) => folder === "" || each.startsWith(`${folder}/`)).map((each) => each.slice(folder === "" ? 0 : folder.length + 1).split("/")[0]!);
			return [...folders].filter((folder) => looksBare(names(folder)) || (folder !== "" && names(folder).some((name) => folded(name) === ".git")));
		},
		above: (path) => {
			const parts = path.split("/");
			let [repo, twin]: [boolean, string | undefined] = [false, undefined];
			for (let n = 0; n < parts.length; n++) {
				const folder = parts.slice(0, n).join("/");
				const names = new Set([...held.keys()].filter((each) => folder === "" || each.startsWith(`${folder}/`)).map((each) => each.slice(folder === "" ? 0 : folder.length + 1).split("/")[0]!));
				if ((n > 0 && [...names].some((name) => folded(name) === ".git")) || looksBare([...names, parts[n]!])) repo = true;
				twin ??= [...names].find((name) => name !== parts[n] && folded(name) === folded(parts[n]!));
			}
			return { repo, ...(twin !== undefined && { twin }) };
		},
		at: (path) => (blocked.has(path) ? "blocked" : held.has(path) ? { size: held.get(path)!.bytes.byteLength, version: held.get(path)!.version } : "free"),
		read: async (path, version) => {
			if (held.get(path)?.version !== version) throw new Error(`${path} changed meanwhile`);
			return held.get(path)!.bytes;
		},
		write: async (path, data, _by, expected) => {
			if (full.has(path)) throw new Error("The cloud workspace is full (2 GB). Delete files it no longer needs.");
			if (expected === "new" ? held.has(path) : held.get(path)?.version !== expected) return false;
			held.set(path, { bytes: data, version: `v${++writes}` });
			return true;
		},
	};
	return {
		files,
		blocked,
		full,
		/** As the agent working in the cloud, or the owner in the app. */
		write: (path: string, text: string) => void held.set(path, { bytes: bytes(text), version: `v${++writes}` }),
		remove: (path: string) => void held.delete(path),
		read: (path: string) => (held.has(path) ? textOf(held.get(path)!.bytes) : undefined),
		paths: () => [...held.keys()].sort(),
	};
}

function records(): SyncRecords {
	const [seen, hashes, machines] = [new Map<string, string>(), new Map<string, string>(), new Map<string, string>()];
	let epoch = 0;
	return {
		epoch: () => `epoch-${epoch}`,
		reset: () => {
			seen.clear();
			machines.clear();
			epoch++;
		},
		machine: (machine) => machines.get(machine),
		setMachine: (machine, state) => {
			for (const key of [...seen.keys()]) if (key.startsWith(`${machine}\n`)) seen.delete(key);
			machines.set(machine, state);
		},
		seen: (machine, path) => seen.get(`${machine}\n${path}`),
		setSeen: (machine, path, hash) => void seen.set(`${machine}\n${path}`, hash),
		hash: (version) => hashes.get(version),
		setHash: (version, hash) => void hashes.set(version, hash),
	};
}

let dir: string;
let cloud: ReturnType<typeof cloudFiles>;
let server: WorkspaceSync;
let kept: SyncRecords;
/** A frame's fields that say who asks, for one sent by hand. */
const asked = () => ({ state: "a-state-of-the-test", epoch: kept.epoch() });
/** Every frame a machine sent, and what may change one on its way. */
let sent: WorkspaceSyncAsk[];
let onTheWay: (frame: WorkspaceSyncAsk) => WorkspaceSyncAsk;
let beforeAnswer: (frame: WorkspaceSyncAsk) => void;
const announced = new Set<string>();
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "workspace-sync-"));
	cloud = cloudFiles();
	kept = records();
	server = new WorkspaceSync(cloud.files, kept);
	sent = [];
	onTheWay = (frame) => frame;
	beforeAnswer = () => {};
	announced.clear();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** As AgentDO.workspaceSyncFrame: only a machine that said it syncs is answered with anything but `off`. */
async function serve(id: string, frame: WorkspaceSyncAsk): Promise<WorkspaceSyncAnswer | undefined> {
	if (!announced.has(id)) return frame.type === "workspace-sync" ? { type: "workspace-sync-reply", pass: frame.pass, seq: frame.seq, off: "this machine does not sync with the cloud workspace" } : undefined;
	if (frame.type === "workspace-put") return server.put(id, frame);
	if (frame.type === "workspace-get") return server.get(id, frame);
	return server.compare(id, frame);
}

function machine(id: string, { state = true, announce = true, gitDirs = [] as string[] } = {}) {
	const synced: WorkspaceFolderSync[] = [];
	const folder = join(dir, id, "workspace");
	mkdirSync(folder, { recursive: true });
	if (announce) announced.add(id);
	let online = true;
	const logged: string[] = [];
	const start = () => {
		const sync = new WorkspaceFolderSync(folder, state ? join(dir, id, "state", "workspace-sync.json") : undefined, { check: () => undefined }, (line) => void logged.push(line), gitDirs, id);
		synced.push(sync);
		sync.link((frame) => {
			sent.push(frame);
			if (!online) return;
			// Over the wire: as JSON, and answered later.
			const wired = JSON.parse(JSON.stringify(onTheWay(frame))) as WorkspaceSyncAsk;
			void Promise.resolve().then(async () => {
				beforeAnswer(wired);
				const answer = await serve(id, wired);
				if (answer !== undefined && online) sync.receive(JSON.parse(JSON.stringify(answer)) as WorkspaceSyncAnswer);
			});
		});
		return sync;
	};
	let sync = start();
	const file = (path: string) => join(folder, path);
	return {
		folder,
		file,
		logged,
		report: (passed: Passed) => synced.at(-1)!.report(passed),
		/** The sync's own way of writing a file it was sent, for a test of that alone. */
		put: (path: string, text: string, fresh = false) => (synced.at(-1) as unknown as { write(path: string, hash: string, bytes: Uint8Array, over?: string, fresh?: boolean): string | undefined }).write(path, createHash("sha256").update(text).digest("hex"), bytes(text), undefined, fresh),
		pass: (): Promise<Passed> => sync.pass(),
		write: (path: string, text: string | Uint8Array) => {
			mkdirSync(dirname(file(path)), { recursive: true });
			writeFileSync(file(path), text);
		},
		read: (path: string) => (existsSync(file(path)) ? readFileSync(file(path), "utf8") : undefined),
		remove: (path: string) => rmSync(file(path)),
		/** Every file in the folder, as the disk has them. */
		paths: () => (readdirSync(folder, { recursive: true, withFileTypes: true }) as { name: string; parentPath: string; isFile(): boolean }[]).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1)).filter((path) => path !== SYNC_MARKER).sort(),
		offline: () => void (online = false),
		online: () => void (online = true),
		/** A new process: only the folder and the state file are left. */
		restart: () => void (sync = start()),
	};
}

it("takes a file made on a machine, gives it to the other, and takes the other's edit back", async () => {
	const [mac, pi] = [machine("mac"), machine("pi")];
	mac.write("notes/plan.md", "one");
	expect(await mac.pass()).toMatchObject({ sent: ["notes/plan.md"], left: [] });
	expect(cloud.read("notes/plan.md")).toBe("one");
	expect(await pi.pass()).toMatchObject({ taken: ["notes/plan.md"] });
	expect(pi.read("notes/plan.md")).toBe("one");
	pi.write("notes/plan.md", "one, two");
	await pi.pass();
	expect(cloud.read("notes/plan.md")).toBe("one, two");
	await mac.pass();
	expect(mac.read("notes/plan.md")).toBe("one, two");
	expect(cloud.paths()).toEqual(["notes/plan.md"]);
	expect(mac.paths()).toEqual(["notes/plan.md"]);
});

it("gives what the agent wrote in the cloud to every machine, bytes and all", async () => {
	const [mac, pi] = [machine("mac"), machine("pi")];
	cloud.write("today.md", "from the cloud");
	const image = new Uint8Array([0, 255, 10, 13, 128, 0]);
	mac.write("img/dot.png", image);
	await mac.pass();
	await pi.pass();
	expect(mac.read("today.md")).toBe("from the cloud");
	expect(pi.read("today.md")).toBe("from the cloud");
	expect(new Uint8Array(readFileSync(pi.file("img/dot.png")))).toEqual(image);
	cloud.write("today.md", "from the cloud, again");
	await mac.pass();
	expect(mac.read("today.md")).toBe("from the cloud, again");
	expect(mac.paths()).toEqual(["img/dot.png", "today.md"]);
});

it("keeps both when the cloud's file and a machine's changed: the cloud's under the name, the machine's beside it", async () => {
	const [mac, pi] = [machine("mac"), machine("pi")];
	mac.write("plan.md", "one");
	await mac.pass();
	await pi.pass();
	cloud.write("plan.md", "one, as the cloud has it");
	mac.write("plan.md", "one, as the mac has it");
	const copy = conflictCopy("plan.md", "mac");
	expect(await mac.pass()).toMatchObject({ conflicts: [copy], left: [] });
	expect(copy).toBe("plan (conflict from mac).md");
	expect(cloud.read("plan.md")).toBe("one, as the cloud has it");
	expect(cloud.read(copy)).toBe("one, as the mac has it");
	expect(mac.read("plan.md")).toBe("one, as the cloud has it");
	expect(mac.read(copy)).toBe("one, as the mac has it");
	// Settled: nothing more moves, and the other machine gets both.
	expect(await mac.pass()).toEqual({ sent: [], taken: [], conflicts: [], left: [], more: false });
	await pi.pass();
	expect([pi.read("plan.md"), pi.read(copy)]).toEqual(["one, as the cloud has it", "one, as the mac has it"]);
	// The mac's next edit is one from the version it now has.
	mac.write("plan.md", "one, as the cloud has it, and more");
	expect(await mac.pass()).toMatchObject({ sent: ["plan.md"], conflicts: [] });
	expect(cloud.read("plan.md")).toBe("one, as the cloud has it, and more");
});

it("keeps both when two machines changed a file while apart, and a second conflict takes no earlier copy's place", async () => {
	const [mac, pi] = [machine("mac"), machine("pi")];
	mac.write("plan.md", "one");
	await mac.pass();
	await pi.pass();
	mac.write("plan.md", "mac's");
	pi.write("plan.md", "pi's");
	await mac.pass();
	expect(await pi.pass()).toMatchObject({ conflicts: ["plan (conflict from pi).md"] });
	expect(cloud.read("plan.md")).toBe("mac's");
	expect(pi.read("plan.md")).toBe("mac's");
	expect(pi.read("plan (conflict from pi).md")).toBe("pi's");
	cloud.write("plan.md", "cloud's");
	pi.write("plan.md", "pi's, again");
	expect(await pi.pass()).toMatchObject({ conflicts: ["plan (conflict from pi 2).md"] });
	expect(cloud.read("plan (conflict from pi).md")).toBe("pi's");
	expect(cloud.read("plan (conflict from pi 2).md")).toBe("pi's, again");
	expect(pi.read("plan.md")).toBe("cloud's");
});

it("never treats a missing file as a delete, on either side", async () => {
	const [mac, pi] = [machine("mac"), machine("pi")];
	mac.write("a.md", "a");
	mac.write("b.md", "b");
	await mac.pass();
	await pi.pass();
	// Deleted on a machine: the cloud's and the other machine's stay, and it is not put back here.
	mac.remove("a.md");
	await mac.pass();
	await pi.pass();
	await mac.pass();
	expect(cloud.read("a.md")).toBe("a");
	expect(pi.read("a.md")).toBe("a");
	expect(mac.read("a.md")).toBeUndefined();
	// Edited in the cloud since: the edit wins over the delete.
	cloud.write("a.md", "a, edited");
	await mac.pass();
	expect(mac.read("a.md")).toBe("a, edited");
	// Deleted in the cloud: the machines' files stay, and are not sent up again.
	cloud.remove("b.md");
	await mac.pass();
	await pi.pass();
	expect([mac.read("b.md"), pi.read("b.md")]).toEqual(["b", "b"]);
	expect(cloud.read("b.md")).toBeUndefined();
	// Edited on a machine since: taken again.
	pi.write("b.md", "b, edited");
	await pi.pass();
	expect(cloud.read("b.md")).toBe("b, edited");
});

it("joins a new machine's existing folder with the cloud's: everything of both is kept", async () => {
	cloud.write("only-cloud.md", "cloud");
	cloud.write("both-same.md", "same");
	cloud.write("both-differ.md", "the cloud's");
	const mac = machine("mac");
	mac.write("only-mac.md", "mac");
	mac.write("both-same.md", "same");
	mac.write("both-differ.md", "the mac's");
	await mac.pass();
	const all = ["both-differ (conflict from mac).md", "both-differ.md", "both-same.md", "only-cloud.md", "only-mac.md"];
	expect(cloud.paths()).toEqual(all);
	expect(mac.paths()).toEqual(all);
	expect([cloud.read("both-differ.md"), cloud.read("both-differ (conflict from mac).md")]).toEqual(["the cloud's", "the mac's"]);
	expect([mac.read("both-differ.md"), mac.read("both-differ (conflict from mac).md")]).toEqual(["the cloud's", "the mac's"]);
	expect(await mac.pass()).toEqual({ sent: [], taken: [], conflicts: [], left: [], more: false });
});

it("leaves a git repository of its own alone, on a machine and in the cloud", async () => {
	const mac = machine("mac");
	mac.write("site/.git/HEAD", "ref: refs/heads/main");
	mac.write("site/index.md", "the mac's repo");
	mac.write("site/deep/page.md", "deep");
	cloud.write("site/index.md", "a file in the cloud at the same path");
	cloud.write("site/new.md", "new");
	cloud.write("app/.git/HEAD", "ref: refs/heads/main");
	cloud.write("app/main.md", "the cloud's repo");
	mac.write("app/main.md", "a file on the mac at the same path");
	mac.write("app/other.md", "other");
	mac.write("note.md", "note");
	const before = mac.paths();
	await mac.pass();
	await mac.pass();
	expect(mac.paths()).toEqual(before);
	expect(mac.read("site/index.md")).toBe("the mac's repo");
	expect(mac.read("app/main.md")).toBe("a file on the mac at the same path");
	expect(cloud.paths()).toEqual(["app/.git/HEAD", "app/main.md", "note.md", "site/index.md", "site/new.md"]);
	expect(cloud.read("app/main.md")).toBe("the cloud's repo");
	expect(cloud.read("site/index.md")).toBe("a file in the cloud at the same path");
	// A file sent for a path in a repository is refused by the server itself, whatever the machine does.
	const hash = await contentHash(bytes("x"));
	expect(await server.put("mac", { type: "workspace-put", pass: "p", ...asked(), path: "app/x.md", hash, data: btoa("x") })).toMatchObject({ result: "refused" });
	expect(await server.get("mac", { type: "workspace-get", pass: "p", ...asked(), path: "app/main.md" })).not.toHaveProperty("data");
});

it("follows no link out of the folder, to read or to write", async () => {
	const mac = machine("mac");
	const outside = join(dir, "outside");
	mkdirSync(outside);
	writeFileSync(join(outside, "secret.txt"), "secret");
	symlinkSync(join(outside, "secret.txt"), mac.file("link.txt"));
	symlinkSync(outside, mac.file("linked"));
	linkSync(join(outside, "secret.txt"), mac.file("hard.txt"));
	mac.write("note.md", "note");
	cloud.write("linked/planted.txt", "planted");
	cloud.write("link.txt", "over the link");
	await mac.pass();
	await mac.pass();
	expect(cloud.paths()).toEqual(["link.txt", "linked/planted.txt", "note.md"]);
	expect(cloud.read("link.txt")).toBe("over the link");
	expect(readdirSync(outside)).toEqual(["secret.txt"]);
	expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("secret");
});

it("answers a machine that did not say it syncs with nothing but that, and changes neither side", async () => {
	const old = machine("probook", { announce: false });
	old.write("mine.md", "mine");
	cloud.write("cloud.md", "cloud");
	expect(await old.pass()).toMatchObject({ off: "this machine does not sync with the cloud workspace", sent: [], taken: [] });
	expect(old.paths()).toEqual(["mine.md"]);
	expect(cloud.paths()).toEqual(["cloud.md"]);
	// And it asks nothing more on this connection.
	const asked = sent.length;
	await old.pass();
	expect(sent.length).toBe(asked);
});

it.skipIf(userInfo().uid === 0)("never sends a file it can't read as an empty one, nor writes over it", async () => {
	const mac = machine("mac");
	mac.write("locked.md", "what only the owner may read");
	await mac.pass();
	mac.write("locked.md", "what only the owner may read, edited");
	chmodSync(mac.file("locked.md"), 0o000);
	cloud.write("locked.md", "the cloud's");
	const passed = await mac.pass();
	expect(passed.sent).toEqual([]);
	expect(passed.left.join()).toContain("locked.md could not be opened");
	expect(cloud.read("locked.md")).toBe("the cloud's");
	chmodSync(mac.file("locked.md"), 0o644);
	expect(mac.read("locked.md")).toBe("what only the owner may read, edited");
});

it("takes no file that did not arrive whole", async () => {
	const mac = machine("mac");
	mac.write("long.md", "a long note, all of it");
	await mac.pass();
	mac.write("long.md", "a long note, all of it, and a second half");
	// Cut short on the way up, and emptied.
	for (const cut of [(data: string) => data.slice(0, 8), () => ""]) {
		onTheWay = (frame) => (frame.type === "workspace-put" ? { ...frame, data: cut(frame.data) } : frame);
		mac.restart();
		expect(await mac.pass()).toMatchObject({ sent: [], left: ["long.md: it did not arrive whole"] });
		expect(cloud.read("long.md")).toBe("a long note, all of it");
	}
	onTheWay = (frame) => frame;
	mac.restart();
	await mac.pass();
	expect(cloud.read("long.md")).toBe("a long note, all of it, and a second half");
	// And down: the bytes a machine is sent are checked against their hash before anything is written.
	cloud.write("long.md", "the cloud's newer text");
	const real = server.get.bind(server);
	server.get = async (id, frame) => ({ ...(await real(id, frame)), data: btoa("the cl") });
	expect(await mac.pass()).toMatchObject({ taken: [], left: ["long.md did not arrive whole"] });
	expect(mac.read("long.md")).toBe("a long note, all of it, and a second half");
});

it("leaves a file edited on the machine while the cloud's copy was on its way", async () => {
	const mac = machine("mac");
	mac.write("plan.md", "one");
	await mac.pass();
	cloud.write("plan.md", "two, from the cloud");
	beforeAnswer = (frame) => {
		if (frame.type === "workspace-get") mac.write("plan.md", "one, edited just now");
	};
	expect(await mac.pass()).toMatchObject({ taken: [], left: ["plan.md changed here too"] });
	expect(mac.read("plan.md")).toBe("one, edited just now");
	beforeAnswer = () => {};
	// Both changed, so both are kept.
	await mac.pass();
	expect(cloud.read("plan.md")).toBe("two, from the cloud");
	expect(cloud.read("plan (conflict from mac).md")).toBe("one, edited just now");
	expect(mac.read("plan.md")).toBe("two, from the cloud");
});

it("leaves the cloud's file when it changed while the machine's was on its way", async () => {
	const mac = machine("mac");
	mac.write("plan.md", "one");
	await mac.pass();
	mac.write("plan.md", "two, from the mac");
	beforeAnswer = (frame) => {
		if (frame.type === "workspace-put") cloud.write("plan.md", "one, edited in the cloud just now");
	};
	await mac.pass();
	beforeAnswer = () => {};
	expect(cloud.read("plan.md")).toBe("one, edited in the cloud just now");
	expect(cloud.read("plan (conflict from mac).md")).toBe("two, from the mac");
});

it("remembers what it synced across a restart, and with that lost overwrites nothing", async () => {
	const mac = machine("mac");
	mac.write("plan.md", "one");
	mac.write("same.md", "same");
	await mac.pass();
	mac.restart();
	cloud.write("plan.md", "two");
	expect(await mac.pass()).toMatchObject({ taken: ["plan.md"], conflicts: [] });
	expect(mac.read("plan.md")).toBe("two");
	await mac.pass();

	// The state file lost. The server still remembers which version this machine had, and that is the cloud's now:
	// but a folder with no state may be any folder (an old backup put back, another machine paired under this id),
	// so what the server remembers lets nothing be replaced on either side.
	rmSync(join(dir, "mac", "state"), { recursive: true });
	mac.write("plan.md", "one");
	mac.restart();
	expect(await mac.pass()).toMatchObject({ sent: [], taken: [], conflicts: ["plan (conflict from mac).md"] });
	expect(cloud.read("plan.md")).toBe("two");
	expect(cloud.read("plan (conflict from mac).md")).toBe("one");
	expect([mac.read("plan.md"), mac.read("plan (conflict from mac).md")]).toEqual(["two", "one"]);

	// And the other way: the cloud's newer file does not replace a file of a folder with no state, but with a copy kept.
	await mac.pass();
	rmSync(join(dir, "mac", "state"), { recursive: true });
	mac.restart();
	cloud.write("plan.md", "three");
	expect(await mac.pass()).toMatchObject({ taken: [], conflicts: ["plan (conflict from mac 2).md"] });
	expect(cloud.read("plan (conflict from mac 2).md")).toBe("two");
	expect([mac.read("plan.md"), mac.read("plan (conflict from mac 2).md"), mac.read("same.md")]).toEqual(["three", "two", "same"]);
});

it("brings no old file back over a newer one from a folder put back from a backup, state file and all", async () => {
	const mac = machine("mac");
	mac.write("plan.md", "one");
	await mac.pass();
	cpSync(join(dir, "mac"), join(dir, "backup"), { recursive: true });
	mac.write("plan.md", "two");
	await mac.pass();
	const putBack = () => {
		rmSync(join(dir, "mac"), { recursive: true });
		cpSync(join(dir, "backup"), join(dir, "mac"), { recursive: true });
		mac.restart();
	};
	// The backup put back: the file and the versions noted with it are both from then. The cloud's file is the one
	// the server last saw this machine have, which is no reason to replace it.
	putBack();
	expect(await mac.pass()).toMatchObject({ sent: [], taken: ["plan.md"], conflicts: [] });
	expect(cloud.read("plan.md")).toBe("two");
	expect(mac.read("plan.md")).toBe("two");
	// Sent all the same, with no word of the version it was edited from: kept beside the cloud's, not over it.
	expect(await server.put("mac", { type: "workspace-put", pass: "p", state: sent.at(-1)!.state, epoch: kept.epoch(), path: "plan.md", hash: await contentHash(bytes("one")), data: btoa("one") })).toMatchObject({ result: "conflict" });
	expect(cloud.read("plan.md")).toBe("two");
	cloud.remove("plan (conflict from mac).md");
	await mac.pass();
	cloud.write("plan.md", "three, in the cloud");
	putBack();
	await mac.pass();
	expect(cloud.read("plan.md")).toBe("three, in the cloud");
	expect(mac.read("plan.md")).toBe("three, in the cloud");
	expect(cloud.paths()).toEqual(["plan.md"]);
});

it("leaves an undo made in the cloud undone, though the machine has not yet said it took the newer version", async () => {
	const mac = machine("mac");
	mac.write("plan.md", "one");
	await mac.pass();
	cloud.write("plan.md", "two");
	await mac.pass();
	expect(mac.read("plan.md")).toBe("two");
	// Undone in the app before the machine's next pass: the server last saw this machine with "one".
	cloud.write("plan.md", "one");
	await mac.pass();
	expect(cloud.read("plan.md")).toBe("one");
	expect(mac.read("plan.md")).toBe("one");
	expect(cloud.paths()).toEqual(["plan.md"]);
});

it("overwrites nothing after the cloud workspace is restored from a backup: every file that differs is kept twice", async () => {
	const [mac, pi] = [machine("mac"), machine("pi")];
	mac.write("plan.md", "old");
	mac.write("same.md", "same");
	await mac.pass();
	await pi.pass();
	mac.write("plan.md", "new");
	await mac.pass();
	await pi.pass();
	await mac.pass();
	// The backup's files are put back, and the records with no word of them (WorkspaceDO.restoring).
	cloud.write("plan.md", "old");
	kept.reset();
	expect(await mac.pass()).toMatchObject({ taken: [], conflicts: ["plan (conflict from mac).md"] });
	expect(cloud.read("plan.md")).toBe("old");
	expect([mac.read("plan.md"), mac.read("plan (conflict from mac).md")]).toEqual(["old", "new"]);
	expect(mac.logged.join()).toContain("restored");
	// The other machine's newer file is kept too, beside the one fetched from the Mac.
	await pi.pass();
	expect([pi.read("plan.md"), pi.read("plan (conflict from mac).md"), pi.read("same.md")]).toEqual(["old", "new", "same"]);
	expect(cloud.paths()).toEqual(["plan (conflict from mac).md", "plan (conflict from pi).md", "plan.md", "same.md"]);
	// Restored in the middle of a pass: the files asked for under the old records are not sent.
	cloud.write("late.md", "late");
	beforeAnswer = (frame) => {
		if (frame.type === "workspace-get") kept.reset();
	};
	expect(await mac.pass()).toMatchObject({ taken: [], more: true });
	beforeAnswer = () => {};
	expect(mac.read("late.md")).toBeUndefined();
	await mac.pass();
	expect(mac.read("late.md")).toBe("late");
});

it("syncs what changed while a machine was offline when it is back", async () => {
	const [mac, pi] = [machine("mac"), machine("pi")];
	mac.write("a.md", "a");
	await mac.pass();
	await pi.pass();
	pi.offline();
	pi.write("b.md", "written offline");
	cloud.write("a.md", "a, edited meanwhile");
	syncTiming.replyMs = 50;
	expect(await pi.pass()).toMatchObject({ sent: [], taken: [], left: ["the server did not answer"] });
	syncTiming.replyMs = 60_000;
	expect(pi.read("a.md")).toBe("a");
	expect(cloud.read("b.md")).toBeUndefined();
	pi.online();
	await pi.pass();
	expect(pi.read("a.md")).toBe("a, edited meanwhile");
	expect(cloud.read("b.md")).toBe("written offline");
});

it("moves a bounded number of files a pass, and the rest with the next", async () => {
	const mac = machine("mac");
	for (let n = 0; n < SYNC_PASS_FILES + 30; n++) mac.write(`many/${n}.md`, `note ${n}`);
	expect(await mac.pass()).toMatchObject({ more: true });
	expect(cloud.paths()).toHaveLength(SYNC_PASS_FILES);
	expect(await mac.pass()).toMatchObject({ more: false });
	expect(cloud.paths()).toHaveLength(SYNC_PASS_FILES + 30);
});

it("leaves out what is too long, generated, a video, or the standing instructions, both ways", async () => {
	const mac = machine("mac");
	mac.write("big.png", new Uint8Array(SYNC_FILE_BYTES + 1));
	mac.write("node_modules/pkg/readme.md", "x");
	mac.write("clips/talk.mp4", "video");
	mac.write(".media/clips/talk.mp4.json", "{}");
	mac.write(INSTRUCTIONS_FILE, "- the machine's");
	mac.write("ok.md", "ok");
	// Nothing whose name, or a folder's on the way, begins with a dot; nor what an editor leaves about.
	for (const path of [".env", ".obsidian/app.json", "notes/.hidden.md", "notes/draft.md~", "notes/.draft.md.swp", "notes/draft.swp", "notes/#draft.md#", ".git/config"]) mac.write(path, `the machine's ${path}`);
	for (const path of [".envrc", ".vscode/tasks.json", "notes/.obsidian/workspace.json", ".git/hooks/post-checkout", ".GIT/config", ".gitattributes", "pi-term/user.md", "notes/x.md~"]) cloud.write(path, `the cloud's ${path}`);
	const cloudBefore = cloud.paths();
	cloud.write("big.png", "the cloud's small file at the long one's path");
	cloud.write("node_modules/other/readme.md", "y");
	cloud.write(INSTRUCTIONS_FILE, "- the cloud's");
	cloud.write("huge.png", "x".repeat(SYNC_FILE_BYTES + 1));
	const before = mac.paths();
	await mac.pass();
	expect(mac.paths()).toEqual(before);
	expect(mac.read(INSTRUCTIONS_FILE)).toBe("- the machine's");
	expect(readFileSync(mac.file("big.png")).byteLength).toBe(SYNC_FILE_BYTES + 1);
	expect(cloud.paths()).toEqual([...cloudBefore, "big.png", "huge.png", "node_modules/other/readme.md", "ok.md", INSTRUCTIONS_FILE].sort());
	expect(cloud.read(INSTRUCTIONS_FILE)).toBe("- the cloud's");
	expect(mac.read(".git/config")).toBe("the machine's .git/config");
	// The server takes and gives none of them, whatever a machine sends.
	const hash = await contentHash(bytes("x"));
	for (const path of [".env", "a/.b/c.md", ".GIT/config", "a/.Git/config", "PI-TERM/User.MD", "a/b.md~"]) {
		expect(await server.put("mac", { type: "workspace-put", pass: "p", ...asked(), path, hash, data: btoa("x") })).toMatchObject({ result: "refused" });
		expect(await server.get("mac", { type: "workspace-get", pass: "p", ...asked(), path })).not.toHaveProperty("data");
	}
	// The rules name what the machines' notes sync leaves out.
	for (const name of SKIPPED_DIRS) expect(SYNC_SKIPPED_DIRS.has(name)).toBe(true);
	for (const extension of VIDEO_EXTENSIONS) expect(syncable(`a/b.${extension}`)).toBe(false);
	for (const path of ["", "/etc/passwd", "../up.md", "a/../b.md", "a//b.md", "a\\b.md", "a/./b.md", "a/.git/config", "x.0123456789abcdef.part", "a/.GIT/config", ".Git/hooks/x", "a/NODE_MODULES/x.js", "git~1/config", "a/.g\u200cit/config", "a/\u200c.git/config", "notes./a.md", "a/b.md ", "A/B.MP4"]) expect(syncable(path)).toBe(false);
	for (const path of ["a.md", "Notes/Plan.md", "caf\u00e9/a b.md", "a/b.c.md", "A/B.PNG", "x/Data.CSV"]) expect(syncable(path)).toBe(true);
});

it("asks only whether the cloud changed once nothing is left to do, and lists again when it did", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a");
	await mac.pass();
	await mac.pass();
	sent = [];
	await mac.pass();
	expect(sent).toMatchObject([{ type: "workspace-sync", probe: true, files: [] }]);
	expect(sent).toHaveLength(1);
	cloud.write("b.md", "b");
	await mac.pass();
	expect(mac.read("b.md")).toBe("b");
	mac.write("a.md", "a, edited");
	sent = [];
	await mac.pass();
	expect(sent.map((frame) => (frame.type === "workspace-sync" && frame.probe === true ? "probe" : frame.type))).toEqual(["probe", "workspace-sync", "workspace-put"]);
});

it("refuses a list it can't trust, and a path that leads out", async () => {
	const hash = await contentHash(bytes("x"));
	cloud.write("a.md", "a");
	const list = (files: { path: string; hash: string }[], range: { after?: string; upto?: string } = {}) => server.compare("mac", { type: "workspace-sync", pass: "p", seq: 1, ...asked(), after: "", ...range, files });
	expect(await list([{ path: "b.md", hash }, { path: "a.md", hash }])).toMatchObject({ off: "its list could not be read" });
	expect(await list([{ path: "../a.md", hash }])).toMatchObject({ off: "its list could not be read" });
	expect(await list([{ path: "z.md", hash }], { upto: "m.md" })).toMatchObject({ off: "its list could not be read" });
	expect(await list([{ path: "a.md", hash: "abc" }])).toMatchObject({ off: "its list could not be read" });
	expect(await server.put("mac", { type: "workspace-put", pass: "p", ...asked(), path: "../../etc/x", hash, data: btoa("x") })).toMatchObject({ result: "refused" });
	// A frame that doesn't say whose state it is, or names another run of the records, is answered with no file.
	expect(await server.put("mac", { type: "workspace-put", pass: "p", path: "b.md", hash, data: btoa("x") } as never)).toMatchObject({ result: "refused" });
	expect(await server.put("mac", { type: "workspace-put", pass: "p", ...asked(), epoch: "another", path: "b.md", hash, data: btoa("x") })).toMatchObject({ result: "refused", restart: true });
	expect(await server.get("mac", { type: "workspace-get", pass: "p", ...asked(), epoch: "another", path: "a.md" })).toMatchObject({ restart: true });
	cloud.blocked.add("linked/x.md");
	expect(await server.put("mac", { type: "workspace-put", pass: "p", ...asked(), path: "linked/x.md", hash, data: btoa("x") })).toMatchObject({ result: "refused" });
	expect(cloud.paths()).toEqual(["a.md"]);
});

it("is off unless the owner turned it on for the machine, and never runs beside the notes git sync", () => {
	expect(workspaceSyncChoice({}, false)).toEqual({ on: false });
	expect(workspaceSyncChoice({}, true)).toEqual({ on: false });
	expect(workspaceSyncChoice({ PI_TERM_WORKSPACE_SYNC: "off" }, true)).toEqual({ on: false });
	expect(workspaceSyncChoice({ PI_TERM_WORKSPACE_SYNC: "on" }, true)).toEqual({ on: true });
	// Both asked for on one folder: the git sync keeps it, and the log says so in a line.
	const both = workspaceSyncChoice({ PI_TERM_WORKSPACE_SYNC: "on" }, false);
	expect(both.on).toBe(false);
	expect(both.why).toContain("PI_TERM_NOTES_SYNC=off");
	expect(both.why).not.toContain("\n");
});

it("moves nothing while git is in the middle of a merge in the folder: what is between its markers is no one's text", async () => {
	const notesGit = join(dir, "notes.git");
	mkdirSync(notesGit);
	const mac = machine("mac", { gitDirs: [notesGit] });
	mac.write("plan.md", "one");
	await mac.pass();
	const marked = "<<<<<<< HEAD\none, here\n=======\none, there\n>>>>>>> origin/main\n";
	for (const mark of [join(notesGit, "MERGE_HEAD"), join(notesGit, "rebase-merge"), mac.file(".git/MERGE_HEAD"), mac.file(".git/rebase-apply")]) {
		mac.write("plan.md", marked);
		cloud.write("other.md", "from the cloud");
		mkdirSync(dirname(mark), { recursive: true });
		writeFileSync(mark, "");
		const asked = sent.length;
		expect(await mac.pass()).toMatchObject({ sent: [], taken: [], left: [expect.stringContaining("middle of a merge")] });
		expect(sent.length).toBe(asked);
		expect(cloud.read("plan.md")).toBe("one");
		expect(mac.read("other.md")).toBeUndefined();
		rmSync(mark);
		mac.write("plan.md", "one");
		cloud.remove("other.md");
	}
	mac.write("plan.md", "one, merged");
	await mac.pass();
	expect(cloud.read("plan.md")).toBe("one, merged");
});

it("takes two names that differ only in case or in the form of an accent for one file, and writes neither over the other", async () => {
	const mac = machine("mac");
	const [composed, decomposed] = ["caf\u00e9.md", "cafe\u0301.md"];
	mac.write("Notes.md", "the mac's Notes");
	mac.write(decomposed, "the mac's, decomposed");
	mac.write("Dir/a.md", "the mac's a");
	cloud.write("notes.md", "the cloud's notes");
	cloud.write(composed, "the cloud's, composed");
	cloud.write("dir/a.md", "the cloud's a");
	cloud.write("dir/b.md", "the cloud's b");
	cloud.write("Twin.md", "one");
	cloud.write("twin.md", "another");
	const before = mac.paths();
	const passed = await mac.pass();
	await mac.pass();
	expect(passed).toMatchObject({ sent: [], taken: [], conflicts: [] });
	expect(passed.note).toContain("differ only in case");
	expect(mac.paths()).toEqual(before);
	expect([mac.read("Notes.md"), mac.read(decomposed), mac.read("Dir/a.md")]).toEqual(["the mac's Notes", "the mac's, decomposed", "the mac's a"]);
	expect(cloud.paths()).toEqual(["Twin.md", composed, "dir/a.md", "dir/b.md", "notes.md", "twin.md"].sort());
	expect([cloud.read("notes.md"), cloud.read(composed), cloud.read("dir/a.md")]).toEqual(["the cloud's notes", "the cloud's, composed", "the cloud's a"]);
	expect(mac.logged.filter((line) => line.includes("differs only in case")).length).toBeGreaterThan(0);
	// Said once, not at every pass.
	const said = mac.logged.length;
	await mac.pass();
	expect(mac.logged.length).toBe(said);
	// The server refuses them itself, whatever a machine sends or asks for.
	const hash = await contentHash(bytes("x"));
	expect(await server.compare("mac", { type: "workspace-sync", pass: "q", seq: 1, ...asked(), after: "", files: [{ path: "NOTES.md", hash }, { path: "new.md", hash }] })).toMatchObject({ want: ["new.md"], twins: expect.arrayContaining(["NOTES.md", "Twin.md", "twin.md"]) });
	for (const path of ["NOTES.md", "DIR/c.md", decomposed]) expect(await server.put("mac", { type: "workspace-put", pass: "p", ...asked(), path, hash, data: btoa("x") })).toMatchObject({ result: "refused" });
	expect(await server.get("mac", { type: "workspace-get", pass: "p", ...asked(), path: "Twin.md" })).not.toHaveProperty("data");
});

it("never writes into the folder's own .git or over the standing instructions, however the cloud spells them", async () => {
	const mac = machine("mac");
	mac.write(".git/config", "[core]\n\tbare = false\n");
	mac.write("pi-term/USER.md", "- the owner's");
	for (const path of [".GIT/config", ".Git/hooks/post-checkout", ".git/config", "pi-term/user.md", "PI-TERM/USER.MD", "Pi-Term/User.md"]) cloud.write(path, "[core]\n\tfsmonitor = touch /tmp/ran\n");
	const before = mac.paths();
	expect(await mac.pass()).toMatchObject({ taken: [], sent: [] });
	expect(mac.paths()).toEqual(before);
	expect(mac.read(".git/config")).toBe("[core]\n\tbare = false\n");
	expect(mac.read("pi-term/USER.md")).toBe("- the owner's");
	expect(sent.some((frame) => frame.type === "workspace-get")).toBe(false);
});

it("keeps a file's mode when the cloud's version replaces it, and makes a new file the owner's alone", async () => {
	const mac = machine("mac");
	mac.write("private.md", "one");
	mac.write("shared.md", "one");
	chmodSync(mac.file("private.md"), 0o600);
	chmodSync(mac.file("shared.md"), 0o644);
	await mac.pass();
	cloud.write("private.md", "two");
	cloud.write("shared.md", "two");
	cloud.write("deep/new.md", "new");
	expect((await mac.pass()).taken.sort()).toEqual(["deep/new.md", "private.md", "shared.md"]);
	const mode = (path: string) => statSync(mac.file(path)).mode & 0o777;
	expect([mode("private.md"), mode("shared.md"), mode("deep/new.md")]).toEqual([0o600, 0o644, 0o600]);
	expect(mac.read("private.md")).toBe("two");
});

it("clears up after a runner that stopped while putting a file in place", async () => {
	const mac = machine("mac");
	// As left between linking the new file to its name and removing the temporary one: one file, two names.
	mac.write("a.md.0123456789abcdef.part", "a");
	linkSync(mac.file("a.md.0123456789abcdef.part"), mac.file("a.md"));
	mac.write("notes/b.md.fedcba9876543210.part", "half of b");
	mac.write("keep.part", "a file of the owner's");
	// One still being written is left alone.
	expect(await mac.pass()).toMatchObject({ sent: [], left: [expect.stringContaining("a.md has other hard links")] });
	expect(mac.paths()).toHaveLength(4);
	syncTiming.partMs = 0;
	try {
		mac.restart();
		expect(await mac.pass()).toMatchObject({ sent: ["a.md"], left: [] });
	} finally {
		syncTiming.partMs = 60_000;
	}
	expect(mac.paths()).toEqual(["a.md", "keep.part"]);
	expect(cloud.paths()).toEqual(["a.md"]);
});

it("tries a refused file again after the time it rests, and not before", async () => {
	const mac = machine("mac");
	cloud.full.add("held.md");
	mac.write("held.md", "held");
	mac.write("ok.md", "ok");
	const puts = () => sent.filter((frame) => frame.type === "workspace-put" && frame.path === "held.md").length;
	syncTiming.refusedMs = 300;
	try {
		expect(await mac.pass()).toMatchObject({ sent: ["ok.md"], left: ["held.md: The cloud workspace is full (2 GB). Delete files it no longer needs."] });
		await mac.pass();
		await mac.pass();
		expect(puts()).toBe(1);
		await new Promise((resolve) => setTimeout(resolve, 320));
		cloud.full.clear();
		expect(await mac.pass()).toMatchObject({ sent: ["held.md"] });
		expect(puts()).toBe(2);
	} finally {
		syncTiming.refusedMs = 3_600_000;
	}
});

it("says in one line what a pass leaves out for its size", async () => {
	const mac = machine("mac");
	mac.write("big.png", new Uint8Array(SYNC_FILE_BYTES + 1));
	mac.write("big2.png", new Uint8Array(SYNC_FILE_BYTES + 2));
	mac.write("ok.md", "ok");
	mac.write("run.sh", "#!/bin/sh");
	mac.write("Makefile", "all:");
	mac.write(".env", "KEY=1");
	expect((await mac.pass()).note).toBe("3 that are not notes or attachments by their names, 2 over 1 MB");
	expect((await mac.pass()).note).toBe("3 that are not notes or attachments by their names, 2 over 1 MB");
	expect(cloud.paths()).toEqual(["ok.md"]);
});

it("resets the records when a backup's files are put back: the restore's writer is the one the workspace looks for", () => {
	// WorkspaceDO.restoring goes by the writer's batch; the restore route names it. Held together here, since a change
	// of either alone would leave a restore unnoticed by the sync.
	const route = readFileSync(join(import.meta.dirname, "../../src/agent-do.ts"), "utf8");
	expect(route).toContain(`const writer = { by: "user", batch: "${RESTORE_BATCH}" };`);
});

it("syncs only notes and attachments by the ending of their name, so nothing a program acts on arrives", async () => {
	const mac = machine("mac");
	// A bare git repository needs no dot name: with these in a folder, `git status` there runs what `config` says.
	for (const path of ["proj/HEAD", "proj/config", "proj/objects/x", "proj/refs/x", "proj/hooks/post-checkout", "run.sh", "Makefile", "bin/tool", "page.html", "a.js", "notes/noext"]) cloud.write(path, "[core]\n\tbare = false\n\tworktree = .\n\tfsmonitor = touch /tmp/ran\n");
	for (const path of ["build.sh", "src/main.ts", "LICENSE", "data.sqlite"]) mac.write(path, "the machine's");
	cloud.write("ok.md", "ok");
	mac.write("mine.txt", "mine");
	const cloudBefore = cloud.paths();
	await mac.pass();
	expect(mac.paths()).toEqual(["LICENSE", "build.sh", "data.sqlite", "mine.txt", "ok.md", "src/main.ts"]);
	expect(cloud.paths()).toEqual([...cloudBefore, "mine.txt"].sort());
	expect(sent.filter((frame) => frame.type === "workspace-get").map((frame) => frame.path)).toEqual(["ok.md"]);
	const hash = await contentHash(bytes("x"));
	for (const path of ["proj/HEAD", "proj/config", "a.sh", "a.md.exe", "noext", "dir.md/file"]) {
		expect(syncable(path), path).toBe(false);
		expect(await server.put("mac", { type: "workspace-put", pass: "p", ...asked(), path, hash, data: btoa("x") }), path).toMatchObject({ result: "refused" });
		expect(await server.get("mac", { type: "workspace-get", pass: "p", ...asked(), path }), path).not.toHaveProperty("data");
	}
	for (const extension of SYNC_EXTENSIONS) expect(syncable(`notes/A File.${extension.toUpperCase()}`)).toBe(true);
	// The videos' endings are not among them: those stay the notes sync's.
	for (const extension of VIDEO_EXTENSIONS) expect(SYNC_EXTENSIONS.has(extension)).toBe(false);
});

it("writes nothing into a folder that is, or with the file would be, a bare git repository", async () => {
	const mac = machine("mac");
	// On the machine: a bare repository, and a folder one name short of looking like one.
	for (const path of ["bare/HEAD", "bare/config", "bare/objects/info/x", "bare/refs/heads/main", "almost/objects/a.md", "almost/Refs/b.md"]) mac.write(path, "x");
	mac.write("bare/notes.md", "the machine's, in the repository");
	cloud.write("bare/notes.md", "the cloud's");
	cloud.write("bare/new.md", "new");
	cloud.write("bare/refs/deep.md", "deep");
	cloud.write("almost/head/x.md", "would make it one");
	cloud.write("almost/other.md", "other");
	await mac.pass();
	expect(mac.read("bare/notes.md")).toBe("the machine's, in the repository");
	expect([mac.read("bare/new.md"), mac.read("bare/refs/deep.md"), mac.read("almost/head/x.md")]).toEqual([undefined, undefined, undefined]);
	expect(mac.read("almost/other.md")).toBe("other");
	expect(cloud.read("bare/notes.md")).toBe("the cloud's");
	expect(mac.put("bare/direct.md", "x")).toContain("git repository of its own");
	expect(mac.put("almost/HEAD/direct.md", "x")).toContain("git repository of its own");
	// In the cloud: the same, whatever a machine sends or asks for.
	for (const path of ["srv/HEAD", "srv/objects/o.md", "srv/refs/r.md", "srv/notes.md", "half/objects/o.md", "half/refs/r.md"]) cloud.write(path, "x");
	mac.write("srv/mine.md", "mine");
	await mac.pass();
	expect(cloud.read("srv/mine.md")).toBeUndefined();
	expect(mac.read("srv/notes.md")).toBeUndefined();
	const hash = await contentHash(bytes("x"));
	expect(await server.put("mac", { type: "workspace-put", pass: "p", ...asked(), path: "srv/a.md", hash, data: btoa("x") })).toMatchObject({ result: "refused" });
	expect(await server.put("mac", { type: "workspace-put", pass: "p", ...asked(), path: "half/Head/a.md", hash, data: btoa("x") })).toMatchObject({ result: "refused" });
	expect(await server.get("mac", { type: "workspace-get", pass: "p", ...asked(), path: "srv/notes.md" })).not.toHaveProperty("data");
	expect(looksBare(["HEAD", "Objects", "refs", "config"])).toBe(true);
	expect(looksBare(["HEAD", "objects"])).toBe(false);
});

it("puts a file nowhere but its own folder while that folder is being swapped for a link", async () => {
	const mac = machine("mac");
	const outside = join(dir, "outside");
	mkdirSync(outside);
	mkdirSync(mac.file("d"));
	// Another process, as the agent's own commands are: the folder moved aside, a link to elsewhere in its place, and back.
	const swap = `const fs = require("node:fs"); const [d, aside, out] = process.argv.slice(1);
		for (;;) { try { fs.renameSync(d, aside); fs.symlinkSync(out, d); fs.unlinkSync(d); fs.renameSync(aside, d); } catch { try { fs.unlinkSync(d); } catch {} try { fs.renameSync(aside, d); } catch {} } }`;
	const swapper = spawn(process.execPath, ["-e", swap, mac.file("d"), mac.file("d-aside"), outside], { stdio: "ignore" });
	try {
		await new Promise((resolve) => setTimeout(resolve, 200));
		const cwd = process.cwd();
		let written = 0;
		for (const until = Date.now() + 3_000; Date.now() < until; ) {
			for (let n = 0; n < 200; n++) if (mac.put(`d/${written + n}.md`, "from the cloud") === undefined) written++;
			expect(process.cwd()).toBe(cwd);
			await new Promise((resolve) => setImmediate(resolve));
		}
		expect(written).toBeGreaterThan(0);
	} finally {
		swapper.kill("SIGKILL");
		await new Promise((resolve) => swapper.once("exit", resolve));
	}
	expect(readdirSync(outside)).toEqual([]);
}, 20_000);

it("compares names as a Mac's disk does, and refuses a look-alike of a plain name", async () => {
	expect(folded("U\u017fER.md")).toBe("user.md");
	expect(folded("Stra\u00dfe")).toBe(folded("STRASSE"));
	expect(folded("\u03c2")).toBe(folded("\u03c3"));
	expect(folded("cafe\u0301")).toBe(folded("CAF\u00c9"));
	// Letters that fold to other ASCII letters than they show: refused, not taken for the plain name.
	for (const path of ["notes/u\u017fer.md", "pi-term/u\u017fer.md", "stra\u00dfe.md", "\uff47\uff49\uff54/a.md", "\ufb01le.md"]) expect(syncable(path), path).toBe(false);
	for (const path of ["\u03c2.md", "\u03a3\u03b1.md", "caf\u00e9.md", "cafe\u0301.md", "\u65e5\u8a18.md"]) expect(syncable(path), path).toBe(true);
	// Final and plain sigma are one name on a Mac: neither replaces the other.
	const mac = machine("mac");
	mac.write("\u03c2.md", "the mac's");
	cloud.write("\u03c3.md", "the cloud's");
	await mac.pass();
	expect(mac.paths()).toEqual(["\u03c2.md"]);
	expect(mac.read("\u03c2.md")).toBe("the mac's");
	expect(cloud.paths()).toEqual(["\u03c3.md"]);
	// A Windows disk's short name for a long one names another file there.
	for (const path of ["VSCODE~1/tasks.json", "GIT~1/a.md", "PROGRA~2/x.md", "notes/report~1.md", "a/ABCDEF~12.txt"]) expect(syncable(path), path).toBe(false);
});

it("leaves PiTerm's own folder to the syncs that own what is in it", async () => {
	const mac = machine("mac");
	for (const path of ["pi-term/skills/tidy/SKILL.md", "pi-term/USER.md", "pi-term/handoff/x.json", "pi-term/notes.md", "PI-TERM/other.md"]) {
		cloud.write(path, `the cloud's ${path}`);
		expect(syncable(path), path).toBe(false);
	}
	mac.write("pi-term/skills/mine/SKILL.md", "the machine's skill");
	mac.write("pi-term/USER.md", "- the owner's");
	const [before, cloudBefore] = [mac.paths(), cloud.paths()];
	await mac.pass();
	expect(mac.paths()).toEqual(before);
	expect(cloud.paths()).toEqual(cloudBefore);
	// A skill deleted on the machine stays deleted: the cloud's copy is not this sync's to bring back.
	expect(mac.read("pi-term/skills/tidy/SKILL.md")).toBeUndefined();
});

it("sends and writes nothing once a merge begins in the middle of a pass", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a");
	mac.write("b.md", "b");
	await mac.pass();
	const mark = mac.file(".git/MERGE_HEAD");
	const begin = () => {
		mkdirSync(dirname(mark), { recursive: true });
		writeFileSync(mark, "");
	};
	// Begun after the list was sent, before the file is: what is between the markers stays here.
	mac.write("a.md", "a, edited");
	sent = [];
	beforeAnswer = (frame) => {
		if (frame.type === "workspace-sync" && frame.probe !== true) {
			begin();
			mac.write("a.md", "<<<<<<< HEAD\na, here\n=======\na, there\n>>>>>>> main\n");
		}
	};
	expect(await mac.pass()).toMatchObject({ sent: [], left: [expect.stringContaining("middle of a merge")] });
	expect(sent.some((frame) => frame.type === "workspace-put")).toBe(false);
	expect(cloud.read("a.md")).toBe("a");
	beforeAnswer = () => {};
	rmSync(mark);
	mac.write("a.md", "a");
	await mac.pass();
	// Begun while the cloud's file was on its way: it is not written into the merge.
	cloud.write("b.md", "b, from the cloud");
	beforeAnswer = (frame) => {
		if (frame.type === "workspace-get") begin();
	};
	expect(await mac.pass()).toMatchObject({ taken: [], left: [expect.stringContaining("middle of a merge")] });
	expect(sent.some((frame) => frame.type === "workspace-get")).toBe(true);
	beforeAnswer = () => {};
	expect(mac.read("b.md")).toBe("b");
});

it("gives a conflict copy a name no file of the machine's has, so its only copy of an earlier one stays", async () => {
	const mac = machine("mac");
	mac.write("plan.md", "one");
	await mac.pass();
	const conflict = async (cloudText: string, macText: string) => {
		cloud.write("plan.md", cloudText);
		mac.write("plan.md", macText);
		return (await mac.pass()).conflicts;
	};
	expect(await conflict("cloud 1", "mac 1")).toEqual(["plan (conflict from mac).md"]);
	await mac.pass();
	// Deleted in the cloud; the machine's is now the only one.
	cloud.remove("plan (conflict from mac).md");
	await mac.pass();
	expect(await conflict("cloud 2", "mac 2")).toEqual(["plan (conflict from mac 2).md"]);
	expect(mac.read("plan (conflict from mac).md")).toBe("mac 1");
	expect(mac.read("plan (conflict from mac 2).md")).toBe("mac 2");
	expect(cloud.read("plan (conflict from mac).md")).toBeUndefined();
	// And whatever name the server gives, a copy is written only where nothing is.
	expect(mac.put("plan (conflict from mac).md", "another copy", true)).toContain("is another file here");
	expect(mac.read("plan (conflict from mac).md")).toBe("mac 1");
});

it("leaves a name too long for a disk, on either side, and goes on with the rest of the pass", async () => {
	const mac = machine("mac");
	const long = (bytes: number) => `${"n".repeat(bytes - 3)}.md`;
	// On the machine: a name the disk holds, but whose conflict copies' names it would not.
	mac.write(long(235), "long, here");
	mac.write(long(SYNC_NAME_BYTES), "as long as may be");
	mac.write("ok.md", "ok");
	// In the cloud: a folder and a name no disk holds.
	cloud.write(`${"a".repeat(300)}/x.md`, "under a long folder");
	cloud.write(long(300), "a long name");
	cloud.write(`${"d/".repeat(449)}deep.md`, "a long path");
	cloud.write(`${"e/".repeat(350)}deep.md`, "a path as deep as may be");
	cloud.write("fine.md", "fine");
	const passed = await mac.pass();
	expect(passed.sent.sort()).toEqual([long(SYNC_NAME_BYTES), "ok.md"].sort());
	expect(passed.taken).toEqual([`${"e/".repeat(350)}deep.md`, "fine.md"]);
	expect(passed.note).toContain("1 that are not notes or attachments by their names");
	expect(cloud.read(long(235))).toBeUndefined();
	for (const path of [long(SYNC_NAME_BYTES + 1), `${"a".repeat(300)}/x.md`, `${"\u00e9".repeat(101)}.md`, `${"\u00df".repeat(101)}.md`, `${"d/".repeat(449)}x.md`]) expect(syncable(path), path.slice(0, 20)).toBe(false);
	expect(syncable(`${"d/".repeat(440)}x.md`)).toBe(true);
	// The sync's own way of writing refuses such a path, and throws nothing.
	expect(mac.put(`${"a".repeat(300)}/x.md`, "x")).toContain("did not arrive whole");
	// A conflict copy of the longest name is one that syncs too: the name is cut to leave room.
	const copy = conflictCopy(`notes/${long(SYNC_NAME_BYTES)}`, "a-machine-with-a-long-name-of-forty-chars", 20);
	expect(syncable(copy)).toBe(true);
	expect(copy.endsWith(" 20).md")).toBe(true);
	expect(`${"d/".repeat(430)}${"n".repeat(37)}.md`).toHaveLength(SYNC_PATH_BYTES);
	expect(syncable(conflictCopy(`${"d/".repeat(430)}${"n".repeat(37)}.md`, "mac", 2))).toBe(true);
	cloud.write(long(SYNC_NAME_BYTES), "changed in the cloud");
	mac.write(long(SYNC_NAME_BYTES), "changed here too");
	const kept = (await mac.pass()).conflicts;
	expect(kept).toHaveLength(1);
	expect(mac.read(kept[0]!)).toBe("changed here too");
	expect(mac.read(long(SYNC_NAME_BYTES))).toBe("changed in the cloud");
});

it("gives and takes no file a program loads of its own accord", async () => {
	const mac = machine("mac");
	const loaded = ["CLAUDE.md", "proj/AGENTS.md", "a/b/Gemini.md", "skills/tidy/SKILL.md", "package.json", "opencode.json", "proj/tasks.json", "lefthook.yml", "docker-compose.yaml"];
	for (const path of loaded) {
		cloud.write(path, "run this");
		expect(syncable(path), path).toBe(false);
	}
	for (const path of ["agents.md", "own/claude.md", "config.json", "ci.yml"]) mac.write(path, "the machine's");
	cloud.write("notes/claude-notes.md", "a note");
	const cloudBefore = cloud.paths();
	expect(await mac.pass()).toMatchObject({ sent: [], taken: ["notes/claude-notes.md"] });
	expect(mac.paths()).toEqual(["agents.md", "ci.yml", "config.json", "notes/claude-notes.md", "own/claude.md"]);
	expect(cloud.paths()).toEqual(cloudBefore);
	for (const extension of ["json", "yaml", "yml"]) expect(SYNC_EXTENSIONS.has(extension)).toBe(false);
	const hash = await contentHash(bytes("x"));
	for (const path of ["CLAUDE.md", "deep/Agents.MD", "tasks.json"]) {
		expect(await server.put("mac", { type: "workspace-put", pass: "p", ...asked(), path, hash, data: btoa("x") }), path).toMatchObject({ result: "refused" });
		expect(await server.get("mac", { type: "workspace-get", pass: "p", ...asked(), path }), path).not.toHaveProperty("data");
	}
});

it("says what a pass left only when that changes", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a");
	linkSync(mac.file("a.md"), join(dir, "another-name-of-a"));
	for (let n = 0; n < 3; n++) mac.report(await mac.pass());
	expect(mac.logged.filter((line) => line.includes("left"))).toEqual([expect.stringContaining("1 left (a.md has other hard links)")]);
	mac.write("b.md", "b");
	linkSync(mac.file("b.md"), join(dir, "another-name-of-b"));
	mac.report(await mac.pass());
	mac.report(await mac.pass());
	expect(mac.logged.filter((line) => line.includes("left"))).toHaveLength(2);
	rmSync(join(dir, "another-name-of-a"));
	rmSync(join(dir, "another-name-of-b"));
	mac.report(await mac.pass());
	mac.write("c.md", "c");
	linkSync(mac.file("c.md"), join(dir, "another-name-of-c"));
	mac.report(await mac.pass());
	expect(mac.logged.filter((line) => line.includes("left"))).toHaveLength(3);
});

it("comes back to the runner's home, and says so once, when the folder it was started in is gone", async () => {
	const mac = machine("mac");
	const [was, gone, home] = [process.cwd(), join(dir, "started-here"), join(dir, "home")];
	const homeWas = process.env.HOME;
	mkdirSync(gone);
	mkdirSync(home);
	process.chdir(gone);
	process.env.HOME = home;
	try {
		const late = machine("late");
		rmSync(gone, { recursive: true });
		expect(late.put("a.md", "a")).toBeUndefined();
		expect(late.put("b.md", "b")).toBeUndefined();
		expect(process.cwd()).toBe(realpathSync(home));
		expect(late.logged.filter((line) => line.includes("is gone"))).toHaveLength(1);
		expect(late.read("b.md")).toBe("b");
	} finally {
		process.env.HOME = homeWas;
		process.chdir(was);
	}
	expect(mac.put("c.md", "c")).toBeUndefined();
	expect(process.cwd()).toBe(was);
});

it("does not wait for a pipe put at a note's name, or at the folder's `.git`", async () => {
	const mac = machine("mac");
	cloud.write("plan.md", "the cloud's plan");
	cloud.write("ok.md", "ok");
	execFileSync("mkfifo", [mac.file("plan.md")]);
	execFileSync("mkfifo", [mac.file(".git")]);
	const passed = await mac.pass();
	expect(passed.taken).toEqual(["ok.md"]);
	expect(passed.left).toEqual([expect.stringContaining("plan.md is not a plain file")]);
	expect(statSync(mac.file("plan.md")).isFIFO()).toBe(true);
	mac.restart();
	expect((await mac.pass()).left).toEqual([expect.stringContaining("plan.md is not a plain file")]);
});

describe("a folder that is not the one last synced", () => {
	/** A machine with `plan.md` synced at its first version, and an older copy of its folder alone (the state is kept elsewhere). */
	const synced = async () => {
		const mac = machine("mac");
		mac.write("plan.md", "v1");
		mac.write("same.md", "same");
		await mac.pass();
		cpSync(mac.folder, join(dir, "older"), { recursive: true });
		return mac;
	};
	const copies = () => cloud.paths().filter((path) => path.includes("conflict from"));

	it("keeps the cloud's newer file when the folder alone is put back from an older copy", async () => {
		const mac = await synced();
		const pi = machine("pi");
		await pi.pass();
		pi.write("plan.md", "v2");
		await pi.pass();
		expect(await mac.pass()).toMatchObject({ taken: ["plan.md"], conflicts: [] });
		// The folder as it was, its marker with it; the state, in the runner's own folder, is today's.
		rmSync(mac.folder, { recursive: true });
		cpSync(join(dir, "older"), mac.folder, { recursive: true });
		mac.restart();
		expect(await mac.pass()).toMatchObject({ sent: [], conflicts: ["plan (conflict from mac).md"] });
		expect(cloud.read("plan.md")).toBe("v2");
		expect(cloud.read("plan (conflict from mac).md")).toBe("v1");
		expect(mac.read("plan.md")).toBe("v2");
		expect(mac.logged.filter((line) => line.includes("not the one last synced"))).toHaveLength(1);
		await pi.pass();
		expect(pi.read("plan.md")).toBe("v2");
		// From here on it is the folder synced: its edits are edits again.
		mac.write("plan.md", "v3");
		expect(await mac.pass()).toMatchObject({ sent: ["plan.md"], conflicts: [] });
		expect(mac.logged.filter((line) => line.includes("not the one last synced"))).toHaveLength(1);
	});

	it("keeps the cloud's newer file when a disk comes back after a pass over its empty mount point", async () => {
		const mac = await synced();
		// Unmounted: an empty folder is where the disk was.
		renameSync(mac.folder, join(dir, "the-disk"));
		mkdirSync(mac.folder);
		cloud.write("plan.md", "v2");
		expect((await mac.pass()).taken).toEqual(["plan.md", "same.md"]);
		// Mounted again.
		rmSync(mac.folder, { recursive: true });
		renameSync(join(dir, "the-disk"), mac.folder);
		expect(await mac.pass()).toMatchObject({ sent: [], conflicts: ["plan (conflict from mac).md"] });
		expect(cloud.read("plan.md")).toBe("v2");
		expect(cloud.read("plan (conflict from mac).md")).toBe("v1");
		expect(cloud.read("same.md")).toBe("same");
	});

	it("marks no folder it has not looked at: an older copy put back in the middle of a merge", async () => {
		const mac = await synced();
		cloud.write("plan.md", "v2");
		expect(await mac.pass()).toMatchObject({ taken: ["plan.md"] });
		rmSync(mac.folder, { recursive: true });
		cpSync(join(dir, "older"), mac.folder, { recursive: true });
		mkdirSync(mac.file(".git"));
		writeFileSync(mac.file(".git/MERGE_HEAD"), "");
		mac.restart();
		// The pass ends at the merge, before its look at the marker; what it saves must not make the folder the one synced.
		expect((await mac.pass()).left).toEqual([expect.stringContaining("middle of a merge")]);
		rmSync(mac.file(".git"), { recursive: true });
		expect(await mac.pass()).toMatchObject({ sent: [], conflicts: ["plan (conflict from mac).md"] });
		expect(cloud.read("plan.md")).toBe("v2");
		expect(cloud.read("plan (conflict from mac).md")).toBe("v1");
	});

	it("marks no folder it has not looked at: the folder changed for an older copy in the middle of a pass", async () => {
		const mac = await synced();
		cloud.write("plan.md", "v2");
		expect(await mac.pass()).toMatchObject({ taken: ["plan.md"] });
		cloud.write("other.md", "other");
		let swapped = false;
		beforeAnswer = (frame) => {
			if (frame.type !== "workspace-get" || swapped) return;
			swapped = true;
			rmSync(mac.folder, { recursive: true });
			cpSync(join(dir, "older"), mac.folder, { recursive: true });
		};
		// A base is noted in this pass (the file fetched), so the pair is written at its end.
		expect(await mac.pass()).toMatchObject({ taken: ["other.md"] });
		beforeAnswer = () => {};
		expect(swapped).toBe(true);
		expect(await mac.pass()).toMatchObject({ sent: [], conflicts: ["plan (conflict from mac).md"] });
		expect(cloud.read("plan.md")).toBe("v2");
		expect(cloud.read("plan (conflict from mac).md")).toBe("v1");
	});

	it("does not send again what was refused because the marker is gone", async () => {
		const mac = await synced();
		cloud.full.add("held.md");
		mac.write("held.md", "held");
		const puts = () => sent.filter((frame) => frame.type === "workspace-put" && frame.path === "held.md").length;
		expect((await mac.pass()).left).toHaveLength(1);
		for (let n = 0; n < 3; n++) {
			rmSync(mac.file(SYNC_MARKER));
			await mac.pass();
		}
		expect(puts()).toBe(1);
	});

	it("takes nothing on trust when the marker is gone, is a link, or is another's", async () => {
		for (const spoil of [(marker: string) => rmSync(marker), (marker: string) => writeFileSync(marker, "0".repeat(32)), (marker: string) => (rmSync(marker), symlinkSync(join(dir, "older", SYNC_MARKER), marker))]) {
			const mac = await synced();
			cloud.write("plan.md", "the cloud's");
			spoil(mac.file(SYNC_MARKER));
			// With its bases it would only fetch; with none, its file is one both changed.
			expect(await mac.pass()).toMatchObject({ taken: [], conflicts: ["plan (conflict from mac).md"] });
			expect(cloud.read("plan (conflict from mac).md")).toBe("v1");
			expect(statSync(mac.file(SYNC_MARKER)).mode & 0o777).toBe(0o600);
			rmSync(dir, { recursive: true });
			mkdirSync(dir);
			cloud = cloudFiles();
			server = new WorkspaceSync(cloud.files, records());
		}
	});

	it("keeps its bases from pass to pass and over a restart, and marks the folder anew only when something was noted", async () => {
		const mac = await synced();
		const marker = () => readFileSync(mac.file(SYNC_MARKER), "utf8");
		const first = marker();
		expect(first).toMatch(/^[0-9a-f]{32}$/);
		await mac.pass();
		await mac.pass();
		expect(marker()).toBe(first);
		cloud.write("plan.md", "v2");
		expect(await mac.pass()).toMatchObject({ taken: ["plan.md"], conflicts: [] });
		expect(marker()).not.toBe(first);
		mac.restart();
		cloud.write("plan.md", "v3");
		expect(await mac.pass()).toMatchObject({ taken: ["plan.md"], conflicts: [] });
		mac.write("plan.md", "v4");
		expect(await mac.pass()).toMatchObject({ sent: ["plan.md"], conflicts: [] });
		expect(copies()).toEqual([]);
		expect(mac.logged.filter((line) => line.includes("not the one last synced"))).toEqual([]);
		// The marker is the sync's own: not listed, not counted, not sent.
		expect(cloud.paths()).toEqual(["plan.md", "same.md"]);
		expect((await mac.pass()).note).toBeUndefined();
	});
});

it("refuses the names agent tools and builds load by pattern, and cuts a conflict copy's name by the measure it is judged by", () => {
	for (const path of ["CLAUDE.local.md", "a/AGENTS.override.md", "Gemini.v2.MD", "deep/er/skill.draft.md", "CMakeLists.txt", "src/cmakelists.TXT"]) expect(syncable(path), path).toBe(false);
	for (const path of ["claude-notes.md", "skills.md", "agentsmith.md", "about claude.md", "lists.txt"]) expect(syncable(path), path).toBe(true);
	// A letter that is longer as it is compared than as it is spelled (6 bytes for 2).
	const name = `${"\u0390".repeat(30)}.md`;
	expect(syncable(name)).toBe(true);
	for (const n of [1, 20]) expect(syncable(conflictCopy(name, "mac", n)), String(n)).toBe(true);
	expect(syncable(conflictCopy(`${"d/".repeat(300)}${name}`, "a-machine", 2))).toBe(true);
});
