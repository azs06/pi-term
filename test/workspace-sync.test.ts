import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { describe, expect, it } from "vitest";
import type { WorkspaceSyncFrame } from "../src/runner/protocol.ts";
import { WorkspaceEnv } from "../src/workspace/env.ts";
import { contentHash, SYNC_FILE_BYTES, toBase64 } from "../src/runner/protocol.ts";
import { fakeRunner, mintRunnerToken } from "./helpers.ts";

// The workspace sync's server side over the real store (src/workspace/sync.ts `storeFiles`), through the workspace's
// object as the AgentDO reaches it. The rules themselves, with machines: test/node/workspace-sync.test.ts.

const bytes = (text: string) => new TextEncoder().encode(text);
const hashOf = (text: string) => contentHash(bytes(text));

function open() {
	const stub = env.WORKSPACE!.get(env.WORKSPACE!.newUniqueId());
	const workspace = new WorkspaceEnv(stub, () => "test");
	const sh = async (script: string) => {
		let stdout = "";
		getOrThrow(await workspace.exec(script, { onOutput: (text, _context, { stream }) => void (stream === "stdout" && (stdout += text)) }, context));
		return { stdout };
	};
	const read = async (path: string) => getOrThrow(await workspace.readTextFile(path, context));
	const write = async (path: string, text: string) => getOrThrow(await workspace.writeFile(path, text, context));
	const state = "the-state-of-this-test";
	/** The server's epoch, as a machine learns it: by a probe. */
	const epoch = async () => ((await stub.syncFrame("mac", { type: "workspace-sync", pass: "p", seq: 0, state, after: "", files: [], probe: true })) as { epoch: string }).epoch;
	let n = 0;
	const list = async (files: WorkspaceSyncFrame["files"]) => stub.syncFrame("mac", { type: "workspace-sync", pass: `p${++n}`, seq: 1, state, epoch: await epoch(), after: "", files });
	const put = async (path: string, text: string, base?: string) => stub.syncFrame("mac", { type: "workspace-put", pass: "p", state, epoch: await epoch(), path, hash: await hashOf(text), ...(base !== undefined && { base }), data: toBase64(bytes(text)) });
	const get = async (path: string) => stub.syncFrame("mac", { type: "workspace-get", pass: "p", state, epoch: await epoch(), path });
	return { stub, sh, read, write, list, put, get, state, epoch };
}

