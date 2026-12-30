import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { expect, it } from "vitest";
import type { CallFrame, RunnerHello, ToRunner } from "../../src/runner/protocol.ts";
import { DeferredExecutionEnv, RemoteExecutionEnv, RunnerLink } from "../../src/runner/remote-env.ts";

const HELLO: RunnerHello = { type: "hello", runnerId: "mac", hostname: "test-mac", platform: "darwin", home: "/Users/test", version: "test" };

/** A link whose fake runner answers every call at once: readers get handle 1, as each new connection numbers them. */
function fakeLink() {
	const calls: CallFrame[] = [];
	const link: RunnerLink = new RunnerLink(
		"mac",
		{
			send(data) {
				const frame = JSON.parse(data) as ToRunner;
				if (frame.type !== "call") return;
				calls.push(frame);
				const value = frame.method === "openTextLineReader" ? { $reader: 1 } : { text: "line", lineNumber: 1 };
				queueMicrotask(() => link.handle({ type: "result", id: frame.id, ok: true, value }));
			},
			close() {},
		},
		HELLO,
		{ staleMs: 60_000, checkMs: 60_000, freshMs: 60_000, quietMs: 60_000, answerMs: 60_000, heartbeatAt: () => undefined },
		Date.now(),
	);
	return { link, calls };
}

it("keeps a reader bound to the connection that opened it", async () => {
	const first = fakeLink();
	let current = first.link;
	const env = new RemoteExecutionEnv("mac", "/Users/test", () => current);

	const opened = await env.openTextLineReader("notes.txt", BACKGROUND_CONTEXT);
	if (!opened.ok) throw opened.error;
	const reader = opened.value;
	expect((await reader.readLine(BACKGROUND_CONTEXT)).ok).toBe(true);

	// The runner reconnects: the old link closes and a new one, with its own reader numbering, takes over.
	first.link.close("replaced by a newer connection");
	const second = fakeLink();
	current = second.link;

	const read = await reader.readLine(BACKGROUND_CONTEXT);
	if (read.ok) throw new Error("a stale reader read through the new connection");
	expect(read.error.message).toContain("reconnected");
	await reader.close(BACKGROUND_CONTEXT);
	expect(second.calls.map((call) => call.method)).toEqual([]);
	expect(first.calls.map((call) => call.method)).toEqual(["openTextLineReader", "reader.readLine"]);
});

it("starts a command in the chosen machine's folder, not the one bash read before the machine was chosen or before a move", async () => {
	const mac = fakeLink();
	const work = fakeLink();
	let machine: "mac" | "work" = "work";
	let moved = false;
	const env = new DeferredExecutionEnv(
		"/Users/test",
		async () => (machine === "work" ? new RemoteExecutionEnv("work", "/home/me", () => work.link) : new RemoteExecutionEnv("mac", "/Users/test", () => mac.link)),
		() => moved,
	);
	// bash reads the folder as its call starts: the guess, from the machine the chat last used.
	const guess = env.cwd;
	await env.exec("make", { cwd: guess }, BACKGROUND_CONTEXT);
	expect(work.calls[0]).toMatchObject({ method: "exec", cwd: "/home/me" });
	expect((work.calls[0]!.args[1] as { cwd?: string }).cwd).toBe("/home/me");
	// A folder the command names itself is its own.
	await env.exec("make", { cwd: "/home/me/src" }, BACKGROUND_CONTEXT);
	expect((work.calls[1]!.args[1] as { cwd?: string }).cwd).toBe("/home/me/src");
	// The run moves: a folder read before the move is the other machine's.
	const before = env.cwd;
	machine = "mac";
	moved = true;
	await env.exec("ls", { cwd: before }, BACKGROUND_CONTEXT);
	expect((mac.calls[0]!.args[1] as { cwd?: string }).cwd).toBe("/Users/test");
});

/** A link whose fake runner answers each call with `answer` (and may stream output first), with this hello. */
function answeringLink(hello: RunnerHello, answer: (frame: CallFrame, link: RunnerLink) => unknown) {
	const calls: CallFrame[] = [];
	const link: RunnerLink = new RunnerLink(
		"mac",
		{
			send(data) {
				const frame = JSON.parse(data) as ToRunner;
				if (frame.type !== "call") return;
				calls.push(frame);
				queueMicrotask(() => link.handle({ type: "result", id: frame.id, ok: true, value: answer(frame, link) as never }));
			},
			close() {},
		},
		hello,
		{ staleMs: 60_000, checkMs: 60_000, freshMs: 60_000, quietMs: 60_000, answerMs: 60_000, heartbeatAt: () => undefined },
		Date.now(),
	);
	return { link, calls };
}

