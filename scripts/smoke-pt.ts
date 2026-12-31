/**
 * Tries a built release out (scripts/build-pt.ts) as a machine would run it: unpacked in a home folder of its own,
 * with a space in the path, through a `current` symlink, with no Node on the PATH, its runner connected to a stand-in
 * for the Worker and relaying to a stand-in for a model provider. It contacts nothing outside this machine.
 *
 *   node scripts/smoke-pt.ts <release>.tar.gz
 *
 * It imports nothing but node's modules, so the release's own Node can run it where there is no other.
 */
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { crc32, deflateSync } from "node:zlib";

/** Where bubblewrap, pasta and sandbox-exec are, and, on most machines, no Node. */
const PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter);
const TIMEOUT_MS = 30_000;

type Frame = { readonly type: string; readonly id?: number; readonly [key: string]: any };

/** A folder under the real home, removed at the end: the temp folders are open to every command, so nothing there shows a denial. */
export async function withHome<T>(use: (home: string) => T | Promise<T>): Promise<T> {
	const home = mkdtempSync(join(homedir(), ".pi-term-smoke-"));
	try {
		return await use(home);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

/** Runs every check on the unpacked release at `release`, in the empty folder `home`; throws at the first that fails. */
export async function smoke(release: string, home: string, say: (line: string) => void = () => {}): Promise<void> {
	const { version, protocol } = JSON.parse(readFileSync(join(release, "release.json"), "utf8")) as { version: string; protocol: number };
	const links = join(home, "a folder");
	mkdirSync(links);
	symlinkSync(release, join(links, "current"));
	const pt = join(links, "current/pt");
	// NODE_OPTIONS: one the machine's own Node might take and the release's refuses, which must not reach it. Nor may
	// another pi's folder, which the runner would read its version from.
	const env = { HOME: home, PATH, NODE_OPTIONS: "--no-such-option", PI_PACKAGE_DIR: join(home, "no-pi"), PI_TERM_NOTES_SYNC: "off", PI_TERM_RELAY: "smoke,smoke-bedrock,openai-codex", PI_CODING_AGENT_DIR: join(home, "pi") };
	const run = (...args: string[]) => spawnSync(pt, args, { cwd: "/", env, encoding: "utf8", timeout: TIMEOUT_MS });

	const printed = run("--version");
	equal(printed.stdout, `${version}\n`, `pt --version: ${printed.stderr}`);
	say(`pt --version prints ${version}`);

	const unpaired = run("runtime", "run");
	match(unpaired.stderr, /isn't paired/);
	equal(unpaired.status, 78);
	say("pt runtime run says it isn't paired, and exits 78");

	for (const folder of ["pi", "granted", "private", ".config"]) mkdirSync(join(home, folder));
	// Before the runner starts, so nothing on the way to its state folder is another's to write.
	mkdirSync(join(home, ".config/pi-term"), { mode: 0o700 });
	chmodSync(join(home, ".config"), 0o700);
	writeFileSync(join(home, "private/secret"), "the secret");
	writeFileSync(join(home, ".config/pi-term/access.jsonc"), JSON.stringify({ folders: [{ path: "~/granted", access: "read-write" }] }));

	mkdirSync(join(home, "more"));
	const listed = [run("grant", join(home, "more"), "--read"), run("grant", "list"), run("grant", "remove", join(home, "more")), run("grant")].map((ran) => ran.stdout);
	deepEqual(listed, ["Granted ~/more (read).\n", "~/granted  read-write\n~/more     read\n", "Removed ~/more.\n", "~/granted  read-write\n"]);
	// The service is the user's, whatever this home is: `status` alone may be tried, and doesn't ask launchd or systemd here.
	const status = run("runtime", "status");
	match(status.stdout, /^Service: not installed\n[^]*Runner: not running\n/, status.stderr);
	equal(status.status, 1);
	match(run("runtime", "install").stderr, /^HOME is /);
	say("pt grant adds, lists and removes a folder, and pt runtime status finds no runner");

	const provider = await fakeProvider();
	const model = { id: "smoke-model", input: ["text", "image"] };
	const providers = {
		smoke: { baseUrl: provider.url, api: "openai-completions", apiKey: "none", models: [model] },
		"smoke-bedrock": { baseUrl: provider.url, api: "bedrock-converse-stream", apiKey: "none", models: [model] },
	};
	writeFileSync(join(home, "pi/models.json"), JSON.stringify({ providers }));
	// A ChatGPT sign-in that has not run out, so nothing is asked of OpenAI: only its account claim is read.
	const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "smoke" } };
	const access = ["{}", JSON.stringify(claims), "none"].map((part) => Buffer.from(part).toString("base64url")).join(".");
	writeFileSync(join(home, "pi/auth.json"), JSON.stringify({ "openai-codex": { type: "oauth", access, refresh: "none", expires: Date.now() + 86_400_000 } }), { mode: 0o600 });
	const worker = await fakeWorker();
	// Not `run`, which would block the stand-in for the Worker in this process.
	const client = (args: string[], url: Record<string, string> = {}) =>
		new Promise<{ code: number | null; output: string }>((done, fail) => {
			const child = spawn(pt, args, { cwd: "/", env: { ...env, ...url }, stdio: ["ignore", "pipe", "pipe"], timeout: TIMEOUT_MS });
			let output = "";
			for (const stream of [child.stdout, child.stderr]) stream.on("data", (text) => (output += text));
			child.once("error", fail);
			child.once("close", (code) => done({ code, output }));
		});
	try {
		const lost = await client(["status"]);
		match(lost.output, /PI_TERM_URL is not set/);
		equal(lost.code, 1);
		const loggedIn = await client(["login", worker.url]);
		match(loggedIn.output, /ABCD-2345[^]*Logged in to/);
		equal(loggedIn.code, 0, loggedIn.output);
		const known = await client(["status"]);
		match(known.output, /no machines connected/);
		const loggedOut = await client(["logout"]);
		match(loggedOut.output, /Logged out of/);
		ok(!existsSync(join(home, ".config/pi-term/cli-token")));
		writeFileSync(join(home, ".config/pi-term/token"), "smoke-token", { mode: 0o600 });
		const found = await client(["status"], { PI_TERM_URL: worker.url });
		match(found.output, /no machines connected/);
		equal(found.code, 0, found.output);
		say("pt logs in, asks the Worker and logs out, and still signs in with a token");

		// Never without --no-service: that would be the service of whoever runs this.
		const onboarded = await client(["onboard", worker.url, "--no-service", "--grant-read", join(home, "more")]);
		match(onboarded.output, /WXYZ-6789[^]*Granted ~\/more \(read\)[^]*This machine is "smoke"/);
		equal(onboarded.code, 0, onboarded.output);
		const again = await client(["onboard", "--no-service"]);
		ok(!again.output.includes("Pairing code"), again.output);
		equal(again.code, 0, again.output);
		say("pt onboard pairs the machine once and grants a folder");
	} catch (error) {
		worker.close();
		provider.close();
		throw error;
	}

	const runner = spawn(pt, ["runtime", "run"], { cwd: "/", env: { ...env, AWS_BEDROCK_FORCE_HTTP1: "1" }, stdio: ["ignore", "pipe", "pipe"] });
	const exited = new Promise<void>((done) => runner.once("exit", () => done()));
	let log = "";
	for (const stream of [runner.stdout, runner.stderr]) stream.on("data", (text) => (log += text));
	// Closed rather than exited: by then all it said is in the log.
	runner.once("close", (code, signal) => worker.fail(new Error(`the runner stopped (${signal ?? `exit ${code}`})`)));
	try {
		const hello = await worker.next((frame) => frame.type === "hello");
		ok(Number.isSafeInteger(protocol), "release.json has no protocol number");
		deepEqual([hello.version, hello.protocol], [version, protocol]);
		deepEqual(hello.signIns, { smoke: { state: "ok" }, "smoke-bedrock": { state: "ok" }, "openai-codex": { state: "ok" } });
		ok(hello.models.includes("smoke/smoke-model") && hello.models.some((each: string) => each.startsWith("openai-codex/")), hello.models.join(", "));
		equal(hello.sandbox, process.platform === "darwin" ? "seatbelt" : "bwrap");
		// The probe's own words (runner/access.ts probeSandbox): commands have a network only once pasta's passed too.
		if (process.platform === "linux") match(log, /sandbox: bubblewrap .*; each command in its own network namespace through pasta/);
		say(`the runner connects, with its sandbox (${hello.sandbox}${process.platform === "linux" ? " and pasta" : ""}) working, and offers the models of an API key and of a ChatGPT sign-in`);

		const up = await client(["runtime", "status"]);
		match(up.output, new RegExp(`Runner: running, connected \\(pt ${version.replaceAll(/[.+]/g, "\\$&")}, process ${runner.pid}\\)`));
		equal(up.code, 0);
		say("pt runtime status sees it connected");

		const doctor = await client(["doctor"]);
		match(doctor.output, /^ok +Runner: running, connected/m);
		match(doctor.output, process.platform === "darwin" ? /^ok +The sandbox works$/m : /^ok +The sandbox works, with a network for commands$/m);
		equal(doctor.code, 0, doctor.output);
		say("pt doctor finds nothing in the way");

		let id = 0;
		const ask = (frame: Record<string, unknown>) => {
			worker.send({ ...frame, id: ++id });
			return worker.next((each) => each.type === "result" && each.id === id);
		};
		const call = (method: string, ...args: unknown[]) => ask({ type: "call", method, cwd: join(home, "granted"), args });

		const file = join(home, "granted/a.txt");
		equal((await call("writeFile", file, "hello")).ok, true);
		equal(readFileSync(file, "utf8"), "hello");
		equal((await call("readTextFile", file)).value, "hello");
		equal((await call("readTextFile", join(home, "private/secret"))).ok, false);
		for (const denied of [join(home, "private/planted"), join(release, "planted.js")]) {
			equal((await call("writeFile", denied, "x")).ok, false, denied);
			ok(!existsSync(denied), denied);
		}
		say("the file helper reads and writes the granted folder only");

		equal((await call("exec", `cat a.txt; cat ../private/secret || echo refused; echo x > ../private/planted; echo x > '${join(release, "planted.js")}'`, { streamOutput: true })).ok, true);
		const output = worker.frames.filter((frame) => frame.type === "output").map((frame) => frame.text).join("");
		ok(output.startsWith("hello") && output.includes("refused") && !output.includes("the secret"), output);
		for (const denied of [join(home, "private/planted"), join(release, "planted.js")]) ok(!existsSync(denied), `a command wrote ${denied}`);
		say("a command runs in the sandbox");

		const image = noisyPng(2600, 1300);
		const messages = [{ role: "user", timestamp: 0, content: [{ type: "text", text: "What is this?" }, { type: "image", mimeType: "image/png", data: image }] }];
		const answered = await ask({ type: "model", provider: "smoke", modelId: "smoke-model", messages, options: {} });
		equal(answered.ok, true, JSON.stringify(answered));
		// Whole, though pi's own sessions would make it smaller: the relay passes a request on as the Worker made it, so
		// the release needs no image library.
		ok(provider.received().includes(`data:image/png;base64,${image}`), "the image reached the provider changed");
		const text = worker.frames.filter((frame) => frame.type === "model-event" && frame.event.type === "text_delta").map((frame) => frame.event.delta);
		equal(text.join(""), "A picture.");
		say(`a relayed request with an image of ${Math.round(image.length / 1e6)} MB reaches the provider unchanged, and its answer comes back`);

		// The provider here doesn't speak Bedrock's stream: being asked is what shows that the release has its code.
		const asked = await ask({ type: "model", provider: "smoke-bedrock", modelId: "smoke-model", messages: [{ role: "user", timestamp: 0, content: "Hello" }], options: {} });
		match(provider.path(), /converse-stream$/, JSON.stringify([asked, worker.frames.at(-2)]));
		say("a relayed Bedrock request reaches the provider");
	} catch (error) {
		throw new Error(`${error instanceof Error ? error.message : String(error)}\nThe runner said:\n${log}`, { cause: error });
	} finally {
		runner.kill();
		await exited;
		worker.close();
		provider.close();
	}
}

const listen = (server: Server) => new Promise<number>((done) => server.listen(0, "127.0.0.1", () => done((server.address() as AddressInfo).port)));

function stop(server: Server): void {
	server.close();
	server.closeAllConnections();
}

/** Answers every request as an OpenAI-compatible provider, and keeps the last one's path and body. */
async function fakeProvider() {
	let body = "";
	let path = "";
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		body = Buffer.concat(chunks).toString("utf8");
		path = request.url ?? "";
		const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "smoke-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(`${chunk({ role: "assistant", content: "A picture." }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
	});
	const port = await listen(server);
	return { url: `http://127.0.0.1:${port}/v1`, received: () => body, path: () => path, close: () => stop(server) };
}

