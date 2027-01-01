import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SKIPPED_DIRS, VIDEO_EXTENSIONS } from "../../runner/media.ts";
import { type Passed, syncTiming, WorkspaceFolderSync } from "../../runner/workspace-sync.ts";
import { INSTRUCTIONS_FILE, type WorkspaceSyncAnswer, type WorkspaceSyncAsk } from "../../src/runner/protocol.ts";
import { type SyncFiles, type SyncRecords, WorkspaceSync } from "../../src/workspace/sync.ts";
import { byBytes, conflictCopy, contentHash, SYNC_FILE_BYTES, SYNC_PASS_FILES, SYNC_SKIPPED_DIRS, syncable } from "../../src/workspace/sync-rules.ts";

// The workspace sync (docs/workspace-sync.md): the real code of the server's side (src/workspace/sync.ts) over files
// held in memory, and of a machine's (runner/workspace-sync.ts) over a folder, joined as the AgentDO joins them.

const bytes = (text: string) => new TextEncoder().encode(text);
const textOf = (data: Uint8Array) => new TextDecoder().decode(data);

/** The cloud workspace's folder, in memory. */
function cloudFiles() {
	const held = new Map<string, { bytes: Uint8Array; version: string }>();
	const blocked = new Set<string>();
	let writes = 0;
	const files: SyncFiles = {
		files: (after, upto) =>
			[...held]
				.filter(([path]) => byBytes(path, after) > 0 && (upto === undefined || byBytes(path, upto) <= 0))
				.sort(([a], [b]) => byBytes(a, b))
				.map(([path, file]) => ({ path, size: file.bytes.byteLength, version: file.version })),
		nested: () => [...new Set([...held.keys()].filter((path) => path.includes("/.git/")).map((path) => path.slice(0, path.indexOf("/.git/"))))],
		at: (path) => (blocked.has(path) ? "blocked" : held.has(path) ? { size: held.get(path)!.bytes.byteLength, version: held.get(path)!.version } : "free"),
		read: async (path, version) => {
			if (held.get(path)?.version !== version) throw new Error(`${path} changed meanwhile`);
			return held.get(path)!.bytes;
		},
		write: async (path, data, _by, expected) => {
			if (expected === "new" ? held.has(path) : held.get(path)?.version !== expected) return false;
			held.set(path, { bytes: data, version: `v${++writes}` });
			return true;
		},
	};
	return {
		files,
		blocked,
		/** As the agent working in the cloud, or the owner in the app. */
		write: (path: string, text: string) => void held.set(path, { bytes: bytes(text), version: `v${++writes}` }),
		remove: (path: string) => void held.delete(path),
		read: (path: string) => (held.has(path) ? textOf(held.get(path)!.bytes) : undefined),
		paths: () => [...held.keys()].sort(),
	};
}

function records(): SyncRecords {
	const [seen, hashes] = [new Map<string, string>(), new Map<string, string>()];
	return {
		seen: (machine, path) => seen.get(`${machine}\n${path}`),
		setSeen: (machine, path, hash) => void seen.set(`${machine}\n${path}`, hash),
		hash: (version) => hashes.get(version),
		setHash: (version, hash) => void hashes.set(version, hash),
	};
}

let dir: string;
let cloud: ReturnType<typeof cloudFiles>;
let server: WorkspaceSync;
/** Every frame a machine sent, and what may change one on its way. */
let sent: WorkspaceSyncAsk[];
let onTheWay: (frame: WorkspaceSyncAsk) => WorkspaceSyncAsk;
let beforeAnswer: (frame: WorkspaceSyncAsk) => void;
const announced = new Set<string>();
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "workspace-sync-"));
	cloud = cloudFiles();
	server = new WorkspaceSync(cloud.files, records());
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
	if (frame.type === "workspace-get") return server.get(frame);
	return server.compare(id, frame);
}

