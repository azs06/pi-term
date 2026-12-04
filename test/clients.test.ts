import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { ServerToClient } from "../src/clients.ts";
import { watchEvents } from "../src/conversations/events.ts";
import type { FromRunner } from "../src/runner/protocol.ts";
// @ts-expect-error plain JS module shared with the browser
import { answerPath, emptyState, reduce, transcript } from "../public/app/state.js";
import { openRunnerSocket, waitForRunner, waitForRunnerGone } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }], tokensPerSecond: 60 });

beforeEach(() => {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "chat" } };
	});
});

/** A client socket that records every message and can wait for one matching a predicate. */
async function openClient(stub: DurableObjectStub, query = "") {
	const response = await stub.fetch(`https://agent/client${query}`, { headers: { upgrade: "websocket" } });
	const socket = response.webSocket!;
	socket.accept();
	const received: ServerToClient[] = [];
	const waiters: { match: (m: ServerToClient) => boolean; resolve: (m: ServerToClient) => void }[] = [];
	socket.addEventListener("message", (event) => {
		const message = JSON.parse(event.data as string) as ServerToClient;
		received.push(message);
		for (const waiter of [...waiters]) {
			if (waiter.match(message)) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve(message);
			}
		}
	});
	const next = (match: (m: ServerToClient) => boolean) =>
		new Promise<ServerToClient>((resolve) => {
			const seen = received.find(match);
			if (seen) resolve(seen);
			else waiters.push({ match, resolve });
		});
	return { socket, received, next, send: (message: unknown) => socket.send(JSON.stringify(message)) };
}

const hasEvent = (type: string) => (m: ServerToClient) => m.type === "events" && m.events.some((e) => e.type === type);

it("streams a run to a connected client, and a late joiner gets it in its snapshot", async () => {
	faux.setResponses([fauxAssistantMessage(`Hello there, streamed. ${"More words arrive in pieces. ".repeat(8)}`)]);
	const stub = env.AGENT.get(env.AGENT.idFromName("clients"));
	const client = await openClient(stub);

	const first = await client.next((m) => m.type === "snapshot");
	expect(first.type === "snapshot" && first.snapshot.entries).toEqual([]);
	expect(first.type === "snapshot" && first.runners).toEqual([]);

	client.send({ type: "submit", text: "hi", requestId: "c1" });
	const ack = await client.next((m) => m.type === "ack");
	// Placed in an idle chat: the ack says so and names its entry (the app takes its own copy off by them).
	expect(ack).toMatchObject({ type: "ack", requestId: "c1", submissionId: expect.any(Number), status: "placed", entry: expect.any(Number) });
	await client.next(hasEvent("run_end"));
	// Replayed after the run (a reconnect): the same submission, now answered, with no events to say so.
	client.send({ type: "submit", text: "hi", requestId: "c1" });
	const replayed = await client.next((m) => m.type === "ack" && m !== ack);
	expect(replayed).toMatchObject({ submissionId: ack.type === "ack" ? ack.submissionId : -1, status: "done", entry: ack.type === "ack" ? ack.entry : -1 });

	const types = client.received.flatMap((m) => (m.type === "events" ? m.events.map((e) => e.type) : []));
	expect(types).toContain("run_start");
	expect(types).toContain("message_update"); // streamed deltas, not just the final message
	expect(types).toContain("message_end");

	const late = await openClient(stub);
	const snapshot = await late.next((m) => m.type === "snapshot");
	const kinds = snapshot.type === "snapshot" ? snapshot.snapshot.entries.map((e) => e.kind) : [];
	expect(kinds).toContain("pi.user");
	expect(kinds).toContain("pi.assistant");
	expect(JSON.stringify(snapshot)).toContain("Hello there, streamed.");
});

it("sends a large snapshot newest entries first, then whole, only to a client that asks (?parts=1)", async () => {
	faux.setResponses([fauxAssistantMessage("Short answer.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("clients-parts"));
	const client = await openClient(stub);
	await client.next((m) => m.type === "snapshot");
	client.send({ type: "submit", text: `long ${"words ".repeat(14_000)}`, requestId: "big" });
	await client.next(hasEvent("run_end"));

	const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
	const parts = await openClient(stub, "?parts=1");
	await parts.next((m) => m.type === "snapshot" && m.partial !== true);
	await settle();
	const [first, second, ...rest] = parts.received.filter((m) => m.type === "snapshot");
	expect(rest).toEqual([]);
	expect(first).toMatchObject({ partial: true });
	expect(second?.type === "snapshot" && second.partial).toBeUndefined();
	const entries = (m: ServerToClient | undefined) => (m?.type === "snapshot" ? m.snapshot.entries.length : 0);
	expect(entries(first)).toBeLessThan(entries(second));
	expect(first?.type === "snapshot" && first.truncated).toBe(entries(second) - entries(first));

	const plain = await openClient(stub);
	await plain.next((m) => m.type === "snapshot");
	await settle();
	expect(plain.received.filter((m) => m.type === "snapshot").map((m) => m.type === "snapshot" && m.partial)).toEqual([undefined]);
});

it("reports bad requests as errors without dropping the socket", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("clients-errors"));
	const client = await openClient(stub);
	await client.next((m) => m.type === "snapshot");
	client.send({ type: "submit", text: "   ", requestId: "empty" });
	expect(await client.next((m) => m.type === "error")).toMatchObject({ requestId: "empty", message: "empty message" });
	client.socket.send("{not json");
	expect(await client.next((m) => m.type === "error" && m.message === "malformed message")).toBeTruthy();
});

it("rebuilds the same transcript from live events as from a late joiner's snapshot", async () => {
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: "echo from-mac" })], { stopReason: "toolUse" }),
		fauxAssistantMessage(`The Mac said hi. ${"Streaming text. ".repeat(6)}`),
	]);
	const stub = env.AGENT.get(env.AGENT.idFromName("clients-replay"));
	const runner = await openRunnerSocket(stub);
	const send = (frame: FromRunner) => runner.send(JSON.stringify(frame));
	runner.addEventListener("message", (event) => {
		const frame = JSON.parse(event.data as string);
		if (frame.type !== "call") return;
		send({ type: "output", id: frame.id, text: "from-mac\n" });
		send({ type: "result", id: frame.id, ok: true, value: { exitCode: 0 } });
	});
	send({ type: "hello", runnerId: "mac", hostname: "test-mac", platform: "darwin", home: "/Users/test", version: "test" });

	const client = await openClient(stub);
	await client.next((m) => m.type === "snapshot");
	client.send({ type: "submit", text: "say hi from the mac" });
	await client.next(hasEvent("run_end"));

	const streamed = client.received.reduce((state, message) => reduce(state, message), emptyState());
	expect(streamed.busy).toBe(false);
	expect(streamed.live).toBeNull();
	const late = await openClient(stub);
	const fromSnapshot = reduce(emptyState(), await late.next((m) => m.type === "snapshot"));

	const items = transcript(streamed);
	expect(items).toEqual(transcript(fromSnapshot));
	expect(items.map((item: { kind: string }) => item.kind)).toEqual(["user", "tool", "assistant"]);
	expect(items[1]).toMatchObject({ name: "bash", args: { command: "echo from-mac" }, status: "done", isError: false });
	expect(items[1].result).toContain("from-mac");
	expect(items[2].text).toContain("The Mac said hi.");
	expect(fromSnapshot.runners).toEqual([
		{ runnerId: "mac", hostname: "test-mac", online: true, models: [], primary: true, state: "online", restricted: false, canHostSessions: false, lastSeenAt: expect.any(Number) },
	]);
});

