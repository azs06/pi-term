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
