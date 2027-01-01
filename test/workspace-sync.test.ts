import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { describe, expect, it } from "vitest";
import type { WorkspaceSyncFrame } from "../src/runner/protocol.ts";
import { WorkspaceEnv } from "../src/workspace/env.ts";
import { contentHash, SYNC_FILE_BYTES, toBase64 } from "../src/workspace/sync-rules.ts";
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
	const list = (files: WorkspaceSyncFrame["files"], seq = 0) => stub.syncFrame("mac", { type: "workspace-sync", pass: "p", seq, after: "", files });
	const put = async (path: string, text: string, base?: string) => stub.syncFrame("mac", { type: "workspace-put", pass: "p", path, hash: await hashOf(text), ...(base !== undefined && { base }), data: toBase64(bytes(text)) });
	const get = (path: string) => stub.syncFrame("mac", { type: "workspace-get", pass: "p", path });
	return { stub, sh, read, write, list, put, get };
}

describe("workspace sync over the store", () => {
	it("takes a machine's files into ~/workspace, lists the cloud's, and sends one", async () => {
		const { stub, read, write, list, put, get } = open();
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
		const range = (after: string, upto?: string) => stub.syncFrame("mac", { type: "workspace-sync", pass: "p", seq: 1, after, ...(upto !== undefined && { upto }), files: [] });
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
		expect(await list([{ path: "plan.md", hash: await hashOf("two"), base: await hashOf("two") }])).toMatchObject({ want: [], have: expect.arrayContaining([{ path: "plan.md", hash: await hashOf("two, edited in the cloud"), over: await hashOf("two") }]) });
	});

	it("sees a file a command appended to as changed", async () => {
		const { sh, list, put } = open();
		await put("log.md", "one\n");
		await sh("echo two >> ~/workspace/log.md; echo three >> ~/workspace/log.md");
		expect(await list([{ path: "log.md", hash: await hashOf("one\n"), base: await hashOf("one\n") }])).toMatchObject({ have: [{ path: "log.md", hash: await hashOf("one\ntwo\nthree\n") }] });
	});

	it("leaves alone a repository of its own, what is behind a link, and what is too long", async () => {
		const { stub, sh, read, write, list, put, get } = open();
		await sh("mkdir -p ~/workspace/app/.git ~/elsewhere && echo ref > ~/workspace/app/.git/HEAD && echo code > ~/workspace/app/main.ts && ln -s ~/elsewhere ~/workspace/linked && echo x > ~/workspace/file && ln -s /home/pi/secret ~/workspace/link.md");
		await write("~/secret", "secret");
		await write("~/workspace/long.bin", "x".repeat(SYNC_FILE_BYTES + 1));
		await write("~/workspace/ok.md", "ok");
		expect(await put("app/new.ts", "new")).toMatchObject({ result: "refused" });
		expect(await put("linked/planted.md", "planted")).toMatchObject({ result: "refused" });
		expect(await put("file/under.md", "under a file")).toMatchObject({ result: "refused" });
		expect(await put("link.md", "through the link")).toMatchObject({ result: "refused" });
		expect(await put("long.bin", "short")).toMatchObject({ result: "refused" });
		expect(await put("big.bin", "x".repeat(SYNC_FILE_BYTES + 1))).toMatchObject({ result: "refused" });
		expect(await put("cut.md", "whole")).toMatchObject({ result: "taken" });
		// Cut short on the way: the whole file it had is not replaced.
		expect(await stub.syncFrame("mac", { type: "workspace-put", pass: "p", path: "cut.md", hash: await hashOf("whole, and more"), base: await hashOf("whole"), data: toBase64(bytes("whole, a")) })).toMatchObject({ result: "refused" });
		expect(await read("~/workspace/cut.md")).toBe("whole");
		for (const path of ["app/main.ts", "link.md", "long.bin", "linked/planted.md"]) expect(await get(path)).not.toHaveProperty("data");
		expect(await read("~/secret")).toBe("secret");
		expect((await sh("ls ~/elsewhere ~/workspace/app")).stdout).toBe("/home/pi/elsewhere:\n\n/home/pi/workspace/app:\nmain.ts\n");
		const reply = await list([{ path: "app/main.ts", hash: await hashOf("mine") }, { path: "long.bin", hash: await hashOf("mine") }]);
		expect(reply).toMatchObject({ same: [], want: [], have: [{ path: "cut.md" }, { path: "file" }, { path: "ok.md" }] });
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
		const put = { type: "workspace-put", pass: "p", path: "note.md", hash: await hashOf("note"), data: toBase64(bytes("note")) } as const;
		const list = { type: "workspace-sync", pass: "p", seq: 0, after: "", files: [] } as const;

		mac.send(put);
		mac.send(list);
		await sleep(150);
		expect(toMac).toMatchObject([{ type: "workspace-put-reply", result: "taken" }, { type: "workspace-sync-reply", have: [{ path: "note.md" }] }]);
		mac.send({ type: "workspace-get", pass: "p", path: "note.md" });

		for (const other of [old, office]) {
			other.send({ ...put, path: "theirs.md" });
			other.send({ type: "workspace-get", pass: "p", path: "note.md" });
			other.send(list);
		}
		await sleep(150);
		expect(toMac.at(-1)).toMatchObject({ type: "workspace-file", data: toBase64(bytes("note")) });
		expect(toOld).toEqual([{ type: "workspace-sync-reply", pass: "p", seq: 0, off: "this machine does not sync with the cloud workspace" }]);
		expect(toOffice).toEqual([{ type: "workspace-sync-reply", pass: "p", seq: 0, off: "this machine may not sync the workspace" }]);
		// Nothing of theirs was taken; the Mac's file is in this agent's own cloud workspace.
		const workspace = env.WORKSPACE!.get(env.WORKSPACE!.idFromName("workspace-sync-agent"));
		expect(await workspace.syncFrame("mac", list)).toMatchObject({ have: [{ path: "note.md" }] });
	});
});

function getOrThrowReply<T>(reply: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
	if (!reply.ok) throw new Error(reply.error.message);
	return reply.value;
}