it("gives a listener that is slow the same events, in the same order, as one that keeps up", async () => {
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: "echo from-mac" })], { stopReason: "toolUse" }),
		fauxAssistantMessage(`The Mac said hi. ${"Streaming text. ".repeat(20)}`),
	]);
	const stub = env.AGENT.get(env.AGENT.idFromName("clients-slow-listener"));
	const runner = await openRunnerSocket(stub);
	const send = (frame: FromRunner) => runner.send(JSON.stringify(frame));
	runner.addEventListener("message", (event) => {
		const frame = JSON.parse(event.data as string);
		if (frame.type !== "call") return;
		send({ type: "output", id: frame.id, text: "from-mac\n" });
		send({ type: "result", id: frame.id, ok: true, value: { exitCode: 0 } });
	});
	send({ type: "hello", runnerId: "mac", hostname: "test-mac", platform: "darwin", home: "/Users/test", version: "test" });
	const client = await openClient(stub);
	await client.next((m) => m.type === "snapshot");

	// A second stream on the real harness whose listener takes its time over every batch: commits pile up behind it.
	type Slow = { types: string[]; batches: number; behind: number };
	await runInDurableObject(stub, async (instance) => {
		const { harness, root } = instance as unknown as { harness: Parameters<typeof watchEvents>[0]; root: { id: Parameters<typeof watchEvents>[1] } };
		const slow: Slow = { types: [], batches: 0, behind: 0 };
		(instance as unknown as { slow: Slow }).slow = slow;
		const stream = await watchEvents(harness, root.id, BACKGROUND_CONTEXT);
		let last = 0;
		stream.start(async (events) => {
			// Behind: this batch was ready before the one before it was done with.
			if (Date.now() - last < 15) slow.behind++;
			await new Promise((resolve) => setTimeout(resolve, 20));
			slow.types.push(...events.map((event) => event.type));
			slow.batches++;
			last = Date.now();
		});
	});
	client.send({ type: "submit", text: "say hi from the mac" });
	await client.next(hasEvent("run_end"));
	const kept = client.received.flatMap((m) => (m.type === "events" ? m.events.map((event) => event.type) : []));
	const slow = await vi.waitFor(
		async () => {
			const seen = await runInDurableObject(stub, (instance) => ({ ...(instance as unknown as { slow: Slow }).slow }));
			expect(seen.types.at(-1)).toBe(kept.at(-1));
			expect(seen.types).toHaveLength(kept.length);
			return seen;
		},
		{ timeout: 15_000, interval: 100 },
	);
	expect(slow.types).toEqual(kept);
	// It really was behind, and still heard of the tool call and the run's ends.
	expect(slow.behind).toBeGreaterThan(3);
	for (const type of ["run_start", "tool_execution_start", "tool_execution_end", "message_end", "run_end"]) expect(slow.types).toContain(type);
});

