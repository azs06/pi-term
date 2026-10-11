import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { inflateSync } from "node:zlib";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { MAX_SCREENSHOT_BYTES, screenshotCommand, screenshotExtension } from "../../src/screenshot.ts";

const ok = <T>(value: T) => ({ ok: true as const, value });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function machine(exitCode: number, output = "", bytes: Uint8Array = PNG) {
	const commands: string[] = [];
	const env = {
		exec: async (command: string, options: { onOutput?: (text: string) => void }) => {
			commands.push(command);
			if (commands.length === 1) options.onOutput?.(output);
			return ok({ exitCode: commands.length === 1 ? exitCode : 0 });
		},
		readBinaryFile: async () => ok(bytes),
	};
	return { env, commands };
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
		expect((await run({ url: "file:///etc/passwd" }, machine(0).env)).content[0].text).toBe("only http(s) URLs");
		const refused = machine(5, "could not open http://localhost:5999/: net::ERR_CONNECTION_REFUSED");
		const failed = await run({ url: "http://localhost:5999/" }, refused.env);
		expect(failed.isError).toBe(true);
		expect(failed.content[0].text).toContain("ERR_CONNECTION_REFUSED");
		expect(refused.commands[1]).toMatch(/^rm -rf /);
		const huge = await run({ url: "http://localhost/" }, machine(0, "", new Uint8Array(MAX_SCREENSHOT_BYTES + 1)).env);
		expect(huge.content[0].text).toContain("smaller viewport");
	});

	it("quotes the URL for the shell", () => {
		expect(screenshotCommand("http://x/?q=it's", 390, 844, "/tmp/d")).toContain(`'http://x/?q=it'\\''s'`);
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
			// Async: the page's server runs in this process, so the shell must not block it.
			const shell = spawn("bash", ["-c", screenshotCommand(`http://127.0.0.1:${port}/`, 390, 844, dir)]);
			const code = await new Promise((resolve) => shell.on("exit", resolve));
			expect(code).toBe(0);
			const png = new Uint8Array(readFileSync(`${dir}/shot.png`));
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
