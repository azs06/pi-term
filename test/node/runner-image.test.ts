/** The cloud machine's image (scripts/runner-image.ts): what docker is given, when a pushed one counts as stale, and whether anyone can pull it. */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildBundle } from "../../scripts/build-pt.ts";
import { checkImage } from "../../scripts/build.ts";
import { checkPackages, hashOf, imageVersion, inputsHash, pullable, push, stage, staleReason } from "../../scripts/runner-image.ts";
import { bootCommand } from "../../src/cloud/sandbox-http.ts";
import { FRESH_ENTRYPOINT } from "../../src/cloud/snapshot.ts";
import { PROTOCOL } from "../../src/runner/protocol.ts";

const { WebSocketServer } = createRequire(import.meta.url)("ws");

describe("what docker is given", () => {
	let dir: string;
	let context: string;
	const version = imageVersion("0123456789abcdef".repeat(4));
	const files = (folder: string) => readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));

	beforeAll(async () => {
		// Not in the temp folder: the runner is started from it below.
		dir = mkdtempSync(join(homedir(), ".pi-term-image-test-"));
		context = join(dir, "context");
		mkdirSync(context);
		const umask = process.umask(0o077);
		try {
			await stage(context, version);
		} finally {
			process.umask(umask);
		}
	}, 60_000);
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it("is the Dockerfile and what it copies, nothing else, and the entry point starts a file that is there", () => {
		const dockerfile = readFileSync(join(context, "Dockerfile"), "utf8");
		const copied = [...dockerfile.matchAll(/^COPY (?!--from)(.+) (\S+)$/gm)].map(([, from, to]) => [from, to]);
		expect(copied).toEqual([["pi-term", "./"], ["entrypoint.sh", "/usr/local/bin/pi-term-entrypoint"]]);
		expect(readdirSync(context).sort()).toEqual(["Dockerfile", "entrypoint.sh", "pi-term"]);
		expect(dockerfile).toContain("WORKDIR /opt/pi-term\n");
		const entry = readFileSync(join(context, "entrypoint.sh"), "utf8");
		expect(entry).toContain(`BAKED_RUNNER="\${PI_TERM_BAKED_RUNNER:-/opt/pi-term}"`);
		expect(entry).toContain(`RUNNER_ENTRY="$BAKED_RUNNER/runtime.js"`);
		expect(existsSync(join(context, "pi-term/runtime.js"))).toBe(true);
		// Fly.io, E2B, and Cloudflare from a snapshot start it by this path; Cloudflare from the image by ENTRYPOINT.
		for (const command of [bootCommand(60), FRESH_ENTRYPOINT.at(-1)!]) expect(command).toMatch(/ \/usr\/local\/bin\/pi-term-entrypoint$/);
		expect(dockerfile).toContain(`ENTRYPOINT ["/usr/local/bin/pi-term-entrypoint"]`);
	});

	it("can be read by the agent's user, who runs the file helper, and written by root alone, whatever the umask", () => {
		const modes = Object.groupBy(files(context), (file) => (statSync(file).mode & 0o777).toString(8));
		expect(Object.keys(modes).sort()).toEqual(["644", "755"]);
		expect(modes["755"]).toEqual([join(context, "entrypoint.sh")]);
		expect(statSync(join(context, "pi-term")).mode & 0o777).toBe(0o755);
	});

	it("holds the runner alone: no pt, which has no Node there, and only JavaScript, JSON and the licences", () => {
		const names = readdirSync(join(context, "pi-term"));
		expect(names).toEqual(expect.arrayContaining(["runtime.js", "file-helper.js", "sandbox-tools.json", "package.json", "LICENSES.txt"]));
		expect(names.filter((name) => /^pt(\.js)?$/.test(name) || !/\.(js|json|txt)$/.test(name))).toEqual([]);
		expect(JSON.parse(readFileSync(join(context, "pi-term/release.json"), "utf8"))).toEqual({ version, protocol: PROTOCOL, platform: "linux-x64" });
	});

	it("is the same bytes each time, and any change to it or to a mode is another hash", async () => {
		const again = join(dir, "again");
		mkdirSync(again);
		await stage(again, version);
		const hash = hashOf(context);
		expect(hashOf(again)).toBe(hash);
		for (const file of files(again)) {
			const before = readFileSync(file);
			appendFileSync(file, " ");
			expect(hashOf(again), file).not.toBe(hash);
			writeFileSync(file, before);
		}
		chmodSync(join(again, "entrypoint.sh"), 0o644);
		expect(hashOf(again)).not.toBe(hash);
		chmodSync(join(again, "entrypoint.sh"), 0o755);
		writeFileSync(join(again, "another"), "");
		expect(hashOf(again)).not.toBe(hash);
		expect(hashOf(context, ["--platform", "linux/arm64", "--provenance=false"])).not.toBe(hash);
	}, 60_000);

	it("hashes only the base image (Dockerfile, entrypoint.sh, build flags), not runner code", async () => {
		const base = join(dir, "base-only");
		mkdirSync(join(base, "cloud"), { recursive: true });
		writeFileSync(join(base, "cloud/Dockerfile"), readFileSync(join(context, "Dockerfile")));
		writeFileSync(join(base, "cloud/entrypoint.sh"), readFileSync(join(context, "entrypoint.sh")));
		const h0 = await inputsHash(base);
		expect(h0).toBe(await inputsHash());
		// Adding or editing runner files does NOT change the base image hash.
		mkdirSync(join(base, "runner"), { recursive: true });
		writeFileSync(join(base, "runner/main.ts"), "// changed runner\n");
		expect(await inputsHash(base)).toBe(h0);
		// Changing Dockerfile or entrypoint.sh DOES change the base image hash.
		appendFileSync(join(base, "cloud/Dockerfile"), "\n# base change\n");
		expect(await inputsHash(base)).not.toBe(h0);
		writeFileSync(join(base, "cloud/Dockerfile"), readFileSync(join(context, "Dockerfile")));
		appendFileSync(join(base, "cloud/entrypoint.sh"), "\n# entry change\n");
		expect(await inputsHash(base)).not.toBe(h0);
	}, 60_000);

	it("is refused when a package isn't the one package-lock.json has", async () => {
		const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
		lock.packages["node_modules/ws"].version = "0.0.1";
		writeFileSync(join(dir, "lock.json"), JSON.stringify(lock));
		await expect(stage(join(dir, "refused"), version, join(dir, "lock.json"))).rejects.toThrow(/node_modules\/ws is .*, and package-lock\.json has 0\.0\.1: run npm ci/);
	}, 60_000);

	// As the cloud machine runs it. The user its commands run as, and setpriv, are the image's own.
	it("connects as the cloud machine, says its version and protocol, and runs files and commands", async () => {
		const state = join(dir, "state");
		mkdirSync(join(dir, "cloud"));
		mkdirSync(state, { mode: 0o700 });
		const access = JSON.parse(/<<'ACCESS'\n([^]*?)\nACCESS/.exec(readFileSync(join(context, "entrypoint.sh"), "utf8"))![1]!);
		expect(access).toMatchObject({ shell: "container", shellUser: "agent" });
		writeFileSync(join(state, "access.jsonc"), JSON.stringify({ ...access, shellUser: undefined }));
		const worker = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		await once(worker, "listening");
		const frames: any[] = [];
		let socket: any;
		let log = "";
		let runner: ChildProcess | undefined;
		worker.on("connection", (connection: any) => {
			socket = connection;
			connection.on("message", (data: Buffer) => (data.toString() === "ping" ? connection.send("pong") : frames.push(JSON.parse(data.toString()))));
		});
		const found = (wanted: (frame: any) => boolean) => vi.waitFor(() => frames.find(wanted) ?? expect.fail(log), { timeout: 15_000 });
		try {
			runner = spawn(process.execPath, [join(context, "pi-term/runtime.js")], {
				cwd: "/",
				env: { PATH: process.env.PATH, HOME: dir, PI_TERM_HOME: state, PI_TERM_URL: `http://127.0.0.1:${(worker.address() as AddressInfo).port}`, PI_TERM_RUNNER: "cloud", PI_TERM_RUNNER_TOKEN: "t", PI_TERM_RELAY: "", PI_TERM_NOTES_SYNC: "off" },
				stdio: ["ignore", "pipe", "pipe"],
			});
			for (const stream of [runner.stdout!, runner.stderr!]) stream.on("data", (chunk) => (log += chunk));
			// The Worker keeps no more of a version than this (sanitizeHello).
			expect(version.length).toBeLessThanOrEqual(32);
			expect(await found(({ type }) => type === "hello")).toMatchObject({ runnerId: "cloud", version, protocol: PROTOCOL, ...(process.platform === "linux" && { sandbox: "container" }) });
			const call = (id: number, method: string, ...args: unknown[]) => {
				socket.send(JSON.stringify({ type: "call", id, method, cwd: join(dir, "cloud"), args }));
				return found((frame) => frame.type === "result" && frame.id === id);
			};
			expect(await call(1, "writeFile", "a.txt", "hello")).toMatchObject({ ok: true });
			expect(await call(2, "exec", "cat a.txt", { streamOutput: true })).toMatchObject({ ok: true, value: { exitCode: 0 } });
			expect(frames.filter(({ type }) => type === "output").map(({ text }) => text).join("")).toBe("hello");
			expect(await call(3, "writeFile", join(context, "pi-term/runtime.js"), "x")).toMatchObject({ ok: false });
		} finally {
			runner?.kill("SIGKILL");
			worker.close();
		}
	}, 60_000);
});

