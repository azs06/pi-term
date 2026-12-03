import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keepUnknown, runnerTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import type { FromRunner, ModelFrame, RunnerHello } from "../src/runner/protocol.ts";
import { relayProvider, relayTiming } from "../src/runner/relay-provider.ts";
import { hello, mintRunnerToken, openRunnerSocket, waitForRunner, waitForRunnerGone } from "./helpers.ts";

/*
 * Relay and claude_code across machines (docs/multi-device.md, PR 3): which machine relays a chat's subscription
 * model, how a machine that just slept is passed over, what the answer and the ledger say, and which machine runs
 * claude_code. The order itself is pinned in test/node/relay-route.test.ts.
 */

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
const CODEX = { provider: "openai-codex", modelId: "gpt-6-sol" };
const CODEX_ID = "openai-codex/gpt-6-sol";
const OPENAI = { provider: "openai", modelId: "gpt-6.1-sol" };
const OPENAI_ID = "openai/gpt-6.1-sol";
const saved = { ...runnerTiming };
const savedRelay = { ...relayTiming };

/** Deps with the faux tools model as the chat's, and Claude as the one fallback, which the test can answer. */
const claude = fauxProvider({ provider: "anthropic", models: [{ id: "claude-sonnet-5-5" }] });
beforeEach(() => {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(claude.provider);
		return { models, model: { provider: "faux", modelId: "tools" }, memory: { settleMs: 0 }, fallbacks: [{ provider: "anthropic", modelId: "claude-sonnet-5-5" }] };
	});
});

afterEach(() => {
	Object.assign(runnerTiming, saved);
	Object.assign(relayTiming, savedRelay);
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function inside<R>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => R | Promise<R>): Promise<R> {
	const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => unknown) => Promise<unknown>;
	return run(stub, fn) as Promise<R>;
}
const kvGet = (stub: DurableObjectStub, key: string) => inside(stub, (_instance, state) => state.storage.kv.get(key));
const kvPut = (stub: DurableObjectStub, key: string, value: unknown) => inside(stub, (_instance, state) => state.storage.kv.put(key, value));
const kvList = (stub: DurableObjectStub, prefix: string) => inside(stub, (_instance, state) => [...state.storage.kv.list({ prefix })].map(([key, value]) => [key, value]));

function codexMessage(text: string, from: string, asked: { provider: string; modelId: string } = CODEX) {
	return {
		...fauxAssistantMessage(text),
		api: asked.provider === "openai-codex" ? "openai-codex-responses" : "openai-responses",
		provider: asked.provider,
		model: asked.modelId,
		responseId: `resp-${from}-${crypto.randomUUID()}`,
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 } },
	};
}

type Relayer = {
	readonly socket: WebSocket;
	readonly send: (frame: FromRunner) => void;
	/** The model requests it was sent. */
	readonly frames: ModelFrame[];
	readonly hostname: string;
	/** Stop answering anything (checks and requests): the machine went to sleep with its socket open. */
	sleep(): void;
};

/**
 * A machine of the user's that relays `models` (a hello that says it answers checks, as runners do now). `answer`:
 * "text" answers each request with "from <id>"; "silent" takes it and never answers (nor any check after it).
 */
async function relayer(stub: DurableObjectStub, runnerId: string, options: { models?: string[]; extra?: Partial<RunnerHello>; answer?: "text" | "silent"; checks?: boolean; token?: string } = {}): Promise<Relayer> {
	const socket = await openRunnerSocket(stub, runnerId, options.token);
	const send = (frame: FromRunner) => (socket.readyState === WebSocket.OPEN ? socket.send(JSON.stringify(frame)) : undefined);
	const frames: ModelFrame[] = [];
	let asleep = false;
	socket.addEventListener("message", (event) => {
		if (asleep || event.data === "pong") return;
		const frame = JSON.parse(event.data as string);
		if (frame.type === "check") return options.checks === false ? undefined : send({ type: "result", id: frame.id, ok: true, value: null });
		if (frame.type === "call") return send({ type: "result", id: frame.id, ok: true, value: { exitCode: 0 } });
		if (frame.type !== "model") return;
		frames.push(frame);
		if (options.answer === "silent") {
			asleep = true;
			return;
		}
		const message = codexMessage(`from ${runnerId}`, runnerId, frame);
		send({ type: "model-event", id: frame.id, event: { type: "start", partial: { ...message, content: [] } } });
		send({ type: "model-event", id: frame.id, event: { type: "done", reason: "stop", message } });
		send({ type: "result", id: frame.id, ok: true, value: null });
	});
	const greeting = hello(runnerId, { models: options.models ?? [CODEX_ID], checks: true, ...options.extra });
	send(greeting);
	await waitForRunner(stub, greeting.hostname);
	return { socket, send, frames, hostname: greeting.hostname, sleep: () => (asleep = true) };
}

/** A machine that went to sleep after saying hello: its stored hello (and account) stays, its socket is gone. */
async function slept(stub: DurableObjectStub, runnerId: string, extra: Partial<RunnerHello> = {}) {
	const m = await relayer(stub, runnerId, { extra });
	m.socket.close(1001, "lid closed");
	await waitForRunnerGone(stub, m.hostname);
}

async function post(stub: DurableObjectStub, path: string, body: unknown) {
	return (await (await stub.fetch(`https://agent${path}`, { method: "POST", body: JSON.stringify(body) })).json()) as any;
}