it("tells a client what became of each submission, a queued one too, after the run's end", async () => {
	faux.setResponses([fauxAssistantMessage(`First answer. ${"Streaming text. ".repeat(20)}`), fauxAssistantMessage("Second answer.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("clients-submissions"));
	const client = await openClient(stub);
	await client.next((m) => m.type === "snapshot");
	client.send({ type: "submit", text: "first", requestId: "s1" });
	await client.next(hasEvent("message_update"));
	client.send({ type: "submit", text: "second", requestId: "s2" });
	await client.next((m) => m.type === "events" && m.events.some((e) => e.type === "submission" && e.record.requestId === "s2" && e.record.status === "done"));

	const events = client.received.flatMap((m) => (m.type === "events" ? m.events : []));
	const statuses = (requestId: string) => events.flatMap((e) => (e.type === "submission" && e.record.requestId === requestId ? [e.record.status] : []));
	expect(statuses("s1").at(-1)).toBe("done");
	expect(statuses("s2")).toEqual(["queued", "placed", "done"]);
	// As in 1.0: a run's end comes before what it settled, and the next run starts after.
	const order = events.flatMap((e) => (e.type === "run_end" || e.type === "run_start" || (e.type === "submission" && e.record.status !== "queued") ? [e.type === "submission" ? `${e.record.requestId}:${e.record.status}` : e.type] : []));
	expect(order.slice(order.indexOf("run_end"))).toEqual(["run_end", "s1:done", "s2:placed", "run_start", "run_end", "s2:done"]);
	const state = client.received.reduce((each, message) => reduce(each, message), emptyState());
	expect(state.busy).toBe(false);
	expect(state.inbox).toEqual([]);
});

it("answers a status request with current runner status", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("clients-status"));
	const client = await openClient(stub);
	await client.next((m) => m.type === "snapshot");
	client.send({ type: "status" });
	expect(await client.next((m) => m.type === "runners")).toMatchObject({ type: "runners", runners: [] });
});

const CHOICES = [
	{ value: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol", viaMac: true, fallbacks: ["Claude Sonnet 5.5", "DeepSeek V4.1 Flash"] },
	{ value: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5", viaMac: false },
];

it("says which model answered where that changes, and why a fallback stood in", () => {
	const reply = (id: number, provider: string, model: string, extra: object = {}) => ({
		id,
		kind: "pi.assistant",
		model: [{ role: "assistant", provider, model, content: [{ type: "text", text: `from ${model}` }], stopReason: "stop", ...extra }],
	});
	const asleep = { fallback: { requested: "openai/gpt-6.1-sol", reasons: ["openai/gpt-6.1-sol: OpenAI (via your Mac) is unavailable: no connected runner relays it (the Mac may be asleep)"] } };
	const failed = { fallback: { requested: "openai/gpt-6.1-sol", reasons: ["openai/gpt-6.1-sol: usage limit reached"] } };
	const shown = (entries: object[]) =>
		transcript({ ...emptyState(), choices: CHOICES, entries } as never).map((item: { kind: string; text?: string }) => (item.kind === "divider" ? item.text : item.kind));

	// The first answer after a reload says so too when it was a fallback; a deliberate switch is named without a reason.
	expect(shown([reply(1, "anthropic", "claude-sonnet-5-5", asleep), reply(2, "anthropic", "claude-sonnet-5-5", asleep), reply(3, "openai", "gpt-6.1-sol")])).toEqual([
		"Claude Sonnet 5.5 answered for GPT-6.1 Sol: the Mac was asleep or not relaying it",
		"assistant",
		"assistant",
		"Now answering: GPT-6.1 Sol",
		"assistant",
	]);
	expect(shown([reply(1, "openai", "gpt-6.1-sol"), reply(2, "anthropic", "claude-sonnet-5-5", failed), reply(3, "anthropic", "claude-sonnet-5-5")])).toEqual([
		"assistant",
		"Claude Sonnet 5.5 answered for GPT-6.1 Sol: it failed: usage limit reached",
		"assistant",
		"Now answering: Claude Sonnet 5.5",
		"assistant",
	]);
	// An error answered nothing: it moves no marker.
	const error = { id: 2, kind: "pi.assistant", model: [{ role: "assistant", provider: "openai", model: "gpt-6.1-sol", content: [], stopReason: "error", errorMessage: "boom" }] };
	expect(shown([reply(1, "anthropic", "claude-sonnet-5-5"), error, reply(3, "anthropic", "claude-sonnet-5-5")])).toEqual(["assistant", "error", "assistant"]);
});

it("predicts who answers next: the Mac, or a fallback while the Mac is asleep or isn't relaying the model", () => {
	const state = (runners: object[], model = { provider: "openai", modelId: "gpt-6.1-sol" }) => ({ ...emptyState(), choices: CHOICES, agent: { model }, runners }) as never;
	const mac = (online: boolean, models: string[]) => ({ runnerId: "mac", hostname: "m", online, models });
	expect(answerPath(state([mac(true, ["openai/gpt-6.1-sol"])]))).toEqual({ kind: "mac", label: "GPT-6.1 Sol" });
	expect(answerPath(state([]))).toEqual({ kind: "fallback", label: "GPT-6.1 Sol", standIn: "Claude Sonnet 5.5", why: "your Mac is asleep", state: "Mac asleep" });
	expect(answerPath(state([mac(true, [])]))).toMatchObject({ kind: "fallback", why: expect.stringContaining("isn't relaying it"), state: "not on Mac" });
	// The cloud machine never stands in for the Mac.
	expect(answerPath(state([{ runnerId: "cloud", hostname: "c", online: true, models: ["openai/gpt-6.1-sol"] }]))).toMatchObject({ kind: "fallback" });
	expect(answerPath(state([], { provider: "anthropic", modelId: "claude-sonnet-5-5" }))).toEqual({ kind: "direct", label: "Claude Sonnet 5.5" });
	// A relayed model off the picker's list (pt's /model takes any): known by its provider, or by the Mac listing it.
	expect(answerPath(state([], { provider: "openai", modelId: "gpt-5" }))).toMatchObject({ kind: "fallback", standIn: "Claude Sonnet 5.5" });
	expect(answerPath(state([mac(true, ["openai-codex/gpt-6-sol"])], { provider: "openai-codex", modelId: "gpt-6-sol" }))).toEqual({ kind: "mac", label: "gpt-6-sol" });
});

it("offers the short model list this deployment can serve, keeping the current model selectable", async () => {
	const deepseek = fauxProvider({ provider: "deepseek", models: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }, { id: "deepseek-other" }] });
	const openaiApi = fauxProvider({ provider: "openai-api", models: [{ id: "gpt-6-luna" }, { id: "gpt-4o" }] });
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(deepseek.provider);
		models.setProvider(openaiApi.provider);
		return { models, model: { provider: "faux", modelId: "tools" } };
	});
	const stub = env.AGENT.get(env.AGENT.idFromName("clients-choices"));
	const client = await openClient(stub);
	const snapshot = (await client.next((m) => m.type === "snapshot")) as Extract<ServerToClient, { type: "snapshot" }>;
	// The short list only, never every model a provider lists; no Anthropic key here, so no Claude. OpenAI's API is
	// the Worker's own key, not the Mac: no fallbacks, no sign-in.
	expect(snapshot.choices).toEqual([
		{ value: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol", viaMac: true, fallbacks: ["DeepSeek V4.1 Flash"] },
		{ value: "openai/gpt-6-luna", label: "GPT-6 Luna", viaMac: true, fallbacks: ["DeepSeek V4.1 Flash"] },
		{ value: "openai-api/gpt-6-luna", label: "GPT-6 Luna (API)", viaMac: false },
		{ value: "deepseek/deepseek-v4-pro", label: "DeepSeek V4 Pro", viaMac: false },
		{ value: "deepseek/deepseek-flash", label: "DeepSeek V4.1 Flash", viaMac: false },
	]);
	const state = reduce(emptyState(), snapshot);
	expect(state.choices).toHaveLength(5);
});

it("puts the Mac's last reported sign-ins on its relayed choices, updated by its re-checks and kept while it is away", async () => {
	const deepseek = fauxProvider({ provider: "deepseek", models: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }] });
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(deepseek.provider);
		return { models, model: { provider: "faux", modelId: "chat" } };
	});
	const stub = env.AGENT.get(env.AGENT.idFromName("clients-sign-ins"));
	const hello = { type: "hello", runnerId: "mac", hostname: "sign-in-mac", platform: "darwin", home: "/Users/t", version: "t" } as const;
	const signInOf = (choices: readonly { value: string; signIn?: unknown }[], value: string) => choices.find((c) => c.value === value)?.signIn;

	// A Mac too old to report sign-ins: the choices say nothing, as before.
	const old = await openRunnerSocket(stub);
	old.send(JSON.stringify({ ...hello, models: ["openai/gpt-6.1-sol"] } satisfies FromRunner));
	await waitForRunner(stub, hello.hostname);
	const before = (await (await openClient(stub)).next((m) => m.type === "snapshot")) as Extract<ServerToClient, { type: "snapshot" }>;
	expect(before.choices.every((choice) => choice.signIn === undefined)).toBe(true);
	old.close();
	await waitForRunnerGone(stub, hello.hostname);

	const mac = await openRunnerSocket(stub);
	mac.send(JSON.stringify({ ...hello, models: ["openai/gpt-6.1-sol", "openai/gpt-6-luna"], signIns: { openai: { state: "ok" }, zai: { state: "signed-out" } } } satisfies FromRunner));
	await waitForRunner(stub, hello.hostname);
	const client = await openClient(stub);
	const snapshot = (await client.next((m) => m.type === "snapshot")) as Extract<ServerToClient, { type: "snapshot" }>;
	expect(signInOf(snapshot.choices, "openai/gpt-6.1-sol")).toEqual({ state: "ok" });
	expect(signInOf(snapshot.choices, "deepseek/deepseek-flash")).toBeUndefined(); // not relayed: never has one

	// The Mac's re-check finds the login broken: the models go, the reason comes plain, and without what could be a
	// token even if a runner left one in.
	const reason = 'refresh failed: 401 "<b>invalid_grant</b>" Bearer abc123 {"refresh_token":"short-secret"}';
	mac.send(JSON.stringify({ type: "relay", models: [], signIns: { openai: { state: "failing", reason } } } satisfies FromRunner));
	const update = (await client.next((m) => m.type === "runners" && signInOf(m.choices, "openai/gpt-6.1-sol") !== undefined && (signInOf(m.choices, "openai/gpt-6.1-sol") as { state: string }).state === "failing")) as Extract<ServerToClient, { type: "runners" }>;
	expect(signInOf(update.choices, "openai/gpt-6-luna")).toEqual({ state: "failing", reason: "refresh failed: 401 binvalid_grant/b Bearer … refresh_token:…" });
	expect(JSON.stringify(await (await stub.fetch("https://agent/runners")).json())).not.toMatch(/abc123|short-secret/);
	expect(update.runners.find((runner) => runner.runnerId === "mac")?.models).toEqual([]);
	const listed = (await (await stub.fetch("https://agent/runners")).json()) as { runnerId: string; models: string[]; signIns: unknown }[];
	expect(listed.find((runner) => runner.runnerId === "mac")).toMatchObject({ models: [], signIns: { openai: { state: "failing" } } });

	// Asleep, the Mac's last word stands.
	mac.close();
	await waitForRunnerGone(stub, hello.hostname);
	const away = (await (await openClient(stub)).next((m) => m.type === "snapshot")) as Extract<ServerToClient, { type: "snapshot" }>;
	expect(signInOf(away.choices, "openai/gpt-6.1-sol")).toMatchObject({ state: "failing" });
});

