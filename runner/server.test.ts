import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type CallFrame, encode, type FromRunner, type ResultFrame } from "../src/runner/protocol.ts";
import { AccessControl, probeBubblewrap } from "./access.ts";
import { RunnerServer, setShellEnv } from "./server.ts";

let dir: string;
let frames: FromRunner[];
let server: RunnerServer;
let nextId = 1;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "pi-term-runner-"));
	frames = [];
	await writeFile(join(dir, "access.jsonc"), JSON.stringify({ folders: [{ path: dir, access: "read-write" }] }));
	server = new RunnerServer((frame) => frames.push(frame), new AccessControl(join(dir, "access.jsonc"), join(dir, "state")));
});

afterEach(async () => {
	server.close();
	await rm(dir, { recursive: true, force: true });
});

function call(method: CallFrame["method"], ...args: unknown[]): { id: number; done: Promise<ResultFrame> } {
	const id = nextId++;
	const done = server.handle({ type: "call", id, method, cwd: dir, args: encode(args) as unknown[] }).then(() => {
		const result = frames.find((f): f is ResultFrame => f.type === "result" && f.id === id);
		if (!result) throw new Error(`no result for ${id}`);
		return result;
	});
	return { id, done };
}

/**
 * File methods run in the confined file helper, and commands in the sandbox: Seatbelt on macOS; on Linux, bubblewrap,
 * where it can make one (CI installs it). Without it, the runner refuses both rather than run them unconfined.
 */
const sandboxed = it.runIf(process.platform === "darwin" || (process.platform === "linux" && probeBubblewrap().ok));

sandboxed("runs a command in the call's cwd and streams output before the result", async () => {
	const { id, done } = call("exec", "pwd; echo second line", { streamOutput: true });
	expect(await done).toEqual({ type: "result", id, ok: true, value: { exitCode: 0 } });
	const outputs = frames.filter((f) => f.type === "output" && f.id === id).map((f) => (f as { text: string }).text);
	expect(outputs.join("")).toContain("second line");
	expect(outputs.join("")).toContain(dir.split("/").at(-1));
	expect(frames.at(-1)?.type).toBe("result"); // output never trails the result
});

sandboxed("turns a command's run key into the run's git settings, never a variable of its own", async () => {
	setShellEnv({ GIT_CONFIG_COUNT: "1" }, (run) => ({ GIT_CONFIG_COUNT: "2", GIT_CONFIG_VALUE_1: run }));
	try {
		const { done } = call("exec", 'echo "count=$GIT_CONFIG_COUNT key=$GIT_CONFIG_VALUE_1 var=${PI_TERM_GIT_RUN-unset} own=$OWN"', { streamOutput: true, env: { PI_TERM_GIT_RUN: "1.abc", OWN: "kept" } });
		await done;
		const first = frames.filter((f) => f.type === "output").map((f) => (f as { text: string }).text).join("");
		expect(first).toContain("count=2 key=1.abc var=unset own=kept\n");
		// Without one, the shared settings.
		frames = [];
		await call("exec", 'echo "count=$GIT_CONFIG_COUNT key=$GIT_CONFIG_VALUE_1"', { streamOutput: true }).done;
		expect(frames.filter((f) => f.type === "output").map((f) => (f as { text: string }).text).join("")).toContain("count=1 key=\n");
	} finally {
		setShellEnv({});
	}
});

sandboxed("adds the shell variables the runner sets (git's GitHub route) to commands, without credentials", async () => {
	process.env.PI_TERM_TEST_TOKEN = "secret";
	setShellEnv({ GIT_CONFIG_COUNT: "1" });
	try {
		const { done } = call("exec", 'echo "count=$GIT_CONFIG_COUNT token=$PI_TERM_TEST_TOKEN"', { streamOutput: true });
		await done;
		const output = frames.filter((f) => f.type === "output").map((f) => (f as { text: string }).text).join("");
		expect(output).toContain("count=1 token=\n");
	} finally {
		setShellEnv({});
		delete process.env.PI_TERM_TEST_TOKEN;
	}
});

sandboxed("reports a non-zero exit code as a successful result", async () => {
	expect(await call("exec", "exit 3", {}).done).toMatchObject({ ok: true, value: { exitCode: 3 } });
});

sandboxed("cancels a running command", async () => {
	const { id, done } = call("exec", "sleep 30", {});
	await new Promise((resolve) => setTimeout(resolve, 200));
	const started = Date.now();
	await server.handle({ type: "cancel", id });
	const result = await done;
	expect(Date.now() - started).toBeLessThan(5_000);
	expect(result).toMatchObject({ ok: false, error: { kind: "exec", code: "aborted" } });
});

sandboxed("writes and reads text and binary files relative to cwd", async () => {
	expect(await call("writeFile", "notes/a.txt", "hello").done).toMatchObject({ ok: true }); // creates the parent
	expect(await readFile(join(dir, "notes/a.txt"), "utf8")).toBe("hello");
	expect(await call("readTextFile", "notes/a.txt").done).toMatchObject({ ok: true, value: "hello" });

	await call("writeFile", "bin.dat", new Uint8Array([0, 255, 7])).done;
	const binary = await call("readBinaryFile", "bin.dat").done;
	expect(binary).toEqual({ type: "result", id: binary.id, ok: true, value: { $bytes: "AP8H" } });
});

sandboxed("maps filesystem failures to file errors", async () => {
	expect(await call("readTextFile", "missing.txt").done).toMatchObject({
		ok: false,
		error: { kind: "file", code: "not_found" },
	});
});

sandboxed("serves line readers through handles", async () => {
	await call("writeFile", "lines.txt", "one\ntwo\n").done;
	const opened = await call("openTextLineReader", "lines.txt").done;
	expect(opened).toMatchObject({ ok: true, value: { $reader: expect.any(Number) } });
	const handle = (opened as { value: unknown }).value;
	expect(await call("reader.readLine", handle).done).toMatchObject({ value: { text: "one", terminated: true } });
	expect(await call("reader.readLine", handle).done).toMatchObject({ value: { text: "two", terminated: true } });
	expect(await call("reader.close", handle).done).toMatchObject({ ok: true });
	expect(await call("reader.readLine", handle).done).toMatchObject({ thrown: expect.stringContaining("unknown reader") });
});

sandboxed("treats null option arguments as omitted", async () => {
	const result = await call("createTempDir", undefined).done;
	expect(result).toMatchObject({ ok: true });
	expect((result as { value: string }).value).not.toContain("null");
});