type Reply = { role: string; provider?: string; content: unknown; relayedBy?: string; fallback?: { requested: string; reasons: string[]; why?: { code: string; machine?: string }[] } };

/** Ask once on the Codex model (or `model`) in the main chat; the settled submission and the last assistant message. */
async function ask(stub: DurableObjectStub, model: { provider: string; modelId: string } = CODEX) {
	await post(stub, "/configure", { model });
	const { submissionId } = await post(stub, "/submit", { text: "hi" });
	const settled = (await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json()) as any;
	const messages = (await (await stub.fetch("https://agent/context")).json()) as Reply[];
	return { settled, reply: messages.findLast((m) => m.role === "assistant") };
}

const machinesOfCalls = (stub: DurableObjectStub) => inside(stub, (_instance, state) => state.storage.sql.exec<{ model: string; machine: string | null }>("SELECT model, machine FROM usage_calls ORDER BY at").toArray());

describe("relay", () => {
	it("one Mac and the cloud: the Mac relays as before, its answers and usage rows name it; asleep, the API chain answers", async () => {
		const stub = agent("relay-one-mac");
		const mac = await relayer(stub, "mac");
		const first = await ask(stub);
		expect(first.settled.status).toBe("done");
		expect(first.reply).toMatchObject({ provider: "openai-codex", relayedBy: "mac" });
		expect(first.reply?.fallback).toBeUndefined();
		expect(mac.frames).toHaveLength(1);
		expect(await machinesOfCalls(stub)).toEqual([{ model: CODEX_ID, machine: "mac" }]);
		// The relay stays with the Mac (one machine: no other could take it).
		const sticky = (await kvList(stub, "relay-by:")) as [string, { runnerId: string }][];
		expect(sticky.map(([, value]) => value.runnerId)).toEqual(["mac"]);

		mac.socket.close(1001, "lid closed");
		await waitForRunnerGone(stub, mac.hostname);
		claude.setResponses([fauxAssistantMessage("Claude, while the Mac sleeps")]);
		const second = await ask(stub);
		expect(second.reply).toMatchObject({ provider: "anthropic" });
		expect(second.reply?.relayedBy).toBeUndefined();
		expect(second.reply?.fallback?.why).toEqual([{ model: CODEX_ID, code: "no-relay" }]);
		expect(second.reply?.fallback?.reasons).toEqual([expect.stringContaining("no connected runner relays it (the Mac may be asleep)")]);
	});

	it("relays through another machine while the primary doesn't, and stays there once the primary relays again", async () => {
		const stub = agent("relay-other-machine");
		const mac = await relayer(stub, "mac", { models: [] });
		const work = await relayer(stub, "work");
		expect((await ask(stub)).reply).toMatchObject({ relayedBy: "work" });
		// The Mac signs in again: the chat keeps the machine it had (its cache and reasoning are on that account).
		mac.send({ type: "relay", models: [CODEX_ID], signIns: {} });
		await sleep(50);
		expect((await ask(stub)).reply).toMatchObject({ relayedBy: "work" });
		expect(mac.frames).toHaveLength(0);
		expect(work.frames).toHaveLength(2);
		// Gone: back to the primary.
		work.socket.close(1001, "lid closed");
		await waitForRunnerGone(stub, work.hostname);
		expect((await ask(stub)).reply).toMatchObject({ relayedBy: "mac" });
	});

	it("starts at the chat's own machine, not the primary, and is independent of where the chat's tools run", async () => {
		const stub = agent("relay-chat-machine");
		const mac = await relayer(stub, "mac");
		const work = await relayer(stub, "work");
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "work", at: Date.now() });
		expect((await ask(stub)).reply).toMatchObject({ relayedBy: "work" });
		// Moved back to the Mac: the relay stays where it was.
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "mac", at: Date.now() });
		expect((await ask(stub)).reply).toMatchObject({ relayedBy: "work" });
		expect(mac.frames).toHaveLength(0);
		expect(work.frames).toHaveLength(2);
	});

	it("prefers a machine on the primary's account when the primary sleeps", async () => {
		const stub = agent("relay-same-account");
		await slept(stub, "mac", { relayAccounts: { "openai-codex": "acct-a" } });
		const work = await relayer(stub, "work", { extra: { relayAccounts: { "openai-codex": "acct-b" } } });
		const linux = await relayer(stub, "linux", { extra: { relayAccounts: { "openai-codex": "acct-a" } } });
		expect((await ask(stub)).reply).toMatchObject({ relayedBy: "linux" });
		expect(work.frames).toHaveLength(0);
		expect(linux.frames).toHaveLength(1);
		// The account is kept with the chat's relay choice.
		const sticky = (await kvList(stub, "relay-by:")) as [string, { runnerId: string; account?: string }][];
		expect(sticky.map(([, value]) => value)).toEqual([expect.objectContaining({ runnerId: "linux", account: "acct-a" })]);
	});

	it("never relays through a Restricted machine", async () => {
		const stub = agent("relay-restricted-other");
		const token = await mintRunnerToken(stub, "office", { preset: "restricted" });
		const office = await relayer(stub, "office", { token });
		await relayer(stub, "mac", { models: [] });
		claude.setResponses([fauxAssistantMessage("Claude")]);
		const { reply } = await ask(stub);
		expect(reply).toMatchObject({ provider: "anthropic" });
		expect(office.frames).toHaveLength(0);
	});

	it("passes over a machine that looks connected but doesn't answer its check, within seconds", async () => {
		runnerTiming.freshMs = 0;
		runnerTiming.answerMs = 200;
		const stub = agent("relay-fast-fail-check");
		const mac = await relayer(stub, "mac", { checks: false });
		const work = await relayer(stub, "work");
		const started = Date.now();
		const { reply } = await ask(stub);
		expect(reply).toMatchObject({ relayedBy: "work" });
		expect(reply?.fallback).toBeUndefined();
		expect(mac.frames).toHaveLength(0);
		expect(work.frames).toHaveLength(1);
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	it("gives up on a machine that took the request and went silent, and says why on the fallback's answer", async () => {
		runnerTiming.freshMs = 0;
		runnerTiming.answerMs = 200;
		relayTiming.firstEventMs = 150;
		const stub = agent("relay-fast-fail-timeout");
		const mac = await relayer(stub, "mac", { answer: "silent" });
		claude.setResponses([fauxAssistantMessage("Claude, the Mac went quiet")]);
		const started = Date.now();
		const { reply } = await ask(stub);
		expect(mac.frames).toHaveLength(1);
		expect(reply).toMatchObject({ provider: "anthropic" });
		expect(reply?.fallback?.why).toEqual([expect.objectContaining({ model: CODEX_ID, code: "timeout", machine: "mac" })]);
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	it("names the relay as working if any machine that may relay is signed in, and keeps a lone Mac's report as it was", async () => {
		const stub = agent("relay-sign-ins");
		const failing = { openai: { state: "failing" as const, reason: "refresh refused" } };
		await relayer(stub, "mac", { models: [], extra: { signIns: failing } });
		const signInOf = async () => ((await inside(stub, (instance) => instance.modelChoices())) as { value: string; signIn?: { state: string } }[]).find((c) => c.value === "openai/gpt-6.1-sol")?.signIn;
		expect(await signInOf()).toEqual(failing.openai);
		await relayer(stub, "work", { extra: { signIns: { openai: { state: "ok" } } } });
		expect(await signInOf()).toEqual({ state: "ok" });
	});

	it("keeps the hello's accounts and Claude Code state, sanitized, and takes them from a relay frame", async () => {
		const stub = agent("relay-hello-fields");
		const mac = await relayer(stub, "mac", { extra: { relayAccounts: { "openai-codex": "acct-a", "bad provider!": "x", openai: "<script>" }, claudeCode: "nonsense" as never } });
		const stored = (await kvGet(stub, "runner-hello:mac")) as RunnerHello;
		expect(stored.relayAccounts).toEqual({ "openai-codex": "acct-a" });
		expect(stored.claudeCode).toBeUndefined();
		mac.send({ type: "relay", models: [CODEX_ID], signIns: {}, relayAccounts: { "openai-codex": "acct-b" }, claudeCode: "ok" });
		await sleep(50);
		expect(await kvGet(stub, "runner-hello:mac")).toMatchObject({ relayAccounts: { "openai-codex": "acct-b" }, claudeCode: "ok" });
		// A frame from a runner too old to send them keeps them.
		mac.send({ type: "relay", models: [CODEX_ID], signIns: {} });
		await sleep(50);
		expect(await kvGet(stub, "runner-hello:mac")).toMatchObject({ relayAccounts: { "openai-codex": "acct-b" }, claudeCode: "ok" });
	});

	it("counts any machine that may relay as serving the model, for an agent set to wait while the Mac sleeps", async () => {
		const stub = agent("relay-serves");
		const serves = () => inside(stub, (instance) => instance.relayServes(CODEX));
		await relayer(stub, "office", { token: await mintRunnerToken(stub, "office", { preset: "restricted" }) });
		expect(await serves()).toBe(false);
		await relayer(stub, "work");
		expect(await serves()).toBe(true);
	});

	it("never takes a Restricted machine's sign-in as the relay's, since it never relays", async () => {
		const stub = agent("relay-sign-ins-restricted");
		const signInOf = async () => ((await inside(stub, (instance) => instance.modelChoices())) as { value: string; signIn?: { state: string } }[]).find((c) => c.value === OPENAI_ID)?.signIn;
		await relayer(stub, "mac", { models: [], extra: { signIns: {} } });
		await relayer(stub, "office", { token: await mintRunnerToken(stub, "office", { preset: "restricted" }), extra: { signIns: { openai: { state: "ok" } } } });
		expect(await signInOf()).toBeUndefined();
	});

	it("keeps a chat's relay machine per provider: a turn on another provider doesn't move it", async () => {
		const stub = agent("relay-sticky-provider");
		const mac = await relayer(stub, "mac", { models: [OPENAI_ID] });
		const work = await relayer(stub, "work", { models: [CODEX_ID, OPENAI_ID] });
		// Only the work laptop relays Codex; the chat's own machine (the Mac) still relays OpenAI.
		expect((await ask(stub)).reply).toMatchObject({ relayedBy: "work" });
		expect((await ask(stub, OPENAI)).reply).toMatchObject({ relayedBy: "mac" });
		expect(mac.frames).toHaveLength(1);
		expect(work.frames).toHaveLength(1);
	});

	it("matches the account per provider: another provider's account tag never decides", async () => {
		const stub = agent("relay-sticky-account-provider");
		const mac = await relayer(stub, "mac", { models: [CODEX_ID, OPENAI_ID], extra: { relayAccounts: { "openai-codex": "codex-a", openai: "openai-a" } } });
		expect((await ask(stub)).reply).toMatchObject({ relayedBy: "mac" });
		mac.socket.close(1001, "lid closed");
		await waitForRunnerGone(stub, mac.hostname);
		await relayer(stub, "work", { models: [OPENAI_ID], extra: { relayAccounts: { openai: "openai-b" } } });
		await relayer(stub, "linux", { models: [OPENAI_ID], extra: { relayAccounts: { openai: "openai-a" } } });
		// On OpenAI the chat has no relay yet: the Mac's OpenAI account decides, not its Codex one.
		expect((await ask(stub, OPENAI)).reply).toMatchObject({ relayedBy: "linux" });
	});

	it("keeps a machine's Claude Code state through a restart whose check couldn't tell", () => {
		const stored = hello("work", { claudeCode: "ok", signIns: { openai: { state: "ok" } } });
		expect(keepUnknown(stored, hello("work", { signIns: { openai: { state: "unknown" } } })).claudeCode).toBe("ok");
		expect(keepUnknown(stored, hello("work", { signIns: { openai: { state: "ok" } } })).claudeCode).toBe("ok");
		expect(keepUnknown(stored, hello("work", { signIns: {}, claudeCode: "signed-out" })).claudeCode).toBe("signed-out");
		expect(keepUnknown(undefined, hello("work", { signIns: {} })).claudeCode).toBeUndefined();
	});

	it("drops a chat's relay machine and a session's machine gone unused for a month, in the daily upkeep", async () => {
		const stub = agent("relay-upkeep");
		const old = Date.now() - 31 * 24 * 3_600_000;
		await inside(stub, async (_instance, state) => {
			const kv = state.storage.kv;
			kv.put("relay-by:old:openai", { runnerId: "work", at: old });
			kv.put("relay-by:new:openai", { runnerId: "work", at: Date.now() });
			kv.put("claude-session:old", { runnerId: "work", at: old });
			kv.put("claude-session:new", { runnerId: "work", at: Date.now() });
			kv.delete("upkeep-done");
			await state.storage.setAlarm(Date.now() + 3_600_000);
		});
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect((await kvList(stub, "relay-by:")).map(([key]) => key)).toEqual(["relay-by:new:openai"]);
		expect((await kvList(stub, "claude-session:")).map(([key]) => key)).toEqual(["claude-session:new"]);
	});

	it("forgets a removed machine as a chat's relay", async () => {
		const stub = agent("relay-revoke");
		await relayer(stub, "mac", { models: [] });
		await relayer(stub, "work");
		expect((await ask(stub)).reply).toMatchObject({ relayedBy: "work" });
		expect(await kvList(stub, "relay-by:")).toHaveLength(1);
		await stub.fetch("https://agent/runner-tokens?runner=work", { method: "DELETE" });
		expect(await kvList(stub, "relay-by:")).toHaveLength(0);
	});
});

const mark = (event: object) => `@@PI ${JSON.stringify(event)}\n`;

/** A machine whose exec answers as Claude Code would: a result, and the session it ran. Records the commands it got. */
async function coder(stub: DurableObjectStub, runnerId: string, options: { claudeCode?: RunnerHello["claudeCode"]; token?: string; session?: string; fail?: string } = {}) {
	const socket = await openRunnerSocket(stub, runnerId, options.token);
	const send = (frame: FromRunner) => (socket.readyState === WebSocket.OPEN ? socket.send(JSON.stringify(frame)) : undefined);
	const commands: string[] = [];
	let asleep = false;
	socket.addEventListener("message", (event) => {
		if (asleep || event.data === "pong") return;
		const frame = JSON.parse(event.data as string);
		if (frame.type === "check") return send({ type: "result", id: frame.id, ok: true, value: null });
		if (frame.type !== "call") return;
		if (frame.method !== "exec") return send({ type: "result", id: frame.id, ok: true, value: null });
		commands.push(String(frame.args[0]));
		// The command's own login check failed there (the script's text).
		if (options.fail !== undefined) {
			send({ type: "output", id: frame.id, text: mark({ t: "fail", why: options.fail }) });
			return send({ type: "result", id: frame.id, ok: true, value: { exitCode: 4 } });
		}
		const session = options.session ?? `s-${runnerId}`;
		send({ type: "output", id: frame.id, text: mark({ t: "init", session }) + mark({ t: "result", isError: false, text: `done on ${runnerId}`, session, turns: 1, denials: [] }) });
		send({ type: "result", id: frame.id, ok: true, value: { exitCode: 0 } });
	});
	const greeting = hello(runnerId, { checks: true, defaultCwd: `/Users/${runnerId}`, access: { folders: [{ path: "~", access: "read-write" }] }, ...(options.claudeCode && { claudeCode: options.claudeCode }) });
	send(greeting);
	await waitForRunner(stub, greeting.hostname);
	/** Stop answering anything: the machine slept with its socket still open, so only a check finds it gone. */
	return { socket, commands, hostname: greeting.hostname, sleep: () => (asleep = true) };
}

type Card = { id: string; what?: string; detail?: string; runnerId?: string; untrusted?: true };
const pending = async (stub: DurableObjectStub) => ((await (await stub.fetch("https://agent/approvals")).json()) as { pending: Card[] }).pending;
async function cardFor(stub: DurableObjectStub, match: (card: Card) => boolean): Promise<Card> {
	for (let i = 0; i < 500; i++) {
		const found = (await pending(stub)).find(match);
		if (found !== undefined) return found;
		await sleep(10);
	}
	throw new Error("no such card was asked");
}
const answerCard = (stub: DurableObjectStub, id: string, approve: boolean) => stub.fetch(`https://agent/approvals/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ approve }) });
const approvalIds = (stub: DurableObjectStub) => inside<string[]>(stub, (_instance, state) => [...state.storage.kv.list({ prefix: "approval:" })].map(([key]) => key.slice("approval:".length)));

/**
 * One claude_code call in the main chat; the tool result the model saw. `card`: the call runs on a machine that is
 * neither the chat's nor the primary, so the user is asked first, and approves or denies it.
 */
async function claudeCode(stub: DurableObjectStub, args: Record<string, string>, card?: "approve" | "deny") {
	let seen: { content: { text?: string }[]; isError?: boolean } | undefined;
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("claude_code", { task: "fix it", ...args })], { stopReason: "toolUse" }),
		(context) => {
			seen = (context.messages as { role: string }[]).findLast((m) => m.role === "toolResult") as typeof seen;
			return fauxAssistantMessage("done");
		},
	]);
	const { submissionId } = await post(stub, "/submit", { text: "go" });
	const settled = stub.fetch(`https://agent/wait?submission=${submissionId}`);
	const asked = card === undefined ? undefined : await cardFor(stub, (c) => c.id.startsWith("claude-code-machine:"));
	if (asked !== undefined) await answerCard(stub, asked.id, card === "approve");
	await settled;
	return { text: seen?.content.map((c) => c.text ?? "").join("") ?? "", isError: seen?.isError === true, card: asked };
}

describe("claude_code across machines", () => {
	it("runs on the chat's machine first, then the primary, and names the machine with several", async () => {
		const stub = agent("claude-chat-machine");
		const mac = await coder(stub, "mac", { claudeCode: "ok" });
		const work = await coder(stub, "work", { claudeCode: "ok" });
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "work", at: Date.now() });
		const onWork = await claudeCode(stub, {});
		expect(onWork.isError).toBe(false);
		expect(onWork.text).toContain('on "work-host"');
		expect(work.commands).toHaveLength(1);
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "cloud", at: Date.now() });
		// A chat on the cloud machine: the primary (never the cloud machine).
		expect((await claudeCode(stub, {})).isError).toBe(false);
		expect(mac.commands).toHaveLength(1);
	});

	it("runs only where it is told, and never on the cloud machine or a Restricted one", async () => {
		const stub = agent("claude-named");
		const mac = await coder(stub, "mac", { claudeCode: "ok" });
		const work = await coder(stub, "work", { claudeCode: "ok" });
		await coder(stub, "office", { claudeCode: "ok", token: await mintRunnerToken(stub, "office", { preset: "restricted" }) });
		expect((await claudeCode(stub, { machine: "work-host" }, "approve")).isError).toBe(false);
		expect(work.commands).toHaveLength(1);
		const cloud = await claudeCode(stub, { machine: "cloud" });
		expect(cloud).toMatchObject({ isError: true, text: expect.stringContaining("never runs on the cloud machine") });
		const office = await claudeCode(stub, { machine: "office" });
		expect(office).toMatchObject({ isError: true, text: expect.stringContaining("Restricted") });
		expect((await claudeCode(stub, { machine: "nowhere" })).text).toContain('No machine of the user\'s is called "nowhere"');
		expect(mac.commands).toHaveLength(0);
	});

	it("passes over a machine signed out of Claude Code for one that is signed in, and says why for another named", async () => {
		const stub = agent("claude-signed-in");
		const mac = await coder(stub, "mac", { claudeCode: "signed-out" });
		const work = await coder(stub, "work", { claudeCode: "ok" });
		const linux = await coder(stub, "linux", { claudeCode: "signed-out" });
		expect((await claudeCode(stub, {}, "approve")).isError).toBe(false);
		expect(mac.commands).toHaveLength(0);
		expect(work.commands).toHaveLength(1);
		// Named, a machine that is neither the chat's nor the primary says why it can't, with no card.
		const named = await claudeCode(stub, { machine: "linux" });
		expect(named).toMatchObject({ isError: true, text: expect.stringContaining("is not signed in"), card: undefined });
		expect(linux.commands).toHaveLength(0);
		// The primary named is tried: its hello may be minutes old, and its command checks the login live.
		expect((await claudeCode(stub, { machine: "mac" })).isError).toBe(false);
		expect(mac.commands).toHaveLength(1);
	});

	it("resumes a session on the machine it ran on, and fails while that machine sleeps", async () => {
		// Every use checks the machine (a link takes these timings when it is made).
		runnerTiming.freshMs = 0;
		runnerTiming.answerMs = 200;
		const stub = agent("claude-resume");
		const mac = await coder(stub, "mac", { claudeCode: "ok" });
		const work = await coder(stub, "work", { claudeCode: "ok", session: "sess-1" });
		expect((await claudeCode(stub, { machine: "work" }, "approve")).isError).toBe(false);
		expect(await kvGet(stub, "claude-session:sess-1")).toMatchObject({ runnerId: "work" });
		// The chat is on the Mac, and the Mac is named: the resume still goes to the session's machine, asked again.
		const resumed = await claudeCode(stub, { resume: "sess-1", machine: "mac" }, "approve");
		expect(resumed.isError).toBe(false);
		expect(work.commands).toHaveLength(2);
		expect(work.commands[1]).toContain("--resume 'sess-1'");
		// It just slept: it still looks connected, and its check finds it gone.
		work.sleep();
		const asleep = await claudeCode(stub, { resume: "sess-1" });
		expect(asleep).toMatchObject({ isError: true, text: expect.stringContaining("can be resumed only there") });
		expect(mac.commands).toHaveLength(0);
	});

	it("asks the user before running on a machine that is neither the chat's nor the primary, as a move there does", async () => {
		const stub = agent("claude-card");
		const mac = await coder(stub, "mac", { claudeCode: "ok" });
		const work = await coder(stub, "work", { claudeCode: "ok" });
		const denied = await claudeCode(stub, { machine: "work" }, "deny");
		expect(denied.card).toMatchObject({ what: "Run Claude Code on work-host?", runnerId: "work" });
		expect(denied).toMatchObject({ isError: true, text: expect.stringContaining("The user said no") });
		expect(work.commands).toHaveLength(0);
		const approved = await claudeCode(stub, { machine: "work" }, "approve");
		expect(approved.isError).toBe(false);
		expect(work.commands).toHaveLength(1);
		// The primary, and the chat's own machine, need no card.
		expect((await claudeCode(stub, { machine: "primary" })).isError).toBe(false);
		expect(mac.commands).toHaveLength(1);
		await kvPut(stub, "machine-pref", { kind: "pin", machine: "work", at: Date.now() });
		expect((await claudeCode(stub, {})).isError).toBe(false);
		expect(work.commands).toHaveLength(2);
		expect((await approvalIds(stub)).sort()).toEqual([denied.card!.id, approved.card!.id].sort());
	});

	it("runs only on the chat's machine or the primary in a run nobody can be asked in, and an untrusted run's card says so", async () => {
		const stub = agent("claude-card-unasked");
		await coder(stub, "mac", { claudeCode: "ok" });
		const work = await coder(stub, "work", { claudeCode: "ok" });
		const tried = (overrides: Record<string, () => Promise<boolean>>) =>
			inside<({ error: string } | { runnerId: string })[]>(stub, async (instance) => {
				Object.assign(instance, overrides);
				try {
					const choose = async (asked: object, task: string) => {
						const access = await instance.claudeCodeMachine(1, asked, BACKGROUND_CONTEXT, task);
						return "error" in access ? access : { runnerId: access.runnerId };
					};
					return [await choose({ machine: "work" }, "7"), await choose({}, "8")];
				} finally {
					for (const key of Object.keys(overrides)) delete instance[key];
				}
			});
		const [watchElsewhere, watchHere] = await tried({ watchWoken: async () => true });
		expect(watchElsewhere).toMatchObject({ error: expect.stringContaining("an integration's watch woke") });
		expect(watchHere).toEqual({ runnerId: "mac" });
		const [scheduledElsewhere] = await tried({ unattended: async () => true });
		expect(scheduledElsewhere).toMatchObject({ error: expect.stringContaining("scheduled") });
		expect(await approvalIds(stub)).toEqual([]);
		expect(work.commands).toHaveLength(0);

		await inside(stub, (instance) => {
			instance.untrusted = async () => true;
		});
		const asked = await claudeCode(stub, { machine: "work" }, "deny");
		expect(asked.card?.untrusted).toBe(true);
		expect(work.commands).toHaveLength(0);
	});

	it("resumes a session from before machines were recorded on the Mac, and says one from a removed machine can't be", async () => {
		const stub = agent("claude-resume-legacy");
		const mac = await coder(stub, "mac", { claudeCode: "ok" });
		const work = await coder(stub, "work", { claudeCode: "ok", session: "sess-w" });
		expect((await claudeCode(stub, { resume: "sess-old" })).isError).toBe(false);
		expect(mac.commands).toHaveLength(1);
		expect(mac.commands[0]).toContain("--resume 'sess-old'");
		expect((await claudeCode(stub, { machine: "work" }, "approve")).isError).toBe(false);
		await stub.fetch("https://agent/runner-tokens?runner=work", { method: "DELETE" });
		const gone = await claudeCode(stub, { resume: "sess-w" });
		expect(gone).toMatchObject({ isError: true, text: expect.stringContaining("no longer paired") });
		expect(work.commands).toHaveLength(1);
	});
});

