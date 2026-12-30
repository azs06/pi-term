import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { describe, expect, it } from "vitest";
import { WorkspaceEnv } from "../src/workspace/env.ts";
import { CHUNK_BYTES, FileStore, INLINE_BYTES, VERSION_DAYS, VERSIONS_EACH } from "../src/workspace/store.ts";

const ROOT = "/home/pi/workspace";
const writer = { by: "test", batch: "b" };

function open(by = "test") {
	const stub = env.WORKSPACE!.get(env.WORKSPACE!.newUniqueId());
	const workspace = new WorkspaceEnv(stub, () => by);
	const sh = async (script: string, options: { cwd?: string; timeout?: number } = {}) => {
		const out = { stdout: "", stderr: "" };
		const result = await workspace.exec(script, { ...options, onOutput: (text, _context, { stream }) => void (out[stream] += text) }, context);
		return { ...out, code: result.ok ? result.value.exitCode : result.error.code, message: result.ok ? "" : result.error.message };
	};
	const read = async (path: string) => getOrThrow(await workspace.readTextFile(path, context));
	const write = async (path: string, text: string) => getOrThrow(await workspace.writeFile(path, text, context));
	return { stub, workspace, sh, read, write };
}

/** A store of its own with a clock the test moves, in a workspace's object. */
async function withStore(use: (store: FileStore, clock: { now: number }, storage: DurableObjectStorage) => Promise<void>) {
	await runInDurableObject(env.WORKSPACE!.get(env.WORKSPACE!.newUniqueId()), async (_instance, state) => {
		const clock = { now: 1_800_000_000_000 };
		await use(new FileStore(state.storage, env.FILES, `test/${state.id.toString()}/`, () => clock.now), clock, state.storage);
	});
}
const text = async (store: FileStore, path: string) => {
	const { entry, blob } = store.open(path);
	return new TextDecoder().decode(await store.readBlob(blob, 0, entry.size));
};
const bytes = (value: string) => new TextEncoder().encode(value);
const rows = (storage: DurableObjectStorage, table: string) => storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;

describe("workspace undo", () => {
	it("keeps what a write replaced and a command deleted, and puts either back", async () => {
		const { stub, sh, read, write } = open("chat 1");
		await write("notes/a.md", "first");
		await write("notes/a.md", "second");
		await write("notes/b.md", "bee");
		const before = await stub.versions(`${ROOT}/notes/a.md`);
		if (!before.ok) throw new Error(before.error.message);
		expect(before.value).toMatchObject([{ path: `${ROOT}/notes/a.md`, size: 5, how: "replaced", by: "chat 1" }]);
		expect((await sh("rm -rf notes")).code).toBe(0);
		const gone = await stub.versions(ROOT);
		if (!gone.ok) throw new Error(gone.error.message);
		const deleted = gone.value.filter(({ how }) => how === "deleted");
		expect(deleted.map(({ path }) => path).sort()).toEqual([`${ROOT}/notes/a.md`, `${ROOT}/notes/b.md`]);
		// One command, one batch: all of it comes back at once.
		expect(new Set(deleted.map(({ batch }) => batch)).size).toBe(1);
		expect(await stub.restoreBatch(deleted[0]!.batch, writer)).toEqual({ ok: true, value: [`${ROOT}/notes/a.md`, `${ROOT}/notes/b.md`] });
		expect(await read("notes/a.md")).toBe("second");
		expect(await stub.restore(before.value[0]!.id, writer)).toMatchObject({ ok: true });
		expect(await read("notes/a.md")).toBe("first");
	});

	it("can undo the undo, and keeps a file made since a delete", async () => {
		await withStore(async (store) => {
			const path = `${ROOT}/a`;
			await store.write(path, bytes("one"), writer);
			await store.write(path, bytes("two"), writer);
			store.restore(store.versions(path)[0]!.id, writer);
			expect(await text(store, path)).toBe("one");
			store.restore(store.versions(path)[0]!.id, writer);
			expect(await text(store, path)).toBe("two");
			store.remove(path, { by: "x", batch: "gone" });
			await store.write(path, bytes("new"), writer);
			expect(store.restoreBatch("gone", writer)).toEqual([]);
			expect(await text(store, path)).toBe("new");
		});
	});

	it("keeps a number of versions for a time, none of scratch files, and no bytes of what it dropped", async () => {
		await withStore(async (store, clock, storage) => {
			for (let i = 0; i < VERSIONS_EACH + 5; i++) await store.write(`${ROOT}/a`, bytes(`v${i}`), writer);
			expect(store.versions(`${ROOT}/a`)).toHaveLength(VERSIONS_EACH);
			await store.write("/tmp/x", bytes("1"), writer);
			await store.write("/tmp/x", bytes("2"), writer);
			expect(store.versions("/tmp/x")).toEqual([]);
			expect(rows(storage, "blobs")).toBe(VERSIONS_EACH + 2);
			clock.now += 86_400_000 * 2;
			await store.sweep();
			expect(store.exists("/tmp/x")).toBe(false);
			expect(store.exists("/tmp")).toBe(true);
			clock.now += 86_400_000 * VERSION_DAYS;
			await store.sweep();
			expect(rows(storage, "versions")).toBe(0);
			expect(rows(storage, "blobs")).toBe(1);
			expect(rows(storage, "chunks")).toBe(1);
			expect(await text(store, `${ROOT}/a`)).toBe(`v${VERSIONS_EACH + 4}`);
		});
	});
});

