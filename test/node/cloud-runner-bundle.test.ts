/**
 * Deterministic cloud runner bundle (scripts/cloud-runner-bundle.ts) and shell-level tests of cloud/entrypoint.sh
 * without Docker: valid download, wrong hash, cut-off download, 404, 401, 302 redirect refusal, timeout, corrupt
 * archive, and visible fallback on both stderr and the runner's `hello` frame.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildCloudRunner, CLOUD_RUNNER_ARCHIVE, CLOUD_RUNNER_META, packRunner } from "../../scripts/cloud-runner-bundle.ts";
import { sha256 } from "../../scripts/pt-node.ts";
import { PROTOCOL } from "../../src/runner/protocol.ts";

const { WebSocketServer } = createRequire(import.meta.url)("ws");
const ENTRYPOINT = join(import.meta.dirname, "../../cloud/entrypoint.sh");

describe("deterministic cloud runner bundle", () => {
	it("produces byte-identical archives for identical inputs regardless of file mtimes or order", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-term-pack-"));
		try {
			const a = join(dir, "a");
			const b = join(dir, "b");
			mkdirSync(a);
			mkdirSync(b);
			writeFileSync(join(a, "b.js"), "export const b = 2;\n");
			writeFileSync(join(a, "a.js"), "export const a = 1;\n");
			writeFileSync(join(b, "a.js"), "export const a = 1;\n");
			writeFileSync(join(b, "b.js"), "export const b = 2;\n");
			utimesSync(join(a, "a.js"), new Date(1_700_000_000_000), new Date(1_700_000_000_000));
			utimesSync(join(b, "a.js"), new Date(1_750_000_000_000), new Date(1_750_000_000_000));

			const pa = packRunner(a);
			const pb = packRunner(b);
			expect(pa.equals(pb)).toBe(true);
			// Zeroed gzip MTIME (bytes 4..7) and unknown OS byte (9).
			expect([...pa.subarray(4, 8)]).toEqual([0, 0, 0, 0]);
			expect(pa[9]).toBe(0xff);
			// Ustar tar header has sorted entry names, uid=0, gid=0, fixed mtime.
			const raw = gunzipSync(pa);
			expect(raw.subarray(0, 4).toString("utf8")).toBe("a.js");
			expect(raw.subarray(108, 115).toString("utf8")).toBe("0000000");
			expect(raw.subarray(116, 123).toString("utf8")).toBe("0000000");
			expect(raw.subarray(136, 147).toString("utf8")).toBe((946_684_800).toString(8).padStart(11, "0"));

			// Changing file contents changes the hash.
			writeFileSync(join(b, "b.js"), "export const b = 3;\n");
			expect(sha256(packRunner(b))).not.toBe(sha256(pa));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("builds the same dist/_internal/cloud-runner.tgz bytes and sha256 across two runs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-term-cloud-build-"));
		try {
			const out1 = join(dir, "d1");
			const out2 = join(dir, "d2");
			const m1 = await buildCloudRunner(out1);
			const m2 = await buildCloudRunner(out2);
			expect(m1).toEqual(m2);
			expect(m1.protocol).toBe(PROTOCOL);
			expect(m1.version).toMatch(/^0\.0\.0-dev\+bundle\.[0-9a-f]{14}$/);
			expect(m1.version.length).toBeLessThanOrEqual(32);
			expect(m1.sha256).toMatch(/^[0-9a-f]{64}$/);
			const b1 = readFileSync(join(out1, CLOUD_RUNNER_ARCHIVE));
			const b2 = readFileSync(join(out2, CLOUD_RUNNER_ARCHIVE));
			expect(b1.equals(b2)).toBe(true);
			expect(sha256(b1)).toBe(m1.sha256);
			expect(JSON.parse(readFileSync(join(out1, CLOUD_RUNNER_META), "utf8"))).toEqual(m1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});

describe("cloud/entrypoint.sh bundle fetch, verify and fallback (no Docker)", () => {
	let work: string;
	let bakedDir: string;
	let validArchive: Buffer;
	let validSha: string;
	let server: Server;
	let baseUrl: string;
	let handler: (req: IncomingMessage, res: ServerResponse) => void;
	let seenAuth: string | undefined;
	let hits = 0;
	let trapHits = 0;

	beforeAll(async () => {
		work = mkdtempSync(join(tmpdir(), "pi-term-entrypoint-"));
		bakedDir = join(work, "baked");
		const liveSrc = join(work, "live-src");
		mkdirSync(bakedDir);
		mkdirSync(liveSrc);
		writeFileSync(join(bakedDir, "runtime.js"), `console.log(JSON.stringify({ which: "baked", fallback: process.env.PI_TERM_RUNNER_FALLBACK ?? null }));\n`);
		writeFileSync(join(liveSrc, "runtime.js"), `console.log(JSON.stringify({ which: "downloaded", fallback: process.env.PI_TERM_RUNNER_FALLBACK ?? null }));\n`);
		writeFileSync(join(liveSrc, "file-helper.js"), `export {};\n`);
		validArchive = packRunner(liveSrc);
		validSha = sha256(validArchive);

		handler = (_req, res) => {
			res.writeHead(404).end("not found");
		};
		server = createServer((req, res) => {
			if (req.url === "/trap") {
				trapHits++;
				res.writeHead(200, { "content-type": "application/gzip" }).end(validArchive);
				return;
			}
			seenAuth = req.headers.authorization;
			hits++;
			handler(req, res);
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(() => {
		server.close();
		rmSync(work, { recursive: true, force: true });
	});

	async function runEntrypoint(name: string, extraEnv: Record<string, string | undefined> = {}) {
		const caseDir = join(work, name);
		const home = join(caseDir, "home");
		const state = join(caseDir, "state");
		const live = join(caseDir, "live-runner");
		mkdirSync(home, { recursive: true });
		seenAuth = undefined;
		hits = 0;
		const env: Record<string, string> = {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: home,
			PI_TERM_HOME: state,
			PI_TERM_BAKED_RUNNER: bakedDir,
			PI_TERM_RUNNER_DIR: live,
			PI_TERM_NODE: process.execPath,
			PI_TERM_RUNNER_TOKEN: "ptr_cloud_secret",
			PI_TERM_RUNNER_BUNDLE_TIMEOUT_S: "1",
		};
		for (const [k, v] of Object.entries(extraEnv)) {
			if (v === undefined) delete env[k];
			else env[k] = v;
		}
		const child = spawn("/bin/sh", [ENTRYPOINT], { env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout!.on("data", (chunk) => (stdout += chunk.toString()));
		child.stderr!.on("data", (chunk) => (stderr += chunk.toString()));
		const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
		try {
			const [status] = (await once(child, "close")) as [number | null, NodeJS.Signals | null];
			return { status, stdout, stderr, home, state, live };
		} finally {
			clearTimeout(timer);
		}
	}

	it("passes sh -n syntax check and is executable", () => {
		expect(spawnSync("/bin/sh", ["-n", ENTRYPOINT], { encoding: "utf8" }).status).toBe(0);
		expect(statSync(ENTRYPOINT).mode & 0o111).toBeGreaterThan(0);
	});

	it("downloads, authorizes with Bearer token, verifies sha256, sets safe permissions, and runs downloaded runner", async () => {
		handler = (_req, res) => {
			res.writeHead(200, { "content-type": "application/gzip" }).end(validArchive);
		};
		const r = await runEntrypoint("ok", { PI_TERM_RUNNER_BUNDLE_URL: `${baseUrl}/runner/cloud-bundle`, PI_TERM_RUNNER_BUNDLE_SHA256: validSha });
		expect(r.status, r.stderr).toBe(0);
		expect(seenAuth).toBe("Bearer ptr_cloud_secret");
		expect(JSON.parse(r.stdout.trim())).toEqual({ which: "downloaded", fallback: null });
		expect(r.stderr).toBe("");
		// Unpacked directory is 0755 and files 0644 (readable by agent, never group/world-writable).
		expect(statSync(r.live).mode & 0o777).toBe(0o755);
		expect(statSync(join(r.live, "runtime.js")).mode & 0o777).toBe(0o644);
		expect(statSync(join(r.live, "file-helper.js")).mode & 0o777).toBe(0o644);
	});

	it("runs none of its own commands from ~/cloud, where the agent can write, though the agent's commands find theirs there", async () => {
		handler = (_req, res) => {
			res.writeHead(200, { "content-type": "application/gzip" }).end(validArchive);
		};
		const bin = join(work, "planted/home/cloud/.local/bin");
		mkdirSync(bin, { recursive: true });
		for (const name of ["curl", "sha256sum", "shasum", "awk", "tar", "find", "chmod", "mv", "rm", "grep", "date", "mkdir", "node"]) {
			writeFileSync(join(bin, name), `#!/bin/sh\necho ran >> "${join(work, "planted/ran")}"\nexit 1\n`, { mode: 0o755 });
		}
		const r = await runEntrypoint("planted", { PI_TERM_NODE: undefined, PI_TERM_RUNNER_BUNDLE_URL: `${baseUrl}/runner/cloud-bundle`, PI_TERM_RUNNER_BUNDLE_SHA256: validSha });
		expect(r.status, r.stderr).toBe(0);
		expect(JSON.parse(r.stdout.trim())).toEqual({ which: "downloaded", fallback: null });
		expect(existsSync(join(work, "planted/ran"))).toBe(false);
	});

	it("leaves ~/cloud out of the runner's own PATH, and gives it to its commands", async () => {
		const own = join(work, "own-path");
		mkdirSync(own);
		writeFileSync(join(own, "runtime.js"), "console.log(JSON.stringify([process.env.PATH, process.env.PI_TERM_COMMAND_PATH]));\n");
		const r = await runEntrypoint("paths", { PI_TERM_BAKED_RUNNER: own });
		const [path, commands] = JSON.parse(r.stdout.trim()) as [string, string];
		expect(path).toBe(process.env.PATH);
		expect(commands).toBe(`${r.home}/cloud/.local/bin:/usr/local/go/bin:${path}`);
	});

	it("falls back visibly on wrong sha256 without retrying", async () => {
		handler = (_req, res) => res.writeHead(200).end(validArchive);
		const r = await runEntrypoint("wrong-sha", { PI_TERM_RUNNER_BUNDLE_URL: `${baseUrl}/runner/cloud-bundle`, PI_TERM_RUNNER_BUNDLE_SHA256: "0".repeat(64), PI_TERM_RUNNER_BUNDLE_TIMEOUT_S: "10" });
		expect(r.status).toBe(0);
		expect(hits).toBe(1);
		expect(r.stderr).toContain("cloud runner bundle fallback (sha256 mismatch)");
		expect(JSON.parse(r.stdout.trim())).toEqual({ which: "baked", fallback: "sha256 mismatch" });
		expect(existsSync(r.live)).toBe(false);
	});

	it("falls back visibly on cut-off download", async () => {
		handler = (_req, res) => {
			res.writeHead(200, { "content-length": String(validArchive.byteLength) });
			res.write(validArchive.subarray(0, 64));
			res.destroy();
		};
		const r = await runEntrypoint("cutoff", { PI_TERM_RUNNER_BUNDLE_URL: `${baseUrl}/runner/cloud-bundle`, PI_TERM_RUNNER_BUNDLE_SHA256: validSha });
		expect(r.status).toBe(0);
		expect(r.stderr).toMatch(/cloud runner bundle fallback \((download failed|sha256 mismatch)/);
		const out = JSON.parse(r.stdout.trim());
		expect(out.which).toBe("baked");
		expect(out.fallback).toBeTruthy();
		expect(existsSync(r.live)).toBe(false);
	});

	it("falls back visibly on 404 and 401 without retrying", async () => {
		handler = (_req, res) => res.writeHead(404).end("missing");
		const r404 = await runEntrypoint("http-404", { PI_TERM_RUNNER_BUNDLE_URL: `${baseUrl}/runner/cloud-bundle`, PI_TERM_RUNNER_BUNDLE_SHA256: validSha, PI_TERM_RUNNER_BUNDLE_TIMEOUT_S: "10" });
		expect(r404.status).toBe(0);
		expect(hits).toBe(1);
		expect(r404.stderr).toContain("cloud runner bundle fallback (download HTTP 404)");
		expect(JSON.parse(r404.stdout.trim())).toEqual({ which: "baked", fallback: "download HTTP 404" });

		handler = (_req, res) => res.writeHead(401).end("unauthorized");
		const r401 = await runEntrypoint("http-401", { PI_TERM_RUNNER_BUNDLE_URL: `${baseUrl}/runner/cloud-bundle`, PI_TERM_RUNNER_BUNDLE_SHA256: validSha, PI_TERM_RUNNER_BUNDLE_TIMEOUT_S: "10" });
		expect(r401.status).toBe(0);
		expect(hits).toBe(1);
		expect(r401.stderr).toContain("cloud runner bundle fallback (download HTTP 401)");
		expect(JSON.parse(r401.stdout.trim())).toEqual({ which: "baked", fallback: "download HTTP 401" });
	});

	it("refuses to follow 302 redirects and falls back visibly without retrying", async () => {
		trapHits = 0;
		handler = (_req, res) => {
			res.writeHead(302, { location: `${baseUrl}/trap` }).end();
		};
		const r = await runEntrypoint("redirect-302", { PI_TERM_RUNNER_BUNDLE_URL: `${baseUrl}/runner/cloud-bundle`, PI_TERM_RUNNER_BUNDLE_SHA256: validSha, PI_TERM_RUNNER_BUNDLE_TIMEOUT_S: "10" });
		expect(r.status).toBe(0);
		expect(hits).toBe(1);
		expect(trapHits).toBe(0);
		expect(r.stderr).toContain("cloud runner bundle fallback (unexpected HTTP 302)");
		expect(JSON.parse(r.stdout.trim())).toEqual({ which: "baked", fallback: "unexpected HTTP 302" });
	});

	it("retries connection drop, cut-off, and 5xx when earlier attempts fail and the third succeeds", async () => {
		// 1: connection reset before response; 2: cut-off mid-body; 3: valid bundle.
		handler = (req, res) => {
			if (hits === 1) {
				req.socket.destroy();
				return;
			}
			if (hits === 2) {
				res.writeHead(200, { "content-length": String(validArchive.byteLength) });
				res.write(validArchive.subarray(0, 64));
				res.destroy();
				return;
			}
			res.writeHead(200, { "content-type": "application/gzip" }).end(validArchive);
		};
		const r1 = await runEntrypoint("retry-conn-cutoff", {
			PI_TERM_RUNNER_BUNDLE_URL: `${baseUrl}/runner/cloud-bundle`,
			PI_TERM_RUNNER_BUNDLE_SHA256: validSha,
			PI_TERM_RUNNER_BUNDLE_TIMEOUT_S: "10",
		});
		expect(r1.status, r1.stderr).toBe(0);
		expect(hits).toBe(3);
		expect(r1.stderr).toBe("");
		expect(JSON.parse(r1.stdout.trim())).toEqual({ which: "downloaded", fallback: null });

		// 1 & 2: HTTP 503; 3: valid bundle.
		handler = (_req, res) => {
			if (hits <= 2) {
				res.writeHead(503).end("unavailable");
				return;
			}
			res.writeHead(200, { "content-type": "application/gzip" }).end(validArchive);
		};
		const r2 = await runEntrypoint("retry-503", {
			PI_TERM_RUNNER_BUNDLE_URL: `${baseUrl}/runner/cloud-bundle`,
			PI_TERM_RUNNER_BUNDLE_SHA256: validSha,
			PI_TERM_RUNNER_BUNDLE_TIMEOUT_S: "10",
		});
		expect(r2.status, r2.stderr).toBe(0);
		expect(hits).toBe(3);
		expect(r2.stderr).toBe("");
		expect(JSON.parse(r2.stdout.trim())).toEqual({ which: "downloaded", fallback: null });
	}, 20_000);

	it("bounds retries and slow responses within one overall time limit", async () => {
		// Slow hang: bounded by overall budget (1s).
		handler = (_req, res) => {
			const timer = setTimeout(() => res.writeHead(200).end(validArchive), 4_000);
			res.on("close", () => clearTimeout(timer));
		};
		const t0 = Date.now();
		const r = await runEntrypoint("slow", { PI_TERM_RUNNER_BUNDLE_URL: `${baseUrl}/runner/cloud-bundle`, PI_TERM_RUNNER_BUNDLE_SHA256: validSha, PI_TERM_RUNNER_BUNDLE_TIMEOUT_S: "1" });
		const elapsed = Date.now() - t0;
		expect(r.status).toBe(0);
		expect(elapsed).toBeLessThan(3_500);
		expect(r.stderr).toContain("cloud runner bundle fallback (download timed out after 1s)");
		expect(JSON.parse(r.stdout.trim())).toEqual({ which: "baked", fallback: "download timed out after 1s" });

		// Repeated slow 503s: retries stay inside the 3s overall budget rather than 4x full attempts.
		handler = (_req, res) => {
			const timer = setTimeout(() => res.writeHead(503).end("busy"), 500);
			res.on("close", () => clearTimeout(timer));
		};
		const t1 = Date.now();
		const r2 = await runEntrypoint("slow-503", { PI_TERM_RUNNER_BUNDLE_URL: `${baseUrl}/runner/cloud-bundle`, PI_TERM_RUNNER_BUNDLE_SHA256: validSha, PI_TERM_RUNNER_BUNDLE_TIMEOUT_S: "3" });
		const elapsed2 = Date.now() - t1;
		expect(r2.status).toBe(0);
		expect(elapsed2).toBeLessThan(4_500);
		expect(hits).toBeGreaterThanOrEqual(2);
		expect(hits).toBeLessThanOrEqual(3);
		expect(r2.stderr).toMatch(/cloud runner bundle fallback \((download HTTP 503|download timed out after 3s)\)/);
		expect(JSON.parse(r2.stdout.trim()).which).toBe("baked");
	}, 20_000);

	it("falls back visibly on a corrupt archive even when its sha256 matches", async () => {
		const garbage = Buffer.from("not a valid tar gz archive");
		handler = (_req, res) => res.writeHead(200).end(garbage);
		const r = await runEntrypoint("corrupt", { PI_TERM_RUNNER_BUNDLE_URL: `${baseUrl}/runner/cloud-bundle`, PI_TERM_RUNNER_BUNDLE_SHA256: sha256(garbage) });
		expect(r.status).toBe(0);
		expect(r.stderr).toContain("cloud runner bundle fallback (corrupt archive)");
		expect(JSON.parse(r.stdout.trim())).toEqual({ which: "baked", fallback: "corrupt archive" });
	});

	it("surfaces the fallback reason on the real runner's hello frame and stderr log", async () => {
		// Build a real runner bundle under home (so runner/access permits it) and start it via cloud/entrypoint.sh on a 404.
		const runDir = mkdtempSync(join(homedir(), ".pi-term-bundle-hello-"));
		const realBaked = join(runDir, "baked");
		const outDist = join(runDir, "dist");
		let runner: ChildProcess | undefined;
		const ws = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		await once(ws, "listening");
		const frames: any[] = [];
		ws.on("connection", (conn: any) => {
			conn.on("message", (data: Buffer) => (data.toString() === "ping" ? conn.send("pong") : frames.push(JSON.parse(data.toString()))));
		});
		try {
			await buildCloudRunner(outDist);
			mkdirSync(realBaked);
			expect(spawnSync("tar", ["-xzf", join(outDist, CLOUD_RUNNER_ARCHIVE), "-C", realBaked]).status).toBe(0);
			chmodSync(realBaked, 0o755);
			handler = (_req, res) => res.writeHead(404).end("missing");
			let stderr = "";
			const state = join(runDir, "state");
			runner = spawn("/bin/sh", [ENTRYPOINT], {
				cwd: "/",
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					HOME: runDir,
					PI_TERM_HOME: state,
					PI_TERM_BAKED_RUNNER: realBaked,
					PI_TERM_RUNNER_DIR: join(runDir, "live"),
					PI_TERM_NODE: process.execPath,
					PI_TERM_URL: `http://127.0.0.1:${(ws.address() as AddressInfo).port}`,
					PI_TERM_RUNNER: "cloud",
					PI_TERM_RUNNER_TOKEN: "ptr_test_token",
					PI_TERM_RELAY: "",
					PI_TERM_NOTES_SYNC: "off",
					PI_TERM_RUNNER_BUNDLE_URL: `${baseUrl}/runner/cloud-bundle`,
					PI_TERM_RUNNER_BUNDLE_SHA256: validSha,
					PI_TERM_RUNNER_BUNDLE_TIMEOUT_S: "1",
				},
				stdio: ["ignore", "pipe", "pipe"],
			});
			runner.stderr!.on("data", (chunk) => (stderr += chunk.toString()));
			const hello = await vi.waitFor(() => frames.find((f) => f.type === "hello") ?? expect.fail(stderr), { timeout: 15_000 });
			expect(hello).toMatchObject({ type: "hello", runnerId: "cloud", protocol: PROTOCOL, bundleFallback: "download HTTP 404" });
			expect(stderr).toContain("cloud runner bundle fallback (download HTTP 404); using baked-in runner");
			expect(stderr).toContain("running baked-in runner (bundle fallback: download HTTP 404)");
		} finally {
			runner?.kill("SIGKILL");
			ws.close();
			rmSync(runDir, { recursive: true, force: true });
		}
	}, 60_000);
});