describe("workspace sync over the store", () => {
	it("takes a machine's files into ~/workspace, lists the cloud's, and sends one", async () => {
		const { stub, read, write, list, put, get, state, epoch } = open();
		expect(await put("notes/plan.md", "one")).toMatchObject({ result: "taken" });
		expect(await read("~/workspace/notes/plan.md")).toBe("one");
		await write("~/workspace/notes/cloud.md", "from the cloud");
		await write("~/outside.md", "not in the workspace folder");
		await write("/tmp/scratch.md", "scratch");
		const reply = await list([{ path: "notes/plan.md", hash: await hashOf("one") }]);
		expect(reply).toMatchObject({ same: ["notes/plan.md"], want: [], have: [{ path: "notes/cloud.md", hash: await hashOf("from the cloud") }] });
		expect(await get("notes/cloud.md")).toMatchObject({ hash: await hashOf("from the cloud"), data: toBase64(bytes("from the cloud")) });
		expect(await get("../outside.md")).not.toHaveProperty("data");
		// In two parts: each answers for its own range of paths only.
		const range = async (after: string, upto?: string) => stub.syncFrame("mac", { type: "workspace-sync", pass: `r${after}`, seq: 1, state, epoch: await epoch(), after, ...(upto !== undefined && { upto }), files: [] });
		expect(await range("", "notes/a.md")).toMatchObject({ have: [] });
		expect(await range("notes/a.md", "notes/cloud.md")).toMatchObject({ have: [{ path: "notes/cloud.md" }] });
		expect(await range("notes/cloud.md")).toMatchObject({ have: [{ path: "notes/plan.md" }] });
	});

	it("replaces the cloud's file only from the version the machine had, and keeps what it replaced as a version", async () => {
		const { stub, read, write, list, put } = open();
		await put("plan.md", "one");
		expect(await put("plan.md", "two", await hashOf("one"))).toMatchObject({ result: "taken" });
		expect(await read("~/workspace/plan.md")).toBe("two");
		const versions = getOrThrowReply(await stub.versions("/home/pi/workspace/plan.md"));
		expect(versions).toMatchObject([{ how: "replaced", by: "sync from mac" }]);
		// Changed in the cloud since: both are kept.
		await write("~/workspace/plan.md", "two, edited in the cloud");
		expect(await put("plan.md", "three", await hashOf("two"))).toMatchObject({ result: "conflict", copy: "plan (conflict from mac).md", hash: await hashOf("two, edited in the cloud") });
		expect(await read("~/workspace/plan.md")).toBe("two, edited in the cloud");
		expect(await read("~/workspace/plan (conflict from mac).md")).toBe("three");
		// The same again names the same copy; another version, the next.
		expect(await put("plan.md", "three", await hashOf("two"))).toMatchObject({ result: "conflict", copy: "plan (conflict from mac).md" });
		expect(await put("plan.md", "four", await hashOf("two"))).toMatchObject({ result: "conflict", copy: "plan (conflict from mac 2).md" });
		// The machine, unchanged since, is only behind.
		expect(await list([{ path: "plan.md", hash: await hashOf("two"), base: await hashOf("two") }])).toMatchObject({ want: [], have: expect.arrayContaining([{ path: "plan.md", hash: await hashOf("two, edited in the cloud") }]) });
		// With no word of the version it was edited from, a file replaces nothing, though the server saw this machine with the cloud's.
		await put("seen.md", "one");
		expect(await put("seen.md", "older")).toMatchObject({ result: "conflict", copy: "seen (conflict from mac).md" });
		expect(await read("~/workspace/seen.md")).toBe("one");
	});

	it("sees a file a command appended to as changed", async () => {
		const { sh, list, put } = open();
		await put("log.md", "one\n");
		await sh("echo two >> ~/workspace/log.md; echo three >> ~/workspace/log.md");
		expect(await list([{ path: "log.md", hash: await hashOf("one\n"), base: await hashOf("one\n") }])).toMatchObject({ have: [{ path: "log.md", hash: await hashOf("one\ntwo\nthree\n") }] });
	});

	it("leaves alone a repository of its own, what is behind a link, and what is too long", async () => {
		const { stub, sh, read, write, list, put, get, state, epoch } = open();
		await sh("mkdir -p ~/workspace/app/.git ~/elsewhere && echo ref > ~/workspace/app/.git/HEAD && echo code > ~/workspace/app/main.md && ln -s ~/elsewhere ~/workspace/linked && echo x > ~/workspace/file.md && ln -s /home/pi/secret ~/workspace/link.md");
		await write("~/secret", "secret");
		await write("~/workspace/long.png", "x".repeat(SYNC_FILE_BYTES + 1));
		await write("~/workspace/ok.md", "ok");
		expect(await put("app/new.md", "new")).toMatchObject({ result: "refused" });
		expect(await put("linked/planted.md", "planted")).toMatchObject({ result: "refused" });
		expect(await put("file.md/under.md", "under a file")).toMatchObject({ result: "refused" });
		expect(await put("link.md", "through the link")).toMatchObject({ result: "refused" });
		expect(await put("long.png", "short")).toMatchObject({ result: "refused" });
		expect(await put("big.png", "x".repeat(SYNC_FILE_BYTES + 1))).toMatchObject({ result: "refused" });
		expect(await put("cut.md", "whole")).toMatchObject({ result: "taken" });
		// Cut short on the way: the whole file it had is not replaced.
		expect(await stub.syncFrame("mac", { type: "workspace-put", pass: "p", state, epoch: await epoch(), path: "cut.md", hash: await hashOf("whole, and more"), base: await hashOf("whole"), data: toBase64(bytes("whole, a")) })).toMatchObject({ result: "refused" });
		expect(await read("~/workspace/cut.md")).toBe("whole");
		for (const path of ["app/main.md", "link.md", "long.png", "linked/planted.md"]) expect(await get(path)).not.toHaveProperty("data");
		expect(await read("~/secret")).toBe("secret");
		expect((await sh("ls ~/elsewhere ~/workspace/app")).stdout).toBe("/home/pi/elsewhere:\n\n/home/pi/workspace/app:\nmain.md\n");
		const reply = await list([{ path: "app/main.md", hash: await hashOf("mine") }, { path: "long.png", hash: await hashOf("mine") }]);
		expect(reply).toMatchObject({ same: [], want: [], have: [{ path: "cut.md" }, { path: "file.md" }, { path: "ok.md" }] });
	});

	it("does not take again a file deleted in the cloud that the machine still has as it was", async () => {
		const { sh, list, put } = open();
		await put("a.md", "a");
		await sh("rm ~/workspace/a.md");
		expect(await list([{ path: "a.md", hash: await hashOf("a"), base: await hashOf("a") }])).toMatchObject({ want: [], have: [] });
		expect(await put("a.md", "a")).toMatchObject({ result: "refused" });
		expect(await list([{ path: "a.md", hash: await hashOf("a, edited"), base: await hashOf("a") }])).toMatchObject({ want: ["a.md"] });
		expect(await put("a.md", "a, edited", await hashOf("a"))).toMatchObject({ result: "taken" });
	});
});