describe("workspace files", () => {
	it("reads any range across chunks, and appends in place", async () => {
		await withStore(async (store, clock, storage) => {
			const whole = new Uint8Array(CHUNK_BYTES * 2 + 100).map((_, i) => i % 251);
			await store.write(`${ROOT}/big`, whole, writer);
			await store.append(`${ROOT}/big`, whole.slice(0, CHUNK_BYTES), writer);
			const { entry, blob } = store.open(`${ROOT}/big`);
			expect(entry.size).toBe(CHUNK_BYTES * 3 + 100);
			const expected = new Uint8Array([...whole, ...whole.slice(0, CHUNK_BYTES)]);
			for (const [at, length] of [[0, 10], [CHUNK_BYTES - 5, 10], [CHUNK_BYTES * 2 + 95, 20], [entry.size - 3, 50], [100, CHUNK_BYTES * 2 + 500]] as const) {
				expect(await store.readBlob(blob, at, length)).toEqual(expected.slice(at, at + length));
			}
			// One writer adding to its new file is one change; another's, or a later one, keeps what was there.
			expect(rows(storage, "versions")).toBe(0);
			clock.now += 120_000;
			await store.append(`${ROOT}/big`, bytes("end"), writer);
			expect(rows(storage, "versions")).toBe(1);
		});
	});

	it("sends a large file to R2 as it streams, reads ranges of it, and deletes it once nothing needs it", async () => {
		await withStore(async (store, clock, storage) => {
			const size = INLINE_BYTES * 2 + 12_345;
			let sent = 0;
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					const length = Math.min(700_000, size - sent);
					if (length === 0) return controller.close();
					controller.enqueue(new Uint8Array(length).map((_, i) => (sent + i) % 253));
					sent += length;
				},
			});
			await store.write(`${ROOT}/video.bin`, stream, writer);
			const { entry, blob } = store.open(`${ROOT}/video.bin`);
			expect(entry.size).toBe(size);
			expect(rows(storage, "chunks")).toBe(0);
			for (const at of [0, INLINE_BYTES - 2, size - 4]) expect([...(await store.readBlob(blob, at, 4))]).toEqual([0, 1, 2, 3].map((i) => (at + i) % 253));
			const key = storage.sql.exec<{ r2: string }>("SELECT r2 FROM blobs").one().r2;
			await store.append(`${ROOT}/video.bin`, bytes("end"), writer);
			expect(store.stat(`${ROOT}/video.bin`).size).toBe(size + 3);
			await store.sweep();
			expect(await env.FILES!.head(key)).not.toBeNull();
			clock.now += 86_400_000 * (VERSION_DAYS + 1);
			await store.sweep();
			expect(await env.FILES!.head(key)).toBeNull();
			expect(rows(storage, "r2_loose")).toBe(0);
		});
	});

	it("finds an upload that never became a file, and leaves the file alone", async () => {
		await withStore(async (store, clock, storage) => {
			await store.write(`${ROOT}/a`, bytes("kept"), writer);
			const broken = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new Uint8Array(INLINE_BYTES + 1));
				},
				pull(controller) {
					controller.error(new Error("cut off"));
				},
			});
			await expect(store.write(`${ROOT}/a`, broken, writer)).rejects.toThrow("cut off");
			expect(await text(store, `${ROOT}/a`)).toBe("kept");
			expect(rows(storage, "r2_loose")).toBe(1);
			clock.now += 7_200_000;
			await store.sweep();
			expect(rows(storage, "r2_loose")).toBe(0);
		});
	});

	it("moves a folder with everything in it, and only that folder", async () => {
		await withStore(async (store) => {
			for (const path of ["a/x", "a/deep/y", "ab/z", "a0"]) await store.write(`${ROOT}/${path}`, bytes(path), writer, { parents: true });
			store.rename(`${ROOT}/a`, `${ROOT}/moved`, writer);
			expect(store.tree(ROOT, 100).map(({ path }) => path.slice(ROOT.length + 1))).toEqual(["a0", "ab", "ab/z", "moved", "moved/deep", "moved/deep/y", "moved/x"]);
			expect(store.list(`${ROOT}/moved`).map(({ name }) => name)).toEqual(["deep", "x"]);
			expect(() => store.rename(`${ROOT}/moved`, `${ROOT}/moved/deep/in`, writer)).toThrow("into itself");
			expect(() => store.remove(ROOT, writer, { recursive: true })).toThrow("can't be moved or removed");
			expect(() => store.remove("/", writer, { recursive: true })).toThrow("can't be moved or removed");
		});
	});

	it("follows links, and stops at a loop", async () => {
		await withStore(async (store) => {
			await store.write(`${ROOT}/dir/f`, bytes("x"), writer, { parents: true });
			store.symlink("dir", `${ROOT}/link`);
			store.symlink("loop", `${ROOT}/loop`);
			expect(store.stat(`${ROOT}/link/f`).path).toBe(`${ROOT}/dir/f`);
			await store.write(`${ROOT}/link/g`, bytes("y"), writer);
			expect(store.exists(`${ROOT}/dir/g`)).toBe(true);
			store.remove(`${ROOT}/link`, writer);
			expect(store.exists(`${ROOT}/dir/f`)).toBe(true);
			expect(() => store.stat(`${ROOT}/loop`)).toThrow("too many symbolic links");
		});
	});

	it("runs its upkeep by alarm", async () => {
		const { stub, write } = open();
		await write("a", "1");
		await expect.poll(() => runDurableObjectAlarm(stub)).toBe(true);
	});
});

