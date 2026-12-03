import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { RelayFrame } from "../src/runner/protocol.ts";
import { claudeCodeStatus } from "./claude-code.ts";
import { RELAY_RECHECK_MS, RELAY_RETRY_MS, RelayWatch } from "./relay.ts";
import { accountTag, type RelayStatus, relayStatus, signInCheck } from "./server.ts";

let dir: string;
let authPath: string;

beforeEach(async () => {
	// A stand-in for pi's auth file: these tests never touch ~/.pi.
	dir = await mkdtemp(join(tmpdir(), "pi-term-relay-"));
	authPath = join(dir, "auth.json");
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

const model = (provider: string, id: string) => ({ provider, id }) as never;

/** pi's wrapping of a provider's refresh error, as pi-ai's refreshStoredOAuthCredential throws it. */
const refreshError = (message: string, name = "Error") => {
	const cause = Object.assign(new Error(message), { name });
	return Object.assign(new Error(`OAuth refresh failed for openai: ${message}`, { cause }), { name: "ModelsError", code: "oauth" });
};

it("reports each relayed provider's sign-in: ok, signed out, failing when refused, unsure when it couldn't tell", async () => {
	const logged: string[] = [];
	const status = await relayStatus(["openai", "zai", "openai-codex", "kimi"], (line) => logged.push(line), {
		getAuth: async (provider: string) => {
			if (provider === "zai") return undefined;
			if (provider === "openai-codex") throw refreshError('OpenAI Codex token refresh failed (401): {"error":"invalid_grant"}\nresponse body follows');
			if (provider === "kimi") throw refreshError("This operation was aborted due to timeout", "TimeoutError");
			return { type: "oauth" } as never;
		},
		getAvailable: async (provider: string) => [model(provider, "gpt-6.1-sol")] as never,
	} as never);
	expect(status).toEqual({
		models: ["openai/gpt-6.1-sol"],
		signIns: { openai: { state: "ok" }, zai: { state: "signed-out" }, "openai-codex": { state: "failing", reason: "the provider refused the saved sign-in (HTTP 401 invalid_grant)" } },
		unsure: { kimi: "the sign-in check timed out" },
		accounts: {},
	});
	expect(logged).toEqual([
		"not relaying zai: no credential configured in pi",
		"not relaying openai-codex: the provider refused the saved sign-in (HTTP 401 invalid_grant)",
		"could not check kimi's sign-in for now: the sign-in check timed out",
	]);
});

it("never puts the error's text in a sign-in's reason, however short a token in it is", () => {
	// pi-ai's legacy Codex handler puts the whole token response in a malformed-response error.
	const secrets = ["short-secret-token", "rt-abc", "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2ln", "abc.def"];
	const errors = [
		refreshError(`OpenAI Codex token refresh response missing fields: {"access_token":"${secrets[2]}","refresh_token":"short-secret-token"}`),
		refreshError(`OpenAI OAuth token request failed (400): {"refresh_token":"rt-abc","error":"invalid_grant"}`),
		refreshError(`OpenAI OAuth token request failed (503): upstream Bearer abc.def`),
		refreshError("Stored OpenAI OAuth credential does not contain an issued client ID; reconnect ChatGPT"),
		new Error("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:443") }),
		new Error("Credential store modify failed for openai: Lock file is already being held"),
		"x".repeat(300),
	];
	const reasons = errors.map((error) => signInCheck(error).reason);
	for (const reason of reasons) {
		for (const secret of secrets) expect(reason).not.toContain(secret);
		// Fixed words only: a status, invalid_grant, nothing quoted.
		expect(reason).toMatch(/^[a-z' ;(),_-]*(HTTP \d{3}[a-z_ ]*)?\)?$/);
	}
	expect(errors.map((error) => signInCheck(error).passing)).toEqual([true, false, true, false, true, true, true]);
	expect(reasons.slice(1, 4)).toEqual(["the provider refused the saved sign-in (HTTP 400 invalid_grant)", "the provider's server answered HTTP 503", "the saved sign-in can't be used; sign in again"]);
});

/** A watch over a fake check whose answer the test sets, on a clock the test moves. */
function watch(first: RelayStatus) {
	let answer = first;
	let checks = 0;
	let clock = 1_000_000;
	const logged: string[] = [];
	const relay = new RelayWatch(
		authPath,
		async (log) => {
			checks++;
			for (const [provider, signIn] of Object.entries(answer.signIns)) if (signIn.state !== "ok") log(`not relaying ${provider}`);
			return answer;
		},
		(line) => logged.push(line),
		() => clock,
	);
	const sent: RelayFrame[] = [];
	return {
		relay,
		sent,
		logged,
		checks: () => checks,
		answer: (next: RelayStatus) => (answer = next),
		advance: (ms: number) => (clock += ms),
		poll: () => relay.poll((frame) => sent.push(frame)),
	};
}

const OK: RelayStatus = { models: ["openai/gpt-6.1-sol"], signIns: { openai: { state: "ok" } } };
const FAILING: RelayStatus = { models: [], signIns: { openai: { state: "failing", reason: "refresh failed" } } };

it("checks again when pi's auth file changes, and sends a relay frame only when the result changed", async () => {
	await writeFile(authPath, "{}");
	const w = watch(FAILING);
	w.relay.helloSent(await w.relay.refresh());
	expect(w.checks()).toBe(1);
	await w.poll();
	expect(w.checks()).toBe(1); // nothing changed: no check

	// `pi` and /login write the file: checked, and the models come back.
	w.answer(OK);
	await writeFile(authPath, '{"openai":{"type":"oauth"}}');
	await w.poll();
	expect(w.checks()).toBe(2);
	expect(w.sent).toEqual([{ type: "relay", ...OK }]);
	expect(w.relay.current).toEqual(OK);

	// A refresh rewrites the file with the same outcome: checked, nothing sent.
	await writeFile(authPath, '{"openai":{"type":"oauth","refreshed":1}}');
	await w.poll();
	expect(w.checks()).toBe(3);
	expect(w.sent).toHaveLength(1);
});

it("checks again on its timer when the file is unchanged, as a login stops refreshing on its own", async () => {
	await writeFile(authPath, "{}");
	const w = watch(OK);
	w.relay.helloSent(await w.relay.refresh());
	w.answer(FAILING);
	w.advance(RELAY_RECHECK_MS - 1);
	await w.poll();
	expect(w.checks()).toBe(1);
	w.advance(1);
	await w.poll();
	expect(w.checks()).toBe(2);
	expect(w.sent).toEqual([{ type: "relay", ...FAILING }]);
	// A login that stays broken is logged once, not on every check.
	w.advance(RELAY_RECHECK_MS);
	await w.poll();
	expect(w.checks()).toBe(3);
	expect(w.sent).toHaveLength(1);
	expect(w.logged).toEqual(["not relaying openai"]);
});

it("sends nothing while disconnected: the next hello carries the latest", async () => {
	const w = watch(OK);
	w.relay.helloSent(await w.relay.refresh());
	w.relay.disconnected();
	w.answer(FAILING);
	await writeFile(authPath, "{}"); // was missing: a change
	await w.poll();
	expect(w.checks()).toBe(2);
	expect(w.sent).toEqual([]);
	expect(w.relay.current).toEqual(FAILING);
});

it("keeps a provider's last sign-in through a check that couldn't tell, and retries it sooner, backing off", async () => {
	await writeFile(authPath, "{}");
	const w = watch(OK);
	w.relay.helloSent(await w.relay.refresh());
	// A timeout refreshing a login that was fine: still fine, its models still offered, nothing sent.
	const UNSURE: RelayStatus = { models: [], signIns: {}, unsure: { openai: "the sign-in check timed out" } };
	w.answer(UNSURE);
	w.advance(RELAY_RECHECK_MS);
	await w.poll();
	expect(w.checks()).toBe(2);
	expect(w.relay.current).toEqual(OK);
	expect(w.sent).toEqual([]);
	// Tried again after RELAY_RETRY_MS, then twice that, not five minutes.
	w.advance(RELAY_RETRY_MS - 1);
	await w.poll();
	expect(w.checks()).toBe(2);
	w.advance(1);
	await w.poll();
	expect(w.checks()).toBe(3);
	w.advance(RELAY_RETRY_MS);
	await w.poll();
	expect(w.checks()).toBe(3);
	w.advance(RELAY_RETRY_MS);
	await w.poll();
	expect(w.checks()).toBe(4);
	// A refusal is a result: sent, and the timer back to five minutes.
	w.answer(FAILING);
	w.advance(4 * RELAY_RETRY_MS);
	await w.poll();
	expect(w.sent).toEqual([{ type: "relay", ...FAILING }]);
	w.advance(RELAY_RECHECK_MS - 1);
	await w.poll();
	expect(w.checks()).toBe(5);
	// A failing login stays failing through a check that couldn't tell.
	w.answer(UNSURE);
	w.advance(1);
	await w.poll();
	expect(w.relay.current).toEqual(FAILING);
	expect(w.sent).toHaveLength(1);
});

it("reports a provider as unknown when the first check after a restart can't tell, for the server to keep its last", async () => {
	await writeFile(authPath, "{}");
	const w = watch({ models: ["zai/glm-5"], signIns: { zai: { state: "ok" } }, unsure: { openai: "the provider couldn't be reached" } });
	// Not left out: an empty sign-in would replace the failing one the Worker stored before the restart.
	w.relay.helloSent(await w.relay.refresh());
	expect(w.relay.current).toEqual({ models: ["zai/glm-5"], signIns: { zai: { state: "ok" }, openai: { state: "unknown" } } });
	// Still unsure on the retry: nothing new to send.
	w.advance(RELAY_RETRY_MS);
	await w.poll();
	expect(w.sent).toEqual([]);
	// A check that can tell replaces it.
	w.answer(FAILING);
	w.advance(2 * RELAY_RETRY_MS);
	await w.poll();
	expect(w.sent).toEqual([{ type: "relay", ...FAILING }]);
});

/** A ChatGPT login's access token as pi-ai's openai-codex OAuth gets it: a JWT naming the account (unsigned here). */
const chatgptToken = (account: string) => `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.sig`;

it("tags each signed-in provider's account with a hash, never the account id or the token", async () => {
	const status = await relayStatus(["openai", "openai-codex", "zai"], () => {}, {
		getAuth: async (provider: string) => ({ auth: { apiKey: provider === "zai" ? "zai-api-key" : chatgptToken("acct-123") } }) as never,
		getAvailable: async (provider: string) => [model(provider, "m")] as never,
	} as never);
	expect(Object.keys(status.accounts ?? {}).sort()).toEqual(["openai", "openai-codex"]);
	const tag = status.accounts!.openai!;
	expect(tag).toMatch(/^[\w-]{16}$/);
	expect(JSON.stringify(status)).not.toContain("acct-123");
	expect(JSON.stringify(status)).not.toContain(chatgptToken("acct-123"));
	// The same account on another machine has the same tag; another account, another provider, or no JWT has none alike.
	expect(accountTag("openai", chatgptToken("acct-123"))).toBe(tag);
	expect(accountTag("openai", chatgptToken("acct-456"))).not.toBe(tag);
	expect(accountTag("openai-codex", chatgptToken("acct-123"))).not.toBe(tag);
	expect(accountTag("zai", "zai-api-key")).toBeUndefined();
	expect(accountTag("openai", "a.b.c")).toBeUndefined();
});

it("reads Claude Code's state from claude auth status, with the secrets commands don't get left out", async () => {
	const envs: NodeJS.ProcessEnv[] = [];
	const answer = (result: { stdout: string } | { code: string }) => async (env: NodeJS.ProcessEnv) => (envs.push(env), result);
	process.env.PI_TERM_RUNNER_TOKEN_TEST = "secret";
	process.env.ANTHROPIC_API_KEY = "sk-test";
	try {
		expect(await claudeCodeStatus(answer({ stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }) }))).toBe("ok");
		expect(await claudeCodeStatus(answer({ stdout: JSON.stringify({ loggedIn: true, authMethod: "api_key" }) }))).toBe("other");
		expect(await claudeCodeStatus(answer({ stdout: JSON.stringify({ loggedIn: false }) }))).toBe("signed-out");
		expect(await claudeCodeStatus(answer({ code: "ENOENT" }))).toBe("missing");
		// It couldn't tell: the Worker keeps what it was told last.
		expect(await claudeCodeStatus(answer({ code: "ETIMEDOUT" }))).toBeUndefined();
		expect(await claudeCodeStatus(answer({ stdout: "not json" }))).toBeUndefined();
	} finally {
		delete process.env.PI_TERM_RUNNER_TOKEN_TEST;
		delete process.env.ANTHROPIC_API_KEY;
	}
	for (const env of envs) {
		expect(env.PI_TERM_RUNNER_TOKEN_TEST).toBeUndefined();
		expect(env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(env.PATH).toBe(process.env.PATH);
	}
});

it("checks Claude Code with access.jsonc's shellEnv, as the commands' shell exports it", async () => {
	let seen: NodeJS.ProcessEnv | undefined;
	const run = async (env: NodeJS.ProcessEnv) => ((seen = env), { stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }) });
	expect(await claudeCodeStatus(run, { PATH: "/opt/claude/bin:/usr/bin", CLAUDE_CONFIG_DIR: "/Users/me/.claude-work", ANTHROPIC_API_KEY: "sk-shell" })).toBe("ok");
	expect(seen).toMatchObject({ PATH: "/opt/claude/bin:/usr/bin", CLAUDE_CONFIG_DIR: "/Users/me/.claude-work" });
	// The command unsets an API key whatever set it, so the check never counts one.
	expect(seen?.ANTHROPIC_API_KEY).toBeUndefined();
});