describe("workspace sync records", () => {
	it("starts over under a new epoch when a backup's files are put back, and answers nothing asked under the old one", async () => {
		const { stub, read, list, put, get, state, epoch } = open();
		await put("plan.md", "new");
		const before = await epoch();
		expect(await epoch()).toBe(before);
		// As the restore route writes a backup's file (src/agent-do.ts).
		await stub.write("/home/pi/workspace/plan.md", bytes("old"), { by: "user", batch: "restore" }, { parents: true });
		const after = await epoch();
		expect(after).not.toBe(before);
		const stale = { pass: "s", state, epoch: before };
		expect(await stub.syncFrame("mac", { type: "workspace-sync", seq: 1, ...stale, after: "", files: [] })).toMatchObject({ restart: true, epoch: after });
		expect(await stub.syncFrame("mac", { type: "workspace-get", ...stale, path: "plan.md" })).toMatchObject({ restart: true });
		expect(await stub.syncFrame("mac", { type: "workspace-put", ...stale, path: "plan.md", hash: await hashOf("newer"), base: await hashOf("old"), data: toBase64(bytes("newer")) })).toMatchObject({ result: "refused", restart: true });
		expect(await read("~/workspace/plan.md")).toBe("old");
		// Under the new one, the machine's newer file with no version in common is one both changed.
		expect(await list([{ path: "plan.md", hash: await hashOf("new") }])).toMatchObject({ want: ["plan.md"], have: [] });
		expect(await put("plan.md", "new")).toMatchObject({ result: "conflict", copy: "plan (conflict from mac).md" });
		expect(await get("plan.md")).toMatchObject({ hash: await hashOf("old") });
		// Any other write leaves the epoch as it is.
		await stub.write("/home/pi/workspace/other.md", bytes("x"), { by: "user", batch: "b" }, { parents: true });
		expect(await epoch()).toBe(after);
	});

	it("forgets what it saw of a machine that comes with another state", async () => {
		const { stub, sh, list, put, epoch } = open();
		await put("a.md", "a");
		await sh("rm ~/workspace/a.md");
		// The same state: deleted in the cloud, and the machine's unchanged file is not taken again.
		expect(await list([{ path: "a.md", hash: await hashOf("a") }])).toMatchObject({ want: [] });
		// Another folder under the same id: nothing is known of it, so its file is new.
		expect(await stub.syncFrame("mac", { type: "workspace-sync", pass: "o", seq: 1, state: "another-state-altogether", epoch: await epoch(), after: "", files: [{ path: "a.md", hash: await hashOf("a") }] })).toMatchObject({ want: ["a.md"] });
	});

	it("takes and gives no path with a dot name, and none spelled as another is but for case or the form of an accent", async () => {
		const { sh, read, write, list, put, get } = open();
		await write("~/workspace/Notes.md", "Notes");
		await write("~/workspace/Dir/a.md", "a");
		await write("~/workspace/caf\u00e9.md", "composed");
		await write("~/workspace/Twin.md", "one");
		await write("~/workspace/twin.md", "another");
		await sh("mkdir -p ~/workspace/.GIT ~/workspace/.vscode ~/workspace/pi-term && echo x > ~/workspace/.GIT/config && echo x > ~/workspace/.vscode/tasks.json && echo x > ~/workspace/.env && echo x > ~/workspace/pi-term/user.md");
		for (const path of ["notes.md", "NOTES.md", "dir/b.md", "cafe\u0301.md", ".env", ".GIT/config", ".git/config", "a/.envrc", "PI-TERM/USER.md"]) expect(await put(path, "x"), path).toMatchObject({ result: "refused" });
		for (const path of ["Twin.md", "twin.md", ".env", ".GIT/config", ".vscode/tasks.json", "pi-term/user.md"]) expect(await get(path), path).not.toHaveProperty("data");
		expect(await put("Dir/b.md", "b")).toMatchObject({ result: "taken" });
		const reply = await list([{ path: "NOTES.md", hash: await hashOf("x") }]);
		expect(reply).toMatchObject({ want: [], have: [{ path: "Dir/a.md" }, { path: "Dir/b.md" }, { path: "caf\u00e9.md" }], twins: expect.arrayContaining(["NOTES.md", "Twin.md", "twin.md"]) });
		expect(await read("~/workspace/Notes.md")).toBe("Notes");
		// The workspace folder's own `.git` makes no repository of the whole folder.
		await sh("mkdir -p ~/workspace/.git && echo x > ~/workspace/.git/HEAD");
		expect(await put("top.md", "top")).toMatchObject({ result: "taken" });
	});
});

