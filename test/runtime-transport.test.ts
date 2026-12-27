import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { remoteGeneration } from "../src/runtime/client.ts";
import { persistAttempt, retireRuntimeLeases } from "../src/runtime/leases.ts";
import { ATTEMPT_HEADER, frame, LEASE_MS, MEDIA, MODEL } from "../src/runtime/protocol.ts";

it("constructs a streaming request accepted by workerd and refuses redirects", async () => {
	const { provider } = fauxProvider({ provider: "anthropic", models: [{ id: MODEL }] });
	const model = provider.getModels()[0]!;
	const requests: Request[] = [];
	const runtime = {
		origin: "https://runtime.invalid", token: "t".repeat(32),
		fetch: (async (url, init) => {
			// workerd validates redirect modes here, even when Node accepts them.
			requests.push(new Request(url, init));
			return Response.redirect("https://elsewhere.invalid", 307);
		}) as typeof fetch,
	};
	const result = await remoteGeneration(runtime, model, { messages: [{ role: "user", content: "Hello", timestamp: 1 }] }, {}).result();
	expect(requests).toHaveLength(1);
	expect(requests[0]!.redirect).toBe("manual");
	expect(new TextDecoder().decode(await requests[0]!.arrayBuffer())).toContain("Hello");
	expect(result.stopReason).toBe("error");
});

it.each(["stop", "replace"])("rejects a delayed tool result after lease %s and leaves a successor intact", async (action) => {
	const stub = env.AGENT.get(env.AGENT.idFromName("lease-" + action));
	await runInDurableObject(stub, async (_, { storage }) => {
		const persist = persistAttempt(storage, { task: 42, cutoff: 15, attempt: 1, phase: "request" });
		const abort = new AbortController();
		const { provider } = fauxProvider({ provider: "anthropic", models: [{ id: MODEL }] });
		const model = provider.getModels()[0]!;
		const successor = { id: crypto.randomUUID(), expires: Date.now() + LEASE_MS };
		let dispatched = false;
		const runtime = {
			origin: "https://runtime.invalid", token: "t".repeat(32), persist,
			fetch: (async (_, init) => {
				const attempt = new Headers(init?.headers).get(ATTEMPT_HEADER);
				expect(storage.kv.get("runtime-lease:42")).toMatchObject({ id: attempt, cutoff: 15 });
				if (action === "stop") abort.abort();
				else {
					retireRuntimeLeases(storage.kv);
					await persist(successor, new AbortController().signal);
				}
				dispatched = true;
				const message = {
					...fauxAssistantMessage([fauxToolCall("remind", {})], { stopReason: "toolUse" }),
					api: model.api, provider: model.provider, model: model.id,
				};
				return new Response(frame({ attempt, type: "tools", message }), { headers: { "content-type": MEDIA } });
			}) as typeof fetch,
		};
		const request = { messages: [{ role: "user" as const, content: "hi", timestamp: 1 }] };
		const result = await remoteGeneration(runtime, model, request, { signal: abort.signal }).result();
		expect(dispatched).toBe(true);
		expect(result).toMatchObject({ stopReason: action === "stop" ? "aborted" : "error", content: [] });
		if (action === "stop") expect(storage.kv.get("runtime-lease:42")).toBeUndefined();
		else expect(storage.kv.get("runtime-lease:42")).toMatchObject(successor);
	});
});

it("never dispatches if the lease cannot be durably synced", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("lease-storage-failure"));
	await runInDurableObject(stub, async (_, { storage }) => {
		const failing = { kv: storage.kv, sync: async () => { throw new Error("storage unavailable"); } };
		const persist = persistAttempt(failing, { task: 1, cutoff: 3, attempt: 1, phase: "request" });
		const { provider } = fauxProvider({ provider: "anthropic", models: [{ id: MODEL }] });
		let calls = 0;
		const runtime = {
			origin: "https://runtime.invalid", token: "t".repeat(32), persist,
			fetch: (async () => { calls++; return new Response(null, { status: 500 }); }) as typeof fetch,
		};
		const result = await remoteGeneration(runtime, provider.getModels()[0]!, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, {}).result();
		expect(result.stopReason).toBe("error");
		expect(calls).toBe(0);
		expect(storage.kv.get("runtime-lease:1")).toBeUndefined();
	});
});
