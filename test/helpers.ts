export async function mintRunnerToken(stub: DurableObjectStub, runnerId = "mac"): Promise<string> {
	const minted = (await (
		await stub.fetch("https://agent/runner-tokens", { method: "POST", body: JSON.stringify({ runnerId }) })
	).json()) as { token: string };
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