const FILE = new TextEncoder().encode("one\ntwo\nthree");
const INFO = { name: "notes.txt", path: "/Users/test/notes.txt", kind: "file", size: FILE.byteLength, mtimeMs: 1 };

it("asks before each call, an open reader's reads too, whether the machine may still be used", async () => {
	const { link, calls } = answeringLink({ ...HELLO, readers: true }, (frame) => (frame.method === "openBinaryReader" ? { $reader: 3 } : frame.method === "reader.read" ? { $bytes: "" } : null));
	let over = false;
	const env = new RemoteExecutionEnv("mac", "/Users/test", () => link, undefined, undefined, undefined, undefined, async () => (over ? { ok: false, error: { kind: "exec", code: "shell_unavailable", message: "not yours" } } : undefined));
	const opened = await env.openBinaryReader("notes.txt", undefined, BACKGROUND_CONTEXT);
	if (!opened.ok) throw opened.error;
	expect((await opened.value.read(0, 1, BACKGROUND_CONTEXT)).ok).toBe(true);
	over = true;
	expect(await opened.value.read(0, 1, BACKGROUND_CONTEXT)).toMatchObject({ ok: false });
	expect(await env.readRange("notes.txt", 0, 1, BACKGROUND_CONTEXT)).toMatchObject({ ok: false });
	expect(await env.exec("ls", undefined, BACKGROUND_CONTEXT)).toMatchObject({ ok: false });
	await opened.value.close(BACKGROUND_CONTEXT);
	expect(calls.map(({ method }) => method)).toEqual(["openBinaryReader", "reader.read", "reader.close"]);
});

it("reads a file through a binary reader the runner keeps, its open going through the gate", async () => {
	const { link, calls } = answeringLink({ ...HELLO, readers: true }, (frame) => {
		if (frame.method === "openBinaryReader") return { $reader: 3 };
		if (frame.method === "reader.info") return INFO;
		if (frame.method === "reader.read") return { $bytes: Buffer.from("two").toString("base64") };
		if (frame.method === "reader.scanLines") return { newlines: 2, start: 4, end: 7, firstLineEnd: 7, lastLineStart: 4, selectedBytes: 3, firstLineBytes: 3 };
		return null;
	});
	const gated: string[] = [];
	const env = new RemoteExecutionEnv("mac", "/Users/test", () => link, undefined, (run) => {
		gated.push("call");
		return run();
	});
	const opened = await env.openBinaryReader("notes.txt", { noFollow: true }, BACKGROUND_CONTEXT);
	if (!opened.ok) throw opened.error;
	expect((await opened.value.info(BACKGROUND_CONTEXT)).ok).toBe(true);
	const read = await opened.value.read(4, 3, BACKGROUND_CONTEXT);
	expect(read.ok && new TextDecoder().decode(read.value)).toBe("two");
	expect(await opened.value.scanLines({ startLine: 1, endLine: 2 }, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { start: 4, end: 7 } });
	await opened.value.close(BACKGROUND_CONTEXT);
	expect(calls.map((call) => [call.method, call.args])).toEqual([
		["openBinaryReader", ["notes.txt", { noFollow: true }]],
		["reader.info", [{ $reader: 3 }]],
		["reader.read", [{ $reader: 3 }, 4, 3]],
		["reader.scanLines", [{ $reader: 3 }, { startLine: 1, endLine: 2 }]],
		["reader.close", [{ $reader: 3 }]],
	]);
	expect(gated).toEqual(["call"]);
});

