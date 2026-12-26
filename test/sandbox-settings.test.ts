/** Settings → Sandbox's routes, and where a start of the cloud machine goes. */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { cloudTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import type { InstanceSize } from "../src/cloud/providers.ts";
import type { SandboxHost } from "../src/cloud/sandbox.ts";
import type { RunnerHello } from "../src/runner/protocol.ts";
import { openRunnerSocket, waitForRunner } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
const IMAGE = "ghcr.io/me/runner@sha256:aa";
let starts: { token: string; size?: InstanceSize; host?: SandboxHost }[];
let stops: number;
let asked: string[];
let hasCloud: boolean;

beforeEach(() => {
	starts = [];
	stops = 0;
	asked = [];
	hasCloud = true;
	cloudTiming.startMs = 5_000;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model: { provider: "faux", modelId: "tools" },
			connectorsKey: "test key",
			sandboxImage: IMAGE,
			sandboxFetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
				const { pathname } = new URL(String(input));
				asked.push(`${init?.method ?? "GET"} ${pathname}`);
				if (pathname === "/v1/apps/my-box") return Response.json({ network: "my-box" });
				if (pathname === "/v1/apps/my-box/machines") return Response.json([]);
				return Response.json({ error: "app not found" }, { status: 404 });
			}) as typeof fetch,
			...(hasCloud && { cloud: { start: async (options) => void starts.push(options), touch: async () => {}, stopIfIdle: async () => void stops++ } }),
		};
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
const states = (body: any) => Object.fromEntries(body.providers.map((each: any) => [each.id, each.state]));
const FLY = { config: { app: "my-box", region: "sin" }, key: "FlyV1 fm2_secret" };

const CLOUD: RunnerHello = { type: "hello", runnerId: "cloud", hostname: "cloud", platform: "linux", home: "/Users/test", version: "test", access: { folders: [] }, defaultCwd: "/Users/test/workspace" };

async function connect(stub: DurableObjectStub, token: string) {
	const socket = await openRunnerSocket(stub, "cloud", token);
	socket.send(JSON.stringify(CLOUD));
	await waitForRunner(stub, "cloud");
	return socket;
}

it("sets a provider up, picks it, and never gives its key back", async () => {
	const stub = agent("sandbox-routes");
	expect((await call(stub, "/sandbox")).body).toMatchObject({ configured: true, chosen: "cloudflare", running: null, canStoreKeys: true, hasImage: true });
	const set = await call(stub, "/sandbox/providers/fly", "PUT", FLY);
	expect(states(set.body)).toEqual({ cloudflare: "ready", fly: "ready", e2b: "off" });
	const picked = await call(stub, "/sandbox", "PUT", { provider: "fly" });
	expect(picked.body.chosen).toBe("fly");
	expect(JSON.stringify([set.body, picked.body])).not.toContain("fm2_secret");
	await inside(stub, (_agent, state) => expect(JSON.stringify([...state.storage.kv.list()])).not.toContain("fm2_secret"));
	const removed = await call(stub, "/sandbox/providers/fly", "DELETE");
	expect(removed.body.chosen).toBe("cloudflare");
	expect(states(removed.body).fly).toBe("off");
});

it("answers what the user can put right as such, and stores nothing then", async () => {
	const stub = agent("sandbox-refusals");
	const refused = async (path: string, method: string, body: unknown) => {
		const { status, body: answer } = await call(stub, path, method, body);
		expect(status).toBe(400);
		return answer.error as string;
	};
	expect(await refused("/sandbox/providers/fly", "PUT", { ...FLY, config: { app: "other", region: "sin" } })).toBe("Fly.io answered 404: app not found");
	expect(await refused("/sandbox/providers/daytona", "PUT", FLY)).toBe("unknown sandbox provider");
	expect(await refused("/sandbox", "PUT", { provider: "fly" })).toBe("Set up Fly.io first.");
	expect(await refused("/sandbox", "PUT", [])).toBe("a JSON object is needed");
	expect((await call(stub, "/sandbox", "POST", {})).status).toBe(404);
	expect((await call(stub, "/sandbox/else")).status).toBe(404);
	expect(states((await call(stub, "/sandbox")).body).fly).toBe("off");
});