it("keeps the stored sign-in and models of a provider a restarted Mac couldn't check yet", async () => {
	const deepseek = fauxProvider({ provider: "deepseek", models: [{ id: "deepseek-flash" }] });
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(deepseek.provider);
		return { models, model: { provider: "faux", modelId: "chat" } };
	});
	const stub = env.AGENT.get(env.AGENT.idFromName("clients-sign-ins-restart"));
	const hello = { type: "hello", runnerId: "mac", hostname: "restart-mac", platform: "darwin", home: "/Users/t", version: "t" } as const;
	const choices = async () => ((await (await openClient(stub)).next((m) => m.type === "snapshot")) as Extract<ServerToClient, { type: "snapshot" }>).choices;
	const signInOf = (list: readonly { value: string; signIn?: unknown }[], value: string) => list.find((c) => c.value === value)?.signIn;
	const macOf = async () => ((await (await stub.fetch("https://agent/runners")).json()) as { runnerId: string; models: string[]; signIns?: unknown }[]).find((runner) => runner.runnerId === "mac");
	const connect = async (frame: FromRunner) => {
		const socket = await openRunnerSocket(stub);
		socket.send(JSON.stringify(frame));
		await waitForRunner(stub, hello.hostname);
		return socket;
	};
	const restart = async (socket: WebSocket, frame: FromRunner) => {
		socket.close();
		await waitForRunnerGone(stub, hello.hostname);
		return connect(frame);
	};

	let mac = await connect({ ...hello, models: [], signIns: { openai: { state: "failing", reason: "refresh refused" }, zai: { state: "ok" } } });
	// Restarted, its first check timed out: openai stays failing, not reported afresh as nothing.
	mac = await restart(mac, { ...hello, models: [], signIns: { openai: { state: "unknown" }, zai: { state: "ok" } } });
	expect(signInOf(await choices(), "openai/gpt-6.1-sol")).toEqual({ state: "failing", reason: "refresh refused" });
	expect(await macOf()).toMatchObject({ signIns: { openai: { state: "failing" }, zai: { state: "ok" } } });

	// A working login, and its models, likewise survive a restart that can't tell, by hello and by relay frame.
	mac.send(JSON.stringify({ type: "relay", models: ["openai/gpt-6.1-sol"], signIns: { openai: { state: "ok" } } } satisfies FromRunner));
	await vi.waitFor(async () => expect((await macOf())?.models).toEqual(["openai/gpt-6.1-sol"]));
	mac = await restart(mac, { ...hello, models: [], signIns: { openai: { state: "unknown" } } });
	expect(await macOf()).toMatchObject({ models: ["openai/gpt-6.1-sol"], signIns: { openai: { state: "ok" } } });
	mac.send(JSON.stringify({ type: "relay", models: [], signIns: { openai: { state: "unknown" }, zai: { state: "signed-out" } } } satisfies FromRunner));
	await vi.waitFor(async () => expect(await macOf()).toMatchObject({ models: ["openai/gpt-6.1-sol"], signIns: { openai: { state: "ok" }, zai: { state: "signed-out" } } }));
	// A check that can tell replaces it; a provider never reported stays unreported.
	mac.send(JSON.stringify({ type: "relay", models: [], signIns: { openai: { state: "failing", reason: "x" }, kimi: { state: "unknown" } } } satisfies FromRunner));
	await vi.waitFor(async () => expect((await macOf())?.signIns).toEqual({ openai: { state: "failing", reason: "x" } }));

	// A runner too old to report sign-ins still clears them.
	mac = await restart(mac, { ...hello, models: ["openai/gpt-6.1-sol"] });
	expect(signInOf(await choices(), "openai/gpt-6.1-sol")).toBeUndefined();
	mac.close();
});

it("submits photos with a message, and refuses ones that aren't photos", async () => {
	let seen: unknown;
	faux.setResponses([
		(context) => {
			seen = (context.messages as { role: string; content: unknown }[]).findLast((m) => m.role === "user")?.content;
			return fauxAssistantMessage("A cat.");
		},
	]);
	const stub = env.AGENT.get(env.AGENT.idFromName("clients-photos"));
	const client = await openClient(stub);
	await client.next((m) => m.type === "snapshot");
	client.send({ type: "submit", text: "", requestId: "bad", images: [{ data: "aGk=", mimeType: "text/html" }] });
	expect(await client.next((m) => m.type === "error" && m.requestId === "bad")).toMatchObject({ message: expect.stringContaining("JPEG") });

	client.send({ type: "submit", text: "what is this?", requestId: "p1", images: [{ data: "aGVsbG8=", mimeType: "image/png" }] });
	await client.next((m) => m.type === "ack" && m.requestId === "p1");
	await client.next(hasEvent("run_end"));
	expect(JSON.stringify(seen)).toContain('"type":"image"');
	const items = transcript(reduce(emptyState(), (await openClient(stub).then((c) => c.next((m) => m.type === "snapshot"))) as never));
	expect(items.find((item: { kind: string }) => item.kind === "user")).toMatchObject({ text: "what is this?", images: ["data:image/png;base64,aGVsbG8="] });
});