it("checks Claude Code on WSL with the PATH commands get, without the Windows folders WSL appends", async () => {
	let seen: NodeJS.ProcessEnv | undefined;
	const run = async (env: NodeJS.ProcessEnv) => ((seen = env), { stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }) });
	const wsl = { drives: ["/mnt/c"], automountRoot: "/mnt" };
	expect(await claudeCodeStatus(run, { PATH: "/home/me/.local/bin:/usr/bin:/mnt/c/Users/me/AppData/Roaming/npm:/mnt/d/tools" }, wsl)).toBe("ok");
	expect(seen?.PATH).toBe("/home/me/.local/bin:/usr/bin");
	// Off WSL the PATH is as given.
	await claudeCodeStatus(run, { PATH: "/usr/bin:/mnt/c/tools" });
	expect(seen?.PATH).toBe("/usr/bin:/mnt/c/tools");
});

it("sends accounts and Claude Code's state when they change, and keeps them through a check that couldn't tell", async () => {
	await writeFile(authPath, "{}");
	const SIGNED: RelayStatus = { ...OK, accounts: { openai: "tag-a" }, claudeCode: "ok" };
	const w = watch(SIGNED);
	w.relay.helloSent(await w.relay.refresh());
	expect(w.relay.current).toEqual(SIGNED);
	// Another account on the same provider: a change.
	w.answer({ ...OK, accounts: { openai: "tag-b" }, claudeCode: "ok" });
	w.advance(RELAY_RECHECK_MS);
	await w.poll();
	expect(w.sent).toEqual([{ type: "relay", ...OK, relayAccounts: { openai: "tag-b" }, claudeCode: "ok" }]);
	// A claude /login elsewhere: Claude Code signed out here is a change too.
	w.answer({ ...OK, accounts: { openai: "tag-b" }, claudeCode: "signed-out" });
	w.advance(RELAY_RECHECK_MS);
	await w.poll();
	expect(w.sent.at(-1)).toMatchObject({ claudeCode: "signed-out" });
	// Neither check could tell: the provider's account and Claude Code's state stay as they were, and nothing is sent.
	w.answer({ models: [], signIns: {}, unsure: { openai: "the sign-in check timed out" }, accounts: {} });
	w.advance(RELAY_RECHECK_MS);
	await w.poll();
	expect(w.relay.current).toEqual({ ...OK, accounts: { openai: "tag-b" }, claudeCode: "signed-out" });
	expect(w.sent).toHaveLength(2);
});