describe("claude_code across machines, third review", () => {
	it("goes on to the primary when the user says no to another machine, rather than not running at all", async () => {
		const stub = agent("claude-denied-then-primary");
		// The primary's hello says signed out (it may be minutes old), so the signed-in work laptop is tried first, on a card.
		const mac = await coder(stub, "mac", { claudeCode: "signed-out" });
		const work = await coder(stub, "work", { claudeCode: "ok" });
		const ran = await claudeCode(stub, {}, "deny");
		expect(ran.card?.runnerId).toBe("work");
		expect(work.commands).toHaveLength(0);
		expect(mac.commands).toHaveLength(1);
		expect(ran.isError).toBe(false);
		// Named, the no is the answer.
		const named = await claudeCode(stub, { machine: "work" }, "deny");
		expect(named).toMatchObject({ isError: true, text: expect.stringContaining("The user said no") });
		expect(mac.commands).toHaveLength(1);
	});
});

describe("claude_code across machines, second review", () => {
	it("asks before running on a machine a fallback card only offers, though that card waits in the same turn", async () => {
		const stub = agent("claude-pending-fallback");
		const mac = await coder(stub, "mac", { claudeCode: "ok" });
		mac.socket.close(1001, "lid closed");
		await waitForRunnerGone(stub, mac.hostname);
		const work = await coder(stub, "work", { claudeCode: "ok" });
		// One turn, two calls run side by side: bash asks "Use work-host?", and claude_code reads the chat's machine meanwhile.
		faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "make" }), fauxToolCall("claude_code", { task: "fix it" })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
		const { submissionId } = await post(stub, "/submit", { text: "go" });
		const settled = stub.fetch(`https://agent/wait?submission=${submissionId}`);
		const fallback = await cardFor(stub, (c) => c.id.startsWith("machine-fallback:"));
		expect(await kvGet(stub, "machine-pref")).toMatchObject({ kind: "pending", machine: "work" });
		const asked = await cardFor(stub, (c) => c.id.startsWith("claude-code-machine:"));
		expect(asked.runnerId).toBe("work");
		const claudeRan = () => work.commands.some((command) => command.includes("pi-term-claude-"));
		expect(claudeRan()).toBe(false);
		await answerCard(stub, asked.id, false);
		await answerCard(stub, fallback.id, true);
		await settled;
		// Only bash ran there, on the user's say-so; Claude Code never did.
		expect(work.commands).toContain("make");
		expect(claudeRan()).toBe(false);
	});

	it("still counts a fallback the user approved as the chat's machine: no second card", async () => {
		const stub = agent("claude-approved-fallback");
		await coder(stub, "mac", { claudeCode: "ok" }).then(async (mac) => {
			mac.socket.close(1001, "lid closed");
			await waitForRunnerGone(stub, mac.hostname);
		});
		const work = await coder(stub, "work", { claudeCode: "ok" });
		await kvPut(stub, "machine-pref", { kind: "fallback", machine: "work", from: "mac", since: Date.now(), usedAt: Date.now() });
		const ran = await claudeCode(stub, {});
		expect(ran).toMatchObject({ isError: false, card: undefined });
		expect(work.commands).toHaveLength(1);
	});

	it("one Mac whose hello says Claude Code isn't signed in: the command still goes there and checks the login itself, as before", async () => {
		const stub = agent("claude-one-mac-stale");
		const mac = await coder(stub, "mac", { claudeCode: "signed-out" });
		expect(await claudeCode(stub, {})).toMatchObject({ isError: false, card: undefined });
		expect(mac.commands).toHaveLength(1);
		const resumed = await claudeCode(stub, { resume: "s-mac" });
		expect(resumed.isError).toBe(false);
		expect(mac.commands).toHaveLength(2);
	});

	it("says which machine's login failed: the Mac with one, the machine's name with several", async () => {
		const why = "Claude Code on the Mac is not signed in; run claude, then /login, on the Mac";
		const one = agent("claude-fail-one");
		await coder(one, "mac", { fail: why });
		expect((await claudeCode(one, {})).text).toBe(`Claude Code could not run: ${why}.`);
		const several = agent("claude-fail-several");
		await coder(several, "mac", { claudeCode: "ok" });
		await coder(several, "work", { claudeCode: "ok", fail: why });
		await kvPut(several, "machine-pref", { kind: "pin", machine: "work", at: Date.now() });
		const failed = await claudeCode(several, {});
		expect(failed.text).toBe('Claude Code could not run: Claude Code on "work-host" is not signed in; run claude, then /login, on "work-host".');
	});

	it("checks the machine again once the user approves: made Restricted, or gone to sleep, while the card waited", async () => {
		runnerTiming.freshMs = 0;
		runnerTiming.answerMs = 200;
		const stub = agent("claude-card-recheck");
		await coder(stub, "mac", { claudeCode: "ok" });
		const work = await coder(stub, "work", { claudeCode: "ok" });
		const linux = await coder(stub, "linux", { claudeCode: "ok" });
		const call = async (machine: string, meanwhile: () => unknown) => {
			let seen: { content: { text?: string }[] } | undefined;
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("claude_code", { task: "fix it", machine })], { stopReason: "toolUse" }),
				(context) => {
					seen = (context.messages as { role: string }[]).findLast((m) => m.role === "toolResult") as typeof seen;
					return fauxAssistantMessage("done");
				},
			]);
			const { submissionId } = await post(stub, "/submit", { text: "go" });
			const settled = stub.fetch(`https://agent/wait?submission=${submissionId}`);
			const card = await cardFor(stub, (c) => c.id.startsWith("claude-code-machine:") && c.runnerId === machine);
			await meanwhile();
			await answerCard(stub, card.id, true);
			await settled;
			return seen?.content.map((c) => c.text ?? "").join("") ?? "";
		};
		const restricted = await call("work", () => stub.fetch("https://agent/runner-tokens", { method: "PATCH", body: JSON.stringify({ runnerId: "work", preset: "restricted" }) }));
		expect(restricted).toContain("was made Restricted while the user decided");
		expect(work.commands).toHaveLength(0);
		const slept = await call("linux", () => linux.sleep());
		expect(slept).toContain("went offline (asleep or disconnected) while the user decided");
		expect(linux.commands).toHaveLength(0);
	});

	it("withdraws its card when the run is stopped while it waits, and the card says what Claude Code would do and where", async () => {
		const stub = agent("claude-card-stop");
		await coder(stub, "mac", { claudeCode: "ok" });
		const work = await coder(stub, "work", { claudeCode: "ok" });
		faux.setResponses([fauxAssistantMessage([fauxToolCall("claude_code", { task: "Rename the   config\nloader", folder: "~/src/app", machine: "work" })], { stopReason: "toolUse" }), fauxAssistantMessage("stopped")]);
		const { submissionId } = await post(stub, "/submit", { text: "go" });
		const settled = stub.fetch(`https://agent/wait?submission=${submissionId}`);
		const card = await cardFor(stub, (c) => c.id.startsWith("claude-code-machine:"));
		expect(card.detail).toContain("in ~/src/app (within the folders the agent may use there)");
		expect(card.detail).toContain("The task: Rename the config loader");
		await inside(stub, async (instance) => (await instance.harness.conversation(1, BACKGROUND_CONTEXT)).abort(BACKGROUND_CONTEXT));
		await settled;
		for (let i = 0; i < 100 && (await pending(stub)).some((c) => c.id === card.id); i++) await sleep(10);
		expect((await pending(stub)).map((c) => c.id)).not.toContain(card.id);
		expect(await kvGet(stub, `approval:${card.id}`)).toMatchObject({ decision: "denied" });
		expect(work.commands).toHaveLength(0);
	});

	it("refuses a resume that can't be a session id, and records no session a machine names oddly", async () => {
		const stub = agent("claude-session-ids");
		const mac = await coder(stub, "mac", { claudeCode: "ok", session: "x".repeat(3000) });
		const odd = await claudeCode(stub, { resume: "y".repeat(3000) });
		expect(odd).toMatchObject({ isError: true, text: expect.stringContaining("is not a Claude Code session id") });
		expect(mac.commands).toHaveLength(0);
		const ran = await claudeCode(stub, {});
		expect(ran.isError).toBe(false);
		expect(ran.text).not.toContain("Session:");
		expect(await kvList(stub, "claude-session:")).toEqual([]);
	});
});