describe("workspace shell", () => {
	it("runs everyday commands on the files the tools see", async () => {
		const { sh, read, write } = open();
		await write("data.json", '{"items":[{"n":3},{"n":4}]}');
		await write("s.csv", "n,v\na,2\nb,5\n");
		expect((await sh("jq '[.items[].n]|add' data.json")).stdout).toBe("7\n");
		expect((await sh("awk -F, 'NR>1{s+=$2} END{print s}' s.csv; cut -d, -f1 s.csv | tr a-z A-Z | paste -sd' ' -")).stdout).toBe("7\nN A B\n");
		expect((await sh("mkdir -p out && sed 's/a/z/' s.csv > out/t.csv && cp -r out copy && find . -type f | sort")).stdout).toBe("./copy/t.csv\n./data.json\n./out/t.csv\n./s.csv\n");
		expect(await read("copy/t.csv")).toBe("n,v\nz,2\nb,5\n");
		expect((await sh("cat <<'X' > h.txt\nit's $HOME\nX\ncat h.txt; echo ~; pwd; echo x > /dev/null; ls -l out | wc -l")).stdout).toBe("it's $HOME\n/home/pi\n/home/pi/workspace\n2\n");
		expect((await sh("tar -czf x.tgz s.csv && tar -tzf x.tgz && gzip -k s.csv && zcat s.csv.gz | head -1")).stdout).toBe("s.csv\nn,v\n");
		expect((await sh("cp -a out again && ls again; seq 2 | xargs -I{} echo n{}")).stdout).toBe("t.csv\nn1\nn2\n");
		expect((await sh("printf 'é\\n' > u.txt; cat u.txt; wc -c < u.txt")).stdout).toBe("é\n3\n");
	});

	it("says what went wrong as a shell does", async () => {
		const { sh } = open();
		expect(await sh("cat missing")).toMatchObject({ code: 1, stderr: expect.stringContaining("No such file or directory") });
		expect((await sh("echo x > no/such/file")).stderr).toContain("No such file or directory");
		expect((await sh("mkdir a && touch a/b && rmdir a")).stderr).toMatch(/not empty/i);
		expect(await sh("git status")).toMatchObject({ code: 127, stderr: expect.stringContaining("needs the sandbox or a machine") });
	});

	it("stops a command that never ends or takes too long, and runs the next", async () => {
		const { sh, workspace } = open();
		expect((await sh("while true; do :; done", { timeout: 5 })).code).not.toBe(0);
		expect((await sh("sleep 5", { timeout: 0.2 })).code).toBe("timeout");
		const controller = new AbortController();
		const running = workspace.exec("sleep 5", undefined, withAbortSignal(controller.signal, context));
		setTimeout(() => controller.abort(), 100);
		expect(await running).toMatchObject({ ok: false, error: { code: "aborted" } });
		expect((await sh("echo alive")).stdout).toBe("alive\n");
	});

	it("reaches neither the network nor another workspace, and keeps nothing between commands", async () => {
		const one = open();
		const two = open();
		await one.write("secret.txt", "one");
		expect((await two.sh("cat ~/workspace/secret.txt; ls -A")).stdout).toBe("");
		await one.sh("export LEAK=1; cd /tmp; alias ls=false");
		expect((await one.sh("echo [$LEAK]; pwd")).stdout).toBe("[]\n/home/pi/workspace\n");
		expect((await one.sh("curl -s https://example.com")).code).toBe(127);
		expect((await one.sh("exec 3<>/dev/tcp/example.com/80")).code).not.toBe(0);
	});

	it("handles a file of many lines and an output larger than a message to the model", async () => {
		const { workspace, sh, write } = open();
		await write("big.txt", "alpha beta 12345\n".repeat(300_000));
		expect((await sh("grep -c alpha big.txt; awk '{n+=$3} END{print n}' big.txt; sort big.txt | uniq -c")).stdout).toBe("300000\n3703500000\n300000 alpha beta 12345\n");
		const result = getOrThrow(await workspace.exec("cat big.txt", { spill: { afterBytes: 1000, afterLines: 10 } }, context));
		expect(getOrThrow(await workspace.fileInfo(result.spillPath!, context)).size).toBe(17 * 300_000);
	});
});

