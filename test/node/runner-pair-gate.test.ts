import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pair } from "../../runner/pair.ts";
import { machineRefusal } from "../../src/runner/pairing.ts";

/**
 * The runner's pairing requests, as this Node's own fetch sends them, against the Worker's gate for the public pairing
 * routes (src/runner/pairing.ts machineRefusal). Here rather than in runner/, whose typecheck has no Worker types.
 */
let server: Server | undefined;
let dir: string | undefined;
afterEach(() => {
	server?.close();
	if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
});

describe("the runner's pairing requests", () => {
	it("pass the Worker's gate for the public pairing routes, sent by the real fetch", async () => {
		// If Node's fetch ever sent a browser's Origin or Sec-Fetch-Site, every pairing would get 403 and no stand-in would show it.
		const seen: { path: string; body: string; headers: IncomingMessage["headers"] }[] = [];
		server = createServer((request, response) => {
			let text = "";
			request.on("data", (chunk) => (text += chunk));
			request.on("end", () => {
				seen.push({ path: request.url ?? "", body: text, headers: request.headers });
				const answer = request.url === "/runner/pair" ? { code: "ABCD-2345", secret: "ptp_secret", expiresAt: Date.now() + 600_000, expiresIn: 600, interval: 0.01, approveAt: "https://pi.example/#settings" } : { status: "approved", runnerId: "box", name: "Box", preset: "restricted", token: "ptr_box" };
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify(answer));
			});
		});
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		dir = mkdtempSync(join(tmpdir(), "pi-term-pair-gate-"));
		await pair({ url, agent: "root", stateDir: join(dir, "state"), host: "box", os: "linux", say: () => {}, sleep: async () => {} });
		expect(seen.map((ask) => ask.path)).toEqual(["/runner/pair", "/runner/pair/poll"]);
		for (const ask of seen) {
			const headers = new Headers();
			for (const [name, value] of Object.entries(ask.headers)) if (typeof value === "string") headers.set(name, value);
			const request = new Request(`${url}${ask.path}`, { method: "POST", headers, body: ask.body });
			expect(machineRefusal(request), `${ask.path} ${JSON.stringify(ask.headers)}`).toBeUndefined();
		}
	});
});