describe("relayProvider", () => {
	const model = { id: "gpt-6-sol", name: "GPT", api: "openai-codex-responses", provider: "openai-codex", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 } as any;
	/** A fallback that answers at once, counting its uses. */
	const standIn = (used: { n: number }) => () => {
		used.n++;
		const stream = createAssistantMessageEventStream();
		const message = { ...fauxAssistantMessage("Claude"), provider: "anthropic", model: "claude-sonnet-5-5" } as any;
		queueMicrotask(() => {
			stream.push({ type: "done", reason: "stop", message });
			stream.end(message);
		});
		return stream;
	};

	it("stops when the request is aborted, even while a machine's check waits, and tries nothing after it", async () => {
		const used = { n: 0 };
		let checks = 0;
		let requests = 0;
		// A machine that just slept: its check gives up after a while. The next one would answer.
		const asleep = { alive: true, check: () => (checks++, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300))), model: async () => (requests++, { ok: true, value: null }) };
		const awake = { alive: true, check: async () => (checks++, true), model: async () => (requests++, { ok: true, value: null }) };
		const provider = relayProvider({ providerId: "openai-codex", name: "ChatGPT", models: [model], hops: () => [{ runnerId: "mac", link: asleep as any }, { runnerId: "work", link: awake as any }], fallbacks: [standIn(used)] });
		const end = async (signal: AbortSignal) => {
			let last: any;
			for await (const event of provider.streamSimple(model, { messages: [] } as any, { signal })) last = event;
			return last;
		};
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 20);
		const started = Date.now();
		expect(await end(controller.signal)).toMatchObject({ type: "error", reason: "aborted", error: { stopReason: "aborted" } });
		expect(Date.now() - started).toBeLessThan(250);
		expect({ checks, requests, fallbacks: used.n }).toEqual({ checks: 1, requests: 0, fallbacks: 0 });
		// Aborted before it began: no machine is even checked.
		expect(await end(AbortSignal.abort())).toMatchObject({ type: "error", reason: "aborted" });
		expect({ checks, requests, fallbacks: used.n }).toEqual({ checks: 1, requests: 0, fallbacks: 0 });
	});

	it("says a machine that went quiet timed out, though its request settles before its check does", async () => {
		relayTiming.firstEventMs = 10;
		const used = { n: 0 };
		let settle: (settled: unknown) => void = () => {};
		// Giving up on the machine settles its request first, then its check (RunnerLink.check's giveUp).
		const quiet: any = {
			alive: true,
			check: async (freshMs?: number) => {
				if (freshMs !== 0) return true;
				quiet.alive = false;
				settle({ ok: false, error: { message: "no answer to a check" } });
				await sleep(30);
				return false;
			},
			model: () => new Promise((resolve) => (settle = resolve)),
		};
		const provider = relayProvider({ providerId: "openai-codex", name: "ChatGPT", models: [model], hops: () => [{ runnerId: "mac", link: quiet }], fallbacks: [standIn(used)] });
		let done: any;
		for await (const event of provider.streamSimple(model, { messages: [] } as any)) if (event.type === "done") done = event.message;
		expect(used.n).toBe(1);
		expect(done.fallback.why).toEqual([expect.objectContaining({ code: "timeout", machine: "mac" })]);
	});
});
