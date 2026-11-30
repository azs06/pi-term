import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { RUNNER_BROWSER_DIR } from "../../src/runner/protocol.ts";
import { MAX_SCREENSHOT_BYTES, NOT_SET_UP_ON_MAC, SHOT_SCRIPT, imageType, isAllowedImagePath, isAllowedPageUrl, notSetUpOnMac, screenshotCommand, screenshotExtension } from "../../src/screenshot.ts";

const ok = <T>(value: T) => ({ ok: true as const, value });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function machine(exitCode: number, output = "", bytes: Uint8Array = PNG) {
	const commands: string[] = [];
	const read: string[] = [];
	const env = {
		// As the runner resolves a path: ~ is its home, a relative path is from the workspace, .. is resolved.
		absolutePath: async (path: string) => ok(resolve("/Users/me/workspace", path.replace(/^~(?=\/|$)/, "/Users/me"))),
		exec: async (command: string, options: { onOutput?: (text: string) => void }) => {
			commands.push(command);
			if (commands.length === 1) options.onOutput?.(output);
			return ok({ exitCode: commands.length === 1 ? exitCode : 0 });
		},
		readBinaryFile: async (path: string) => {
			read.push(path);
			return ok(bytes);
		},
	};
	return { env, commands, read };
}

const tool = () => (screenshotExtension() as any).tools[0];
const run = (args: object, env?: unknown) => tool().execute(args, { env, conversationId: ROOT_CONVERSATION_ID }, {} as never);