/** Run inside the AgentDO, with its private parts (harness, client hub) reachable. */
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

/** A side conversation of the AgentDO's (the way helpers and jobs make theirs): not one of the user's chats. */
const sideConversation = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => {
		const conversation = await instance.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "chat" } } }, BACKGROUND_CONTEXT);
		return conversation.id as number;
	});

/** A thread of the user's (docs/threads.md), made as the app makes one. */
const newThread = async (stub: DurableObjectStub) => {
	const response = await stub.fetch("https://agent/conversations", { method: "POST", body: JSON.stringify({ kind: "thread" }) });
	return ((await response.json()) as { id: number }).id;
};

/** The user messages in a conversation's transcript, as text. */
const userTexts = (stub: DurableObjectStub, conversationId: number) =>
	inside(stub, async (instance) => {
		const conversation = await instance.harness.conversation(conversationId, BACKGROUND_CONTEXT);
		const page = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
		return page.items.filter((e: { kind: string }) => e.kind === "pi.user").map((e: { model?: { content: unknown }[] }) => JSON.stringify(e.model?.[0]?.content));
	});

describe("conversations", () => {
	it("watches the main chat on a socket without an attachment, and says so on every snapshot, events and ack frame", async () => {
		faux.setResponses([fauxAssistantMessage("Tagged.")]);
		const stub = env.AGENT.get(env.AGENT.idFromName("clients-tagged"));
		const client = await openClient(stub);
		expect(await client.next((m) => m.type === "snapshot")).toMatchObject({ conversationId: 1 });
		client.send({ type: "submit", text: "hi", requestId: "t1" });
		expect(await client.next((m) => m.type === "ack")).toMatchObject({ conversationId: 1, requestId: "t1" });
		await client.next(hasEvent("run_end"));
		const events = client.received.filter((m) => m.type === "events");
		expect(events.length).toBeGreaterThan(0);
		expect(events.every((m) => m.type === "events" && m.conversationId === 1)).toBe(true);
		// Naming the main chat is the same as naming none.
		client.send({ type: "configure", thinkingLevel: "low", conversationId: 1 });
		expect(await client.next((m) => m.type === "ack" && m.requestId === undefined)).toMatchObject({ conversationId: 1 });
	});

	it("sends a message naming a conversation there, whatever the socket watches, and confirms proposals only from the main chat", async () => {
		faux.setResponses([fauxAssistantMessage("From the side.")]);
		const stub = env.AGENT.get(env.AGENT.idFromName("clients-routed"));
		const side = await newThread(stub);
		await inside(stub, (instance) => {
			instance.confirmed = [];
			instance.clients.afterSubmit = (text: string) => void instance.confirmed.push(text);
		});
		const client = await openClient(stub);
		await client.next((m) => m.type === "snapshot");
		client.send({ type: "submit", text: "to the side", requestId: "s1", conversationId: side });
		expect(await client.next((m) => m.type === "ack" && m.requestId === "s1")).toMatchObject({ conversationId: side });
		client.send({ type: "submit", text: "to the main chat", requestId: "m1" });
		expect(await client.next((m) => m.type === "ack" && m.requestId === "m1")).toMatchObject({ conversationId: 1 });

		expect(await userTexts(stub, side)).toEqual([expect.stringContaining("to the side")]);
		expect(await userTexts(stub, 1)).toEqual([expect.stringContaining("to the main chat")]);
		expect(await inside(stub, (instance) => instance.confirmed)).toEqual(["to the main chat"]);

		client.send({ type: "submit", text: "nowhere", requestId: "x1", conversationId: 999 });
		expect(await client.next((m) => m.type === "error" && m.requestId === "x1")).toMatchObject({ message: expect.stringContaining("unknown conversation") });
		// A helper's or job's conversation is not one of the user's chats.
		const helper = await sideConversation(stub);
		client.send({ type: "submit", text: "to a helper", requestId: "h1", conversationId: helper });
		expect(await client.next((m) => m.type === "error" && m.requestId === "h1")).toMatchObject({ message: expect.stringContaining("unknown conversation") });
		client.send({ type: "abort", conversationId: "1; drop" });
		expect(await client.next((m) => m.type === "error" && m.message === "unknown conversation")).toBeTruthy();
	});

	it("restores each socket's focus from its attachment after hibernation, and falls back to the main chat for one that is gone", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("clients-focus"));
		const side = await newThread(stub);
		const client = await openClient(stub);
		await client.next((m) => m.type === "snapshot");
		// What hibernation leaves: the attachment, and no stream.
		const focus = async (id: number) =>
			inside(stub, (instance, state) => {
				for (const socket of state.getWebSockets("client")) {
					socket.serializeAttachment({ focus: id });
					instance.clients.closed(socket);
				}
				instance.clients.reattach();
				return { side: instance.clients.focused(side), main: instance.clients.focused(1) };
			});
		expect(await focus(side)).toEqual({ side: true, main: false });
		expect(await client.next((m) => m.type === "snapshot" && m.conversationId === side)).toBeTruthy();

		await focus(4242);
		expect(await client.next((m) => m.type === "error" && m.message.includes("that chat is gone"))).toBeTruthy();
		// The client is told it shows the main chat now, so it keeps the snapshot that follows.
		expect(await client.next((m) => m.type === "opened" && m.conversationId === 1)).toMatchObject({ kind: "main" });
		expect(await client.next((m) => m.type === "snapshot" && m.conversationId === 1 && client.received.indexOf(m) > client.received.findIndex((e) => e.type === "error"))).toBeTruthy();
		expect(await inside(stub, (instance) => instance.clients.focused(1))).toBe(true);
	});

	it("switches a socket's stream with open: a new thread, the main chat again, and back to the main chat for one it can't open", async () => {
		faux.setResponses([fauxAssistantMessage("In the thread.")]);
		const stub = env.AGENT.get(env.AGENT.idFromName("clients-open"));
		const client = await openClient(stub);
		await client.next((m) => m.type === "snapshot");
		// Every client hears the list on attach.
		expect(await client.next((m) => m.type === "conversations")).toMatchObject({ list: [] });

		client.send({ type: "open", conversation: { new: "thread" }, requestId: "o1" });
		const opened = (await client.next((m) => m.type === "opened" && m.requestId === "o1")) as Extract<ServerToClient, { type: "opened" }>;
		expect(opened).toMatchObject({ kind: "thread", title: "" });
		const thread = opened.conversationId;
		expect(thread).toBeGreaterThan(1);
		const snapshot = await client.next((m) => m.type === "snapshot" && m.conversationId === thread);
		expect(snapshot.type === "snapshot" && snapshot.snapshot.entries).toEqual([]);
		// The new thread starts on the main chat's model.
		expect(snapshot.type === "snapshot" && snapshot.snapshot.agent.model).toEqual({ provider: "faux", modelId: "chat" });
		expect(await client.next((m) => m.type === "conversations" && m.list.some((c) => c.id === thread))).toBeTruthy();
		expect(await inside(stub, (instance) => [instance.clients.focused(thread), instance.clients.focused(1)])).toEqual([true, false]);

		// A message without a conversation goes to the focus, and the run's frames name it.
		client.send({ type: "submit", text: "hello thread", requestId: "t1" });
		expect(await client.next((m) => m.type === "ack" && m.requestId === "t1")).toMatchObject({ conversationId: thread });
		await client.next((m) => m.type === "events" && m.conversationId === thread && m.events.some((e) => e.type === "run_end"));
		expect(await userTexts(stub, thread)).toEqual([expect.stringContaining("hello thread")]);
		expect(await userTexts(stub, 1)).toEqual([]);
		const state = client.received.reduce((s, m) => reduce(s, m), emptyState());
		expect(state.focusId).toBe(thread);
		expect(transcript(state).map((item: { kind: string }) => item.kind)).toEqual(["user", "assistant"]);
		// A reaction in a thread carries its own line for the model: no memory logs it there.
		const reply = state.entries.find((e: { kind: string }) => e.kind === "pi.assistant").id;
		client.send({ type: "react", entry: reply, emoji: "👍", on: true, key: "r1", requestId: "r1" });
		expect(await client.next((m) => m.type === "ack" && m.requestId === "r1")).toMatchObject({ conversationId: thread });
		const seen = await (await stub.fetch(`https://agent/context?conversation=${thread}`)).json();
		expect(JSON.stringify(seen)).toContain('reacted 👍 to your reply \\"In the thread.\\"');

		client.send({ type: "open", conversation: "main", requestId: "o2" });
		expect(await client.next((m) => m.type === "opened" && m.requestId === "o2")).toMatchObject({ conversationId: 1, kind: "main" });
		expect(await client.next((m) => m.type === "snapshot" && m.conversationId === 1 && client.received.indexOf(m) > client.received.findIndex((e) => e.type === "opened" && e.requestId === "o2"))).toBeTruthy();

		client.send({ type: "open", conversation: thread, requestId: "o3" });
		expect(await client.next((m) => m.type === "opened" && m.requestId === "o3")).toMatchObject({ conversationId: thread, kind: "thread" });
		const again = await client.next((m) => m.type === "snapshot" && m.conversationId === thread && client.received.indexOf(m) > client.received.findIndex((e) => e.type === "opened" && e.requestId === "o3"));
		expect(JSON.stringify(again)).toContain("In the thread.");

		client.send({ type: "open", conversation: 4242, requestId: "o4" });
		expect(await client.next((m) => m.type === "error" && m.requestId === "o4")).toMatchObject({ message: expect.stringContaining("showing the main chat") });
		expect(await client.next((m) => m.type === "opened" && m.requestId === "o4")).toMatchObject({ conversationId: 1 });
		expect(await inside(stub, (instance) => instance.clients.focused(1))).toBe(true);
	});

	it("makes one thread per new-chat open: one asked again on a new socket (its answer lost with the old) gets the same thread", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("clients-open-again"));
		// Slow the first open, so the second comes while the thread is still being made, as well as after.
		await inside(stub, (instance) => {
			const hub = instance.clients;
			const open = hub.open;
			hub.open = (target: unknown) => new Promise((resolve) => setTimeout(resolve, 100)).then(() => open(target));
		});
		const first = await openClient(stub);
		const second = await openClient(stub);
		first.send({ type: "open", conversation: { new: "thread" }, requestId: "n1" });
		second.send({ type: "open", conversation: { new: "thread" }, requestId: "n1" });
		const a = (await first.next((m) => m.type === "opened" && m.requestId === "n1")) as Extract<ServerToClient, { type: "opened" }>;
		const b = (await second.next((m) => m.type === "opened" && m.requestId === "n1")) as Extract<ServerToClient, { type: "opened" }>;
		expect(a.kind).toBe("thread");
		expect(b.conversationId).toBe(a.conversationId);
		const third = await openClient(stub);
		third.send({ type: "open", conversation: { new: "thread" }, requestId: "n1" });
		expect(await third.next((m) => m.type === "opened" && m.requestId === "n1")).toMatchObject({ conversationId: a.conversationId, kind: "thread" });
		// Another requestId is another new chat.
		third.send({ type: "open", conversation: { new: "thread" }, requestId: "n2" });
		const other = (await third.next((m) => m.type === "opened" && m.requestId === "n2")) as Extract<ServerToClient, { type: "opened" }>;
		expect(other.conversationId).not.toBe(a.conversationId);
		const list = (await (await stub.fetch("https://agent/conversations")).json()) as { conversations: { id: number }[] };
		expect(list.conversations.map((c) => c.id).sort()).toEqual([a.conversationId, other.conversationId].sort());
	});

	it("moves a client still showing a thread deleted elsewhere to the main chat, and says so", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("clients-deleted-elsewhere"));
		const client = await openClient(stub);
		client.send({ type: "open", conversation: { new: "thread" }, requestId: "o1" });
		const thread = ((await client.next((m) => m.type === "opened" && m.requestId === "o1")) as Extract<ServerToClient, { type: "opened" }>).conversationId;
		await client.next((m) => m.type === "snapshot" && m.conversationId === thread);
		expect((await stub.fetch(`https://agent/conversations/${thread}`, { method: "DELETE" })).status).toBe(200);
		// The eviction is sent before the DELETE answers, so it is in before the reply to a later status: no waiting it out.
		client.send({ type: "status" });
		const runners = await client.next((m) => m.type === "runners");
		const error = client.received.findIndex((m) => m.type === "error" && m.message.includes("deleted"));
		expect(error).toBeGreaterThan(-1);
		expect(error).toBeLessThan(client.received.indexOf(runners));
		expect(await client.next((m) => m.type === "opened" && m.conversationId === 1)).toMatchObject({ kind: "main" });
		expect(await client.next((m) => m.type === "snapshot" && m.conversationId === 1 && client.received.indexOf(m) > client.received.findIndex((e) => e.type === "error"))).toBeTruthy();
		expect(await inside(stub, (instance) => [instance.clients.focused(thread), instance.clients.focused(1)])).toEqual([false, true]);
	});

	it("moves a client to the main chat when the thread its open just found is deleted before its stream starts", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("clients-deleted-mid-open"));
		const thread = await newThread(stub);
		const client = await openClient(stub);
		await client.next((m) => m.type === "snapshot");
		// The open's attach finds the thread, then waits (where it would await its stream) until the thread is deleted.
		await inside(stub, (instance) => {
			const hub = instance.clients;
			const resolve = hub.resolve;
			let release!: () => void;
			const held = new Promise<void>((done) => (release = done));
			instance.release = release;
			instance.found = new Promise<void>((found) => {
				hub.resolve = (id: number) => (id === thread ? resolve(id).then(async (c: unknown) => (found(), await held, c)) : resolve(id));
			});
		});
		client.send({ type: "open", conversation: thread, requestId: "o1" });
		await inside(stub, (instance) => instance.found);
		expect((await stub.fetch(`https://agent/conversations/${thread}`, { method: "DELETE" })).status).toBe(200);
		await inside(stub, (instance) => instance.release());
		// The open is answered with the main chat, its snapshot follows, and nothing of the deleted thread is shown.
		expect(await client.next((m) => m.type === "opened" && m.requestId === "o1")).toMatchObject({ conversationId: 1, kind: "main" });
		expect(await client.next((m) => m.type === "snapshot" && m.conversationId === 1 && client.received.indexOf(m) > client.received.findIndex((e) => e.type === "opened" && e.requestId === "o1"))).toBeTruthy();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(client.received.some((m) => (m.type === "opened" || m.type === "snapshot") && m.conversationId === thread)).toBe(false);
		expect(await inside(stub, (instance) => [instance.clients.focused(thread), instance.clients.focused(1)])).toEqual([false, true]);
	});

	it("keeps a new-chat open's thread by requestId for a day, however many chats are made meanwhile", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("clients-open-kept"));
		let now = Date.parse("2026-10-20T12:00:00Z");
		await inside(stub, (instance) => {
			instance.clients.now = () => now;
		});
		const client = await openClient(stub);
		await client.next((m) => m.type === "snapshot");
		const open = async (requestId: string) => {
			client.send({ type: "open", conversation: { new: "thread" }, requestId });
			return ((await client.next((m) => m.type === "opened" && m.requestId === requestId)) as Extract<ServerToClient, { type: "opened" }>).conversationId;
		};
		const first = await open("first");
		for (let i = 0; i < 40; i++) await open(`other-${i}`);
		// Asked again (its answer lost with a closed socket) after 40 other new chats: the same thread.
		client.received.length = 0;
		expect(await open("first")).toBe(first);
		now += 23 * 60 * 60 * 1000;
		client.received.length = 0;
		expect(await open("first")).toBe(first);
		// Past a day, the requestId is a new chat's again.
		now += 2 * 60 * 60 * 1000;
		client.received.length = 0;
		const fresh = await open("first");
		expect(fresh).not.toBe(first);
		expect(fresh).toBeGreaterThan(first);
		// The writes since dropped those past their lifetime.
		const kept = await inside(stub, (_instance, state) => state.storage.kv.get<Record<string, unknown>>("clients.new-thread-opens"));
		expect(Object.keys(kept ?? {})).toEqual(["first"]);
	});

	it("sends the globals once to a client that opens right after connecting, and a message sent behind an open goes to the new focus", async () => {
		faux.setResponses([fauxAssistantMessage("Answered in the thread.")]);
		const stub = env.AGENT.get(env.AGENT.idFromName("clients-open-early"));
		// Slow the connecting attach and the `open`, so the `open` overtakes the one and the message lands during the other.
		await inside(stub, (instance) => {
			const hub = instance.clients;
			const delay = <T>(ms: number, work: () => Promise<T>) => new Promise((resolve) => setTimeout(resolve, ms)).then(work);
			const resolve = hub.resolve;
			let first = true;
			hub.resolve = (id: number) => (first ? ((first = false), delay(400, () => resolve(id))) : resolve(id));
			const open = hub.open;
			hub.open = (target: unknown) => delay(100, () => open(target));
		});
		const client = await openClient(stub);
		client.send({ type: "open", conversation: { new: "thread" }, requestId: "o1" });
		client.send({ type: "submit", text: "first words", requestId: "s1" });
		const opened = (await client.next((m) => m.type === "opened" && m.requestId === "o1")) as Extract<ServerToClient, { type: "opened" }>;
		const thread = opened.conversationId;
		expect(await client.next((m) => m.type === "ack" && m.requestId === "s1")).toMatchObject({ conversationId: thread });
		await client.next((m) => m.type === "events" && m.conversationId === thread && m.events.some((e) => e.type === "run_end"));
		expect(await userTexts(stub, thread)).toEqual([expect.stringContaining("first words")]);
		expect(await userTexts(stub, 1)).toEqual([]);
		for (const type of ["approvals", "memory_spend", "tickers"]) expect(client.received.filter((m) => m.type === type)).toHaveLength(1);
		expect(await client.next((m) => m.type === "conversations")).toBeTruthy();
	});

	it("keeps the focus an open set when the attach on connecting finds its chat gone only after it", async () => {
		faux.setResponses([fauxAssistantMessage("In the new thread.")]);
		const stub = env.AGENT.get(env.AGENT.idFromName("clients-stale-attach"));
		// The chat asked for on connecting turns out to be gone, slowly: after the `open` that follows has gone through.
		await inside(stub, (instance) => {
			const hub = instance.clients;
			const resolve = hub.resolve;
			instance.gone = new Promise<void>((done) => {
				hub.resolve = (id: number) =>
					id === 4242
						? new Promise((resolveLater) => setTimeout(resolveLater, 300)).then(() => resolve(id)).finally(() => setTimeout(done, 50))
						: resolve(id);
			});
		});
		const response = await stub.fetch("https://agent/client?c=4242", { headers: { upgrade: "websocket" } });
		const socket = response.webSocket!;
		socket.accept();
		const received: ServerToClient[] = [];
		socket.addEventListener("message", (event) => void received.push(JSON.parse(event.data as string)));
		const next = async (match: (m: ServerToClient) => boolean) => {
			for (let i = 0; i < 200 && !received.some(match); i++) await new Promise((resolve) => setTimeout(resolve, 20));
			return received.find(match)!;
		};
		socket.send(JSON.stringify({ type: "open", conversation: { new: "thread" }, requestId: "o1" }));
		const thread = ((await next((m) => m.type === "opened" && m.requestId === "o1")) as Extract<ServerToClient, { type: "opened" }>).conversationId;
		await inside(stub, (instance) => instance.gone);

		socket.send(JSON.stringify({ type: "submit", text: "after the stale attach", requestId: "s1" }));
		expect(await next((m) => m.type === "ack" && m.requestId === "s1")).toMatchObject({ conversationId: thread });
		expect(await userTexts(stub, thread)).toEqual([expect.stringContaining("after the stale attach")]);
		expect(await userTexts(stub, 1)).toEqual([]);
		// The client was never told it shows the main chat.
		expect(received.filter((m) => m.type === "opened").map((m) => (m as { conversationId: number }).conversationId)).toEqual([thread]);
		expect(received.some((m) => m.type === "snapshot" && m.conversationId === 1)).toBe(false);
		expect(await inside(stub, (instance) => [instance.clients.focused(thread), instance.clients.focused(1)])).toEqual([true, false]);
	});

	it("takes no message for a thread deleted while its photos were being prepared", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("clients-deleted-mid-submit"));
		const thread = await newThread(stub);
		await inside(stub, (instance) => {
			const hub = instance.clients;
			const prepareInput = hub.prepareInput;
			hub.prepareInput = (...args: unknown[]) => new Promise((resolve) => setTimeout(resolve, 200)).then(() => prepareInput(...args));
		});
		const client = await openClient(stub);
		await client.next((m) => m.type === "snapshot");
		client.send({ type: "submit", text: "look", requestId: "p1", images: [{ data: "aGVsbG8=", mimeType: "image/png" }], conversationId: thread });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect((await stub.fetch(`https://agent/conversations/${thread}`, { method: "DELETE" })).status).toBe(200);
		expect(await client.next((m) => m.type === "error" && m.requestId === "p1")).toMatchObject({ message: expect.stringContaining("was deleted") });
		expect(client.received.some((m) => m.type === "ack" && m.requestId === "p1")).toBe(false);
		expect(await userTexts(stub, thread)).toEqual([]);
	});

	it("opens a thread first when the client connects with ?c=, and the main chat for one that isn't a chat of the user's", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("clients-initial"));
		const thread = await newThread(stub);
		const connect = async (query: string) => {
			const response = await stub.fetch(`https://agent/client${query}`, { headers: { upgrade: "websocket" } });
			const socket = response.webSocket!;
			socket.accept();
			const received: ServerToClient[] = [];
			socket.addEventListener("message", (event) => void received.push(JSON.parse(event.data as string)));
			for (let i = 0; i < 100 && !received.some((m) => m.type === "snapshot"); i++) await new Promise((resolve) => setTimeout(resolve, 20));
			return received;
		};
		const first = await connect(`?c=${thread}`);
		// Never the main chat's snapshot first.
		expect(first.filter((m) => m.type === "opened" || m.type === "snapshot").map((m) => [m.type, (m as { conversationId: number }).conversationId])).toEqual([
			["opened", thread],
			["snapshot", thread],
		]);
		const helper = await sideConversation(stub);
		const refused = await connect(`?c=${helper}`);
		expect(refused.map((m) => m.type).slice(0, 3)).toEqual(["error", "opened", "snapshot"]);
		expect(refused.find((m) => m.type === "snapshot")).toMatchObject({ conversationId: 1 });
	});

	it("keeps unnamed submit on chat A while chat B switches immediately without waiting on A's slow attach", async () => {
		faux.setResponses([fauxAssistantMessage("Answer in A.")]);
		const stub = env.AGENT.get(env.AGENT.idFromName("clients-fast-switch"));
		const threadA = await newThread(stub);
		const threadB = await newThread(stub);
		// Delay attach for threadA inside the DO to simulate a slow snapshot backfill while keeping threadB fast.
		await inside(stub, (instance) => {
			const hub = instance.clients;
			const origAttach = hub.attach.bind(hub);
			instance.gateA = new Promise<void>((resolve) => (instance.releaseA = resolve));
			hub.attach = async (socket: WebSocket, options?: { announce?: boolean; requestId?: string; globals?: boolean; generation?: number }) => {
				if (options?.requestId === "open-a") await instance.gateA;
				return origAttach(socket, options);
			};
		});

		const client = await openClient(stub);
		await client.next((m) => m.type === "snapshot");

		// Rapid sequence: open A -> unnamed submit (must land on A!) -> open B (must NOT block on A's attach!).
		client.send({ type: "open", conversation: threadA, requestId: "open-a" });
		client.send({ type: "submit", text: "for A", requestId: "sub-a" });
		client.send({ type: "open", conversation: threadB, requestId: "open-b" });

		// B's snapshot arrives even while A's attach is still gated!
		const snapB = await client.next((m) => m.type === "snapshot" && m.conversationId === threadB);
		expect(snapB.type).toBe("snapshot");
		const ackA = await client.next((m) => m.type === "ack" && m.requestId === "sub-a");
		expect(ackA).toMatchObject({ conversationId: threadA });

		// Release A's slow attach; its stale snapshot must NOT be sent now that B is focused.
		await inside(stub, (instance) => instance.releaseA());
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(client.received.some((m) => m.type === "snapshot" && m.conversationId === threadA)).toBe(false);
		expect(await userTexts(stub, threadA)).toEqual([expect.stringContaining("for A")]);
		expect(await userTexts(stub, threadB)).toEqual([]);
	});

	it("cleans up the stream when snapshot loading throws during attach so a retry attaches cleanly", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("clients-attach-error-cleanup"));
		const thread = await newThread(stub);
		// Inject one failure in headMarker when attaching `thread` (triggered when `before` is set or via mocked conversation).
		await inside(stub, (instance) => {
			const hub = instance.clients;
			const origResolve = hub.resolve;
			let failedOnce = false;
			hub.resolve = async (id: number) => {
				const conv = await origResolve(id);
				if (id === thread && !failedOnce) {
					failedOnce = true;
					return new Proxy(conv, {
						get(target, prop, receiver) {
							if (prop === "id") return target.id;
							if (prop === "entries") return () => Promise.reject(new Error("boom during backfill"));
							return Reflect.get(target, prop, receiver);
						},
					});
				}
				return conv;
			};
			const origHead = hub.headMarker;
			let headFailed = false;
			hub.headMarker = async (id: number, maxEntryId?: number) => {
				if (id === thread && !headFailed) {
					headFailed = true;
					throw new Error("boom in headMarker");
				}
				return origHead(id, maxEntryId);
			};
			// Force attach to fail after streams.set by having describe() throw once on `thread`.
			const origDescribe = hub.describe;
			let descFailed = false;
			hub.describe = (id: number) => {
				if (id === thread && !descFailed) {
					descFailed = true;
					throw new Error("boom after streams.set");
				}
				return origDescribe(id);
			};
		});

		const client = await openClient(stub);
		await client.next((m) => m.type === "snapshot");

		// First open fails after streams.set -> client receives error, and stream must NOT leak.
		client.send({ type: "open", conversation: thread, requestId: "err-1" });
		const err = await client.next((m) => m.type === "error" && "attach" in m);
		expect(err).toMatchObject({ type: "error", attach: thread });

		// Retry open on the same socket succeeds cleanly!
		client.send({ type: "open", conversation: thread, requestId: "ok-2" });
		const snap = await client.next((m) => m.type === "snapshot" && m.conversationId === thread);
		expect(snap).toMatchObject({ type: "snapshot", conversationId: thread });
	});
});