describe("what a machine may send and be sent", () => {
	it("takes and gives only notes and attachments by their names, and nothing in a bare git repository or PiTerm's own folder", async () => {
		const { sh, write, list, put, get, stub, state, epoch } = open();
		// A bare repository has no dot name: `git status` in such a folder runs what its `config` says.
		await sh("mkdir -p ~/workspace/proj/objects ~/workspace/proj/refs ~/workspace/half/objects ~/workspace/pi-term/skills/tidy && cd ~/workspace && echo ref > proj/HEAD && echo cfg > proj/config && echo n > proj/notes.md && echo o > half/objects/o.md && echo s > pi-term/skills/tidy/SKILL.md && echo x > run.sh && echo x > Makefile");
		await write("~/workspace/ok.md", "ok");
		for (const path of ["proj/HEAD", "proj/config", "proj/notes.md", "run.sh", "Makefile", "pi-term/skills/tidy/SKILL.md"]) expect(await get(path), path).not.toHaveProperty("data");
		for (const path of ["proj/config", "proj/new.md", "proj/refs/x.md", "new/HEAD", "tool.sh", "noext", "pi-term/skills/mine/SKILL.md", "pi-term/notes.md", "VSCODE~1/tasks.json", "u\u017fer.md"]) expect(await put(path, "x"), path).toMatchObject({ result: "refused" });
		// Two of the three names are there: nothing that would add the third, whatever its case.
		expect(await put("half/Refs/r.md", "r")).toMatchObject({ result: "taken" });
		expect(await put("half/HEAD/h.md", "h")).toMatchObject({ result: "refused" });
		expect(await put("half/other.md", "now in a repository")).toMatchObject({ result: "taken" });
		await sh("echo ref > ~/workspace/half/head");
		expect(await put("half/more.md", "more")).toMatchObject({ result: "refused" });
		expect(await list([{ path: "half/other.md", hash: await hashOf("mine") }, { path: "proj/notes.md", hash: await hashOf("mine") }])).toMatchObject({ same: [], want: [], have: [{ path: "ok.md" }] });
		// A conflict copy is given no name the machine says another file of its own has.
		expect(await put("plan.md", "one")).toMatchObject({ result: "taken" });
		await write("~/workspace/plan.md", "the cloud's");
		const frame = { type: "workspace-put" as const, pass: "p", state, epoch: await epoch(), path: "plan.md", hash: await hashOf("the machine's"), base: await hashOf("one"), data: toBase64(bytes("the machine's")) };
		expect(await stub.syncFrame("mac", { ...frame, avoid: [1, 2] })).toMatchObject({ result: "conflict", copy: "plan (conflict from mac 3).md" });
	});
});

