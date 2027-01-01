import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { describe, expect, it, vi } from "vitest";
import { WorkspaceEnv } from "../src/workspace/env.ts";
import { type PythonResult, save } from "../src/workspace/python.ts";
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
		await withStore(async (store, _clock, storage) => {
			const whole = new Uint8Array(CHUNK_BYTES * 2 + 100).map((_, i) => i % 251);
			await store.write(`${ROOT}/big`, whole, writer);
			await store.append(`${ROOT}/big`, whole.slice(0, CHUNK_BYTES), writer);
			const { entry, blob } = store.open(`${ROOT}/big`);
			expect(entry.size).toBe(CHUNK_BYTES * 3 + 100);
			const expected = new Uint8Array([...whole, ...whole.slice(0, CHUNK_BYTES)]);
			for (const [at, length] of [[0, 10], [CHUNK_BYTES - 5, 10], [CHUNK_BYTES * 2 + 95, 20], [entry.size - 3, 50], [100, CHUNK_BYTES * 2 + 500]] as const) {
				expect(await store.readBlob(blob, at, length)).toEqual(expected.slice(at, at + length));
			}
			// One command adding to its new file is one change; another command's keeps what was there.
			expect(rows(storage, "versions")).toBe(0);
			await store.append(`${ROOT}/big`, bytes("end"), { ...writer, batch: "next" });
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

	it("takes a long file a piece at a time over several calls, holding it once and little of it in SQLite", async () => {
		await withStore(async (store, _clock, storage) => {
			const size = INLINE_BYTES * 2 + 12_345;
			const whole = new Uint8Array(size).map((_, i) => i % 253);
			const held = () => storage.sql.exec<{ n: number | null }>("SELECT sum(length(data)) AS n FROM chunks").one().n ?? 0;
			// Pieces of no size R2 would take as parts: 3 MB and a bit each.
			const piece = 3_000_001;
			let n = 0;
			for (let at = 0; at < size; at += piece, n++) {
				await store.extend("f", n, whole.subarray(at, at + piece));
				// Sent again, its answer lost: taken once.
				if (n === 2) await store.extend("f", n, whole.subarray(at, at + piece));
				expect(held()).toBeLessThanOrEqual(INLINE_BYTES);
			}
			await expect(store.extend("f", n + 1, whole.subarray(0, 10))).rejects.toThrow("out of turn");
			// Nothing is a file yet, at its path or in scratch space.
			expect(store.usage()).toMatchObject({ files: 0, bytes: 0 });
			expect(store.list("/tmp")).toEqual([]);
			await store.conclude("f", `${ROOT}/deep/video.bin`, writer);
			await store.conclude("f", `${ROOT}/deep/video.bin`, writer);
			const { entry, blob } = store.open(`${ROOT}/deep/video.bin`);
			expect(entry.size).toBe(size);
			const got = new Uint8Array(await new Response(await store.stream(blob, size)).arrayBuffer());
			expect(got.length).toBe(size);
			expect(got.every((byte, index) => byte === whole[index])).toBe(true);
			expect(store.usage()).toMatchObject({ files: 1, bytes: size, versionBytes: 0 });
			expect([held(), rows(storage, "blobs"), rows(storage, "r2_loose")]).toEqual([0, 1, 0]);
			// One that stays small never leaves SQLite.
			await store.extend("small", 0, bytes("one "));
			await store.extend("small", 1, bytes("two"));
			await store.conclude("small", `${ROOT}/small.txt`, writer);
			expect(await text(store, `${ROOT}/small.txt`)).toBe("one two");
			expect(storage.sql.exec("SELECT r2 FROM blobs ORDER BY id DESC LIMIT 1").one().r2).toBeNull();
			await store.abandon("");
			expect(rows(storage, "arriving")).toBe(0);
			expect(store.stat(`${ROOT}/deep/video.bin`).size).toBe(size);
		});
	});

	it("takes a file of exactly one part in SQLite, and one of exactly two parts with no empty last part", async () => {
		await withStore(async (store, _clock, storage) => {
			for (const [name, size, r2] of [["one", INLINE_BYTES, false], ["two", INLINE_BYTES * 2, true]] as const) {
				const whole = new Uint8Array(size).map((_, i) => i % 249);
				const piece = INLINE_BYTES / 2;
				for (let n = 0; n * piece < size; n++) await store.extend(name, n, whole.subarray(n * piece, (n + 1) * piece));
				await store.conclude(name, `${ROOT}/${name}.bin`, writer);
				const { entry, blob } = store.open(`${ROOT}/${name}.bin`);
				expect(entry.size).toBe(size);
				const got = new Uint8Array(await new Response(await store.stream(blob, size)).arrayBuffer());
				expect(got.length === size && got.every((byte, index) => byte === whole[index])).toBe(true);
				expect(storage.sql.exec<{ r2: string | null }>("SELECT r2 FROM blobs WHERE id = ?", blob).one().r2 !== null).toBe(r2);
			}
			expect(rows(storage, "r2_loose")).toBe(0);
		});
	});

	it("writes a file down when asked again after its upload ended and before it was", async () => {
		await withStore(async (store, _clock, storage) => {
			const size = INLINE_BYTES + 5_000;
			const whole = new Uint8Array(size).map((_, i) => i % 247);
			await store.extend("f", 0, whole);
			// As a first `conclude` left it, cut off once R2 had the whole object.
			const { key, upload, parts } = storage.sql.exec<{ key: string; upload: string; parts: string }>("SELECT key, upload, parts FROM arriving").one();
			const open = env.FILES!.resumeMultipartUpload(key, upload);
			await open.complete([...(JSON.parse(parts) as R2UploadedPart[]), await open.uploadPart(2, whole.subarray(INLINE_BYTES))]);
			await store.conclude("f", `${ROOT}/f.bin`, writer);
			const { entry, blob } = store.open(`${ROOT}/f.bin`);
			const got = new Uint8Array(await new Response(await store.stream(blob, entry.size)).arrayBuffer());
			expect(got.length === size && got.every((byte, index) => byte === whole[index])).toBe(true);
			expect([rows(storage, "r2_loose"), rows(storage, "chunks")]).toEqual([0, 0]);
			// An upload that is gone with no object of that size is still a failure.
			await store.extend("g", 0, whole);
			const other = storage.sql.exec<{ key: string; upload: string }>("SELECT key, upload FROM arriving WHERE id = 'g'").one();
			await env.FILES!.resumeMultipartUpload(other.key, other.upload).abort();
			await expect(store.conclude("g", `${ROOT}/g.bin`, writer)).rejects.toThrow();
			expect(store.exists(`${ROOT}/g.bin`)).toBe(false);
		});
	});

	it("gives up a file that stopped coming: its upload, its object and what waited in SQLite", async () => {
		await withStore(async (store, clock, storage) => {
			const part = new Uint8Array(INLINE_BYTES + 100).fill(5);
			for (const id of ["restore:a", "restore:b", "other"]) await store.extend(id, 0, part);
			const uploads = storage.sql.exec<{ id: string; key: string; upload: string }>("SELECT id, key, upload FROM arriving ORDER BY id").toArray();
			expect(uploads.every(({ upload }) => typeof upload === "string")).toBe(true);
			await store.abandon("restore:");
			expect(storage.sql.exec("SELECT id FROM arriving").toArray()).toEqual([{ id: "other" }]);
			expect([rows(storage, "blobs"), rows(storage, "r2_loose")]).toEqual([1, 1]);
			const gone = (which: { key: string; upload: string }) => env.FILES!.resumeMultipartUpload(which.key, which.upload).uploadPart(2, new Uint8Array(10));
			await expect(gone(uploads.find(({ id }) => id === "restore:a")!)).rejects.toThrow();
			await expect(store.extend("restore:a", 1, part)).rejects.toThrow("none of those before it");
			// One nobody gives up goes when it got no piece for a day.
			await store.sweep();
			expect(rows(storage, "arriving")).toBe(1);
			clock.now += 86_400_001;
			expect(await store.sweep()).toBe(false);
			expect([rows(storage, "arriving"), rows(storage, "blobs"), rows(storage, "chunks"), rows(storage, "r2_loose")]).toEqual([0, 0, 0, 0]);
			await expect(gone(uploads.find(({ id }) => id === "other")!)).rejects.toThrow();
			expect((await env.FILES!.list({ prefix: `test/` })).objects.filter(({ key }) => uploads.some((each) => each.key === key))).toEqual([]);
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
		expect(await sh("npm test")).toMatchObject({ code: 127, stderr: expect.stringContaining("borrow_machine") });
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

	it("gives a script the folders it names, run from a workspace too full to give whole", async () => {
		const { stub, sh, write, read } = open();
		await runInDurableObject(stub, async (object) => {
			const { store } = object as unknown as { store: FileStore };
			for (let n = 0; n < 1100; n++) await store.write(`${ROOT}/many/${n}`, bytes("x"), writer, { parents: true });
		});
		await write("site/index.html", "the page before this one");
		await write("tools/build.py", "import os, sys\ntext = open(os.path.join(sys.argv[1], 'log.md')).read()\nout = os.path.expanduser('~/workspace/site/')\nwith open(out + 'index.html', 'w') as f:\n    f.write(text)\nprint('built')\n");
		const built = await sh("mkdir -p /tmp/repo && echo 'a log longer than any of the others' > /tmp/repo/log.md && python3 ~/workspace/tools/build.py /tmp/repo");
		expect(built).toMatchObject({ code: 0, stdout: "built\n" });
		expect(await read("site/index.html")).toBe("a log longer than any of the others\n");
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
		expect((await sh("python3 -c 'print(open(\"large\" + \".bin\"))'")).stderr).toContain("not given to this script");
	});
});

describe("workspace files, what a review found", () => {
	it("moves a folder named with an emoji, whatever is in it", async () => {
		await withStore(async (store) => {
			await store.write(`${ROOT}/📊/deep/data.csv`, bytes("1"), writer, { parents: true });
			store.rename(`${ROOT}/📊`, `${ROOT}/charts 📈`, writer);
			expect(store.tree(ROOT, 10).map(({ path }) => path)).toEqual([`${ROOT}/charts 📈`, `${ROOT}/charts 📈/deep`, `${ROOT}/charts 📈/deep/data.csv`]);
			expect(store.list(`${ROOT}/charts 📈/deep`)).toHaveLength(1);
		});
	});

	it("keeps what was there before each command that appends, and what an open file held", async () => {
		await withStore(async (store) => {
			const path = `${ROOT}/a`;
			await store.write(path, bytes("important"), { by: "chat", batch: "1" });
			const { entry, blob } = store.open(path);
			await store.append(path, bytes("+"), { by: "chat", batch: "1" });
			const seen: number[] = [];
			for await (const piece of store.pieces(blob, entry.size)) seen.push(piece.byteLength);
			expect(seen).toEqual([9]);
			await store.append(path, bytes("garbage"), { by: "chat", batch: "2" });
			const [version] = store.versions(path);
			expect(version).toMatchObject({ size: 10, how: "replaced" });
			// Put back, it is no command's own: the one that made it adds to a copy.
			store.restore(version!.id, { by: "me", batch: "3" });
			await store.append(path, bytes("!"), { by: "chat", batch: "1" });
			expect(store.versions(path).map(({ size }) => size)).toEqual([10, 17]);
		});
	});

	it("undoes a delete as far as it can, all at once", async () => {
		await withStore(async (store) => {
			const gone = { by: "x", batch: "gone" };
			for (const name of ["a", "dir/sub", "z"]) await store.write(`${ROOT}/${name}`, bytes(name), writer, { parents: true });
			for (const name of ["a", "dir", "z"]) store.remove(`${ROOT}/${name}`, gone, { recursive: true });
			await store.write(`${ROOT}/dir`, bytes("a file now"), writer);
			expect(store.restoreBatch("gone", writer)).toEqual([`${ROOT}/a`, `${ROOT}/z`]);
			expect(await text(store, `${ROOT}/dir`)).toBe("a file now");
		});
	});

	it("keeps an old file moved or unpacked into /tmp for its day, and every write in the home folder or /tmp", async () => {
		await withStore(async (store, clock) => {
			await store.write(`${ROOT}/old/f`, bytes("x"), writer, { parents: true });
			clock.now += 86_400_000 * 5;
			store.rename(`${ROOT}/old`, "/tmp/old", writer);
			await store.write("/tmp/unpacked", bytes("x"), writer);
			store.setTime("/tmp/unpacked", 1);
			await store.sweep();
			expect([store.exists("/tmp/old/f"), store.exists("/tmp/unpacked")]).toEqual([true, true]);
			clock.now += 86_400_000 + 1;
			await store.sweep();
			expect([store.exists("/tmp/old"), store.exists("/tmp/unpacked")]).toEqual([false, false]);
			await expect(store.write("/etc/x", bytes("x"), writer, { parents: true })).rejects.toThrow("outside the home folder");
			expect(() => store.rename("/tmp", ROOT, writer)).toThrow("can't be moved");
			store.symlink("loop", `${ROOT}/loop`);
			expect(store.exists(`${ROOT}/loop`)).toBe(false);
		});
	});

	it("gives up an upload a restart cut off, parts and all, and one that outlived its time", async () => {
		await withStore(async (store, clock, storage) => {
			const aborted: string[] = [];
			const upload = (uploadId: string) => ({ uploadId, abort: async () => void aborted.push(uploadId), uploadPart: async () => ({}), complete: async () => ({}) });
			const bucket = { createMultipartUpload: async () => upload("u1"), resumeMultipartUpload: (_key: string, id: string) => upload(id), delete: async () => {}, get: async () => null, put: async () => null };
			const cut = new FileStore(storage, bucket as never, "cut/", () => clock.now);
			let sent = 0;
			const never = new ReadableStream<Uint8Array>({ pull: (c) => (sent++ < 2 ? c.enqueue(new Uint8Array(INLINE_BYTES)) : new Promise(() => {})) });
			void cut.write(`${ROOT}/x`, never, writer);
			await vi.waitFor(() => expect(storage.sql.exec("SELECT upload FROM r2_loose").toArray()).toEqual([{ upload: "u1" }]));
			clock.now += 3_600_001;
			await cut.sweep();
			expect(aborted).toEqual(["u1"]);
			expect(rows(storage, "r2_loose")).toBe(0);
			let last = 0;
			const slow = new ReadableStream<Uint8Array>({
				pull: (c) => {
					// Read ahead of the upload: the clock moves once that has begun.
					if (last++ < 4) return c.enqueue(new Uint8Array(INLINE_BYTES));
					clock.now += 3_600_001;
					c.close();
				},
			});
			await expect(cut.write(`${ROOT}/x`, slow, writer)).rejects.toThrow("too long");
			expect(store.exists(`${ROOT}/x`)).toBe(false);
		});
	});

	it("joins paths and refuses odd ones as a machine does", async () => {
		const { workspace, sh, write } = open();
		expect(getOrThrow(await workspace.joinPath(["a", "..", "..", "b"], context))).toBe("../b");
		expect(await workspace.readTextFile("file:///%E0%A4%A", context)).toMatchObject({ ok: false, error: { code: "not_found" } });
		expect(await workspace.exec(["bash", "-c", "exit 127"], undefined, context)).toMatchObject({ ok: true, value: { exitCode: 127 } });
		await write("dir/f", "x");
		expect((await sh("ln -s dir link; cp -r link dir/sub; find dir | wc -l")).stdout.trim()).toBe("2");
		expect((await sh("touch a; ls >/dev/null; python3 -c 'import os; os.remove(\"a\")'; test -e a && echo STALE")).stdout).toBe("");
	});
});

describe("workspace commands that were stopped", () => {
	it("change nothing more once they are answered for, and hold up no other", async () => {
		const { sh, workspace, write, read } = open();
		await write("kept.txt", "kept");
		const late = await sh("python3 -c 'import time\nfor i in range(60): time.sleep(0.1)\nopen(\"ghost.txt\",\"w\").write(\"late\"); open(\"kept.txt\",\"w\").write(\"late\")'; echo more > ghost2.txt", { timeout: 0.5 });
		expect(late.code).toBe("timeout");
		const before = Date.now();
		expect((await sh("python3 -c 'print(2)'")).stdout).toBe("2\n");
		expect(Date.now() - before).toBeLessThan(5_000);
		await new Promise((resolve) => setTimeout(resolve, 7_000));
		expect(await read("kept.txt")).toBe("kept");
		for (const name of ["ghost.txt", "ghost2.txt"]) expect(getOrThrow(await workspace.exists(name, context))).toBe(false);
	}, 30_000);
});

/** Keeps `change` as a script given `files` would have it kept, after `meanwhile`. Piece 0 is "new". */
async function saved(stub: ReturnType<typeof open>["stub"], files: string[], change: Partial<PythonResult>, meanwhile: (store: FileStore) => unknown = () => {}): Promise<string[]> {
	return runInDurableObject(stub, async (instance) => {
		const { store } = instance as unknown as { store: FileStore };
		await store.write("/tmp/p/0", bytes("new"), writer, { parents: true });
		await store.write("/tmp/p/1", bytes("other"), writer, { parents: true });
		const task = { args: [], stdin: "", cwd: ROOT, env: {}, folders: [], files: files.map((name) => ({ path: `${ROOT}/${name}`, size: 1, mtimeMs: 0, blob: store.open(`${ROOT}/${name}`).blob })), links: [], left: [], cut: false };
		await meanwhile(store);
		return save(store, task, { exitCode: 0, stdout: "", stderr: "", gone: [], made: [], files: [], links: [], ...change }, (n) => `/tmp/p/${n}`, (n) => `/tmp/p/w${n}`, writer);
	});
}

describe("workspace python, what a review found", () => {
	it("saves the rest when another command changed folders meanwhile", async () => {
		const { stub, workspace, write, read } = open();
		await write("sub/x", "x");
		await write("foo", "f");
		await write("d", "d");
		const other = { path: `${ROOT}/other`, pieces: [1] };
		expect(await saved(stub, [], { files: [{ path: `${ROOT}/sub/out`, pieces: [0] }, other] }, (store) => store.remove(`${ROOT}/sub`, writer, { recursive: true }))).toEqual([]);
		expect([await read("sub/out"), await read("other")]).toEqual(["new", "other"]);
		const turned = await saved(stub, ["foo", "other"], { files: [{ path: `${ROOT}/foo`, pieces: [0] }, other] }, (store) => (store.remove(`${ROOT}/foo`, writer), store.mkdir(`${ROOT}/foo`)));
		expect(turned).toEqual([expect.stringContaining("foo was not saved")]);
		const edited = await saved(stub, ["d", "other"], { gone: [`${ROOT}/d`], made: [`${ROOT}/d`], files: [{ path: `${ROOT}/d/in`, pieces: [0] }, other] }, (store) => store.write(`${ROOT}/d`, bytes("edited"), writer));
		expect(edited).toHaveLength(3);
		expect(await read("d")).toBe("edited");
		expect(getOrThrow(await workspace.exists("other", context))).toBe(true);
	});

	it("uses one isolate for every script, but not one a stopped script is still in", async () => {
		const { stub, sh, write } = open();
		const ids = await runInDurableObject(stub, (instance) => {
			const holder = instance as unknown as { env: { LOADER: WorkerLoader } };
			const { LOADER } = holder.env;
			const seen: string[] = [];
			holder.env = { ...holder.env, LOADER: { get: (id: string, code: never) => (seen.push(id), LOADER.get(id, code)) } as never };
			return seen;
		});
		const python = () => new Set(ids.filter((id) => id.startsWith("workspace-python-"))).size;
		await write("s.py", "print(1)");
		for (let i = 0; i < 3; i++) expect((await sh("python3 s.py; python3 s.py")).stdout).toBe("1\n1\n");
		expect(python()).toBe(1);
		expect((await sh("python3 -c 'import time\nfor i in range(20): time.sleep(0.1)'", { timeout: 0.4 })).code).toBe("timeout");
		expect((await sh("python3 s.py")).stdout).toBe("1\n");
		expect(python()).toBe(2);
	});

	it("runs in a folder reached by a link, and deletes trees whatever their names", async () => {
		const { sh, workspace } = open();
		expect(await sh("mkdir real; ln -s real link; cd link && python3 -c 'open(\"f\",\"w\").write(\"1\")' && cat ../real/f")).toMatchObject({ code: 0, stdout: "1", stderr: "" });
		getOrThrow(await workspace.writeFile("data", new Uint8Array(13 * 1024 * 1024), context));
		expect(await sh("python3 -c 'import os, shutil; os.makedirs(\"build/da\" + \"ta\"); shutil.rmtree(\"build\")'")).toMatchObject({ code: 0, stderr: "" });
		await sh("echo small > small.txt");
		expect((await sh("python3 -c 'import os; os.rename(\"small.txt\", \"da\" + \"ta\")'; cat small.txt")).stdout).toBe("small\n");
	});

	it("never deletes or replaces what a script was not given", async () => {
		const { sh, workspace } = open();
		getOrThrow(await workspace.writeFile("dir/huge.bin", new Uint8Array(13 * 1024 * 1024).fill(7), context));
		const size = async () => getOrThrow(await workspace.fileInfo("dir/huge.bin", context)).size;
		const removed = await sh("python3 -c 'import os; os.rmdir(\"dir\")'");
		expect(removed).toMatchObject({ code: 1 });
		expect(removed.stderr).toContain("dir was not deleted: it holds files this script was not given");
		const added = await sh("python3 -c 'n = \"dir/huge\" + \".bin\"; open(n, \"a\").write(\"tail\")'");
		expect(added.stderr).toContain("not given to this script");
		expect(await size()).toBe(13 * 1024 * 1024);
		// A listing that is short says so, though nothing failed.
		const listed = await sh("python3 -c 'import os; print(os.listdir(\"di\" + \"r\"))'");
		expect(listed).toMatchObject({ code: 0, stdout: "[]\n" });
		expect(listed.stderr).toContain("1 file was not given to this script");
		expect((await sh("python3 -c 'print(1)'")).stderr).toBe("");
	});

	it("turns a file into a folder and back, and keeps an edit of the same size and time", async () => {
		const { sh, read, write } = open();
		await write("x", "file");
		expect(await sh("python3 -c 'import os; os.remove(\"x\"); os.mkdir(\"x\"); open(\"x/y\",\"w\").write(\"ok\")'")).toMatchObject({ code: 0, stderr: "" });
		expect(await read("x/y")).toBe("ok");
		expect(await sh("python3 -c 'import shutil; shutil.rmtree(\"x\"); open(\"x\",\"w\").write(\"back\")'")).toMatchObject({ code: 0, stderr: "" });
		expect(await read("x")).toBe("back");
		await sh("python3 -c 'import os; s=os.stat(\"x\"); open(\"x\",\"w\").write(\"BACK\"); os.utime(\"x\", ns=(s.st_atime_ns, s.st_mtime_ns))'");
		expect(await read("x")).toBe("BACK");
	});

	it("saves a large file as one change, and nothing at all when one can't be", async () => {
		const { sh, stub, workspace, write, read } = open();
		await write("big.bin", "old");
		expect((await sh("python3 -c 'open(\"big.bin\",\"wb\").write(b\"ab\" * 9 * 1024 * 1024)'")).code).toBe(0);
		expect(getOrThrow(await workspace.fileInfo("big.bin", context)).size).toBe(18 * 1024 * 1024);
		const versions = await stub.versions(`${ROOT}/big.bin`);
		expect(versions.ok && versions.value.map(({ size }) => size)).toEqual([3]);
		expect(getOrThrow(await workspace.listDir("/tmp", context))).toEqual([]);
		await write("a", "a");
		const change = { gone: [`${ROOT}/a`], files: [{ path: `${ROOT}/b`, pieces: [0] }, { path: `${ROOT}/c`, pieces: [7] }] };
		await expect(saved(stub, ["a"], change)).rejects.toThrow("No such file");
		expect(await read("a")).toBe("a");
	});

	it("follows links, shows them and makes them", async () => {
		const { sh, workspace, write, read } = open();
		await write("data/2026.csv", "rows");
		await sh("ln -s data/2026.csv current.csv; ln -s data d");
		expect(await sh("python3 -c 'import os; print(open(\"current.csv\").read(), open(\"d/2026.csv\").read(), sorted(os.listdir(\".\")))'")).toMatchObject({ stdout: "rows rows ['current.csv', 'd', 'data']\n", stderr: "" });
		await sh("python3 -c 'import os; open(\"current.csv\",\"w\").write(\"new\"); os.symlink(\"data\", \"e\"); os.remove(\"d\")'");
		expect(await read("data/2026.csv")).toBe("new");
		expect((await sh("readlink e current.csv; ls")).stdout).toBe("data\ndata/2026.csv\ncurrent.csv\ndata\ne\n");
		expect(getOrThrow(await workspace.fileInfo("current.csv", context)).kind).toBe("symlink");
	});

	it("starts each run anew, takes a process's options, and can't reach past its files", async () => {
		const { sh } = open();
		const log = "python3 -c 'import logging; logging.basicConfig(level=logging.INFO); logging.info(\"hi\")'";
		expect((await sh(log)).stderr).toBe("INFO:root:hi\n");
		expect((await sh(log)).stderr).toBe("INFO:root:hi\n");
		await sh("mkdir pkg; echo 'v = 1' > pkg/m.py; python3 -c 'import pkg.m, builtins; builtins.leak = 1'; rm -r pkg; mkdir pkg; echo 'v = 2' > pkg/m.py");
		expect((await sh("python3 -c 'import pkg.m; print(pkg.m.v); print(leak)'"))).toMatchObject({ code: 1, stdout: "2\n" });
		expect((await sh("python3 -c 'open(\"/leak\",\"w\")'")).stderr).toContain("only the home folder and /tmp can be written");
		expect((await sh("python3 -W ignore -X utf8 -Ouc 'import sys; print(sys.argv)' a")).stdout).toBe("['-c', 'a']\n");
		expect((await sh("python3 -c 'import atexit; atexit.register(print, \"bye\")'")).stdout).toBe("bye\n");
		const reach = await sh("python3 -c 'import sys\nf = sys._getframe()\nwhile f and \"host\" not in f.f_locals: f = f.f_back\nprint(f is not None)\nh = f.f_locals[\"host\"]\nprint(h.python({}))'");
		expect(reach.stdout + reach.stderr).not.toContain("exitCode");
		expect((await sh("python3 -c 'print(3)'")).stdout).toBe("3\n");
	});
});

async function drain(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	const reader = stream.getReader();
	for (;;) {
		const next = await reader.read();
		if (next.done) break;
		chunks.push(next.value);
	}
	const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return out;
}

describe("workspace stream ranges, version preview, deleted batches, and conflict check", () => {
	it("streams byte ranges clamped to entry size and ignores bytes appended in place afterward", async () => {
		await withStore(async (store) => {
			const sameBatch = { by: "chat 1", batch: "append-batch" };
			await store.write(`${ROOT}/grow.txt`, bytes("0123456789"), sameBatch);
			// Open a stream for [3, 3 + 100) before an in-place append grows the blob.
			const { entry, blob } = store.open(`${ROOT}/grow.txt`);
			expect(entry.size).toBe(10);
			const ranged = await store.stream(blob, entry.size, { offset: 3, length: 100 });
			const full = await store.stream(blob, entry.size);
			await store.append(`${ROOT}/grow.txt`, bytes("ABCDEFGHIJ"), sameBatch);
			expect(store.stat(`${ROOT}/grow.txt`).size).toBe(20);
			// Neither stream may yield any byte past the opened entry's size (10).
			expect(new TextDecoder().decode(await drain(ranged))).toBe("3456789");
			expect(new TextDecoder().decode(await drain(full))).toBe("0123456789");
			// Offset at/past EOF yields empty stream; invalid range throws.
			expect((await drain(await store.stream(blob, entry.size, { offset: 10, length: 5 }))).byteLength).toBe(0);
			await expect(store.stream(blob, entry.size, { offset: -1, length: 5 })).rejects.toThrow("Not a byte range");
		});
	});

	it("streams byte ranges of R2-backed files through WorkspaceDO.stream", async () => {
		const { stub } = open();
		const big = new Uint8Array(INLINE_BYTES + 2048).map((_, i) => i % 251);
		const written = await stub.write(`${ROOT}/big.bin`, new Blob([big]).stream(), writer);
		expect(written).toEqual({ ok: true, value: undefined });
		const slice = await stub.stream(`${ROOT}/big.bin`, { offset: INLINE_BYTES - 10, length: 32 });
		expect(slice.ok).toBe(true);
		if (!slice.ok) return;
		expect(slice.value.entry.size).toBe(big.byteLength);
		expect(await drain(slice.value.body)).toEqual(big.slice(INLINE_BYTES - 10, INLINE_BYTES + 22));
		// Clamped past EOF.
		const tail = await stub.stream(`${ROOT}/big.bin`, { offset: big.byteLength - 5, length: 100 });
		expect(tail.ok).toBe(true);
		if (!tail.ok) return;
		expect(await drain(tail.value.body)).toEqual(big.slice(big.byteLength - 5));
	});

	it("reads saved versions for preview and groups deleted batches excluding recreated files", async () => {
		const { stub, sh, write } = open("agent 1");
		await write("a.txt", "version-one");
		await write("a.txt", "version-two");
		await write("dir/b.txt", "bee");
		await write("dir/c.txt", "cee");
		await write("dir/d.txt", "dee");
		await write("dir/e.txt", "eee");

		const history = await stub.versions(`${ROOT}/a.txt`);
		expect(history.ok).toBe(true);
		if (!history.ok) return;
		const preview = await stub.readVersion(history.value[0]!.id, 1024);
		expect(preview.ok).toBe(true);
		if (preview.ok) {
			expect(new TextDecoder().decode(preview.value.bytes)).toBe("version-one");
			expect(preview.value.version.path).toBe(`${ROOT}/a.txt`);
		}
		const tooBig = await stub.readVersion(history.value[0]!.id, 4);
		expect(tooBig).toMatchObject({ ok: false, error: { code: "invalid" } });

		expect((await sh("rm -rf dir")).code).toBe(0);
		expect((await sh("rm a.txt")).code).toBe(0);

		const batches = await stub.deletedBatches(ROOT);
		expect(batches.ok).toBe(true);
		if (!batches.ok) return;
		expect(batches.value).toHaveLength(2);
		// Newest first: single file a.txt, then 4-file dir batch.
		expect(batches.value[0]).toMatchObject({ count: 1, sample: [`${ROOT}/a.txt`], size: 11 });
		expect(batches.value[0]!.id).toBeTypeOf("number");
		expect(batches.value[1]).toMatchObject({ count: 4, sample: [`${ROOT}/dir/b.txt`, `${ROOT}/dir/c.txt`, `${ROOT}/dir/d.txt`] });

		// Recreating one deleted file excludes it from the deleted batch count.
		await write("dir/b.txt", "new-bee");
		const afterRecreate = await stub.deletedBatches(ROOT);
		expect(afterRecreate.ok && afterRecreate.value[1]).toMatchObject({ count: 3, sample: [`${ROOT}/dir/c.txt`, `${ROOT}/dir/d.txt`, `${ROOT}/dir/e.txt`] });

		// Restoring the batch clears it from deletedBatches.
		await stub.restoreBatch(batches.value[1]!.batch, writer);
		const afterRestore = await stub.deletedBatches(ROOT);
		expect(afterRestore.ok && afterRestore.value.map((b) => b.sample)).toEqual([[`${ROOT}/a.txt`]]);
	});

	it("refuses a write with CONFLICT when the file changed since it was read", async () => {
		await withStore(async (store, clock) => {
			await store.write(`${ROOT}/doc.md`, bytes("initial"), writer);
			const before = store.stat(`${ROOT}/doc.md`);
			// Matching mtimeMs + size succeeds.
			clock.now += 1000;
			await store.write(`${ROOT}/doc.md`, bytes("edit-1"), writer, { expected: { mtimeMs: before.mtimeMs, size: before.size } });
			expect(await text(store, `${ROOT}/doc.md`)).toBe("edit-1");
			// Agent edits meanwhile (new mtimeMs and size).
			const afterEdit1 = store.stat(`${ROOT}/doc.md`);
			clock.now += 1000;
			await store.write(`${ROOT}/doc.md`, bytes("agent-edit"), { by: "agent", batch: "a1" });
			// Stale save fails with CONFLICT and leaves agent-edit intact.
			await expect(
				store.write(`${ROOT}/doc.md`, bytes("stale-user-edit"), writer, { expected: { mtimeMs: afterEdit1.mtimeMs, size: afterEdit1.size } }),
			).rejects.toMatchObject({ code: "invalid", errno: "CONFLICT" });
			expect(await text(store, `${ROOT}/doc.md`)).toBe("agent-edit");
			// Deleted file also fails CONFLICT.
			const latest = store.stat(`${ROOT}/doc.md`);
			store.remove(`${ROOT}/doc.md`, { by: "agent", batch: "a2" });
			await expect(
				store.write(`${ROOT}/doc.md`, bytes("stale"), writer, { expected: { mtimeMs: latest.mtimeMs, size: latest.size } }),
			).rejects.toMatchObject({ code: "invalid", errno: "CONFLICT" });
		});
	});
});