describe("the screenshot tool", () => {
	it("returns the picture, and cleans up its folder", async () => {
		const { env, commands } = machine(0);
		const result = await run({ url: "http://localhost:5173/", width: 390, height: 844 }, env);
		expect(result.content[0].text).toBe("Screenshot of http://localhost:5173/ at 390×844:");
		expect(result.content[1]).toEqual({ type: "image", mimeType: "image/png", data: Buffer.from(PNG).toString("base64") });
		const dir = commands[0].match(/mkdir -p '(\/tmp\/pi-term-screenshot-[0-9a-f-]+)'/)?.[1];
		expect(dir).toBeDefined();
		expect(commands[1]).toBe(`rm -rf '${dir}'`);
	});

	it("says why it failed, and refuses what it can't do", async () => {
		expect((await run({ url: "http://localhost/" })).content[0].text).toContain("No machine");
		expect((await run({ url: "file:///etc/passwd" }, machine(0).env)).content[0].text).toContain("only http(s) URLs");
		// A file:// URL can't say ~: the refusal spells this machine's home out.
		expect((await run({ url: "file://~/workspace/site/index.html" }, machine(0).env)).content[0].text).toContain("with the path in full (file:///Users/me/workspace/…)");
		const refused = machine(5, "could not open http://localhost:5999/: net::ERR_CONNECTION_REFUSED");
		const failed = await run({ url: "http://localhost:5999/" }, refused.env);
		expect(failed.isError).toBe(true);
		expect(failed.content[0].text).toContain("ERR_CONNECTION_REFUSED");
		expect(refused.commands[1]).toMatch(/^rm -rf /);
		// Blocked by the machine's sandbox: said plainly that it can't work there, with the browser's own words after it.
		const blocked = await run({ url: "http://localhost/" }, machine(5, "the browser did not open its DevTools port in 35 s: Library not loaded (blocked by sandbox)").env);
		expect(blocked.content[0].text).toMatch(/^Screenshots can't be taken on this machine: .*Retrying won't help/);
		expect(blocked.content[0].text).toContain("Could not take the screenshot (exit 5): the browser did not open its DevTools port in 35 s: Library not loaded (blocked by sandbox)");
		expect(failed.content[0].text).not.toContain("can't be taken");
		const huge = await run({ url: "http://localhost/" }, machine(0, "", new Uint8Array(MAX_SCREENSHOT_BYTES + 1)).env);
		expect(huge.content[0].text).toContain("smaller viewport");
	});

	it("opens local files only under the folders the machine allows", () => {
		for (const url of ["http://localhost:5173/", "file:///tmp/uv/index.html", "file:///Users/me/workspace/usage-preview/index.html", "file:///Users/me/cloud/x/y.html"]) expect(isAllowedPageUrl(url)).toBe(true);
		for (const url of ["file:///etc/passwd", "file:///Users/me/.ssh/id_rsa", "file:///tmp/../etc/passwd", "file:///tmp/%2e%2e/etc/passwd", "ftp://x/", "file:///tmpx/a.html"]) expect(isAllowedPageUrl(url)).toBe(false);
		// Spellings the browser resolves out of the folder: backslashes, mixed escapes, escaped separators, a host.
		for (const url of [
			"file:///tmp/..\\..\\Users/soikat/.ssh/id_rsa",
			"file:///tmp/.%2E/etc/passwd",
			"file:///tmp/..%2f..%2fetc/passwd",
			"file:///tmp/..%5c..%5cetc/passwd",
			"file:///Users/me/workspace/a/%2e./%2e%2e/.ssh/id_rsa",
			"file://server/tmp/a.html",
			"file:///tmp/a b.html",
			"not a url",
		])
			expect(isAllowedPageUrl(url), url).toBe(false);
		// Resolving inside the folder is fine.
		expect(isAllowedPageUrl("file:///tmp/a/../b.html")).toBe(true);
	});

	it("opens a file:// page as the path it checked", async () => {
		const { env, commands } = machine(0);
		await run({ url: "file:///tmp/a/../b%20c.html" }, env);
		expect(commands[0]).toContain("'file:///tmp/b%20c.html'");
	});

	it("on a Mac with no browser it can start, says screenshots aren't set up and how the user turns them on", async () => {
		const blocked = machine(NOT_SET_UP_ON_MAC, "the browser quit as it started (SIGABRT): dyld: Library not loaded (blocked by sandbox)");
		const result = await run({ url: "http://localhost:5173/" }, blocked.env);
		expect(result.isError).toBe(true);
		const text: string = result.content[0].text;
		expect(text).toBe(notSetUpOnMac("the browser quit as it started (SIGABRT): dyld: Library not loaded (blocked by sandbox)"));
		expect(text).toMatch(/^Screenshots aren't set up on this Mac/);
		expect(text).toContain("`./runner/install.sh --browser`");
		for (const told of ["Don't retry", "don't install or download a browser", "don't start a server", "don't describe the page as if you had seen it"]) expect(text).toContain(told);
		// The browser's own words stay, for diagnosis.
		expect(text).toMatch(/Details: .*\(blocked by sandbox\)$/);
		expect(notSetUpOnMac("")).toMatch(/Details: no output$/);
		expect(blocked.commands[1]).toMatch(/^rm -rf /);
	});

	// The whole command, on a machine made up of stubs: `uname` says which system it is (so each branch runs on any
	// machine), and a `chromium` on PATH that works and leaves a mark when it runs.
	const fakeMachine = (system: "Darwin" | "Linux") => {
		const home = mkdtempSync(`${tmpdir()}/pi-term-screenshot-home-`);
		mkdirSync(`${home}/bin`);
		const stub = (name: string, body: string) => {
			writeFileSync(`${home}/bin/${name}`, `#!/bin/sh\n${body}\n`);
			chmodSync(`${home}/bin/${name}`, 0o755);
		};
		stub("uname", `echo ${system}`);
		stub("chromium", `echo "$0" >> "${home}/ran"; echo "chromium ran" >&2; exit 1`);
		const shot = () => {
			const started = Date.now();
			const ran = spawnSync("bash", ["-c", screenshotCommand("http://localhost/", 390, 844, `${home}/shot`)], {
				env: { ...process.env, HOME: home, PATH: `${home}/bin:${process.env.PATH}` },
				encoding: "utf8",
				timeout: 20_000,
			});
			return { ...ran, took: Date.now() - started, ran: existsSync(`${home}/ran`) ? readFileSync(`${home}/ran`, "utf8").trim().split("\n") : [] };
		};
		/** The runner's own browser, as install.sh leaves it; this one fails as it starts, saying it ran. */
		const runnerBrowser = () => {
			const current = `${home}/${RUNNER_BROWSER_DIR}/current`;
			mkdirSync(current, { recursive: true });
			writeFileSync(`${current}/chrome-headless-shell`, `#!/bin/sh\necho "$0" >> "${home}/ran"; echo "runner browser ran: $*" >&2\nexit 1\n`);
			chmodSync(`${current}/chrome-headless-shell`, 0o755);
			return `${current}/chrome-headless-shell`;
		};
		return { home, shot, runnerBrowser, done: () => rmSync(home, { recursive: true, force: true }) };
	};

	it("on a Mac without the runner's browser (never set up, or turned off), fails at once and runs no other browser", () => {
		const mac = fakeMachine("Darwin");
		try {
			const ran = mac.shot();
			expect(ran.status).toBe(NOT_SET_UP_ON_MAC);
			expect(ran.ran).toEqual([]);
			expect(ran.stderr).toContain("no browser on this Mac");
			expect(ran.took).toBeLessThan(5_000);
		} finally {
			mac.done();
		}
	});

	it("on a Mac, runs the runner's browser, and fails fast when it can't start", () => {
		const mac = fakeMachine("Darwin");
		try {
			const exe = mac.runnerBrowser();
			const ran = mac.shot();
			expect(ran.ran).toEqual([exe]);
			expect(ran.took).toBeLessThan(5_000);
			expect(ran.status).toBe(process.platform === "darwin" ? NOT_SET_UP_ON_MAC : 5);
			expect(ran.stderr).toMatch(/the browser quit as it started \(exit code 1\): runner browser ran: --headless=new --no-sandbox/);
		} finally {
			mac.done();
		}
	});

	it("elsewhere (the cloud machine), finds Chromium on PATH and never the runner's browser", () => {
		const linux = fakeMachine("Linux");
		try {
			linux.runnerBrowser();
			const ran = linux.shot();
			expect(ran.ran).toEqual([`${linux.home}/bin/chromium`]);
			expect(ran.stderr).toContain("chromium ran");
		} finally {
			linux.done();
		}
		const bare = fakeMachine("Linux");
		try {
			rmSync(`${bare.home}/bin/chromium`);
			// Only the stubs on PATH (GitHub's runners have Chrome in /usr/bin), and no browser among them.
			const ran = spawnSync("/bin/bash", ["-c", screenshotCommand("http://localhost/", 390, 844, `${bare.home}/shot`)], {
				env: { HOME: bare.home, PATH: `${bare.home}/bin` },
				encoding: "utf8",
			});
			expect({ status: ran.status, stderr: ran.stderr.trim() }).toEqual({ status: 3, stderr: "no Chromium or Chrome on this machine" });
		} finally {
			bare.done();
		}
	});

	it("fails at once when the browser dies as it starts, with what it said", () => {
		const dir = mkdtempSync(`${tmpdir()}/pi-term-screenshot-test-`);
		try {
			const fake = `${dir}/browser`;
			writeFileSync(fake, "#!/bin/sh\necho 'Library not loaded (blocked by sandbox)' >&2\nkill -ABRT $$\n", { mode: 0o755 });
			const started = Date.now();
			const ran = spawnSync(process.execPath, ["--input-type=module", "-e", SHOT_SCRIPT, fake, "http://localhost/", "390", "844", dir], { encoding: "utf8", timeout: 20_000 });
			expect(Date.now() - started).toBeLessThan(5_000);
			expect(ran.status).toBe(process.platform === "darwin" ? NOT_SET_UP_ON_MAC : 5);
			expect(ran.stderr).toContain("the browser quit as it started (SIGABRT): Library not loaded (blocked by sandbox)");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("quotes the URL for the shell", () => {
		expect(screenshotCommand("http://x/?q=it's", 390, 844, "/tmp/d")).toContain(`'http://x/?q=it'\\''s'`);
	});
});

describe("the view_image tool", () => {
	const view = (args: object, env?: unknown) => (screenshotExtension() as any).tools[1].execute(args, { env, conversationId: ROOT_CONVERSATION_ID }, {} as never);

	it("shows an image from an allowed folder", async () => {
		const result = await view({ path: "/tmp/shots/a.PNG" }, machine(0).env);
		expect(result.content[1]).toEqual({ type: "image", mimeType: "image/png", data: Buffer.from(PNG).toString("base64") });
		// The bytes name the type, whatever the file is called.
		expect((await view({ path: "/Users/me/workspace/c.jpg" }, machine(0).env)).content[1].mimeType).toBe("image/png");
		const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
		expect((await view({ path: "/tmp/c.png" }, machine(0, "", jpeg).env)).content[1].mimeType).toBe("image/jpeg");
		expect(imageType(new Uint8Array([...Buffer.from("RIFF"), 1, 2, 3, 4, ...Buffer.from("WEBPVP8 ")]))).toBe("image/webp");
		expect(imageType(Buffer.from("GIF89a"))).toBe("image/gif");
	});

	it("runs after the calls before it in the same reply, so an image a command there makes exists by then", () => {
		expect((screenshotExtension() as any).tools[1].executionMode).toBe("sequential");
	});

	it("takes ~ and relative paths as the machine resolves them, and checks what they resolve to", async () => {
		const home = machine(0);
		expect((await view({ path: "~/workspace/chart.png" }, home.env)).content[0].text).toBe("/Users/me/workspace/chart.png:");
		expect((await view({ path: "sales/chart.png" }, home.env)).content[0].text).toBe("/Users/me/workspace/sales/chart.png:");
		expect(home.read).toEqual(["/Users/me/workspace/chart.png", "/Users/me/workspace/sales/chart.png"]);
		const out = machine(0);
		expect((await view({ path: "~/.ssh/key.png" }, out.env)).content[0].text).toBe("only images under /tmp, ~/workspace or ~/cloud; /Users/me/.ssh/key.png is not");
		expect((await view({ path: "/tmp/../etc/x.png" }, out.env)).isError).toBe(true);
		expect(out.read).toEqual([]);
	});

	it("refuses other paths, other file types, big files and a missing machine", async () => {
		expect(isAllowedImagePath("/tmp/../etc/x.png")).toBe(false);
		expect((await view({ path: "/etc/x.png" }, machine(0).env)).isError).toBe(true);
		expect((await view({ path: "/tmp/notes.txt" }, machine(0).env)).content[0].text).toContain("only .png");
		expect((await view({ path: "/tmp/x.constructor" }, machine(0).env)).content[0].text).toContain("only .png");
		expect((await view({ path: "/tmp/fake.png" }, machine(0, "", new TextEncoder().encode("not an image")).env)).content[0].text).toContain("is not a png");
		expect(isAllowedImagePath("/tmp/a\\..\\b.png")).toBe(false);
		expect((await view({ path: "/tmp/big.png" }, machine(0, "", new Uint8Array(MAX_SCREENSHOT_BYTES + 1)).env)).content[0].text).toContain("over 5 MB");
		expect((await view({ path: "/tmp/a.png" })).content[0].text).toContain("No machine");
	});
});

// The real thing, where this machine has a browser (GitHub's runners ship Chrome; the cloud image ships Chromium).
const browser = ["/usr/bin/chromium", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((b) => existsSync(b));

describe.skipIf(browser === undefined)("a real screenshot", () => {
	it("lays the page out at the asked width, even below the window minimum", async () => {
		const server = createServer((_request, response) => {
			response.setHeader("content-type", "text/html; charset=utf-8");
			// Green only if the page lays out at 390px; the window flag alone gives 500 and red.
			response.end(`<meta name="viewport" content="width=device-width"><body style="margin:0"><script>document.body.style.background = innerWidth === 390 ? "#00ff00" : "#ff0000"</script>`);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as { port: number }).port;
		const dir = mkdtempSync(`${tmpdir()}/pi-term-screenshot-test-`);
		try {
			// On a Mac the command runs only the runner's browser: here, one in a throwaway home that hands over to this one.
			// The throwaway home has no keychain, and Chrome asking macOS for one raises a "Keychain Not Found" dialog on
			// the screen of whoever runs the tests: the mock keychain keeps it from asking.
			let env = process.env;
			if (process.platform === "darwin") {
				const current = `${dir}/home/${RUNNER_BROWSER_DIR}/current`;
				mkdirSync(current, { recursive: true });
				writeFileSync(`${current}/chrome-headless-shell`, `#!/bin/sh\nexec '${browser}' --use-mock-keychain --password-store=basic "$@"\n`, { mode: 0o755 });
				env = { ...process.env, HOME: `${dir}/home` };
			}
			// Async: the page's server runs in this process, so the shell must not block it.
			const shell = spawn("bash", ["-c", screenshotCommand(`http://127.0.0.1:${port}/`, 390, 844, `${dir}/shot`)], { env });
			// What the script said on its way out, so a failure names its reason (no browser port, no connection) and not just a code.
			let said = "";
			shell.stderr.on("data", (chunk) => (said = (said + chunk).slice(-2000)));
			const code = await new Promise((resolve) => shell.on("exit", resolve));
			expect({ code, said: code === 0 ? "" : said.trim() }).toEqual({ code: 0, said: "" });
			const png = new Uint8Array(readFileSync(`${dir}/shot/shot.png`));
			// PNG header: width and height at bytes 16-23.
			const view = new DataView(png.buffer, png.byteOffset);
			expect([view.getUint32(16), view.getUint32(20)]).toEqual([390, 844]);
			expect(firstPixel(png)).toEqual([0, 255, 0]);
		} finally {
			server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});

/** The top-left pixel's RGB: every PNG row filter leaves the first pixel of the first row as stored. */
function firstPixel(png: Uint8Array): number[] {
	const view = new DataView(png.buffer, png.byteOffset);
	const data: Uint8Array[] = [];
	for (let at = 8; at < png.length; ) {
		const length = view.getUint32(at);
		if (String.fromCharCode(...png.subarray(at + 4, at + 8)) === "IDAT") data.push(png.subarray(at + 8, at + 8 + length));
		at += 12 + length;
	}
	const rows = inflateSync(Buffer.concat(data.map((chunk) => Buffer.from(chunk))));
	return [rows[1], rows[2], rows[3]];
}