describe("workspace sync through the agent", () => {
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	const answers = (runner: { socket: WebSocket }) => {
		const got: { type: string; [key: string]: unknown }[] = [];
		runner.socket.addEventListener("message", (event) => {
			const frame = JSON.parse(event.data as string);
			if (typeof frame.type === "string" && frame.type.startsWith("workspace-")) got.push(frame);
		});
		return got;
	};

	it("answers a machine that syncs, and tells any other only that it does not", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("workspace-sync-agent"));
		const mac = await fakeRunner(stub, { hello: { workspaceSync: true } });
		const old = await fakeRunner(stub, { runnerId: "old", token: await mintRunnerToken(stub, "old") });
		const office = await fakeRunner(stub, { runnerId: "office", token: await mintRunnerToken(stub, "office", { preset: "restricted" }), hello: { workspaceSync: true } });
		const [toMac, toOld, toOffice] = [answers(mac), answers(old), answers(office)];
		const state = "the-state-of-this-test";
		const probe = { type: "workspace-sync", pass: "p", seq: 0, state, after: "", files: [], probe: true } as const;
		mac.send(probe);
		await sleep(150);
		const epoch = toMac[0]!.epoch as string;
		expect(epoch).toMatch(/^[\w-]{8,}$/);
		const put = { type: "workspace-put", pass: "p", state, epoch, path: "note.md", hash: await hashOf("note"), data: toBase64(bytes("note")) } as const;
		const list = { type: "workspace-sync", pass: "p", seq: 1, state, epoch, after: "", files: [] } as const;

		mac.send(put);
		mac.send(list);
		await sleep(150);
		expect(toMac.slice(1)).toMatchObject([{ type: "workspace-put-reply", result: "taken" }, { type: "workspace-sync-reply", have: [{ path: "note.md" }] }]);
		mac.send({ type: "workspace-get", pass: "p", state, epoch, path: "note.md" });

		for (const other of [old, office]) {
			other.send({ ...put, path: "theirs.md" });
			other.send({ type: "workspace-get", pass: "p", state, epoch, path: "note.md" });
			other.send(probe);
		}
		await sleep(150);
		expect(toMac.at(-1)).toMatchObject({ type: "workspace-file", data: toBase64(bytes("note")) });
		expect(toOld).toEqual([{ type: "workspace-sync-reply", pass: "p", seq: 0, off: "this machine does not sync with the cloud workspace" }]);
		expect(toOffice).toEqual([{ type: "workspace-sync-reply", pass: "p", seq: 0, off: "this machine may not sync the workspace" }]);
		// Nothing of theirs was taken; the Mac's file is in this agent's own cloud workspace.
		const workspace = env.WORKSPACE!.get(env.WORKSPACE!.idFromName("workspace-sync-agent"));
		expect(await workspace.syncFrame("mac", { ...list, pass: "q" })).toMatchObject({ have: [{ path: "note.md" }] });
	});
});

function getOrThrowReply<T>(reply: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
	if (!reply.ok) throw new Error(reply.error.message);
	return reply.value;
}