function machine(id: string, { state = true, announce = true } = {}) {
	const folder = join(dir, id, "workspace");
	mkdirSync(folder, { recursive: true });
	if (announce) announced.add(id);
	let online = true;
	const start = () => {
		const sync = new WorkspaceFolderSync(folder, state ? join(dir, id, "state", "workspace-sync.json") : undefined, { check: () => undefined });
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
		pass: (): Promise<Passed> => sync.pass(),
		write: (path: string, text: string | Uint8Array) => {
			mkdirSync(dirname(file(path)), { recursive: true });
			writeFileSync(file(path), text);
		},
		read: (path: string) => (existsSync(file(path)) ? readFileSync(file(path), "utf8") : undefined),
		remove: (path: string) => rmSync(file(path)),
		/** Every file in the folder, as the disk has them. */
		paths: () => (readdirSync(folder, { recursive: true, withFileTypes: true }) as { name: string; parentPath: string; isFile(): boolean }[]).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1)).sort(),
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
	mac.write("img/dot.bin", image);
	await mac.pass();
	await pi.pass();
	expect(mac.read("today.md")).toBe("from the cloud");
	expect(pi.read("today.md")).toBe("from the cloud");
	expect(new Uint8Array(readFileSync(pi.file("img/dot.bin")))).toEqual(image);
	cloud.write("today.md", "from the cloud, again");
	await mac.pass();
	expect(mac.read("today.md")).toBe("from the cloud, again");
	expect(mac.paths()).toEqual(["img/dot.bin", "today.md"]);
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
	mac.write("site/index.html", "the mac's repo");
	mac.write("site/deep/page.html", "deep");
	cloud.write("site/index.html", "a file in the cloud at the same path");
	cloud.write("site/new.html", "new");
	cloud.write("app/.git/HEAD", "ref: refs/heads/main");
	cloud.write("app/main.ts", "the cloud's repo");
	mac.write("app/main.ts", "a file on the mac at the same path");
	mac.write("app/other.ts", "other");
	mac.write("note.md", "note");
	const before = mac.paths();
	await mac.pass();
	await mac.pass();
	expect(mac.paths()).toEqual(before);
	expect(mac.read("site/index.html")).toBe("the mac's repo");
	expect(mac.read("app/main.ts")).toBe("a file on the mac at the same path");
	expect(cloud.paths()).toEqual(["app/.git/HEAD", "app/main.ts", "note.md", "site/index.html", "site/new.html"]);
	expect(cloud.read("app/main.ts")).toBe("the cloud's repo");
	expect(cloud.read("site/index.html")).toBe("a file in the cloud at the same path");
	// A file sent for a path in a repository is refused by the server itself, whatever the machine does.
	const hash = await contentHash(bytes("x"));
	expect(await server.put("mac", { type: "workspace-put", pass: "p", path: "app/x.ts", hash, data: btoa("x") })).toMatchObject({ result: "refused" });
	expect(await server.get({ type: "workspace-get", pass: "p", path: "app/main.ts" })).not.toHaveProperty("data");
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
	server.get = async (frame) => ({ ...(await real(frame)), data: btoa("the cl") });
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
	await mac.pass();
	mac.restart();
	cloud.write("plan.md", "two");
	expect(await mac.pass()).toMatchObject({ taken: ["plan.md"], conflicts: [] });
	expect(mac.read("plan.md")).toBe("two");
	// The state file gone, and the server's record of another machine's: a file that differs is a conflict, kept.
	const pi = machine("pi", { state: false });
	pi.write("plan.md", "the pi's own");
	await pi.pass();
	expect(cloud.read("plan.md")).toBe("two");
	expect(pi.read("plan (conflict from pi).md")).toBe("the pi's own");
	// The state file gone, but the server knows the version this machine had (told by the pass after): it is only behind.
	await mac.pass();
	rmSync(join(dir, "mac", "state"), { recursive: true });
	mac.restart();
	cloud.write("plan.md", "three");
	expect(await mac.pass()).toMatchObject({ taken: expect.arrayContaining(["plan.md"]), conflicts: [] });
	expect(mac.read("plan.md")).toBe("three");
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
	mac.write("big.bin", new Uint8Array(SYNC_FILE_BYTES + 1));
	mac.write("node_modules/pkg/index.js", "x");
	mac.write("clips/talk.mp4", "video");
	mac.write(".media/clips/talk.mp4.json", "{}");
	mac.write(INSTRUCTIONS_FILE, "- the machine's");
	mac.write("ok.md", "ok");
	cloud.write("big.bin", "the cloud's small file at the long one's path");
	cloud.write("node_modules/other/index.js", "y");
	cloud.write(INSTRUCTIONS_FILE, "- the cloud's");
	cloud.write("huge.bin", "x".repeat(SYNC_FILE_BYTES + 1));
	const before = mac.paths();
	await mac.pass();
	expect(mac.paths()).toEqual(before);
	expect(mac.read(INSTRUCTIONS_FILE)).toBe("- the machine's");
	expect(readFileSync(mac.file("big.bin")).byteLength).toBe(SYNC_FILE_BYTES + 1);
	expect(cloud.paths()).toEqual(["big.bin", "huge.bin", "node_modules/other/index.js", "ok.md", INSTRUCTIONS_FILE].sort());
	expect(cloud.read(INSTRUCTIONS_FILE)).toBe("- the cloud's");
	// The rules name what the machines' notes sync leaves out.
	for (const name of SKIPPED_DIRS) expect(SYNC_SKIPPED_DIRS.has(name)).toBe(true);
	for (const extension of VIDEO_EXTENSIONS) expect(syncable(`a/b.${extension}`)).toBe(false);
	for (const path of ["", "/etc/passwd", "../up.md", "a/../b.md", "a//b.md", "a\\b.md", "a/./b.md", "a/.git/config", "x.0123456789abcdef.part"]) expect(syncable(path)).toBe(false);
});

