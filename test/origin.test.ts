import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import worker, { type Env } from "../src/index.ts";

// A page of another origin can't change anything (src/index.ts): under Access the browser would send the user's cookie
// with a request from any page of the same site, such as an app the agent published.

const ORIGIN = "https://pi.test";
const testEnv = { ...env, PI_TERM_TOKEN: "t" } as Env;
const ask = (path: string, { headers = {}, ...init }: Omit<RequestInit, "headers"> & { headers?: Record<string, string> } = {}) =>
	worker.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers: { authorization: "Bearer t", ...headers } }), testEnv);

it("refuses every request that changes something from a page of another origin, whatever the path", async () => {
	const name = `origin-${crypto.randomUUID()}`;
	const changes: [string, string, string?][] = [
		["POST", `/submit?agent=${name}`, JSON.stringify({ text: "hello" })],
		["POST", `/conversations?agent=${name}`, "{}"],
		["PATCH", `/models?agent=${name}`, "{}"],
		["PUT", `/git-policy?agent=${name}`, "{}"],
		["DELETE", `/conversations/2?agent=${name}`],
		["POST", `/jobs/any/run?agent=${name}`],
		["POST", "/files/upload", "x"],
		["DELETE", "/files/abc"],
	];
	for (const [method, path, body] of changes) {
		// A "simple" request a form or a fetch can send with no preflight.
		const other = await ask(path, { method, body, headers: { origin: "https://apps.pi.test", "content-type": "text/plain" } });
		expect(other.status, `${method} ${path}`).toBe(403);
		expect(await other.text()).toContain("another origin");
	}
	// So is one from a page with no origin of its own (a sandboxed frame, a file).
	expect((await ask(`/submit?agent=${name}`, { method: "POST", body: JSON.stringify({ text: "hello" }), headers: { origin: "null" } })).status).toBe(403);
	// Nothing was made, and nothing submitted to the main chat.
	expect(((await (await ask(`/conversations?agent=${name}`)).json()) as { conversations: unknown[] }).conversations.filter((each: any) => each.kind === "thread")).toEqual([]);
	expect(((await (await ask(`/inspect?agent=${name}`)).json()) as { submissions: unknown[] }).submissions).toEqual([]);
});

it("takes the app's own requests, and those of programs that say no origin", async () => {
	const name = `origin-own-${crypto.randomUUID()}`;
	const own = await ask(`/conversations?agent=${name}`, { method: "POST", body: JSON.stringify({ kind: "thread" }), headers: { origin: ORIGIN } });
	expect(own.status).toBeLessThan(300);
	const program = await ask(`/conversations?agent=${name}`, { method: "POST", body: JSON.stringify({ kind: "thread" }) });
	expect(program.status).toBeLessThan(300);
	// Reading stays as it was: a page of another origin can send it, and can't read the answer.
	expect((await ask(`/conversations?agent=${name}`, { headers: { origin: "https://apps.pi.test" } })).status).toBe(200);
});

it("leaves what has its own credential alone: a webhook comes from no page of ours", async () => {
	const hook = await worker.fetch(new Request(`${ORIGIN}/github/webhook`, { method: "POST", body: "{}", headers: { origin: "https://github.example" } }), testEnv);
	expect(hook.status).not.toBe(403);
});

it("starts no costly read for a page of another site, which a link or an image there could ask for", async () => {
	for (const path of ["/backup", "/apps/report/pdf"]) {
		for (const site of ["same-site", "cross-site"]) expect((await ask(path, { headers: { "sec-fetch-site": site } })).status, `${path} ${site}`).toBe(403);
		expect((await ask(path, { headers: { "sec-fetch-site": "same-origin" } })).status, path).not.toBe(403);
	}
});
