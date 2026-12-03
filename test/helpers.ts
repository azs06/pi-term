import type { CallFrame, FromRunner, NotesFrame, RunnerHello } from "../src/runner/protocol.ts";

/** Mint a runner credential as `pt runner-token` does; `options` adds the fields its flags send (and a name). */
export async function mintRunnerToken(stub: DurableObjectStub, runnerId = "mac", options: { replace?: boolean; preset?: "personal" | "restricted"; name?: string } = {}): Promise<string> {
	const response = await stub.fetch("https://agent/runner-tokens", { method: "POST", body: JSON.stringify({ runnerId, ...options }) });
	const minted = (await response.json()) as { token?: string; error?: string };
	if (minted.token === undefined) throw new Error(`minting ${runnerId} failed: ${response.status} ${minted.error}`);
	return minted.token;
}

/** Open a runner WebSocket to the AgentDO, minting a credential unless one is given. */
export async function openRunnerSocket(stub: DurableObjectStub, runnerId = "mac", token?: string): Promise<WebSocket> {
	const credential = token ?? (await mintRunnerToken(stub, runnerId));
	const response = await stub.fetch(`https://agent/runner?runner=${runnerId}`, {
		headers: { upgrade: "websocket", authorization: `Bearer ${credential}` },
	});
	const socket = response.webSocket;
	if (!socket) throw new Error(`runner upgrade failed: ${response.status}`);
	socket.accept();
	return socket;
}

/** Wait until the AgentDO has processed a runner's hello (it is listed with its hostname). */
export async function waitForRunner(stub: DurableObjectStub, hostname: string): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		const runners = (await (await stub.fetch("https://agent/runners")).json()) as { hostname?: string }[];
		if (runners.some((runner) => runner.hostname === hostname)) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`runner ${hostname} never said hello`);
}

/** Wait until the AgentDO has noticed a runner's socket closed (it is no longer listed online). */
export async function waitForRunnerGone(stub: DurableObjectStub, hostname: string): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		const runners = (await (await stub.fetch("https://agent/runners")).json()) as { hostname?: string; online?: boolean }[];
		if (!runners.some((runner) => runner.hostname === hostname && runner.online)) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`runner ${hostname} never went away`);
}

/**
 * Give conversations these current runs (undefined: between runs), as the harness would report them, and mint the git
 * key a command of `conversationId`'s run on `runnerId` carries (src/runner/git-run.ts). The stub lasts until eviction.
 */
export async function gitRunKey(stub: DurableObjectStub, runs: Record<number, number | undefined>, conversationId?: number, runnerId = "mac"): Promise<string | undefined> {
	const inside = (await import("cloudflare:test")).runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any) => Promise<T>) => Promise<T>;
	return inside(stub, async (instance) => {
		instance.currentRun = async (id: number) => runs[id];
		if (conversationId === undefined) return undefined;
		return ((await instance.gitRunEnv(conversationId, runnerId)) as Record<string, string> | undefined)?.PI_TERM_GIT_RUN;
	});
}

/** Mint a credential the way pi-term does for its own machines (the cloud machine): the user can't mint "cloud". */
export async function mintReservedToken(stub: DurableObjectStub, runnerId = "cloud"): Promise<string> {
	const inside = (await import("cloudflare:test")).runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any) => Promise<string>) => Promise<string>;
	return inside(stub, (instance) => instance.tokens.mintReserved(runnerId));
}

/** A runner's hello; each machine gets its own hostname and home, so a test can tell which one answered. */
export function hello(runnerId: string, extra: Partial<RunnerHello> = {}): RunnerHello {
	return { type: "hello", runnerId, hostname: `${runnerId}-host`, platform: "darwin", home: `/Users/${runnerId}`, version: "test", ...extra };
}

export type FakeRunner = {
	readonly socket: WebSocket;
	readonly send: (frame: FromRunner) => void;
	/** Every call the runner was sent, and every notes frame. */
	readonly calls: CallFrame[];
	readonly notes: NotesFrame[];
	/** Wait until at least `count` notes frames arrived; returns them all. */
	readonly until: (count: number) => Promise<NotesFrame[]>;
	/** Resolves with the close code once the Worker closes the socket. */
	readonly closed: Promise<number>;
};

/**
 * A fake runner on a real WebSocket: it says hello and answers every call with exit code 0 (or as `onCall` decides).
 * `legacy` connects as a runner from before ids were chosen did: no `?runner=`, which the Worker reads as "mac".
 */
export async function fakeRunner(
	stub: DurableObjectStub,
	options: { runnerId?: string; hello?: Partial<RunnerHello>; token?: string; legacy?: boolean; onCall?: (call: CallFrame, send: (frame: FromRunner) => void) => void } = {},
): Promise<FakeRunner> {
	const runnerId = options.runnerId ?? "mac";
	let socket: WebSocket;
	if (options.legacy) {
		const response = await stub.fetch("https://agent/runner", {
			headers: { upgrade: "websocket", authorization: `Bearer ${options.token ?? (await mintRunnerToken(stub, runnerId))}` },
		});
		if (!response.webSocket) throw new Error(`runner upgrade failed: ${response.status}`);
		socket = response.webSocket;
		socket.accept();
	} else {
		socket = await openRunnerSocket(stub, runnerId, options.token);
	}
	const send = (frame: FromRunner) => socket.send(JSON.stringify(frame));
	const calls: CallFrame[] = [];
	const notes: NotesFrame[] = [];
	const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
	socket.addEventListener("message", (event) => {
		const frame = JSON.parse(event.data as string);
		if (frame.type === "notes") notes.push(frame);
		if (frame.type !== "call") return;
		calls.push(frame);
		if (options.onCall) options.onCall(frame, send);
		else send({ type: "result", id: frame.id, ok: true, value: { exitCode: 0 } });
	});
	const greeting = hello(runnerId, options.hello);
	send(greeting);
	await waitForRunner(stub, greeting.hostname);
	const until = async (count: number) => {
		for (let i = 0; i < 200 && notes.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		return notes;
	};
	return { socket, send, calls, notes, until, closed };
}
