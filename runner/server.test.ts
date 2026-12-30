import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type CallFrame, encode, type FromRunner, type ResultFrame } from "../src/runner/protocol.ts";
import { AccessControl, probeBubblewrap } from "./access.ts";
import { shellCommandOf, RunnerServer, setShellEnv } from "./server.ts";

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
/** Tests that read macOS's own words for a denial, or its paths. */
const onMac = it.runIf(process.platform === "darwin");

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
		// In a folder the user opened, two more follow (`openedFolderEnv`).
		expect(first).toContain("count=4 key=1.abc var=unset own=kept\n");
		// Without one, the shared settings.
		frames = [];
		await call("exec", 'echo "count=$GIT_CONFIG_COUNT key=$GIT_CONFIG_VALUE_1"', { streamOutput: true }).done;
		expect(frames.filter((f) => f.type === "output").map((f) => (f as { text: string }).text).join("")).toContain("count=3 key=false\n");
	} finally {
		setShellEnv({});
	}
});

sandboxed("gives commands their own PATH when the runner's leaves it out", async () => {
	process.env.PI_TERM_COMMAND_PATH = `/commands/bin:${process.env.PATH}`;
	try {
		await call("exec", 'echo "path=$PATH"', { streamOutput: true }).done;
		expect(frames.filter((f) => f.type === "output").map((f) => (f as { text: string }).text).join("")).toContain("path=/commands/bin:");
		expect(process.env.PATH).not.toContain("/commands/bin");
	} finally {
		delete process.env.PI_TERM_COMMAND_PATH;
	}
});