describe("a package in the image", () => {
	it("is the one package-lock.json has, and for every platform", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-term-image-packages-"));
		try {
			const locked: Record<string, unknown> = {};
			const add = (path: string, version: string, lock: object) => {
				mkdirSync(join(dir, path), { recursive: true });
				writeFileSync(join(dir, path, "package.json"), JSON.stringify({ version }));
				locked[path] = lock;
			};
			add("node_modules/esbuild", "1.0.0", { version: "1.0.0" });
			add("node_modules/@a/b", "1.0.0", { version: "1.0.0" });
			add("node_modules/@a/b/node_modules/c", "2.0.0", { version: "2.0.0" });
			add("node_modules/c", "1.0.0", { version: "1.0.1" });
			add("node_modules/mac", "1.0.0", { version: "1.0.0", os: ["darwin"] });
			const check = (...inputs: string[]) => checkPackages(["runner/main.ts", "missing:jiti", ...inputs], dir);
			const lock = () => writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ packages: locked }));
			lock();
			check("node_modules/@a/b/index.js", "node_modules/@a/b/node_modules/c/lib/index.js");
			expect(() => check("node_modules/c/index.js")).toThrow("node_modules/c is 1.0.0, and package-lock.json has 1.0.1: run npm ci");
			expect(() => check("node_modules/mac/index.js")).toThrow("some platforms only");
			// Missing, it would be taken from further up, in another version. npm leaves out optional ones by platform.
			locked["node_modules/@a/b/node_modules/@d/e"] = { version: "1.0.0" };
			locked["node_modules/@a/b/node_modules/other"] = { version: "1.0.0", optional: true };
			lock();
			check();
			expect(() => check("node_modules/@a/b/index.js")).toThrow("node_modules/@a/b/node_modules/@d/e is in package-lock.json, and not installed: run npm ci");
			// It is in no bundle, and decides what is written into one.
			locked["node_modules/esbuild"] = { version: "1.0.1" };
			lock();
			expect(() => check()).toThrow("node_modules/esbuild is 1.0.0");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("can't be a native module", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-term-image-native-"));
		try {
			writeFileSync(join(dir, "fast.node"), "");
			writeFileSync(join(dir, "native.js"), `require("./fast.node");`);
			await expect(buildBundle(join(dir, "out"), { version: "0.0.0", protocol: PROTOCOL, platform: "linux-x64" }, { runnerOnly: true, entryPoints: { native: join(dir, "native.js") } })).rejects.toThrow(/No loader is configured for "\.node" files/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});

describe("npm run image, and a deploy", () => {
	it("builds the runner first, for linux/amd64, and gives docker that folder alone", async () => {
		const ran: string[][] = [];
		// Stops where docker would start, so nothing is built, pushed or written down.
		const stop = (program: string, args: string[]): string => {
			ran.push([program, ...args]);
			throw new Error("stopped");
		};
		await expect(push(true, undefined, stop)).rejects.toThrow("stopped");
		const [docker, command, ...args] = ran[0]!;
		const context = args.at(-1)!;
		expect([docker, command]).toEqual(["docker", "build"]);
		expect(args.join(" ")).toContain("--platform linux/amd64");
		expect(args[args.indexOf("-f") + 1]).toBe(join(context, "Dockerfile"));
		expect(readdirSync(context).sort()).toEqual(["Dockerfile", "entrypoint.sh", "pi-term"]);
		// The version names the image: its tag has the same digits.
		const tag = args[args.indexOf("-t") + 1]!.split(":")[1]!;
		expect(tag).toBe((await inputsHash()).slice(0, 16));
		expect(JSON.parse(readFileSync(join(context, "pi-term/release.json"), "utf8")).version).toBe(`0.0.0-dev+image.${tag}`);
	}, 60_000);

	it("writes the new image down only once every push is done", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-term-image-push-"));
		try {
			const digest = (letter: string) => `@sha256:${letter.repeat(64)}`;
			const managed = "registry.cloudflare.com/me/pi-term-box-runner";
			const names = ["wrangler.jsonc", "cloud/runner-image.json"];
			const written = () => names.map((name) => readFileSync(join(dir, name), "utf8"));
			mkdirSync(join(dir, "cloud"));
			writeFileSync(join(dir, names[0]!), `{ "image": "${managed}${digest("b")}" }`);
			writeFileSync(join(dir, names[1]!), JSON.stringify({ inputs: "old", image: `${managed}${digest("b")}` }));
			const before = written();
			let offline = true;
			const run = (_program: string, args: string[]): string => {
				expect(written()).toEqual(before);
				if (args[0] === "wrangler" && offline) throw new Error("no network");
				return args[0] === "image" ? JSON.stringify([`ghcr.io/me/pi-term-runner${digest("a")}`, `${managed}${digest("a")}`]) : "";
			};
			vi.stubGlobal("fetch", registry(true).fetcher);
			await expect(push(false, "ghcr.io/me/pi-term-runner", run, dir)).rejects.toThrow("no network");
			expect(written()).toEqual(before);
			offline = false;
			await push(false, "ghcr.io/me/pi-term-runner", run, dir);
			expect(JSON.parse(written()[1]!)).toEqual({ inputs: await inputsHash(), image: `${managed}${digest("a")}`, public: IMAGE });
			expect(await staleReason(dir)).toBeUndefined();
		} finally {
			vi.unstubAllGlobals();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);

	it("stops Workers Builds before it builds the app", () => {
		const empty = mkdtempSync(join(tmpdir(), "pi-term-build-ci-"));
		try {
			const { status, stderr } = spawnSync(process.execPath, ["scripts/build.ts", empty], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, WORKERS_CI: "1" } });
			expect(stderr).toContain("The cloud machine's image is out of date");
			expect(status).toBe(1);
		} finally {
			rmSync(empty, { recursive: true, force: true });
		}
	}, 60_000);

	it("stops a deploy with a stale image, and says what to do", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-term-image-stale-"));
		try {
			const image = `registry.cloudflare.com/me/pi-term-box-runner@sha256:${"a".repeat(64)}`;
			const pushed = (inputs: string) => {
				mkdirSync(join(dir, "cloud"), { recursive: true });
				writeFileSync(join(dir, "cloud/runner-image.json"), JSON.stringify({ inputs, image }));
			};
			expect(await staleReason(dir)).toBe("cloud/runner-image.json is missing");
			writeFileSync(join(dir, "wrangler.jsonc"), `{ "image": "${image}" }`);
			pushed(await inputsHash());
			expect(await staleReason(dir)).toBeUndefined();
			writeFileSync(join(dir, "wrangler.jsonc"), `{ "image": "another" }`);
			expect(await staleReason(dir)).toMatch(/wrangler\.jsonc doesn't name/);
			pushed("0".repeat(64));
			const stale = await staleReason(dir);
			expect(stale).toMatch(/what is in the base image changed/);
			expect(() => checkImage(stale, true)).toThrow(/out of date.*Run `npm run image` and commit wrangler\.jsonc and cloud\/runner-image\.json/);
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			checkImage(stale, false);
			expect(warn).toHaveBeenCalledOnce();
			warn.mockRestore();
			checkImage(undefined, true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `ghcr.io/me/pi-term-runner@${DIGEST}`;

/** A registry that answers a manifest only with a token, and gives anyone a token when the package is public. */
function registry(isPublic: boolean) {
	const asked: string[] = [];
	const fetcher = (async (input: string, init?: RequestInit) => {
		asked.push(input);
		if (input.startsWith("https://ghcr.io/token?")) return isPublic ? Response.json({ token: "anyone" }) : Response.json({ errors: [] }, { status: 403 });
		if (new Headers(init?.headers).get("authorization") === "Bearer anyone") return new Response("{}");
		return new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:user/image:pull"' } });
	}) as typeof fetch;
	return { asked, fetcher };
}

it("asks as the providers will: signed in as no one", async () => {
	const { asked, fetcher } = registry(true);
	expect(await pullable(IMAGE, fetcher)).toBe(true);
	expect(asked).toEqual([`https://ghcr.io/v2/me/pi-term-runner/manifests/${DIGEST}`, "https://ghcr.io/token?service=ghcr.io&scope=repository%3Ame%2Fpi-term-runner%3Apull", `https://ghcr.io/v2/me/pi-term-runner/manifests/${DIGEST}`]);
});

it("finds a private package, and a reference without a digest, not pullable", async () => {
	expect(await pullable(IMAGE, registry(false).fetcher)).toBe(false);
	expect(await pullable("ghcr.io/me/pi-term-runner:latest", registry(true).fetcher)).toBe(false);
});
