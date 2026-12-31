/**
 * pt against the real Worker (`wrangler dev --local`, with a model that answers by itself): log in, approve as the app
 * does, chat, be revoked while connected, log in again and out. From the source and from a release's bundle. Nothing
 * outside this machine is asked, and every home is the test's own.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type DevWorker, programs, startWorker } from "./fixtures/dev-worker.ts";

let dir: string;
let url: string;
let worker: DevWorker;
let app: DevWorker["app"];

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pt-e2e-"));
	worker = await startWorker(dir);
	({ url, app } = worker);
}, 120_000);

afterAll(async () => {
	await worker?.stop();
	rmSync(dir, { recursive: true, force: true });
}, 30_000);

for (const [name, program] of programs) {
	it(`logs in, chats, is revoked while connected, and logs out: ${name}`, async () => {
		const [command, ...before] = await program(dir);
		const home = mkdtempSync(join(dir, "user-"));
		const children: ChildProcess[] = [];
		const start = (...args: string[]) => {
			const child = spawn(command!, [...before, ...args], { env: { HOME: home, PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "pipe"] });
			children.push(child);
			const run = { child, out: "", code: new Promise<number | null>((resolve) => child.once("close", resolve)) };
			for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (run.out += chunk));
			return run;
		};
		const pt = async (...args: string[]) => {
			const run = start(...args);
			return { code: await run.code, out: run.out };
		};
		const says = (run: { readonly out: string }, words: string | RegExp) => expect.poll(() => run.out, { timeout: 20_000 }).toMatch(words);
		const token = () => readFileSync(join(home, ".config/pi-term/cli-token"), "utf8");
		const login = async (...args: string[]) => {
			const run = start("login", ...args);
			await says(run, /Code: {2}\S{4}-\S{4}/);
			const code = /Code: {2}(\S+)/.exec(run.out)![1];
			expect(await app("/cli-logins/check", "POST", { code })).toMatchObject({ code, approved: false });
			await app("/cli-logins/approve", "POST", { code });
			expect(await run.code, run.out).toBe(0);
			return run.out;
		};
		try {
			expect(await login(url, "--label", "Desk")).toContain(`Logged in to ${url} as Desk.`);
			const { logins } = await app("/cli-logins");
			expect(logins).toMatchObject([{ label: "Desk", tokenId: token().slice(4, 20), online: false }]);

			const sent = await pt("send", "Hi");
			expect(sent, sent.out + worker.log()).toMatchObject({ code: 0, out: expect.stringContaining("Hello from the agent.") });
			expect(await pt("status")).toEqual({ code: 0, out: "no machines connected\n" });
			expect((await pt("machines")).code).toBe(0);
			expect(await pt("pair", "ABCD-2345", "--personal", "--yes")).toMatchObject({ code: 1, out: expect.stringContaining("Do it in the app") });

			// Attached: another chat, the agents, a message; then revoked under it.
			const attached = start();
			await says(attached, /Main › /);
			attached.child.stdin.write("/agents\n/chat temp\nHi again\n");
			await says(attached, /no agents yet/);
			await says(attached, /Temp chat[^]*Hello from the agent\./);
			await app(`/cli-logins/${logins[0].tokenId}`, "DELETE");
			expect(await attached.code).toBe(1);
			expect(attached.out).toContain(`your login to ${url} has ended. Run: pt login`);
			for (const args of [["status"], ["send", "x"], []]) expect(await pt(...args)).toMatchObject({ code: 1, out: expect.stringContaining("has ended. Run: pt login") });

			// Ended, it is in no one's way; and one that stands is replaced only when asked.
			await login();
			const first = token();
			expect((await pt("login")).out).toContain("already logged in");
			await login("--force");
			expect(token()).not.toBe(first);
			expect((await app("/cli-logins")).logins).toMatchObject([{ tokenId: token().slice(4, 20) }]);

			expect(await pt("logout")).toEqual({ code: 0, out: `Logged out of ${url}.\n` });
			expect((await app("/cli-logins")).logins).toEqual([]);
			expect(existsSync(join(home, ".config/pi-term/cli-token"))).toBe(false);
		} finally {
			for (const child of children) child.kill("SIGKILL");
		}
	}, 120_000);
}