sandboxed("adds the shell variables the runner sets (git's GitHub route) to commands, without credentials", async () => {
	process.env.PI_TERM_TEST_TOKEN = "secret";
	setShellEnv({ GIT_CONFIG_COUNT: "1" });
	try {
		const { done } = call("exec", 'echo "count=$GIT_CONFIG_COUNT token=$PI_TERM_TEST_TOKEN"', { streamOutput: true });
		await done;
		const output = frames.filter((f) => f.type === "output").map((f) => (f as { text: string }).text).join("");
		expect(output).toContain("count=3 token=\n");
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

it("serves binary readers through handles: info, positional reads, a line scan", async () => {
	await call("writeFile", "lines.txt", "one\ntwo\nthree").done;
	const opened = await call("openBinaryReader", "lines.txt", undefined).done;
	expect(opened).toMatchObject({ ok: true, value: { $reader: expect.any(Number) } });
	const handle = (opened as { value: unknown }).value;
	expect(await call("reader.info", handle).done).toMatchObject({ ok: true, value: { kind: "file", size: 13 } });
	expect(await call("reader.read", handle, 4, 3).done).toMatchObject({ ok: true, value: { $bytes: Buffer.from("two").toString("base64") } });
	expect(await call("reader.scanLines", handle, { startLine: 1, endLine: 2 }).done).toMatchObject({ ok: true, value: { newlines: 2, start: 4, end: 7 } });
	// A line reader's method isn't a binary reader's.
	expect(await call("reader.readLine", handle).done).toMatchObject({ thrown: expect.stringContaining("has no reader.readLine") });
	expect(await call("reader.close", handle).done).toMatchObject({ ok: true });
	expect(await call("reader.info", handle).done).toMatchObject({ thrown: expect.stringContaining("unknown reader") });
	expect(await call("openBinaryReader", ".", undefined).done).toMatchObject({ ok: false, error: { kind: "file", code: "is_directory" } });
});

it("serves directory readers through handles, in pages", async () => {
	for (const name of ["a.txt", "b.txt", "c.txt"]) await call("writeFile", `folder/${name}`, name).done;
	const opened = await call("openDirReader", "folder").done;
	expect(opened).toMatchObject({ ok: true, value: { $reader: expect.any(Number) } });
	const handle = (opened as { value: unknown }).value;
	const first = (await call("reader.next", handle, 2).done) as { value: { entries: { name: string }[]; done: boolean } };
	const second = (await call("reader.next", handle, 2).done) as { value: { entries: { name: string }[]; done: boolean } };
	expect([...first.value.entries, ...second.value.entries].map((entry) => entry.name).sort()).toEqual(["a.txt", "b.txt", "c.txt"]);
	expect(first.value.entries).toHaveLength(2);
	expect(second.value.done).toBe(true);
	expect(await call("reader.close", handle).done).toMatchObject({ ok: true });
});

it("refuses a reader outside the granted folders", async () => {
	expect(await call("openBinaryReader", "/etc/hosts", undefined).done).toMatchObject({ ok: false, error: { kind: "file", code: "permission_denied" } });
	expect(await call("openDirReader", "/etc").done).toMatchObject({ ok: false, error: { kind: "file", code: "permission_denied" } });
});

onMac("names each output frame's stream, and runs an argv command without a shell", async () => {
	const { id, done } = call("exec", ["/bin/sh", "-c", "echo out; echo err >&2"], { streamOutput: true });
	expect(await done).toMatchObject({ ok: true, value: { exitCode: 0 } });
	const outputs = frames.filter((f): f is Extract<FromRunner, { type: "output" }> => f.type === "output" && f.id === id);
	expect(outputs.map((f) => f.text).join("")).toContain("out\n");
	expect(outputs.map((f) => f.text).join("")).toContain("err\n");
	for (const frame of outputs) expect(["stdout", "stderr"]).toContain(frame.stream);
});

onMac("confines an argv command as it does a shell command, and hands its words on unparsed", async () => {
	// The runner's own code is outside the granted folder: the sandbox keeps commands from reading it.
	const outside = join(import.meta.dirname, "server.ts");
	const read = async (command: string | string[]) => {
		const { id, done } = call("exec", command, { streamOutput: true });
		const result = (await done) as { ok: boolean; value?: { exitCode: number } };
		const text = frames.filter((f): f is Extract<FromRunner, { type: "output" }> => f.type === "output" && f.id === id).map((f) => f.text).join("");
		return { exitCode: result.value?.exitCode, text };
	};
	expect(await read(`/bin/cat '${outside}'`)).toMatchObject({ exitCode: 1, text: expect.stringContaining("Operation not permitted") });
	expect(await read(["/bin/cat", outside])).toMatchObject({ exitCode: 1, text: expect.stringContaining("Operation not permitted") });
	expect(await read(["/bin/sh", "-c", `/bin/cat '${outside}'`])).toMatchObject({ exitCode: 1, text: expect.stringContaining("Operation not permitted") });
	// Each word arrives as given: no splitting, no expansion, and a quote is only a quote.
	expect(await read(["/usr/bin/printf", "%s|", "a  b", "it's", "$HOME", "*", "-n"])).toEqual({ exitCode: 0, text: "a  b|it's|$HOME|*|-n|" });
	// A list that is not a program and its arguments is refused, never handed to a shell.
	for (const bad of [[], ["ls", 1], { 0: "ls" }]) expect(await call("exec", bad, {}).done).toMatchObject({ ok: false, error: { kind: "exec", code: "spawn_error" } });
});

it("turns a program and its arguments into one exec for the confined shell, each word quoted", () => {
	expect(shellCommandOf("ls -l | wc")).toBe("ls -l | wc");
	for (const bad of [[], ["ls", 1], { 0: "ls" }, undefined, 7]) expect(shellCommandOf(bad)).toBeUndefined();
	// bash, as the wrapper runs it, gives the program exactly the words: nothing split, expanded or run.
	const words = ["a  b", "it's", "$HOME", "*", "-n", "$(touch /tmp/pi-term-never)", "; echo no", ""];
	const ran = spawnSync("/bin/bash", ["-c", shellCommandOf(["/usr/bin/printf", "%s|", ...words])!], { encoding: "utf8" });
	expect(ran.stdout).toBe(`${words.join("|")}|`);
	// The program replaces the shell: a builtin or a function of that name never stands in for it.
	expect(spawnSync("/bin/bash", ["-c", "shopt"], { encoding: "utf8" }).status).toBe(0);
	expect(spawnSync("/bin/bash", ["-c", shellCommandOf(["shopt"])!], { encoding: "utf8" }).status).not.toBe(0);
});

sandboxed("treats null option arguments as omitted", async () => {
	const result = await call("createTempDir", undefined).done;
	expect(result).toMatchObject({ ok: true });
	expect((result as { value: string }).value).not.toContain("null");
});