it("asks only whether the cloud changed once nothing is left to do, and lists again when it did", async () => {
	const mac = machine("mac");
	mac.write("a.md", "a");
	await mac.pass();
	await mac.pass();
	sent = [];
	await mac.pass();
	expect(sent).toMatchObject([{ type: "workspace-sync", probe: true, files: [] }]);
	cloud.write("b.md", "b");
	await mac.pass();
	expect(mac.read("b.md")).toBe("b");
	mac.write("a.md", "a, edited");
	sent = [];
	await mac.pass();
	expect(sent.map((frame) => frame.type)).toEqual(["workspace-sync", "workspace-put"]);
});

it("refuses a list it can't trust, and a path that leads out", async () => {
	const hash = await contentHash(bytes("x"));
	cloud.write("a.md", "a");
	const list = (files: { path: string; hash: string }[], range: { after?: string; upto?: string } = {}) => server.compare("mac", { type: "workspace-sync", pass: "p", seq: 0, after: "", ...range, files });
	expect(await list([{ path: "b.md", hash }, { path: "a.md", hash }])).toMatchObject({ off: "its list could not be read" });
	expect(await list([{ path: "../a.md", hash }])).toMatchObject({ off: "its list could not be read" });
	expect(await list([{ path: "z.md", hash }], { upto: "m.md" })).toMatchObject({ off: "its list could not be read" });
	expect(await list([{ path: "a.md", hash: "abc" }])).toMatchObject({ off: "its list could not be read" });
	expect(await server.put("mac", { type: "workspace-put", pass: "p", path: "../../etc/x", hash, data: btoa("x") })).toMatchObject({ result: "refused" });
	cloud.blocked.add("linked/x.md");
	expect(await server.put("mac", { type: "workspace-put", pass: "p", path: "linked/x.md", hash, data: btoa("x") })).toMatchObject({ result: "refused" });
	expect(cloud.paths()).toEqual(["a.md"]);
});
