import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { expect, it } from "vitest";
import type { CallFrame, RunnerHello, ToRunner } from "../../src/runner/protocol.ts";
import { RemoteExecutionEnv, RunnerLink } from "../../src/runner/remote-env.ts";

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
