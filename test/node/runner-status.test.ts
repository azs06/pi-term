/** What the runner does with who connects to its socket (runner/status.ts). */
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { askRunner, RUNNER_SOCK, type RunnerStatus, tellStatus } from "../../runner/status.ts";

const dir = mkdtempSync(join(tmpdir(), "pt-st-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("tells its status, and keeps no connection open for one that doesn't hang up", async () => {
	const status: RunnerStatus = { pid: 1, version: "1", root: "/r", runnerId: "mac", url: "https://pi.example.com", connected: true };
	const server = createServer((peer) => tellStatus(peer, status));
	await new Promise<void>((done) => server.listen(join(dir, RUNNER_SOCK), done));
	const held = Array.from({ length: 5 }, () => connect({ path: join(dir, RUNNER_SOCK), allowHalfOpen: true }));
	try {
		expect(await askRunner(dir)).toEqual(status);
		await Promise.all(held.map((socket) => new Promise((done) => socket.once("data", done))));
		await vi.waitFor(async () => expect(await new Promise((done) => server.getConnections((_, count) => done(count)))).toBe(0), 3_000);
	} finally {
		for (const socket of held) socket.destroy();
		server.close();
	}
});