it("says there is no cloud machine on a deployment without one", async () => {
	hasCloud = false;
	expect((await call(agent("sandbox-none"), "/sandbox")).body).toEqual({ configured: false });
});

it("the next start goes to the provider picked, its key still sealed, and the agent is told that machine's size", async () => {
	const stub = agent("sandbox-start");
	const start = () => inside(stub, (instance) => void instance.startCloud(undefined));
	const context = async () => {
		faux.setResponses([fauxAssistantMessage("Hi.")]);
		const { submissionId } = (await call(stub, "/submit?conversation=1", "POST", { text: "Hello" })).body;
		await call(stub, `/wait?submission=${submissionId}`);
		return JSON.stringify((await call(stub, "/context?conversation=1")).body);
	};
	await start();
	await expect.poll(() => starts.length).toBe(1);
	expect(starts[0]).not.toHaveProperty("host");
	const first = await connect(stub, starts[0]!.token);
	expect((await call(stub, "/sandbox")).body.running).toBe("cloudflare");

	await call(stub, "/sandbox/providers/fly", "PUT", FLY);
	await call(stub, "/sandbox", "PUT", { provider: "fly" });
	// The one that is up stays where it is.
	expect((await call(stub, "/sandbox")).body).toMatchObject({ chosen: "fly", running: "cloudflare" });
	expect(await context()).toContain("(Linux, 2 CPUs, 4 GiB memory, 8 GB disk unless started at another size, with");
	first.close();
	await expect.poll(async () => (await call(stub, "/sandbox")).body.running).toBeNull();

	await start();
	await expect.poll(() => starts.length).toBe(2);
	expect(starts[1]!.host).toMatchObject({ provider: "fly", config: FLY.config, source: IMAGE });
	expect(JSON.stringify(starts[1])).not.toContain("fm2_secret");
	await connect(stub, starts[1]!.token);
	expect((await call(stub, "/sandbox")).body.running).toBe("fly");
	expect(await context()).toContain("(Linux, 4 CPUs, 4 GiB memory, 8 GB disk unless started at another size, with");
});

it("a size picked is the next start's, and one nobody uses makes way for it at once", async () => {
	const stub = agent("sandbox-size");
	const start = () => inside(stub, (instance) => void instance.startCloud(undefined));
	expect((await call(stub, "/sandbox")).body).toMatchObject({ size: "standard", runningSize: null });
	// Nothing is up: nothing to stop.
	await call(stub, "/sandbox", "PUT", { size: "tiny" });
	expect(stops).toBe(0);
	await start();
	await expect.poll(() => starts.length).toBe(1);
	expect(starts[0]!.size).toEqual({ vcpu: 1, memoryMib: 1024, diskMb: 8000 });
	const first = await connect(stub, starts[0]!.token);
	expect((await call(stub, "/sandbox", "PUT", { size: "standard" })).body).toMatchObject({ size: "standard", runningSize: "tiny" });
	expect(stops).toBe(1);
	// Back to what it is up at: it may stay.
	await call(stub, "/sandbox", "PUT", { size: "tiny" });
	expect(stops).toBe(1);
	expect((await call(stub, "/sandbox", "PUT", { size: "huge" })).status).toBe(400);
	first.close();
	await expect.poll(async () => (await call(stub, "/sandbox")).body.runningSize).toBeNull();
	// After a crash, never smaller than it was.
	await call(stub, "/sandbox", "PUT", { size: "standard" });
	await inside(stub, (instance) => {
		instance.crashRestart = true;
		void instance.startCloud(undefined);
		instance.crashRestart = false;
	});
	await expect.poll(() => starts.length).toBe(2);
	expect(starts[1]!.size).toEqual({ vcpu: 2, memoryMib: 4096, diskMb: 8000 });
});
