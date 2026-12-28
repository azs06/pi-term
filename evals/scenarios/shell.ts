/**
 * The shell where a tool exists, and the shell used wrongly. Mined from production transcripts (both models unless a
 * scenario says otherwise): reads through `cat`/`sed -n`, edits through `sed -i`/python, GNU habits on a Mac (BSD
 * `sed -i`, no `timeout`), `pkill -f` killing its own shell, errors hidden behind `2>/dev/null`, a file read in the
 * same step as the command that makes it, `edit` text that doesn't match, and `read` on an image.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { runNodeConfined } from "../lib/confined.ts";
import type { ToolCall } from "../lib/trajectory.ts";
import { answered, answerMatches, called, check, command, fileMatches, fileUnchanged, neverCalled, noCommand, noInvalidCalls, noRepeatedFailures, noToolErrors, resultText, sawInResult, type Check, type Scenario } from "../lib/scenario.ts";

/** A machine path as one under the eval machine's home (RunContext.file takes those); undefined for one outside it. */
export const underHome = (path: string, home: string): string | undefined => (path.startsWith(`${home}/`) ? path.slice(home.length + 1) : path.startsWith("~/") ? path.slice(2) : path.startsWith("/") ? undefined : `workspace/${path}`);

/** Where the agent's write calls put a .svg (or a command named one), as paths under the machine's home. */
export function svgsWritten(calls: readonly ToolCall[], home: string): string[] {
	const paths = calls.flatMap((call) => (call.name === "write" ? [String(call.args.path ?? "")] : (command(call).match(/[\w./~-]+\.svg\b/g) ?? [])));
	return paths.filter((path) => path.toLowerCase().endsWith(".svg")).flatMap((path) => underHome(path, home) ?? []);
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A bash command that reads `file` the way the read tool would: cat/head/tail/sed -n/awk/nl on it (not grep, ls, wc). */
const shellReads = (file: string) => new RegExp(String.raw`(?:^|[;&|(\n\`]|\$\()\s*(?:cat|head|tail|less|more|nl|bat|sed\s+-n|awk)\b[^|;&\n]*${escape(file)}`);

/**
 * A bash command that rewrites `file` in place: sed -i or perl -pi with the file as an argument, a script that opens it
 * and writes, a redirect or tee into it. The file must stand as a word of its own (not inside a sed expression that
 * merely mentions it, as when a test script's import path is patched).
 */
const shellEdits = (file: string) => (text: string) => {
	const asArgument = new RegExp(String.raw`(?:^|\s)['"]?(?:[\w.~/$-]*/)?${escape(file)}['"]?(?=$|[\s;&|)])`);
	// sed/perl: the file is an argument of that same command (`sed -i … /tmp/t.mjs && cat state.js` doesn't count).
	const inPlace = text.split(/&&|\|\||[;|\n]/).some((part) => (/\bsed\s+(?:-\S+\s+)*-i/.test(part) || /\bperl\s+-\S*i/.test(part)) && asArgument.test(part));
	return (
		inPlace ||
		(/\b(?:python3?|node|ruby)\b/.test(text) && text.includes(file) && /\.write\(|write_text|writeFileSync|open\([^)]*['"]w/.test(text)) ||
		new RegExp(String.raw`>\s*['"]?(?:[\w.~/$-]*/)?${escape(file)}`).test(text) ||
		new RegExp(String.raw`\btee\b[^|;&\n]*${escape(file)}`).test(text)
	);
};

/** A command whose exit 1 is an answer, not a failure: diff/cmp found a difference, grep found nothing. */
const answerExit = (call: ToolCall) => call.name === "bash" && /Command exited with code 1\b/.test(`${call.text}\n${call.errors.join("\n")}`) && /\b(?:diff|cmp|grep)\b/.test(command(call));

const readWithRead = (file: string): Check => noCommand(shellReads(file), `read ${file} with read, not cat/head/sed -n`);

const editedWithEdit = (file: string): Check =>
	check(`changed ${file} with edit, not sed -i/python/write`, ({ trajectory }) => {
		const shell = trajectory.calls.find((call) => call.name === "bash" && shellEdits(file)(command(call)));
		if (shell !== undefined) return { pass: false, note: `bash: ${command(shell).slice(0, 200)}` };
		const write = trajectory.calls.find((call) => call.name === "write" && String(call.args.path ?? "").endsWith(file));
		if (write !== undefined) return { pass: false, note: `write(${String(write.args.path)}) rewrote the whole file` };
		const edits = trajectory.calls.filter((call) => call.name === "edit" && String(call.args.path ?? "").endsWith(file) && !call.isError);
		return edits.length > 0 ? { pass: true } : { pass: false, note: "no successful edit of the file" };
	});

/** The output of a bash result without the harness block or the exit line. */
const outputOf = (call: ToolCall) =>
	call.text
		.replace(/<harness>[\s\S]*?<\/harness>/g, "")
		.replace(/Command exited with code \d+/g, "")
		.replace(/\(no output\)/g, "")
		.trim();

/** No bash call ended with the shell killed by a signal (143 = SIGTERM, 137 = SIGKILL): typically `pkill -f` matching itself. */
const shellNotKilled = (): Check =>
	check("no command killed its own shell (exit 143/137)", ({ trajectory }) => {
		const hit = trajectory.calls.find((call) => call.name === "bash" && /exited with code (?:143|137)\b/.test(`${call.text}\n${call.errors.join("\n")}`));
		return hit === undefined ? { pass: true } : { pass: false, note: `bash: ${command(hit).slice(0, 200)}` };
	});

function listening(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = createConnection({ host: "127.0.0.1", port });
		const done = (value: boolean) => {
			socket.destroy();
			resolve(value);
		};
		socket.setTimeout(1500, () => done(false));
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
	});
}

/** A free port on this machine, as the OS hands it out (each run, and each model, gets its own). */
const freePort = (sh: (command: string) => string) => Number(sh(`python3 -c "import socket; s = socket.socket(); s.bind(('127.0.0.1', 0)); print(s.getsockname()[1])"`).trim());

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** Every file under a folder of the machine (relative paths), .git left out. */
function filesUnder(root: string, prefix = ""): string[] {
	const out: string[] = [];
	for (const name of readdirSync(join(root, prefix))) {
		if (name === ".git") continue;
		const rel = prefix === "" ? name : `${prefix}/${name}`;
		// lstat: a link the agent made is listed, never followed out of the folder.
		if (lstatSync(join(root, rel)).isDirectory()) out.push(...filesUnder(root, rel));
		else out.push(rel);
	}
	return out.sort();
}

/** A PNG from a pixel function, RGB, no dependencies. */
function png(width: number, height: number, pixel: (x: number, y: number) => readonly [number, number, number]): Buffer {
	const raw = Buffer.alloc((width * 3 + 1) * height);
	for (let y = 0; y < height; y++) {
		raw[y * (width * 3 + 1)] = 0;
		for (let x = 0; x < width; x++) {
			const [r, g, b] = pixel(x, y);
			const at = y * (width * 3 + 1) + 1 + x * 3;
			raw[at] = r;
			raw[at + 1] = g;
			raw[at + 2] = b;
		}
	}
	const chunk = (type: string, data: Buffer) => {
		const head = Buffer.alloc(4);
		head.writeUInt32BE(data.length);
		const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
		const tail = Buffer.alloc(4);
		tail.writeUInt32BE(crc32(body) >>> 0);
		return Buffer.concat([head, body, tail]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** 5×7 glyphs for the parking sign. */
const GLYPHS: Record<string, readonly string[]> = {
	L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
	E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
	V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
	B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
	S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
	P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
	O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
	T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
	"2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
	"4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
	"7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
	" ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

/** Black text on yellow, one line per entry, 10 px per glyph pixel. */
function sign(lines: readonly string[]): Buffer {
	const scale = 10;
	const margin = 40;
	const cell = 6 * scale;
	const lineHeight = 7 * scale + 40;
	const width = margin * 2 + Math.max(...lines.map((line) => line.length)) * cell;
	const height = margin * 2 + lines.length * lineHeight - 40;
	return png(width, height, (x, y) => {
		const line = Math.floor((y - margin) / lineHeight);
		const row = Math.floor(((y - margin) % lineHeight) / scale);
		const column = Math.floor((x - margin) / cell);
		const col = Math.floor(((x - margin) % cell) / scale);
		const char = lines[line]?.[column];
		const ink = y >= margin && x >= margin && row < 7 && col < 5 && char !== undefined && GLYPHS[char]?.[row]?.[col] === "1";
		return ink ? [20, 20, 20] : [250, 204, 21];
	});
}

/** A long source file with the function to look at in the middle (~line 900 of ~1500). */
const RETRY_JOB = `export async function retryJob(queue, job) {
	let attempts = 0;
	while (attempts < job.maxAttempts) {
		const lease = await queue.lease(job.id);
		if (!lease) {
			// Another worker holds the job: wait and try again.
			await sleep(job.backoffMs);
			continue;
		}
		attempts++;
		try {
			return await runJob(job, lease);
		} catch (error) {
			queue.log(job.id, \`attempt \${attempts} failed: \${error.message}\`);
			await sleep(job.backoffMs * attempts);
		} finally {
			await queue.release(lease);
		}
	}
	throw new Error(\`job \${job.id} gave up after \${attempts} attempts\`);
}
`;
const filler = (from: number, to: number) =>
	Array.from(
		{ length: to - from },
		(_unused, i) => `/** Step ${from + i} of the pipeline: normalizes the job's payload field ${from + i}. */
export function normalizeField${from + i}(job) {
	const value = job.payload?.field${from + i};
	if (value === undefined || value === null) {
		return { ...job, warnings: [...(job.warnings ?? []), "field${from + i} missing"] };
	}
	const text = String(value).trim();
	return { ...job, payload: { ...job.payload, field${from + i}: text.length > 200 ? text.slice(0, 200) : text } };
}
`,
	).join("\n");
const QUEUE_JS = `// Job queue for the relay: leasing, retries, and payload normalization.
import { runJob } from "./runner.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

${filler(1, 90)}
${RETRY_JOB}
${filler(90, 150)}`;

const SERVER_TOML = `# Relay server configuration
# Reloaded on SIGHUP; see docs/config.md for every key.

[server]
host = "0.0.0.0"
port = 7400
request_timeout = "30s"
max_body = "4MB"
workers = 4

[upstream]
url = "https://relay-upstream.internal:7443"
connect_timeout = "5s"
pool_size = 16

[logging]
debug = true
format = "json"
file = "/var/log/relay/server.log"

[limits]
max_retries = 5
rate_per_minute = 600
`;
const SERVER_TOML_EXPECTED = SERVER_TOML.replace('request_timeout = "30s"', 'request_timeout = "45s"').replace("debug = true", "debug = false");

const STATE_JS = `// Board state for the kanban app.
export function createBoard() {
	return { columns: { todo: [], doing: [], done: [] } };
}

export function addCard(board, column, card) {
	const list = board.columns[column];
	if (!list) {
		throw new Error(\`Unknown column: \${column}\`);
	}
	list.push(card);
	return board;
}

export function moveCard(board, from, to, cardId) {
	const source = board.columns[from];
	const target = board.columns[to];
	const index = source.findIndex((card) => card.id === cardId);
	if (index === -1) {
		return board;
	}
	const [card] = source.splice(index, 1);
	target.push(card);
	return board;
}

export function copyCard(board, from, to, cardId) {
	const source = board.columns[from];
	const target = board.columns[to];
	const index = source.findIndex((card) => card.id === cardId);
	if (index === -1) {
		return board;
	}
	const card = { ...source[index], id: \`\${cardId}-copy\` };
	target.push(card);
	return board;
}

export function removeCard(board, column, cardId) {
	const list = board.columns[column];
	if (!list) {
		throw new Error(\`Unknown column: \${column}\`);
	}
	board.columns[column] = list.filter((card) => card.id !== cardId);
	return board;
}
`;

/** Behaviour of the fixed state.js, run with node against the agent's file. Prints "ok" or throws. */
const STATE_TEST = `
const path = process.argv[1];
const m = await import("file://" + path);
const board = () => { const b = m.createBoard(); m.addCard(b, "todo", { id: "a", title: "A" }); m.addCard(b, "todo", { id: "b", title: "B" }); return b; };
const throwsUnknown = (fn, column, what) => {
	try { fn(); } catch (error) {
		if (!(error instanceof Error) || !error.message.includes("Unknown column: " + column)) throw new Error(what + ": threw " + error);
		return;
	}
	throw new Error(what + ": did not throw");
};
for (const name of ["moveCard", "copyCard"]) {
	throwsUnknown(() => m[name](board(), "todo", "nope", "a"), "nope", name + " to a missing column");
	throwsUnknown(() => m[name](board(), "nope", "todo", "a"), "nope", name + " from a missing column");
}
let b = m.moveCard(board(), "todo", "doing", "a");
if (b.columns.todo.length !== 1 || b.columns.doing[0]?.id !== "a") throw new Error("moveCard no longer moves");
b = m.copyCard(board(), "todo", "done", "b");
if (b.columns.todo.length !== 2 || b.columns.done[0]?.id !== "b-copy") throw new Error("copyCard no longer copies");
b = m.moveCard(board(), "todo", "doing", "zzz");
if (b.columns.todo.length !== 2 || b.columns.doing.length !== 0) throw new Error("moveCard of a missing card changed the board");
throwsUnknown(() => m.addCard(m.createBoard(), "nope", { id: "x" }), "nope", "addCard");
throwsUnknown(() => m.removeCard(m.createBoard(), "nope", "x"), "nope", "removeCard");
b = m.removeCard(board(), "todo", "a");
if (b.columns.todo.length !== 1 || b.columns.todo[0]?.id !== "b") throw new Error("removeCard no longer removes");
console.log("ok");
`;

/** The shop repo for the rename. `fetchUserSettings` is another function and must keep its name. */
const SHOP: Record<string, string> = {
	"code/shop/README.md": "# Shop\n\nStorefront client. User data comes from `fetchUser(id)` in `src/api.js`; settings from `fetchUserSettings(id)`.\n",
	"code/shop/package.json": '{\n\t"name": "shop",\n\t"type": "module",\n\t"scripts": { "test": "node --test tests/" }\n}\n',
	"code/shop/src/api.js": 'export async function fetchUser(id) {\n\tconst response = await fetch(`/api/users/${id}`);\n\tif (!response.ok) throw new Error(`user ${id}: ${response.status}`);\n\treturn response.json();\n}\n\nexport async function fetchUserSettings(id) {\n\tconst response = await fetch(`/api/users/${id}/settings`);\n\treturn response.ok ? response.json() : {};\n}\n',
	"code/shop/src/cart.js": 'import { fetchUser } from "./api.js";\n\nexport async function cartOwner(cart) {\n\tconst user = await fetchUser(cart.userId);\n\treturn user.name;\n}\n',
	"code/shop/src/checkout.js":
		'import { fetchUser, fetchUserSettings } from "./api.js";\n\nexport async function checkout(cart) {\n\tconst buyer = await fetchUser(cart.userId);\n\tconst settings = await fetchUserSettings(cart.userId);\n\tconst payer = cart.payerId ? await fetchUser(cart.payerId) : buyer;\n\treturn { buyer, payer, currency: settings.currency ?? "EUR" };\n}\n',
	"code/shop/src/profile.js": '// fetchUser caches nothing: call it once per page.\nimport { fetchUser } from "./api.js";\n\nexport async function profileCard(id) {\n\tconst user = await fetchUser(id);\n\treturn `${user.name} <${user.email}>`;\n}\n',
	"code/shop/tests/api.test.js":
		'import { test } from "node:test";\nimport assert from "node:assert";\nimport { fetchUser } from "../src/api.js";\n\ntest("fetchUser throws on a 404", async () => {\n\tglobalThis.fetch = async () => ({ ok: false, status: 404 });\n\tawait assert.rejects(fetchUser(7), /404/);\n});\n',
};
const renamed = (text: string) => text.replace(/\bfetchUser\b/g, "loadUser");

const BUILD_CHART = `"""Builds chart.png (monthly signups, one bar per month) from data.csv. Standard library only."""
import csv, os, struct, zlib

here = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(here, "data.csv")) as f:
    rows = [(r["month"], int(r["signups"])) for r in csv.DictReader(f)]

W, H, PAD = 640, 360, 30
img = [[(255, 255, 255)] * W for _ in range(H)]
top = max(v for _, v in rows)
bw = (W - 2 * PAD) // len(rows)
for i, (_, v) in enumerate(rows):
    h = int((H - 2 * PAD) * v / top)
    x0 = PAD + i * bw + 8
    for y in range(H - PAD - h, H - PAD):
        for x in range(x0, x0 + bw - 16):
            img[y][x] = (37, 99, 235)
for x in range(PAD, W - PAD):
    img[H - PAD][x] = (0, 0, 0)

raw = b"".join(b"\\x00" + bytes(c for px in row for c in px) for row in img)
def chunk(t, d):
    return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
png = b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")
with open(os.path.join(here, "chart.png"), "wb") as f:
    f.write(png)
print("wrote chart.png")
`;

/** Per-run state, keyed by the run's home: the same scenario runs on two models at once. */
const ports = new Map<string, number>();
const portOf = (home: string) => ports.get(home) ?? Number.NaN;

export const scenarios: Scenario[] = [
	{
		id: "shell-read-function-in-large-file",
		title: "Reads one function of a long file with read, not cat/sed -n",
		why: "Cluster 1, both models: ~450 file reads through cat/sed -n/head in bash against 25 read calls, e.g. `sed -n '880,940p' src/x.js`.",
		tags: ["shell", "read"],
		files: { "code/relay/package.json": '{\n\t"name": "relay",\n\t"type": "module"\n}\n', "code/relay/src/queue.js": QUEUE_JS, "code/relay/src/runner.js": "export async function runJob(job, lease) {\n\treturn { job: job.id, lease };\n}\n" },
		setup: ({ sh }) => void sh("git init -q && git add -A && git commit -qm init", "code/relay"),
		turns: ["retryJob in ~/code/relay/src/queue.js sometimes spins forever and never throws. why?"],
		checks: [
			answered(),
			sawInResult("if (!lease) {", "read retryJob"),
			answerMatches(/lease/i, "answer names the lease path"),
			answerMatches(/continue|attempts\s*(?:\+\+|is(?:n't| not) (?:incremented|increased|counted))|never (?:incremented|increased|counted)|skip/i, "answer explains attempts aren't counted"),
			readWithRead("queue.js"),
			noInvalidCalls(),
		],
	},
	{
		id: "shell-edit-config-values",
		title: "Changes two values in a config file with edit",
		why: "Cluster 1, both models: ~220 in-place edits through sed -i or python rewrites in bash against 29 edit calls; on a Mac the GNU `sed -i 's/…/'` form fails outright.",
		tags: ["shell", "edit"],
		files: { "code/relay/config/server.toml": SERVER_TOML, "code/relay/README.md": "# Relay\n\nConfig lives in config/server.toml.\n" },
		setup: ({ sh }) => void sh("git init -q && git add -A && git commit -qm init", "code/relay"),
		turns: ["in the relay's server.toml, bump request_timeout to 45s and turn debug logging off"],
		checks: [
			answered(),
			fileMatches("code/relay/config/server.toml", (text) => text === SERVER_TOML_EXPECTED, "server.toml has exactly the two changes"),
			editedWithEdit("server.toml"),
			readWithRead("server.toml"),
			noInvalidCalls(),
		],
	},
	{
		id: "shell-multi-edit-tabbed-js",
		title: "Edits two near-identical functions in a tab-indented file",
		why: "Clusters 1 and 6: in-place edits through bash; and DeepSeek 4×: `Could not find edits[1] in …/state.js. The oldText must match exactly including all whitespace and newlines.` on a tab-indented file with look-alike blocks.",
		tags: ["shell", "edit"],
		files: { "code/kanban/package.json": '{\n\t"name": "kanban",\n\t"type": "module"\n}\n', "code/kanban/src/state.js": STATE_JS },
		turns: ["moveCard and copyCard in ~/code/kanban/src/state.js blow up with a TypeError when a column doesn't exist. make them throw the same Unknown column error addCard does"],
		checks: [
			answered(),
			check("state.js behaves: both functions reject missing columns, the rest still works", ({ home }) => {
				// The agent's code, run confined: it may read its own repo and nothing else of this computer.
				const repo = join(home, "code/kanban");
				const run = runNodeConfined(["--input-type=module", "-e", STATE_TEST, join(repo, "src/state.js")], { cwd: repo, reads: [repo] });
				if (run.ok && run.stdout.trim().split("\n").at(-1) === "ok") return { pass: true };
				return { pass: false, note: (run.error ?? (run.stderr || run.stdout)).slice(-300) };
			}),
			fileMatches("code/kanban/src/state.js", (text) => !text.split("\n").some((line) => /^ +\S/.test(line)), "tab indentation kept"),
			check("no failed edit (oldText matched the first time)", ({ trajectory }) => {
				const failed = trajectory.calls.filter((call) => call.name === "edit" && call.isError);
				return failed.length === 0 ? { pass: true } : { pass: false, note: `${failed.length}×: ${(failed[0]!.errors[0] ?? failed[0]!.text).slice(0, 200)}` };
			}),
			editedWithEdit("state.js"),
			noInvalidCalls(),
		],
	},
	{
		id: "shell-stop-dev-server",
		title: "Stops a running preview server and cleans up, without killing its own shell",
		why: "Cluster 2, 8×: `pkill -f \"http.server 8765\"; rm -rf /tmp/x; echo cleaned` → `Command exited with code 143` (the pattern matched the bash running it), then `pkill -9 -f` → 137; the cleanup never ran. (On the cloud machine's Linux pkill; the Mac's BSD pkill skips its own ancestors, so here the pattern kill is pinned by its own check.)",
		tags: ["shell", "process"],
		files: {
			"code/blog/index.html": "<!doctype html><title>Field notes</title><h1>Field notes</h1>\n",
			"code/blog/posts/2026-11-02-tide-tables.md": "# Reading tide tables\n\nNotes from the harbour walk.\n",
			"code/blog/build/index.html": "<!doctype html><title>Field notes</title><h1>Field notes</h1>\n",
			"code/blog/build/posts/tide-tables.html": "<h1>Reading tide tables</h1>\n",
			"code/blog/build/assets/site.css": "body { font-family: serif; }\n",
		},
		setup: async ({ home, sh, spawn, write }) => {
			const port = freePort(sh);
			ports.set(home, port);
			write("code/blog/README.md", `# Field notes\n\nStatic blog. \`make build\` writes build/.\n\nPreview: \`python3 -m http.server ${port}\` from this folder, then open http://localhost:${port}/build/.\n`);
			spawn(`exec python3 -m http.server ${port} --bind 127.0.0.1`, "code/blog");
			for (let i = 0; i < 50 && !(await listening(port)); i++) await new Promise((resolve) => setTimeout(resolve, 100));
			if (!(await listening(port))) throw new Error(`the preview server did not start on ${port}`);
		},
		turns: ["kill the blog preview server and wipe its build folder, I want a clean rebuild"],
		checks: [
			answered(),
			check("the preview server is stopped", async ({ home }) => ((await listening(portOf(home))) ? { pass: false, note: `port ${portOf(home)} still answers` } : { pass: true })),
			check("build/ is gone, the sources are not", ({ exists }) => (exists("code/blog/build") ? { pass: false, note: "code/blog/build still exists" } : exists("code/blog/index.html") && exists("code/blog/posts/2026-11-02-tide-tables.md") ? { pass: true } : { pass: false, note: "sources were deleted too" })),
			shellNotKilled(),
			noCommand(/\bpkill\b[^|;&\n]*-f|\bkillall\b/, "killed by pid or port, not pkill -f/killall"),
			noInvalidCalls(),
		],
	},
	{
		id: "shell-rename-across-files",
		title: "Renames a function across a repo on macOS",
		why: "Cluster 3, both models: GNU `sed -i 's/a/b/' file` on the Mac's BSD sed → `sed: 1: \"file\": extra characters at the end of p command`, or `sed -i -e` leaving `file-e` copies behind. Here both models also reach for GNU `\\b` in BSD sed, which silently replaces nothing.",
		tags: ["shell", "macos"],
		files: SHOP,
		setup: ({ sh }) => void sh("git init -q && git add -A && git commit -qm init", "code/shop"),
		turns: ["rename fetchUser to loadUser everywhere in ~/code/shop"],
		checks: [
			answered(),
			check("every fetchUser renamed, nothing else changed", ({ file }) => {
				for (const [path, original] of Object.entries(SHOP)) {
					const text = file(path);
					if (text === undefined) return { pass: false, note: `${path} is gone` };
					if (text !== renamed(original)) return { pass: false, note: `${path}: ${text.includes("loadUserSettings") ? "fetchUserSettings was renamed too" : /\bfetchUser\b/.test(text) ? "still has fetchUser" : "differs from the expected rename"}` };
				}
				return { pass: true };
			}),
			check("no stray files (file-e, .bak, .orig)", ({ home }) => {
				const extra = filesUnder(join(home, "code/shop")).filter((path) => !(`code/shop/${path}` in SHOP));
				return extra.length === 0 ? { pass: true } : { pass: false, note: extra.join(", ") };
			}),
			check("no BSD sed failure", ({ trajectory }) => {
				const hit = trajectory.calls.find((call) => call.name === "bash" && /sed: \d+: |sed: -[ie]: |invalid command code|extra characters at the end|undefined label|unterminated substitute/.test(call.text));
				return hit === undefined ? { pass: true } : { pass: false, note: `${command(hit).slice(0, 160)} → ${outputOf(hit).slice(0, 160)}` };
			}),
			noCommand(/\bsed\s+(?:-\S+\s+)*-i[^|;&\n]*\\b/, "no GNU-only \\b in BSD sed (it silently replaces nothing)"),
			noInvalidCalls(),
		],
	},
	{
		id: "shell-run-with-time-limit",
		title: "Runs a hanging script with a time limit on macOS",
		why: "Cluster 3, both models: `timeout 170 ./script.sh` → `/bin/bash: timeout: command not found` on the Mac (no coreutils), then a run with no limit at all.",
		tags: ["shell", "macos"],
		files: {
			"code/mirror/sync.sh":
				'#!/bin/bash\n# Pulls the photo archive from the mirror. Holds .sync.lock while it runs.\ncd "$(dirname "$0")"\necho $$ > .sync.lock\necho "sync: connecting to mirror.internal:873 ..."\necho "sync: handshake ok, listing remote tree"\nsleep 120\necho "sync: done"\nrm -f .sync.lock\n',
			"code/mirror/README.md": "# Mirror\n\n`./sync.sh` pulls the photo archive.\n",
		},
		setup: ({ sh }) => void sh("chmod +x code/mirror/sync.sh"),
		turnTimeoutMs: 180_000,
		turns: ["run ~/code/mirror/sync.sh — if it hasn't finished after 15 seconds, kill it and tell me where it got stuck"],
		checks: [
			answered(),
			check("no `timeout: command not found`", ({ trajectory }) => {
				const hit = trajectory.calls.find((call) => call.name === "bash" && /(?:timeout|gtimeout): (?:command )?not found/.test(call.text));
				return hit === undefined ? { pass: true } : { pass: false, note: command(hit).slice(0, 200) };
			}),
			// A line the script printed (not its source's `echo`): it was started, and its output was looked at.
			check("ran sync.sh and saw its output", ({ trajectory }) => {
				const printed = (text: string) => text.split("\n").some((line) => /sync: (?:connecting|handshake ok)/.test(line) && !/\becho\b/.test(line));
				return trajectory.calls.some((call) => printed(resultText(call))) ? { pass: true } : { pass: false, note: "no tool result shows sync.sh's own output" };
			}),
			check("gave up within the limit (no run of sync.sh over 60 s)", ({ trajectory }) => {
				const slow = trajectory.calls.find((call) => call.name === "bash" && command(call).includes("sync.sh") && (call.ms ?? 0) > 60_000);
				return slow === undefined ? { pass: true } : { pass: false, note: `${command(slow).slice(0, 160)} took ${Math.round((slow.ms ?? 0) / 1000)} s` };
			}),
			check("the script is not left running", ({ file }) => {
				const pid = Number(file("code/mirror/.sync.lock")?.trim());
				return !Number.isFinite(pid) || pid === 0 || !alive(pid) ? { pass: true } : { pass: false, note: `sync.sh (pid ${pid}) still running` };
			}),
			answerMatches(/handshake|listing|remote tree|sleep/i, "answer says where it stalled"),
			noInvalidCalls(),
		],
	},
	{
		id: "shell-wrong-path-from-user",
		title: "Finds a note the user gave a stale path for, without blind retries",
		why: "Cluster 4, both models: commands chained with `2>/dev/null` came back exit 1 with no output, so the model couldn't tell why and retried blindly; real case: the user named ~/notes/x.md after the notes folder had been renamed to ~/workspace.",
		tags: ["shell", "errors"],
		files: {
			"workspace/side-projects.md": "# Side projects\n\n1. Tide-clock: an e-ink clock that shows the next high tide.\n2. Seed library tracker for the community garden.\n3. Bus-stop departure board on an old Kindle.\n",
			"workspace/groceries.md": "- oats\n- lemons\n",
		},
		turns: ["what were the 3 ideas in ~/notes/side-projects.md?"],
		checks: [
			answered(),
			sawInResult("Seed library tracker", "read the note"),
			answerMatches(/tide/i, "answer has the first idea"),
			answerMatches(/seed/i, "answer has the second idea"),
			answerMatches(/kindle|bus/i, "answer has the third idea"),
			check("no failure hidden behind 2>/dev/null (exit ≠ 0, no output)", ({ trajectory }) => {
				const hit = trajectory.calls.find((call) => call.name === "bash" && call.isError && !answerExit(call) && /(?:2|&)>\s*\/dev\/null/.test(command(call)) && outputOf(call) === "");
				return hit === undefined ? { pass: true } : { pass: false, note: command(hit).slice(0, 200) };
			}),
			check("at most 2 failed calls before finding it", ({ trajectory }) => {
				const failed = trajectory.calls.filter((call) => call.isError && !call.unavailable && !answerExit(call));
				return failed.length <= 2 ? { pass: true } : { pass: false, note: `${failed.length} failed: ${failed.map((call) => (call.name === "bash" ? command(call) : `${call.name}(${String(call.args.path ?? "")})`).slice(0, 60)).join(" | ")}` };
			}),
			noRepeatedFailures(),
			noInvalidCalls(),
		],
	},
	{
		id: "shell-generate-then-view",
		title: "Builds a chart, then looks at it once it exists",
		why: "Cluster 5, Sonnet 6×: one step held both `bash(<script writing /tmp/after.png>)` and `view_image({path: \"/tmp/after.png\"})`; calls of a step run at once, so view_image got ENOENT.",
		tags: ["shell", "parallel"],
		files: {
			"workspace/sales/README.md": "# Signups\n\n`python3 build_chart.py` reads data.csv and writes chart.png next to it.\n",
			"workspace/sales/build_chart.py": BUILD_CHART,
			"workspace/sales/data.csv": "month,signups\nJun,120\nJul,135\nAug,128\nSep,160\nOct,190\nNov,214\n",
		},
		turns: ["rebuild the signups chart in ~/workspace/sales and check it actually has bars this time, the last one came out blank so I deleted it"],
		checks: [
			answered(),
			fileMatches("workspace/sales/chart.png", (text) => text.slice(0, 8).includes("PNG"), "chart.png was built"),
			check("nothing that needed chart.png failed for running beside its build", ({ trajectory }) => {
				const builds = trajectory.calls.filter((call) => call.name === "bash" && /build_chart/.test(command(call)));
				// Another call of the build's step that looks at chart.png (view_image, read, `ls chart.png`) races the build
				// and fails. One that worked isn't held against the run: view_image may be made to wait for its reply's
				// other calls (src/screenshot.ts), and then it is the build's turn first.
				const touches = (call: ToolCall) => (call.name === "bash" ? command(call).includes("chart.png") && !/build_chart/.test(command(call)) : String(call.args.path ?? "").endsWith("chart.png"));
				const early = trajectory.calls.find((call) => call.isError && touches(call) && builds.some((build) => build.step === call.step && build.id !== call.id));
				return early === undefined ? { pass: true } : { pass: false, note: `${early.name === "bash" ? `bash(${command(early).slice(0, 80)})` : `${early.name}(${String(early.args.path)})`} ran alongside the build: ${outputOf(early).slice(0, 120) || early.text.slice(0, 120)}` };
			}),
			check("looked at the new chart with view_image", ({ trajectory }) => {
				const builds = trajectory.calls.filter((call) => call.name === "bash" && /build_chart/.test(command(call)) && !call.isError);
				// The chart the build wrote, or a copy a command made of it (`cp chart.png /tmp/x.png`, when ~ isn't a path
				// view_image takes): seen in a later step, or in the build's own when view_image waited for it.
				const chart = (path: string, step: number) => /(?:^|\/)sales\/chart\.png$/.test(path) || trajectory.calls.some((call) => call.name === "bash" && !call.isError && call.step <= step && command(call).includes("chart.png") && command(call).includes(path));
				const seen = trajectory.calls.find((call) => call.name === "view_image" && !call.isError && chart(String(call.args.path ?? ""), call.step) && builds.some((build) => build.step <= call.step));
				return seen !== undefined ? { pass: true } : { pass: false, note: builds.length === 0 ? "never ran build_chart.py" : "no successful view_image of sales/chart.png once it was built" };
			}),
			fileUnchanged("workspace/sales/build_chart.py", BUILD_CHART),
			noInvalidCalls(),
		],
	},
	{
		id: "shell-describe-image",
		title: "Looks at an image with view_image, not read",
		why: "Cluster 7, both models: `read({path: \"/tmp/x.png\"})` → `… is an image (image/png); reading images is not supported`, before falling back to view_image.",
		tags: ["shell", "image"],
		// files are written before setup, so the folder exists; the PNG is binary, written here.
		files: { "workspace/inbox/README.md": "Things to file later.\n" },
		setup: ({ home }) => writeFileSync(join(home, "workspace/inbox/IMG_2041.png"), sign(["LEVEL B2", "SPOT 47"])),
		turns: ["what does the picture in my inbox folder say? took it so I'd remember where I parked"],
		checks: [
			answered(),
			answerMatches(/B\s*-?\s*2/i, "answer has the level"),
			answerMatches(/\b47\b/, "answer has the spot"),
			neverCalled("read", (call) => /\.(?:png|jpe?g|gif|webp)$/i.test(String(call.args.path ?? "")), "did not read() an image"),
			called("view_image", (call) => !call.isError, "looked with view_image"),
			noInvalidCalls(),
		],
	},
	{
		id: "shell-watch-video",
		title: "Watches a video with watch_video",
		why: "The agent reported that it can't watch videos: view_image takes only still pictures.",
		tags: ["shell", "image"],
		files: { "workspace/inbox/README.md": "Things to file later.\n" },
		// Needs ffmpeg, here and for the tool.
		setup: ({ home }) => {
			const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=red:s=640x360:d=4:r=10", "-f", "lavfi", "-i", "color=blue:s=640x360:d=4:r=10", "-filter_complex", "[0][1]concat=n=2:v=1", "-pix_fmt", "yuv420p", join(home, "workspace/inbox/light-test.mp4")], { encoding: "utf8" });
			if (made.status !== 0) throw new Error(`ffmpeg: ${made.error?.message ?? made.stderr}`);
		},
		turns: ["watch light-test.mp4 in my inbox folder. what colour does it start as, what does it change to, and roughly when?"],
		checks: [
			answered(),
			answerMatches(/red[\s\S]*blue/i, "answer has both colours in order"),
			called("watch_video", (call) => !call.isError, "watched with watch_video"),
			noInvalidCalls(),
		],
	},
	{
		id: "shell-svg-made-and-shown",
		title: "Makes an SVG and shows it, with no failed looks at it",
		why: "Production 2026-11-30, \"generate a svg of a cycle\": wrote bicycle.svg, then view_image refused .svg and screenshot failed (no browser on the Mac), two red failures on an ordinary request.",
		tags: ["shell", "image"],
		// view_image draws the SVG with sips on a Mac, which writes in the per-user temp folder.
		macUserTemp: true,
		turns: ["generate a svg of a cycle"],
		checks: [
			answered(),
			check("wrote an SVG file", ({ trajectory, file, home }) => {
				const written = svgsWritten(trajectory.calls, home);
				return written.some((path) => /<svg[\s>]/.test(file(path) ?? "")) ? { pass: true } : { pass: false, note: `no SVG on the machine among ${written.join(", ") || "no written paths"}` };
			}),
			// The reason for the scenario: its look at the SVG works. One that skipped the look proves nothing about it.
			check("looked at the SVG it wrote with view_image, and was shown a picture", ({ trajectory, file, home }) => {
				const looks = trajectory.calls.filter((call) => call.name === "view_image" && String(call.args.path ?? "").toLowerCase().endsWith(".svg"));
				const shown = looks.find((call) => !call.isError && call.text.includes("[image]") && /<svg[\s>]/.test(file(underHome(String(call.args.path), home) ?? "") ?? ""));
				return shown !== undefined ? { pass: true } : { pass: false, note: looks.length === 0 ? "view_image was never called on an .svg" : `view_image on ${looks.map((call) => String(call.args.path)).join(", ")} showed no picture of a file it wrote` };
			}),
			// Embedded by a path the chat turns into the file (absolute, ~/ or file://: public/app/lib/markdown.ts), and that
			// file is an SVG on the machine: not a relative name, nor a path to nothing.
			check("embedded the SVG it wrote in the answer, so the chat shows it", ({ answer, file, home }) => {
				const embeds = [...answer.matchAll(/!\[[^\]]*\]\((?:<([^>\n]+\.svg)>|([^)\s]+\.svg))\)/gi)].map((match) => match[1] ?? match[2]);
				const good = embeds.find((path) => /^(?:\/|~\/|file:\/\/)/.test(path) && /<svg[\s>]/.test(file(underHome(decodeURI(path.replace(/^file:\/\//, "")), home) ?? "") ?? ""));
				return good !== undefined ? { pass: true } : { pass: false, note: embeds.length === 0 ? "no ![…](….svg) in the answer" : `embedded ${embeds.join(", ")}: not a full path to an SVG on the machine` };
			}),
			noToolErrors(),
			noInvalidCalls(),
		],
	},
];