it("reads a file whole, once, from a runner too old to keep a binary reader, and scans it here", async () => {
	const { link, calls } = answeringLink(HELLO, (frame) => (frame.method === "fileInfo" ? INFO : frame.method === "readBinaryFile" ? { $bytes: Buffer.from(FILE).toString("base64") } : null));
	const env = new RemoteExecutionEnv("mac", "/Users/test", () => link);
	const opened = await env.openBinaryReader("notes.txt", undefined, BACKGROUND_CONTEXT);
	if (!opened.ok) throw opened.error;
	const reader = opened.value;
	expect(await reader.info(BACKGROUND_CONTEXT)).toEqual({ ok: true, value: { ...INFO, size: FILE.byteLength } });
	const read = await reader.read(8, 100, BACKGROUND_CONTEXT);
	expect(read.ok && new TextDecoder().decode(read.value)).toBe("three");
	expect(await reader.scanLines({ startLine: 1, endLine: 2 }, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { newlines: 2, start: 4, end: 7 } });
	await reader.close(BACKGROUND_CONTEXT);
	expect(calls.map((call) => call.method)).toEqual(["fileInfo", "readBinaryFile"]);
});

it("says a directory is one when an older runner is asked for its binary reader, and pages its listing for a directory reader", async () => {
	const entries = ["a", "b", "c"].map((name) => ({ name, path: `/Users/test/d/${name}`, kind: "file", size: 1, mtimeMs: 1 }));
	const { link } = answeringLink(HELLO, (frame) => (frame.method === "fileInfo" ? { ...INFO, kind: "directory" } : frame.method === "listDir" ? entries : null));
	const env = new RemoteExecutionEnv("mac", "/Users/test", () => link);
	const opened = await env.openBinaryReader("d", undefined, BACKGROUND_CONTEXT);
	expect(opened.ok ? undefined : opened.error.code).toBe("is_directory");
	const dir = await env.openDirReader("d", BACKGROUND_CONTEXT);
	if (!dir.ok) throw dir.error;
	expect(await dir.value.next(2, BACKGROUND_CONTEXT)).toEqual({ ok: true, value: { entries: entries.slice(0, 2), done: false } });
	expect(await dir.value.next(2, BACKGROUND_CONTEXT)).toEqual({ ok: true, value: { entries: entries.slice(2), done: true } });
});

it("refuses to watch files, and an argv command on a runner too old to run one without a shell", async () => {
	const { link, calls } = answeringLink(HELLO, () => ({ exitCode: 0 }));
	const env = new RemoteExecutionEnv("mac", "/Users/test", () => link);
	const watched = await env.watch([{ path: "/Users/test" }], () => {}, BACKGROUND_CONTEXT);
	expect(watched.ok ? undefined : watched.error.code).toBe("not_supported");
	const argv = await env.exec(["ls", "-l"], undefined, BACKGROUND_CONTEXT);
	expect(argv.ok ? undefined : argv.error.message).toContain("too old to run a command without a shell");
	expect((await env.exec("ls", undefined, BACKGROUND_CONTEXT)).ok).toBe(true);
	expect(calls.map((call) => call.method)).toEqual(["exec"]);
});

it("refuses an argv command for the old runner a reconnect brings, which was not there to ask before", async () => {
	const { link, calls } = answeringLink(HELLO, () => ({ exitCode: 0 }));
	let current: typeof link | undefined;
	const env = new RemoteExecutionEnv("cloud", "/root", () => current, async () => {
		current = link;
	});
	const argv = await env.exec(["ls", "-l"], undefined, BACKGROUND_CONTEXT);
	expect(argv.ok ? undefined : argv.error.message).toContain("too old to run a command without a shell");
	expect(calls).toEqual([]);
});

it("hands on each output chunk's stream and what the runner left out", async () => {
	const { link } = answeringLink({ ...HELLO, readers: true }, (frame, own) => {
		own.handle({ type: "output", id: frame.id, text: "a\n", stream: "stderr" });
		own.handle({ type: "output", id: frame.id, text: "z\n", skipped: { bytes: 10, newlines: 5, endsWithNewline: true } });
		return { exitCode: 0 };
	});
	const env = new RemoteExecutionEnv("mac", "/Users/test", () => link);
	const seen: unknown[] = [];
	await env.exec(["ls"], { onOutput: (text, _context, info) => seen.push([text, info]) }, BACKGROUND_CONTEXT);
	expect(seen).toEqual([
		["a\n", { stream: "stderr" }],
		["z\n", { stream: "stdout", skipped: { bytes: 10, newlines: 5, endsWithNewline: true } }],
	]);
});
