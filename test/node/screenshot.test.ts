import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { RUNNER_BROWSER_DIR } from "../../src/runner/protocol.ts";
import { marked } from "marked";
import { FULL_PAGE_PART, FULL_PAGE_PARTS, MAX_SCREENSHOT_BYTES, NOT_SET_UP_ON_MAC, SHOT_SCRIPT, PAGE_NOT_AS_EXPECTED, SVG_SIZE, imageType, isAllowedImagePath, isAllowedPageUrl, markdownPath, notSetUpOnMac, savedPaths, screenshotCommand, screenshotExtension, svgImageCommand, svgNotShown } from "../../src/screenshot.ts";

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


describe("the screenshot tool's whole page and kept file", () => {
	it("takes the whole page in parts, top to bottom, and says how tall it is and where it was cut", async () => {
		const { env, commands, read } = machine(0, "parts 3 height 3500 cut 0\n");
		const result = await run({ url: "http://localhost:5173/", full_page: true }, env);
		expect(result.isError).toBeUndefined();
		const dir = commands[0].match(/mkdir -p '(\/tmp\/pi-term-screenshot-[0-9a-f-]+)'/)?.[1];
		expect(commands[0]).toBe(screenshotCommand("http://localhost:5173/", 1280, 800, dir!, true));
		expect(commands[0].trimEnd().endsWith(`'${dir}' '' full`)).toBe(true);
		expect(read).toEqual([`${dir}/shot-1.png`, `${dir}/shot-2.png`, `${dir}/shot-3.png`]);
		expect(result.content[0].text).toBe(`The whole page http://localhost:5173/ at 1280 px wide, 3500 px tall, top to bottom in 3 parts of up to ${FULL_PAGE_PART} px:`);
		expect(result.content.slice(1).map((part: { type: string }) => part.type)).toEqual(["image", "image", "image"]);
		// Longer than the parts allow: said so. Without the script's last line: an error, not a guess.
		const long = await run({ url: "http://localhost/", full_page: true }, machine(0, `parts ${FULL_PAGE_PARTS} height 20000 cut 1\n`).env);
		expect(long.content[0].text).toContain(`(it is longer: cut at ${FULL_PAGE_PART * FULL_PAGE_PARTS} px)`);
		expect((await run({ url: "http://localhost/", full_page: true }, machine(0, "").env)).isError).toBe(true);
		// Parts too big together to show: as many as fit, and how many were left out.
		const big = await run({ url: "http://localhost/", full_page: true }, machine(0, "parts 3 height 4000 cut 0\n", new Uint8Array(MAX_SCREENSHOT_BYTES / 2 + 1)).env);
		expect(big.content.slice(1)).toHaveLength(1);
		expect(big.content[0].text).toContain("the last 2 are left out here, being over 5 MB together");
		// The viewport alone, as before: the same command as ever.
		const plain = machine(0);
		await run({ url: "http://localhost:5173/" }, plain.env);
		expect(plain.commands[0].trimEnd().endsWith(`800 '${plain.commands[0].match(/mkdir -p '([^']+)'/)?.[1]}'`)).toBe(true);
	});

	it("keeps the picture where asked, for the user to be shown it, and says how", async () => {
		const { env, commands } = machine(0);
		const result = await run({ url: "http://localhost:5173/", save_to: "~/cloud/shots/home page.png" }, env);
		const dir = commands[0].match(/mkdir -p '([^']+)'/)?.[1];
		expect(commands[1]).toBe(`mkdir -p '/Users/me/cloud/shots' && cp '${dir}/shot.png' '/Users/me/cloud/shots/home page.png'`);
		expect(result.content[0].text).toBe("Screenshot of http://localhost:5173/ at 1280×800:\nKept at /Users/me/cloud/shots/home page.png: embed it in your reply to show the user (![screenshot](</Users/me/cloud/shots/home page.png>)).");
		expect(commands.at(-1)).toBe(`rm -rf '${dir}'`);
		// A whole page: a file for each part, numbered.
		expect(savedPaths("/tmp/page.png", 3)).toEqual(["/tmp/page-1.png", "/tmp/page-2.png", "/tmp/page-3.png"]);
		const whole = machine(0, "parts 2 height 2000 cut 0\n");
		const parts = await run({ url: "http://localhost/", full_page: true, save_to: "/tmp/page.png" }, whole.env);
		expect(whole.commands[1]).toMatch(/^mkdir -p '\/tmp' && cp '[^']+\/shot-1\.png' '\/tmp\/page-1\.png' && cp '[^']+\/shot-2\.png' '\/tmp\/page-2\.png'$/);
		expect(parts.content[0].text).toContain("Kept at /tmp/page-1.png, /tmp/page-2.png: embed them in your reply to show the user (![part 1](/tmp/page-1.png) ![part 2](/tmp/page-2.png)).");
	});

	it("refuses to keep it anywhere else, before taking anything", async () => {
		for (const save_to of ["~/.ssh/shot.png", "/tmp/shot.jpg", "/tmp/../etc/shot.png"]) {
			const { env, commands } = machine(0);
			const result = await run({ url: "http://localhost/", save_to }, env);
			expect(result.isError).toBe(true);
			expect(result.content[0].text).toContain("save_to must be a .png path under /tmp, ~/workspace or ~/cloud");
			expect(commands).toEqual([]);
		}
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
		expect((await view({ path: "/tmp/notes.txt" }, machine(0).env)).content[0].text).toBe("only .png, .jpg, .jpeg, .gif, .webp or .svg files");
		expect((await view({ path: "/tmp/x.constructor" }, machine(0).env)).content[0].text).toContain("only .png");
		expect((await view({ path: "/tmp/fake.png" }, machine(0, "", new TextEncoder().encode("not an image")).env)).content[0].text).toContain("is not a png");
		expect(isAllowedImagePath("/tmp/a\\..\\b.png")).toBe(false);
		expect((await view({ path: "/tmp/big.png" }, machine(0, "", new Uint8Array(MAX_SCREENSHOT_BYTES + 1)).env)).content[0].text).toContain("over 5 MB");
		expect((await view({ path: "/tmp/a.png" })).content[0].text).toContain("No machine");
	});

	const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);

	const SVG = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 10"/>`);
	/** A machine for an SVG: the file as its file access reads it (or why not), and how the drawing command ends. */
	function svgEnv(options: { source?: Uint8Array | string; exitCode?: number; output?: string; image?: Uint8Array; writeFails?: string } = {}) {
		const commands: string[] = [];
		const contexts: unknown[] = [];
		const read: string[] = [];
		const written: Record<string, Uint8Array> = {};
		const source = options.source ?? SVG;
		const env = {
			absolutePath: async (path: string) => ok(resolve("/Users/me/workspace", path.replace(/^~(?=\/|$)/, "/Users/me"))),
			exec: async (command: string, execOptions: { onOutput?: (text: string) => void }, context: unknown) => {
				commands.push(command);
				contexts.push(context);
				const drawing = !/^(mkdir -p|rm -rf) /.test(command);
				if (drawing) execOptions.onOutput?.(options.output ?? "");
				return ok({ exitCode: drawing ? (options.exitCode ?? 0) : 0 });
			},
			readBinaryFile: async (path: string) => {
				read.push(path);
				if (path.endsWith("/image")) return ok(options.image ?? JPEG);
				return typeof source === "string" ? { ok: false as const, error: { message: source } } : ok(source);
			},
			writeFile: async (path: string, content: Uint8Array) => {
				if (options.writeFails) return { ok: false as const, error: { message: options.writeFails } };
				written[path] = content;
				return ok(undefined);
			},
		};
		return { env, commands, contexts, read, written };
	}

	it("draws an SVG as a picture on the machine from a copy of what it read, shows that, and cleans up its folder", async () => {
		const { env, commands, contexts, read, written } = svgEnv();
		const result = await view({ path: "~/workspace/bicycle.svg" }, env);
		expect(result.isError).toBeUndefined();
		expect(result.content[0].text).toBe(`/Users/me/workspace/bicycle.svg (an SVG, drawn on white at up to ${SVG_SIZE} px):`);
		expect(result.content[1]).toEqual({ type: "image", mimeType: "image/jpeg", data: Buffer.from(JPEG).toString("base64") });
		const dir = commands[0].match(/^mkdir -p '(\/tmp\/pi-term-view-[0-9a-f-]+)'$/)?.[1];
		expect(dir).toBeDefined();
		// The file is read through the machine's file access (which follows a link to what it names, and checks that),
		// and those bytes are what is drawn: no command opens the path itself.
		expect(read).toEqual(["/Users/me/workspace/bicycle.svg", `${dir}/image`]);
		expect(written).toEqual({ [`${dir}/source.svg`]: SVG });
		expect(commands).toEqual([`mkdir -p '${dir}'`, svgImageCommand(dir!), `rm -rf '${dir}'`]);
		expect(commands.join("\n")).not.toContain("bicycle.svg");
		// The folder is removed with a context of its own: a call the user stopped still cleans up.
		expect(contexts[2]).not.toBe(contexts[1]);
	});

	it("when an SVG can't be drawn, says so once and for all, and points at what works instead", async () => {
		const said = "Entity: line 1: parser error : Start tag expected, '<' not found\nError: Cannot extract image from file.";
		const broken = svgEnv({ exitCode: 13, output: said });
		const result = await view({ path: "/Users/me/workspace/bicycle.svg" }, broken.env);
		expect(result.isError).toBe(true);
		const text: string = result.content[0].text;
		expect(text).toBe(svgNotShown("/Users/me/workspace/bicycle.svg", said));
		for (const told of ["Don't try screenshot", "fix the file", "reading its source", "![bicycle](/Users/me/workspace/bicycle.svg)"]) expect(text).toContain(told);
		expect(broken.read).toEqual(["/Users/me/workspace/bicycle.svg"]);
		expect(broken.commands.at(-1)).toMatch(/^rm -rf /);
		// A drawing that came out as something other than a picture is no picture either, nor one too big to send.
		expect((await view({ path: "/tmp/a.svg" }, svgEnv({ image: new TextEncoder().encode("<svg") }).env)).content[0].text).toBe(svgNotShown("/tmp/a.svg", "the drawing came out empty"));
		expect((await view({ path: "/tmp/a.svg" }, svgEnv({ image: new Uint8Array(MAX_SCREENSHOT_BYTES + 1) }).env)).content[0].text).toBe(svgNotShown("/tmp/a.svg", "the drawing is over 5 MB"));
		expect((await view({ path: "/tmp/a.svg" }, svgEnv({ writeFails: "no space left" }).env)).content[0].text).toBe(svgNotShown("/tmp/a.svg", "no space left"));
		// A file it can't read is said as such, in the reader's words, and nothing runs; one too big isn't drawn.
		const missing = svgEnv({ source: "/tmp/gone.svg: no such file" });
		expect((await view({ path: "/tmp/gone.svg" }, missing.env)).content[0].text).toBe("Could not read /tmp/gone.svg: /tmp/gone.svg: no such file");
		expect(missing.commands).toEqual([]);
		const big = svgEnv({ source: new Uint8Array(MAX_SCREENSHOT_BYTES + 1) });
		expect((await view({ path: "/tmp/big.svg" }, big.env)).content[0].text).toBe("/tmp/big.svg is over 5 MB.");
		expect(big.commands).toEqual([]);
	});

	it("gives an embed the chat can draw for a path with spaces or brackets", () => {
		expect(markdownPath("/tmp/bike.svg")).toBe("/tmp/bike.svg");
		expect(markdownPath("/tmp/bike draft (2).svg")).toBe("</tmp/bike draft (2).svg>");
		expect(svgNotShown("/tmp/bike draft.svg", "x")).toContain("![bike draft](</tmp/bike draft.svg>)");
		// As the chat's Markdown reads it: one image, its address the path.
		expect(marked.parseInline(`![bike draft](${markdownPath("/tmp/bike draft.svg")})`)).toBe('<img src="/tmp/bike%20draft.svg" alt="bike draft">');
	});

	it("checks an SVG's path before running anything", async () => {
		const out = svgEnv();
		expect((await view({ path: "~/.ssh/x.svg" }, out.env)).content[0].text).toBe("only images under /tmp, ~/workspace or ~/cloud; /Users/me/.ssh/x.svg is not");
		expect(out.commands).toEqual([]);
		expect(out.read).toEqual([]);
	});

	// The whole command, on a machine of stubs: `uname` says which system, `sips` and `chromium` leave a mark when they run.
	const svgMachine = (system: "Darwin" | "Linux", browser = `echo "$0 $*" >> "$HOME/ran"; exit 1`) => {
		const home = mkdtempSync(`${tmpdir()}/pi-term-view-home-`);
		mkdirSync(`${home}/bin`);
		const stub = (name: string, body: string) => writeFileSync(`${home}/bin/${name}`, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
		stub("uname", `echo ${system}`);
		stub("sips", `echo "sips $*" >> "$HOME/ran"; while [ "$1" != --out ]; do shift; done; printf 'drawn' > "$2"`);
		stub("chromium", browser);
		// As view_image leaves it: the copy to draw, in the scratch folder (here one with a quote in its name).
		mkdirSync(`${home}/it's out`);
		writeFileSync(`${home}/it's out/source.svg`, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 10"><rect width="30" height="10" fill="#0000ff"/></svg>`);
		const draw = (env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: `${home}/bin:${process.env.PATH}` }) => {
			const ran = spawnSync("/bin/bash", ["-c", svgImageCommand(`${home}/it's out`)], { env, encoding: "utf8", timeout: 60_000 });
			return { ...ran, ran: existsSync(`${home}/ran`) ? readFileSync(`${home}/ran`, "utf8").trim().split("\n") : [], image: existsSync(`${home}/it's out/image`) ? readFileSync(`${home}/it's out/image`) : undefined };
		};
		return { home, draw, done: () => rmSync(home, { recursive: true, force: true }) };
	};

	it("on a Mac, draws with sips, as a JPEG on white up to the size", () => {
		const mac = svgMachine("Darwin");
		try {
			const ran = mac.draw();
			expect(ran.status).toBe(0);
			expect(ran.ran).toEqual([`sips -Z ${SVG_SIZE} -s format jpeg ${mac.home}/it's out/source.svg --out ${mac.home}/it's out/image`]);
			expect(String(ran.image)).toBe("drawn");
		} finally {
			mac.done();
		}
	});

	it("elsewhere, draws with Chromium on a page of its own, and says when there is none", () => {
		const linux = svgMachine("Linux");
		try {
			const ran = linux.draw();
			// The stub browser fails as it starts; it was given the page, and the page shows the copy beside it and says
			// in its title whether that loaded.
			expect(ran.status).not.toBe(0);
			expect(ran.ran).toHaveLength(1);
			expect(ran.ran[0]).toMatch(new RegExp(`^${linux.home}/bin/chromium --headless=new .*about:blank$`));
			const page = readFileSync(`${linux.home}/it's out/page.html`, "utf8");
			expect(page).toContain(`<img src="source.svg" onload="document.title='svg-loaded'" onerror=`);
			// Only the stubs on PATH (GitHub's runners have Chrome in /usr/bin), and no browser among them.
			rmSync(`${linux.home}/bin/chromium`);
			const bare = linux.draw({ HOME: linux.home, PATH: `${linux.home}/bin` });
			expect({ status: bare.status, stderr: bare.stderr.trim() }).toEqual({ status: 3, stderr: "no Chromium or Chrome on this machine to draw it with" });
		} finally {
			linux.done();
		}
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

	it("takes a whole page in parts, with what appears only on scroll, and through a page that reloads under it", async () => {
		// 3500 px tall: blue from the top, a band at 1600 that turns green only once scrolled to, and one reload of the
		// page as it is first scrolled (a site's own doing, which broke a hand-written script).
		const server = createServer((_request, response) => {
			response.setHeader("content-type", "text/html; charset=utf-8");
			response.end(`<body style="margin:0;background:#0000ff"><div style="height:1600px"></div><div id="late" style="height:1900px;background:#ff0000"></div><script>
				addEventListener("scroll", () => { if (!sessionStorage.reloaded) { sessionStorage.reloaded = "1"; location.reload(); } });
				new IntersectionObserver((seen) => { if (seen.some((each) => each.isIntersecting)) document.getElementById("late").style.background = "#00ff00"; }).observe(document.getElementById("late"));
			</script>`);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as { port: number }).port;
		const dir = mkdtempSync(`${tmpdir()}/pi-term-screenshot-test-`);
		try {
			let env = process.env;
			if (process.platform === "darwin") {
				const current = `${dir}/home/${RUNNER_BROWSER_DIR}/current`;
				mkdirSync(current, { recursive: true });
				writeFileSync(`${current}/chrome-headless-shell`, `#!/bin/sh\nexec '${browser}' --use-mock-keychain --password-store=basic "$@"\n`, { mode: 0o755 });
				env = { ...process.env, HOME: `${dir}/home` };
			}
			const shell = spawn("bash", ["-c", screenshotCommand(`http://127.0.0.1:${port}/`, 800, 600, `${dir}/shot`, true)], { env });
			let said = "";
			let out = "";
			shell.stderr.on("data", (chunk) => (said = (said + chunk).slice(-2000)));
			shell.stdout.on("data", (chunk) => (out += chunk));
			const code = await new Promise((resolve) => shell.on("exit", resolve));
			expect({ code, said: code === 0 ? "" : said.trim() }).toEqual({ code: 0, said: "" });
			expect(out.trim().split("\n").at(-1)).toBe("parts 3 height 3500 cut 0");
			const sizes = [1, 2, 3].map((n) => {
				const png = new Uint8Array(readFileSync(`${dir}/shot/shot-${n}.png`));
				const view = new DataView(png.buffer, png.byteOffset);
				return [view.getUint32(16), view.getUint32(20)];
			});
			expect(sizes).toEqual([[800, FULL_PAGE_PART], [800, FULL_PAGE_PART], [800, 300]]);
			expect(firstPixel(new Uint8Array(readFileSync(`${dir}/shot/shot-1.png`)))).toEqual([0, 0, 255]);
			// The band below the first part: green, as it is once scrolled to.
			expect(firstPixel(new Uint8Array(readFileSync(`${dir}/shot/shot-2.png`)))).toEqual([0, 255, 0]);
			expect(existsSync(`${dir}/shot/shot.png`)).toBe(false);
		} finally {
			server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 90_000);

	it("draws an SVG the way the cloud machine does: fitted into the square, on white", () => {
		const dir = mkdtempSync(`${tmpdir()}/pi-term-view-test-`);
		try {
			mkdirSync(`${dir}/bin`);
			writeFileSync(`${dir}/bin/uname`, "#!/bin/sh\necho Linux\n", { mode: 0o755 });
			// The mock keychain: see above.
			writeFileSync(`${dir}/bin/chromium`, `#!/bin/sh\nexec '${browser}' --use-mock-keychain --password-store=basic "$@"\n`, { mode: 0o755 });
			// Three times as wide as tall: fitted, it fills the middle third of the square, white above and below.
			const draw = (out: string, svg: string) => {
				mkdirSync(`${dir}/${out}`);
				writeFileSync(`${dir}/${out}/source.svg`, svg);
				return spawnSync("/bin/bash", ["-c", svgImageCommand(`${dir}/${out}`)], { env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` }, encoding: "utf8", timeout: 60_000 });
			};
			const ran = draw("out", `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 10"><rect width="30" height="10" fill="#00ff00"/></svg>`);
			expect({ code: ran.status, said: ran.status === 0 ? "" : ran.stderr.trim() }).toEqual({ code: 0, said: "" });
			const png = new Uint8Array(readFileSync(`${dir}/out/image`));
			const view = new DataView(png.buffer, png.byteOffset);
			expect([view.getUint32(16), view.getUint32(20)]).toEqual([SVG_SIZE, SVG_SIZE]);
			expect(firstPixel(png)).toEqual([255, 255, 255]);
			expect(pixel(png, SVG_SIZE / 2, SVG_SIZE / 2)).toEqual([0, 255, 0]);
			// Not an SVG at all: the page's image fails to load, and so does the drawing (no picture of a broken image).
			const bad = draw("out2", "not an svg");
			expect({ code: bad.status, said: bad.stderr.trim() }).toEqual({ code: PAGE_NOT_AS_EXPECTED, said: "the SVG doesn't parse as an image" });
			expect(existsSync(`${dir}/out2/image`)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});

// sips is on every Mac: the real drawing, where tests run on one.
describe.skipIf(process.platform !== "darwin")("a real SVG drawn by sips", () => {
	it("comes out a JPEG on white, its longer side at the size", () => {
		const dir = mkdtempSync(`${tmpdir()}/pi-term-view-test-`);
		try {
			// Black on transparent, and tiny: drawn as is, a model would see a 30×10 speck, or nothing on a dark background.
			mkdirSync(`${dir}/out`);
			writeFileSync(`${dir}/out/source.svg`, `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="10"><rect x="10" width="10" height="10" fill="#000"/></svg>`);
			const ran = spawnSync("/bin/bash", ["-c", svgImageCommand(`${dir}/out`)], { encoding: "utf8", timeout: 60_000 });
			expect({ code: ran.status, said: ran.status === 0 ? "" : ran.stderr.trim() }).toEqual({ code: 0, said: "" });
			const jpeg = new Uint8Array(readFileSync(`${dir}/out/image`));
			expect(imageType(jpeg)).toBe("image/jpeg");
			const size = spawnSync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", `${dir}/out/image`], { encoding: "utf8" }).stdout;
			expect(size).toContain(`pixelWidth: ${SVG_SIZE}`);
			expect(size).toMatch(/pixelHeight: 34[01]/);
			// The corner is white, not black: transparency went onto white.
			spawnSync("sips", ["-s", "format", "bmp", `${dir}/out/image`, "--out", `${dir}/out/image.bmp`]);
			const bmp = new Uint8Array(readFileSync(`${dir}/out/image.bmp`));
			const pixels = new DataView(bmp.buffer, bmp.byteOffset).getUint32(10, true);
			expect([...bmp.subarray(pixels, pixels + 3)]).toEqual([255, 255, 255]);
			// Not an SVG at all: sips says so, and fails.
			mkdirSync(`${dir}/out2`);
			writeFileSync(`${dir}/out2/source.svg`, "not an svg");
			const bad = spawnSync("/bin/bash", ["-c", svgImageCommand(`${dir}/out2`)], { encoding: "utf8", timeout: 60_000 });
			expect(bad.status).not.toBe(0);
			expect(bad.stderr).toContain("parser error");
		} finally {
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

/** A pixel's RGB, from an 8-bit RGB or RGBA PNG: the rows unfiltered down to row `y`. */
function pixel(png: Uint8Array, x: number, y: number): number[] {
	const view = new DataView(png.buffer, png.byteOffset);
	const width = view.getUint32(16);
	const channels = png[25] === 6 ? 4 : 3;
	const data: Uint8Array[] = [];
	for (let at = 8; at < png.length; ) {
		const length = view.getUint32(at);
		if (String.fromCharCode(...png.subarray(at + 4, at + 8)) === "IDAT") data.push(png.subarray(at + 8, at + 8 + length));
		at += 12 + length;
	}
	const raw = inflateSync(Buffer.concat(data.map((chunk) => Buffer.from(chunk))));
	const stride = width * channels;
	let previous = new Uint8Array(stride);
	let row = new Uint8Array(stride);
	for (let r = 0; r <= y; r++) {
		const filter = raw[r * (stride + 1)];
		const line = raw.subarray(r * (stride + 1) + 1, (r + 1) * (stride + 1));
		row = new Uint8Array(stride);
		for (let i = 0; i < stride; i++) {
			const a = i >= channels ? row[i - channels]! : 0;
			const b = previous[i]!;
			const c = i >= channels ? previous[i - channels]! : 0;
			const p = a + b - c;
			const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
			row[i] = (line[i]! + [0, a, b, (a + b) >> 1, paeth][filter!]!) & 0xff;
		}
		previous = row;
	}
	return [...row.subarray(x * channels, x * channels + 3)];
}