describe("workspace python", () => {
	it("runs scripts on the workspace's files, as a process would", async () => {
		const { sh, read, write } = open();
		await write("s.csv", "n,v\na,2\nb,5\n");
		await write("lib.py", "def total(rows): return sum(int(r['v']) for r in rows)\n");
		await write("t.py", "import csv, sys, os, json\nfrom lib import total\nos.makedirs('out', exist_ok=True)\njson.dump({'é': total(csv.DictReader(open('s.csv')))}, open('out/r.json', 'w'), ensure_ascii=False)\nprint(sys.argv[1:], sys.stdin.read().strip())\n");
		expect(await sh("echo in | python3 t.py a 'b c'")).toMatchObject({ code: 0, stdout: "['a', 'b c'] in\n", stderr: "" });
		expect(await read("out/r.json")).toBe('{"é": 7}');
		expect((await sh("cd out && python3 -m json.tool --no-ensure-ascii r.json")).stdout).toBe('{\n    "é": 7\n}\n');
		// An edited module is read again, though the isolate stays.
		await write("lib.py", "def total(rows): return 0\n");
		await sh("echo | python3 t.py");
		expect(await read("out/r.json")).toBe('{"é": 0}');
		expect((await sh("python3 -c 'import os; os.remove(\"s.csv\"); os.rename(\"out\", \"done\")'; ls")).stdout).toBe("done\nlib.py\nt.py\n");
	});

	it("reports errors and exit codes, and has no network or packages", async () => {
		const { sh } = open();
		const failed = await sh("python3 - <<'X'\nprint('before')\n1/0\nX");
		expect(failed).toMatchObject({ code: 1, stdout: "before\n" });
		expect(failed.stderr).toMatch(/^Traceback \(most recent call last\):\n {2}File "<stdin>", line 2[\s\S]*ZeroDivisionError/);
		expect(failed.stderr).not.toContain("main.py");
		expect((await sh("python3 -c 'import sys; sys.exit(3)'")).code).toBe(3);
		expect((await sh("python3 -c 'import urllib.request as u; u.urlopen(\"https://example.com\")'")).stderr).toContain("urlopen error");
		expect((await sh("python3 -m pip install x")).stderr).toContain("only the standard library");
		expect((await sh("python3 gone.py")).stderr).toContain("No such file");
	});

	it("keeps nothing between runs, and takes them one at a time", async () => {
		const { sh, workspace } = open();
		await sh("SECRET=1 python3 -c 'import builtins, os; open(\"/tmp/left\", \"w\").write(\"x\"); os.chdir(\"/\")'; rm /tmp/left");
		expect((await sh("python3 -c 'import os; print(os.environ.get(\"SECRET\"), os.path.exists(\"/tmp/left\"), os.getcwd())'")).stdout).toBe("None False /home/pi/workspace\n");
		const all = await Promise.all([1, 2, 3, 4].map((n) => sh(`mkdir -p d${n} && cd d${n} && python3 -c 'open("me","w").write("${n}"); print(open("me").read())'`)));
		expect(all.map(({ stdout }) => stdout)).toEqual(["1\n", "2\n", "3\n", "4\n"]);
		for (const n of [1, 2, 3, 4]) expect(getOrThrow(await workspace.readTextFile(`d${n}/me`, context))).toBe(String(n));
	});

	it("goes without a folder's large files unless the script names one, and says so when it fails", async () => {
		const { sh, workspace } = open();
		getOrThrow(await workspace.writeFile("large.bin", new Uint8Array(13 * 1024 * 1024).fill(7), context));
		expect((await sh("python3 -c 'import os; print(os.path.getsize(\"large.bin\"))'")).stdout).toBe(`${13 * 1024 * 1024}\n`);
		expect((await sh("python3 -c 'print(open(\"large\" + \".bin\"))'")).stderr).toContain("1 larger file was left out of this run (/home/pi/workspace/large.bin)");
	});
});
