import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claimLines, parsePair } from "../../cli/pair.ts";

let servers: Server[] = [];
afterEach(() => {
	for (const server of servers) server.close();
	servers = [];
});

describe("pt pair's words", () => {
	it("needs a code and a preset, and takes a name, an id and --replace", () => {
		expect(parsePair(["abcd-2345", "--restricted"])).toEqual({ code: "abcd-2345", preset: "restricted", replace: false, yes: false });
		expect(parsePair(["--personal", "ABCD-2345", "--name", "Studio", "--id", "studio-2", "--replace", "--yes"])).toEqual({ code: "ABCD-2345", preset: "personal", name: "Studio", runnerId: "studio-2", replace: true, yes: true });
		expect(() => parsePair(["ABCD-2345"])).toThrow(/--personal .* or --restricted/);
		expect(() => parsePair(["ABCD-2345", "--personal", "--restricted"])).toThrow(/not both/);
		expect(() => parsePair(["--personal"])).toThrow(/usage: pt pair/);
		expect(() => parsePair(["ABCD-2345", "--personal", "--name"])).toThrow(/--name needs a value/);
		expect(() => parsePair(["ABCD-2345", "--personal", "--admin"])).toThrow(/unknown option --admin/);
	});

	it("says what the machine said of itself, and where it asked from beside where the user is", () => {
		const claim = { code: "ABCD-2345", host: "studio", os: "linux", address: "203.0.113.7", country: "BD", createdAt: 0, expiresAt: 600_000, approved: false };
		expect(claimLines({ ...claim, you: { address: "203.0.113.7", country: "BD" } }, 120_000)).toEqual([
			"ABCD-2345: a machine calling itself studio, Linux asked 2 min ago from 203.0.113.7 (BD).",
			"You are at 203.0.113.7 (BD) (the same address).",
			"Only approve a code that a machine of yours is showing you now.",
		]);
		expect(claimLines({ code: "ABCD-2345", createdAt: 0, expiresAt: 1, approved: false, you: { address: "198.51.100.1" } }, 0)[0]).toBe("ABCD-2345: a machine asked just now from an unknown address.");
	});
});

/** A stand-in for the Worker's pairing routes, recording what pt sent. */
async function worker(approve: (body: any) => { status: number; body: unknown } = (body) => ({ status: 200, body: { approved: true, runnerId: "studio", name: body.name, replaces: false } })) {
	const seen: { path: string; body: any; headers: IncomingMessage["headers"] }[] = [];
	const server = createServer((request, response) => {
		let text = "";
		request.on("data", (chunk) => (text += chunk));
		request.on("end", () => {
			const body = text ? JSON.parse(text) : {};
			seen.push({ path: request.url ?? "", body, headers: request.headers });
			const answer =
				request.url === "/pairing/check"
					? { status: 200, body: { code: "ABCD-2345", host: "studio", os: "linux", address: "203.0.113.7", createdAt: Date.now(), expiresAt: Date.now() + 600_000, approved: false, you: { address: "203.0.113.7" } } }
					: request.url === "/pairing/approve"
						? approve(body)
						: { status: 200, body: { runnerId: "box", token: "ptr_box", caps: { workspace: true } } };
			response.writeHead(answer.status, { "content-type": "application/json" });
			response.end(JSON.stringify(answer.body));
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

function pt(url: string, args: string[], home = mkdtempSync(join(tmpdir(), "pt-pair-"))) {
	const child = spawn(process.execPath, [join(import.meta.dirname, "../../cli/pt.ts"), ...args], {
		env: { ...process.env, PI_TERM_URL: url, PI_TERM_HOME: home, CF_ACCESS_CLIENT_ID: "test", CF_ACCESS_CLIENT_SECRET: "test", PI_TERM_CHAT: "" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let out = "";
	child.stdout.on("data", (chunk) => (out += chunk));
	child.stderr.on("data", (chunk) => (out += chunk));
	return new Promise<{ code: number | null; out: string; home: string }>((resolve) => child.on("close", (code) => resolve({ code, out, home })));
}

describe("pt pair", () => {
	it("checks the code, then approves it as JSON with no Origin, naming the machine as it named itself", async () => {
		const fake = await worker();
		const ran = await pt(fake.url, ["pair", "abcd2345", "--restricted", "--yes"]);
		expect(ran.code, ran.out).toBe(0);
		expect(ran.out).toContain("calling itself studio, Linux");
		expect(ran.out).toContain('approved studio ("studio", Restricted)');
		expect(fake.seen.map((ask) => [ask.path, ask.body])).toEqual([
			["/pairing/check", { code: "abcd2345" }],
			["/pairing/approve", { code: "abcd2345", name: "studio", preset: "restricted" }],
		]);
		// What the Worker's cross-site check takes from a terminal: JSON, and no browser's Origin or Sec-Fetch-Site.
		for (const ask of fake.seen) {
			expect(ask.headers["content-type"]).toBe("application/json");
			expect(ask.headers.origin).toBeUndefined();
			expect(ask.headers["sec-fetch-site"]).toBeUndefined();
		}
	});

	it("approves nothing without --yes when there's no terminal to ask in, and says how to replace a paired machine", async () => {
		const fake = await worker((body) =>
			body.replace ? { status: 200, body: { approved: true, runnerId: "mac", name: "Mac", replaces: true } } : { status: 409, body: { error: 'Mac is paired as "mac"; approving would replace its credential, so choose another name or replace it', exists: true } },
		);
		const unasked = await pt(fake.url, ["pair", "ABCD-2345", "--personal"]);
		expect(unasked.code).toBe(1);
		expect(unasked.out).toContain("pass --yes");
		expect(fake.seen.map((ask) => ask.path)).toEqual(["/pairing/check"]);
		const refused = await pt(fake.url, ["pair", "ABCD-2345", "--personal", "--name", "Mac", "--yes"]);
		expect(refused.code).toBe(1);
		expect(refused.out).toContain("pass --replace");
		const replaced = await pt(fake.url, ["pair", "ABCD-2345", "--personal", "--name", "Mac", "--replace", "--yes"]);
		expect(replaced.code, replaced.out).toBe(0);
		expect(replaced.out).toContain("replacing the credential it had");
	});
});

describe("pt runner-token", () => {
	it("keeps runner.json naming the machine its new credential is for", async () => {
		const fake = await worker();
		const home = mkdtempSync(join(tmpdir(), "pt-pair-"));
		writeFileSync(join(home, "runner.json"), JSON.stringify({ id: "studio", name: "Studio", url: "https://self.example" }));
		const ran = await pt(fake.url, ["runner-token", "box"], home);
		expect(ran.code, ran.out).toBe(0);
		expect(JSON.parse(readFileSync(join(home, "runner.json"), "utf8"))).toEqual({ id: "box", url: "https://self.example" });
		expect(readFileSync(join(home, "runner-token"), "utf8")).toBe("ptr_box\n");
	});
});