/** The Worker's /runner socket, just enough WebSocket (RFC 6455) for one runner: whole text frames each way. */
async function fakeWorker() {
	const frames: Frame[] = [];
	const waiting = new Set<() => void>();
	let failure: Error | undefined;
	let socket: Socket | undefined;
	const server = createServer((request, response) => {
		const token = `ptc_${"0".repeat(16)}.${"0".repeat(64)}`;
		const answers: Record<string, unknown> = {
			"/cli/login ": { code: "ABCD-2345", secret: "none", expiresIn: 600, interval: 1, approveAt: "https://pi.example.com/#settings" },
			"/cli/login/poll ": { status: "approved", tokenId: "0".repeat(16), token, label: "smoke", createdAt: 0, expiresAt: 0 },
			[`/cli/runners Bearer ${token}`]: [],
			[`/cli/logout Bearer ${token}`]: { revoked: true },
			"/runners Bearer smoke-token": [],
			"/runner/pair ": { code: "WXYZ-6789", secret: "none", expiresIn: 600, interval: 1, approveAt: "https://pi.example.com/#settings" },
			"/runner/pair/poll ": { status: "approved", runnerId: "smoke", name: "Smoke", preset: "personal", token: "ptr_smoke" },
		};
		const answer = answers[`${request.url} ${request.headers.authorization ?? ""}`];
		response.writeHead(answer === undefined ? 404 : 200, { "content-type": "application/json" }).end(JSON.stringify(answer ?? {}));
	});
	server.on("upgrade", (request, upgraded: Socket) => {
		socket = upgraded;
		const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
		upgraded.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		upgraded.on("error", () => {});
		let buffered = Buffer.alloc(0);
		upgraded.on("data", (chunk: Buffer) => {
			buffered = Buffer.concat([buffered, chunk]);
			for (;;) {
				if (buffered.length < 2) return;
				const short = buffered[1] & 0x7f;
				const mask = 2 + (short === 127 ? 8 : short === 126 ? 2 : 0);
				if (buffered.length < mask + 4) return;
				const length = short === 127 ? Number(buffered.readBigUInt64BE(2)) : short === 126 ? buffered.readUInt16BE(2) : short;
				const end = mask + 4 + length;
				if (buffered.length < end) return;
				const payload = buffered.subarray(mask + 4, end).map((byte, at) => byte ^ buffered[mask + (at % 4)]);
				const text = (buffered[0] & 0x0f) === 1 ? Buffer.from(payload).toString("utf8") : "";
				buffered = buffered.subarray(end);
				if (text.startsWith("{")) frames.push(JSON.parse(text) as Frame);
				for (const check of waiting) check();
			}
		});
	});
	const port = await listen(server);
	return {
		url: `http://127.0.0.1:${port}`,
		frames,
		send(frame: unknown) {
			const payload = Buffer.from(JSON.stringify(frame));
			const head = Buffer.alloc(10);
			head[0] = 0x81;
			head[1] = 127;
			head.writeBigUInt64BE(BigInt(payload.length), 2);
			// The shorter forms are required for shorter frames.
			if (payload.length < 126) socket?.write(Buffer.from([0x81, payload.length]));
			else if (payload.length < 65_536) socket?.write(Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]));
			else socket?.write(head);
			socket?.write(payload);
		},
		/** The first frame that `wanted` takes, already here or still to come. */
		next: (wanted: (frame: Frame) => boolean) =>
			new Promise<Frame>((done, fail) => {
				const timer = setTimeout(() => {
					waiting.delete(check);
					fail(new Error(`nothing came for ${TIMEOUT_MS / 1000} s; frames so far: ${frames.map((frame) => frame.type).join(", ") || "none"}`));
				}, TIMEOUT_MS);
				const check = () => {
					const found = frames.find(wanted);
					if (found === undefined && failure === undefined) return;
					clearTimeout(timer);
					waiting.delete(check);
					if (found !== undefined) done(found);
					else fail(failure);
				};
				waiting.add(check);
				check();
			}),
		/** Ends every wait for a frame, now and later. */
		fail(error: Error) {
			failure = error;
			for (const check of waiting) check();
		},
		close() {
			socket?.destroy();
			stop(server);
		},
	};
}

/** A PNG larger, in pixels and in bytes, than pi lets into a session (2000 a side), as base64. */
function noisyPng(width: number, height: number): string {
	const rows = Buffer.alloc((width * 3 + 1) * height);
	let seed = 1;
	for (let at = 0; at < rows.length; at++) rows[at] = at % (width * 3 + 1) === 0 ? 0 : (seed = (seed * 48271) % 2147483647) & 0xff;
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type), data]);
		const framed = Buffer.alloc(body.length + 8);
		framed.writeUInt32BE(data.length, 0);
		body.copy(framed, 4);
		framed.writeUInt32BE(crc32(body), body.length + 4);
		return framed;
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 2], 8);
	const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	return Buffer.concat([signature, chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

if (import.meta.main) {
	const archive = process.argv[2];
	if (!archive) {
		console.error("usage: node scripts/smoke-pt.ts <release>.tar.gz");
		process.exit(2);
	}
	const node = PATH.split(delimiter).find((folder) => existsSync(join(folder, "node")));
	if (node !== undefined) throw new Error(`${node} has a node, so this would not show that the release needs none`);
	await withHome(async (home) => {
		const versions = join(home, "the versions");
		mkdirSync(versions);
		execFileSync("tar", ["-xzf", resolve(archive), "-C", versions]);
		await smoke(join(versions, "pt"), home, (line) => console.log(`ok  ${line}`));
	});
}
