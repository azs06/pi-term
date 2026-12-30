/** The sandbox providers' adapters (src/cloud/fly.ts, e2b.ts), against fakes shaped like their published API specs, and Settings → Sandbox's store. */
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envelope, failureOf, HARDEN, unwrap } from "../../src/cloud/e2b.ts";
import { deadlineS, lifetimeText, machineLabel, PROVIDERS, REMOTE_PROVIDERS, type SandboxSpec, sizeText } from "../../src/cloud/providers.ts";
import { SandboxSettings } from "../../src/cloud/sandbox.ts";
import { SandboxError } from "../../src/cloud/sandbox-http.ts";

type Asked = { method: string; url: URL; headers: Headers; body: any; raw: Uint8Array };
let asked: Asked[];
/** What the fake provider answers, by "METHOD path"; anything else is a 404. */
let answers: Record<string, (request: Asked) => Response | Promise<Response>>;

const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = new URL(String(input));
	const raw = init?.body === undefined ? new Uint8Array() : new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer());
	const headers = new Headers(init?.headers);
	const request: Asked = { method: init?.method ?? "GET", url, headers, raw, body: headers.get("content-type") === "application/json" && raw.length > 0 ? JSON.parse(new TextDecoder().decode(raw)) : undefined };
	asked.push(request);
	expect(init?.signal).toBeInstanceOf(AbortSignal);
	const answer = answers[`${request.method} ${url.host}${url.pathname}`] ?? answers[`${request.method} ${url.pathname}`];
	return answer ? answer(request) : Response.json({ error: "not found" }, { status: 404 });
}) as typeof fetch;

const ran = () => asked.map(({ method, url }) => `${method} ${url.pathname}`);
const SPEC: SandboxSpec = {
	label: "pi.example_root",
	source: "ghcr.io/me/runner@sha256:aa",
	env: {
		HOME: "/Users/me",
		PI_TERM_RUNNER_TOKEN: "runner-secret",
		PI_TERM_RUNNER_BUNDLE_URL: "https://pi.example/runner/cloud-bundle?agent=root",
		PI_TERM_RUNNER_BUNDLE_SHA256: "b".repeat(64),
	},
	size: PROVIDERS.fly.size,
	deadlineS: 8100,
};

beforeEach(() => {
	asked = [];
	answers = {};
});
afterEach(() => vi.restoreAllMocks());

it("marks a deployment's machines for one agent, in characters any provider takes", () => {
	expect(machineLabel("https://pi.example.com", "root")).toBe("pi.example.com_root");
	expect(machineLabel("http://localhost:8787/", "My Agent")).toBe("localhost-8787_my-agent");
});

it("says a machine's size and how long it may run", () => {
	expect(sizeText(PROVIDERS.cloudflare.size)).toBe("2 CPUs, 4 GiB memory, 8 GB disk");
	expect([PROVIDERS.cloudflare, PROVIDERS.e2b].map((each) => lifetimeText(each.lifetimeMs))).toEqual(["2 hours", "45 minutes"]);
	// E2B's free plan ends a sandbox after an hour.
	expect(deadlineS(PROVIDERS.e2b)).toBe(3600);
});

describe("Fly.io", () => {
	const connect = (key = "FlyV1 fm2_abc,fm2_def") => REMOTE_PROVIDERS.fly.connect({ config: { app: "my-box", region: "sin" }, key, fetch: fakeFetch });
	const machine = (id: string, label: string, state = "started") => ({ id, state, config: { metadata: { pi_term: label } } });

	it("starts the image as a machine that ends by itself", async () => {
		answers["POST /v1/apps/my-box/machines"] = () => Response.json({ id: "148e", state: "created" });
		expect(await connect().create(SPEC)).toBe("148e");
		expect(asked[0]!.url.host).toBe("api.machines.dev");
		expect(asked[0]!.headers.get("authorization")).toBe("FlyV1 fm2_abc,fm2_def");
		const { region, config } = asked[0]!.body;
		expect(region).toBe("sin");
		expect(config).toMatchObject({ image: SPEC.source, env: SPEC.env, guest: { cpu_kind: "shared", cpus: 4, memory_mb: 4096 }, metadata: { pi_term: SPEC.label }, auto_destroy: true, restart: { policy: "no" } });
		expect(config.init.exec.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
		expect(config.init.exec[2]).toMatch(/chmod 700 \/\.fly .*exec timeout -k 10 8100 \/usr\/local\/bin\/pi-term-entrypoint$/);
		expect(spawnSync("sh", ["-n", "-c", config.init.exec[2]]).status).toBe(0);
	});

	it("sends a token without a scheme of its own as a bearer token", async () => {
		answers["GET /v1/apps/my-box/machines"] = () => Response.json([]);
		await connect("fo1_abc").list("x");
		expect(asked[0]!.headers.get("authorization")).toBe("Bearer fo1_abc");
	});

	it("lists only machines that are surely ours, and still there", async () => {
		answers["GET /v1/apps/my-box/machines"] = () => Response.json([machine("a", SPEC.label), machine("b", "another"), { id: "c", state: "started" }, machine("d", SPEC.label, "destroyed")]);
		expect(await connect().list(SPEC.label)).toEqual(["a"]);
		expect(asked[0]!.url.searchParams.get("metadata.pi_term")).toBe(SPEC.label);
	});

	it("destroys by force, and one already gone is fine", async () => {
		await connect().destroy("148e");
		expect(asked[0]!.url.search).toBe("?force=true");
		answers["DELETE /v1/apps/my-box/machines/148e"] = () => Response.json({ error: "boom" }, { status: 500 });
		await expect(connect().destroy("148e")).rejects.toThrow("Fly.io answered 500: boom");
	});

	it("refuses an app on the organisation's shared network", async () => {
		answers["GET /v1/apps/my-box"] = () => Response.json({ name: "my-box", network: "default" });
		await expect(connect().check!()).rejects.toThrow("shared private network");
		answers["GET /v1/apps/my-box"] = () => Response.json({ name: "my-box", network: "my-box" });
		await connect().check!();
	});

	it("says what went wrong in words, never with the key", async () => {
		answers["GET /v1/apps/my-box/machines"] = () => Response.json({ error: "token fo1_secret is\n not valid" }, { status: 401 });
		await expect(connect("fo1_secret").list("x")).rejects.toThrow("Fly.io refused the key: token [key] is not valid");
		answers["GET /v1/apps/my-box/machines"] = () => new Response("<html>Bad gateway</html>", { status: 502 });
		await expect(connect().list("x")).rejects.toThrow(/^Fly\.io answered 502$/);
		answers["GET /v1/apps/my-box/machines"] = () => Promise.reject(new DOMException("too slow", "TimeoutError"));
		await expect(connect().list("x")).rejects.toThrow("Fly.io did not answer within 30 s");
	});
});

describe("E2B", () => {
	const connect = () => REMOTE_PROVIDERS.e2b.connect({ config: {}, key: "e2b_secret", fetch: fakeFetch });
	const spec: SandboxSpec = { ...SPEC, source: "tpl1", size: PROVIDERS.e2b.size, deadlineS: 3600 };
	const ENVD = "POST 49983-sbx1.e2b.app/process.Process/Start";
	const stream = (...messages: { end?: boolean; message: unknown }[]) =>
		new Response(
			new Blob(
				messages.map(({ end, message }) => {
					const framed = envelope(message);
					if (end) framed[0] = 2;
					return framed;
				}),
			),
		);
	const ended = (end: object, ...before: unknown[]) => stream({ message: { event: { start: { pid: 7 } } } }, ...before.map((message) => ({ message })), { message: { event: { end } } }, { end: true, message: {} });

	it("starts a sandbox closed to the web, then the runner in it as root, its credential only in the process", async () => {
		answers["POST /v2/sandboxes"] = () => Response.json({ sandboxID: "sbx1", envdAccessToken: "envd-token", domain: null }, { status: 201 });
		answers[ENVD] = () => ended({ exited: true, status: "exit status 0" });
		expect(await connect().create(spec)).toBe("sbx1");
		const [create, boot] = asked as [Asked, Asked];
		expect(create.url.host).toBe("api.e2b.app");
		expect(create.headers.get("x-api-key")).toBe("e2b_secret");
		expect(create.body).toEqual({ templateID: "tpl1", timeout: 3600, metadata: { pi_term: spec.label }, allow_internet_access: true, network: { allowPublicTraffic: false } });
		// The account's key never goes into the sandbox.
		expect([...boot.headers.values()].join()).not.toContain("e2b_secret");
		expect(boot.headers.get("x-access-token")).toBe("envd-token");
		expect(boot.headers.get("authorization")).toBe(`Basic ${btoa("root:")}`);
		expect(boot.headers.get("content-type")).toBe("application/connect+json");
		const message = unwrap(boot.raw)[0]!.message as any;
		expect(message.stdin).toBe(false);
		expect(message.process.envs).toMatchObject({ ...spec.env, PI_TERM_BOOT: "exec timeout -k 10 3600 /usr/local/bin/pi-term-entrypoint", AGENT_BROWSER_EXECUTABLE_PATH: "/usr/bin/chromium" });
		const script = message.process.args.at(-1) as string;
		expect(script).not.toContain("runner-secret");
		// The machine is locked down before the runner starts, and not started when that fails.
		expect(script.startsWith(`${HARDEN}\nsetsid `)).toBe(true);
		expect(HARDEN.startsWith("set -eu\n")).toBe(true);
		expect(spawnSync("bash", ["-n", "-c", script]).status).toBe(0);
	});

	it.each<[string, () => Response | Promise<Response>, string]>([
		["the answer is lost", () => Promise.reject(new TypeError("connection reset")), "could not be reached (connection reset)"],
		["there is no answer in time", () => Promise.reject(new DOMException("too slow", "TimeoutError")), "did not answer within 30 s"],
		["a gateway gives up", () => new Response("", { status: 504 }), "answered 504"],
		["the answer breaks off as it is read", () => new Response(new ReadableStream({ pull: (controller) => controller.error(new Error("cut")) })), "cut"],
		["the answer ends early", () => stream({ message: { event: { start: { pid: 7 } } } }), "did not say whether the command ended"],
		["the stream fails after the script began", () => stream({ message: { event: { start: { pid: 7 } } } }, { end: true, message: { error: { code: "unavailable" } } }), "unavailable"],
		["the script was killed", () => ended({ exitCode: -1, status: "signal: killed" }), "exit -1"],
	])("leaves the sandbox to the Box when the runner may be up: %s", async (_what, answer, said) => {
		answers["POST /v2/sandboxes"] = () => Response.json({ sandboxID: "sbx1", envdAccessToken: "envd-token" }, { status: 201 });
		answers[ENVD] = answer;
		const failure = await connect().create(spec).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(SandboxError);
		expect((failure as SandboxError).message).toContain(said);
		// Not a refusal, so the Box looks for it.
		expect((failure as SandboxError).refused).toBe(false);
		expect(ran()).toEqual(["POST /v2/sandboxes", "POST /process.Process/Start"]);
	});

	it.each<[string, () => Response]>([
		["envd refuses the call", () => Response.json({ message: "no" }, { status: 401 })],
		["there is no way in", () => Response.json({})],
	])("destroys a sandbox at once when the runner surely isn't up: %s", async (what, answer) => {
		answers["POST /v2/sandboxes"] = () => Response.json({ sandboxID: "sbx1", ...(what.startsWith("envd") && { envdAccessToken: "envd-token" }) }, { status: 201 });
		answers[ENVD] = answer;
		answers["DELETE /sandboxes/sbx1"] = () => new Response(null, { status: 204 });
		const failure = await connect().create(spec).catch((error: unknown) => error);
		expect((failure as SandboxError).refused).toBe(false);
		expect(ran().at(-1)).toBe("DELETE /sandboxes/sbx1");
	});

	it("takes the runner for started when the script ended well, whatever became of the stream after", async () => {
		answers["POST /v2/sandboxes"] = () => Response.json({ sandboxID: "sbx1", envdAccessToken: "envd-token" }, { status: 201 });
		answers[ENVD] = () => stream({ message: { event: { end: { exited: true } } } }, { end: true, message: { error: { code: "unavailable" } } });
		expect(await connect().create(spec)).toBe("sbx1");
	});

	it("destroys a sandbox whose runner could not be started", async () => {
		answers["POST /v2/sandboxes"] = () => Response.json({ sandboxID: "sbx1", envdAccessToken: "envd-token" }, { status: 201 });
		answers[ENVD] = () => ended({ exitCode: 1, exited: true }, { event: { data: { stderr: btoa("passwd: nope\n") } } });
		answers["DELETE /sandboxes/sbx1"] = () => new Response(null, { status: 204 });
		await expect(connect().create(spec)).rejects.toThrow("E2B could not start the runner: passwd: nope");
		expect(ran().at(-1)).toBe("DELETE /sandboxes/sbx1");
	});

	it("reads how a command ended", () => {
		const bytes = (...messages: { end?: boolean; message: unknown }[]) => {
			const parts = messages.map(({ end, message }) => {
				const framed = envelope(message);
				if (end) framed[0] = 2;
				return [...framed];
			});
			return new Uint8Array(parts.flat());
		};
		expect(failureOf(bytes({ message: { event: { end: { exited: true } } } }, { end: true, message: {} }))).toBeUndefined();
		expect(failureOf(bytes({ message: { event: { end: { exitCode: 3, exited: true } } } }))).toEqual({ why: "exit 3", exited: true });
		expect(failureOf(bytes({ end: true, message: { error: { code: "unauthenticated", message: "no" } } }))).toEqual({ why: "no", exited: false });
		// Cut off part way.
		expect(failureOf(bytes({ message: { event: { start: { pid: 1 } } } }).subarray(0, 9))).toMatchObject({ why: expect.stringContaining("did not say"), exited: false });
	});

	it("lists its own sandboxes and destroys one, already gone or not", async () => {
		answers["GET /v2/sandboxes"] = () => Response.json([{ sandboxID: "a", metadata: { pi_term: spec.label } }, { sandboxID: "b", metadata: { pi_term: "x" } }, { sandboxID: "c" }]);
		expect(await connect().list(spec.label)).toEqual(["a"]);
		expect(asked[0]!.url.searchParams.get("metadata")).toBe("pi_term=pi.example_root");
		await connect().destroy("gone");
	});

	it("builds a template from the image and follows the build", async () => {
		const status = "GET /templates/tpl1/builds/b1/status";
		answers["POST /v3/templates"] = () => Response.json({ templateID: "tpl1", buildID: "b1" }, { status: 202 });
		answers["POST /v2/templates/tpl1/builds/b1"] = () => new Response(null, { status: 202 });
		const { templates } = connect();
		const build = await templates!.build("pi-term-x", "ghcr.io/me/runner@sha256:aa", PROVIDERS.e2b.size);
		expect(build).toEqual({ templateId: "tpl1", buildId: "b1" });
		expect(asked.map((each) => each.body)).toEqual([{ name: "pi-term-x", cpuCount: 2, memoryMB: 4096 }, { fromImage: "ghcr.io/me/runner@sha256:aa" }]);
		answers[status] = () => Response.json({ status: "waiting" });
		expect(await templates!.status(build)).toEqual({ state: "building" });
		answers[status] = () => Response.json({ status: "ready" });
		expect(await templates!.status(build)).toEqual({ state: "ready" });
		answers[status] = () => Response.json({ status: "error", reason: { message: "could not pull" } });
		expect(await templates!.status(build)).toEqual({ state: "failed", reason: "could not pull" });
		delete answers[status];
		expect(await templates!.status(build)).toEqual({ state: "failed", reason: "the template is gone" });
	});
});

describe("Settings → Sandbox's store", () => {
	const IMAGE = "ghcr.io/me/runner@sha256:aa";
	let kept: Map<string, unknown>;
	const settings = (options: { image?: string; keyMaterial?: string } = {}) =>
		new SandboxSettings({
			kv: { get: (key: string) => structuredClone(kept.get(key)), put: (key: string, value: unknown) => void kept.set(key, structuredClone(value)) } as unknown as SyncKvStorage,
			keyMaterial: "keyMaterial" in options ? options.keyMaterial : "key material",
			label: "pi.example_root",
			image: "image" in options ? options.image : IMAGE,
			fetch: fakeFetch,
		});
	const of = (store: SandboxSettings, id: string) => store.view(null, null).providers.find((each) => each.id === id)!;
	const FLY = { config: { app: "my-box", region: "sin" }, key: "FlyV1 fm2_secret" };

	beforeEach(() => {
		kept = new Map();
		answers["GET /v1/apps/my-box"] = () => Response.json({ network: "my-box" });
		answers["GET /v1/apps/my-box/machines"] = () => Response.json([]);
		answers["GET /v2/sandboxes"] = () => Response.json([]);
		answers["POST /v3/templates"] = () => Response.json({ templateID: "tpl1", buildID: "b1" }, { status: 202 });
		answers["POST /v2/templates/tpl1/builds/b1"] = () => new Response(null, { status: 202 });
		answers["POST /v2/templates/tpl1/builds/b2"] = () => new Response(null, { status: 202 });
	});

	it("starts on Cloudflare, with nothing set up", () => {
		const store = settings();
		expect(store.host()).toBeUndefined();
		expect(store.view(null, null)).toMatchObject({ chosen: "cloudflare", running: null, canStoreKeys: true, hasImage: true });
		expect(store.view(null, null).providers.map(({ id, state }) => [id, state])).toEqual([["cloudflare", "ready"], ["fly", "off"], ["e2b", "off"]]);
		expect(() => store.choose("fly")).toThrow("Set up Fly.io first.");
		expect(() => store.choose("constructor")).toThrow("unknown sandbox provider");
	});

	it("keeps the size picked across providers and their set-up, and prices each", async () => {
		const store = settings();
		expect(store.view(null, null)).toMatchObject({ size: "standard", runningSize: null });
		expect(store.view(null, null).sizes.map(({ id, size, hourly, mostUsd }) => [id, size, ...[hourly.floorUsd, hourly.atMostUsd, mostUsd].map((usd) => usd.toFixed(2))])).toEqual([
			["tiny", "1 CPU, 1 GiB memory, 8 GB disk", "0.01", "0.08", "0.17"],
			["standard", "2 CPUs, 4 GiB memory, 8 GB disk", "0.04", "0.18", "0.36"],
			["large", "4 CPUs, 12 GiB memory, 20 GB disk", "0.11", "0.40", "0.80"],
		]);
		store.resize("large");
		await store.set("fly", FLY);
		store.choose("fly");
		expect(store.view(null, null)).toMatchObject({ chosen: "fly", size: "large" });
		expect(of(store, "fly").size).toBe("8 CPUs, 12 GiB memory, 8 GB disk");
		// E2B's is fixed when its template is built: one size, and the one picked is there again on another provider.
		expect(of(store, "e2b").size).toBe("2 CPUs, 4 GiB memory, 10 GB disk");
		store.remove("fly");
		expect(store.view(null, null)).toMatchObject({ chosen: "cloudflare", size: "large" });
		expect(() => store.resize("huge")).toThrow("unknown size");
	});

	it("checks an account before storing it, stores the key sealed, and gives it to the Box still sealed", async () => {
		const store = settings();
		await store.set("fly", FLY);
		expect(ran()).toEqual(["GET /v1/apps/my-box", "GET /v1/apps/my-box/machines"]);
		// Setting one up doesn't move the machine.
		expect(store.chosen).toBe("cloudflare");
		store.choose("fly");
		const host = store.host()!;
		expect(host).toMatchObject({ provider: "fly", config: FLY.config, source: IMAGE });
		expect(JSON.stringify([...kept, host, store.view(null, null)])).not.toContain("fm2_secret");
		expect(of(store, "fly").setup!.fields.map((field) => field.value)).toEqual(["my-box", "sin"]);
	});

	it("stores nothing the provider refuses, or that can't be right", async () => {
		const store = settings();
		await expect(store.set("fly", { ...FLY, config: { app: "my-box" } })).rejects.toThrow("A region is three letters");
		await expect(store.set("fly", { config: FLY.config })).rejects.toThrow("Deploy token is needed.");
		await expect(store.set("fly", { ...FLY, key: "a\nb" })).rejects.toThrow("That isn't a deploy token.");
		expect(asked).toEqual([]);
		answers["GET /v1/apps/my-box"] = () => Response.json({ error: "unauthorized" }, { status: 401 });
		await expect(store.set("fly", FLY)).rejects.toThrow("Fly.io refused the key: unauthorized");
		expect(kept.size).toBe(0);
		await expect(settings({ keyMaterial: undefined }).set("fly", FLY)).rejects.toThrow("CONNECTORS_KEY");
		await expect(settings({ image: undefined }).set("fly", FLY)).rejects.toThrow("isn't published");
	});

	it("keeps the stored key when only the details change, and goes back to Cloudflare when the one chosen is removed", async () => {
		const store = settings();
		await store.set("fly", FLY);
		store.choose("fly");
		await store.set("fly", { config: { app: "my-box", region: "iad" } });
		expect(asked.at(-1)!.headers.get("authorization")).toBe(FLY.key);
		expect(store.host()).toMatchObject({ config: { region: "iad" } });
		store.remove("fly");
		expect(store.chosen).toBe("cloudflare");
		expect(JSON.stringify([...kept])).not.toContain("my-box");
	});

	it("lets E2B be chosen once its template is built, and rebuilds it for a new image while the last one serves", async () => {
		const status = "GET /templates/tpl1/builds/b1/status";
		const store = settings();
		await store.set("e2b", { key: "e2b_secret" });
		expect(asked.at(-2)!.body.name).toBe("pi-term-pi-example-root");
		expect(of(store, "e2b").state).toBe("building");
		expect(() => store.choose("e2b")).toThrow("doesn't have its copy of the machine yet");
		answers[status] = () => Response.json({ status: "building" });
		await store.refresh();
		expect(of(store, "e2b").state).toBe("building");
		answers[status] = () => Response.json({ status: "ready" });
		await store.refresh();
		expect(of(store, "e2b").state).toBe("ready");
		store.choose("e2b");
		// Up to date: nothing is asked.
		asked = [];
		await store.refresh();
		expect(asked).toEqual([]);

		const deployed = settings({ image: "ghcr.io/me/runner@sha256:bb" });
		answers["POST /v3/templates"] = () => Response.json({ templateID: "tpl1", buildID: "b2" }, { status: 202 });
		await deployed.refresh();
		expect(ran()).toEqual(["POST /v3/templates", "POST /v2/templates/tpl1/builds/b2"]);
		expect(deployed.host()).toMatchObject({ provider: "e2b", source: "tpl1" });
		// A failed rebuild leaves the last one in use, and isn't begun again by itself.
		answers["GET /templates/tpl1/builds/b2/status"] = () => Response.json({ status: "error", reason: { message: "no" } });
		await deployed.refresh();
		asked = [];
		await deployed.refresh();
		expect(asked).toEqual([]);
		expect(of(deployed, "e2b").state).toBe("ready");
	});

	it("says an update of the copy in use failed, keeps that copy, and tries again when asked", async () => {
		const old = settings();
		await old.set("e2b", { key: "e2b_secret" });
		answers["GET /templates/tpl1/builds/b1/status"] = () => Response.json({ status: "ready" });
		await old.refresh();
		old.choose("e2b");
		expect(of(old, "e2b").update).toBeUndefined();
		const store = settings({ image: "ghcr.io/me/runner@sha256:bb" });
		// Not even begun: said, and tried again by itself.
		answers["POST /v3/templates"] = () => Response.json({ message: "too many builds" }, { status: 429 });
		await store.refresh();
		await store.refresh();
		expect(of(store, "e2b")).toMatchObject({ state: "ready", update: { failed: "E2B answered 429: too many builds" } });
		answers["POST /v3/templates"] = () => Response.json({ templateID: "tpl1", buildID: "b2" }, { status: 202 });
		await store.refresh();
		expect(of(store, "e2b")).toMatchObject({ state: "ready", update: {} });
		expect(of(store, "e2b").update).not.toHaveProperty("failed");
		answers["GET /templates/tpl1/builds/b2/status"] = () => Response.json({ status: "error", reason: { message: "could not pull" } });
		for (let i = 0; i < 3; i++) await store.refresh();
		expect(of(store, "e2b")).toMatchObject({ state: "ready", update: { failed: "could not pull" } });
		expect(store.host()).toMatchObject({ provider: "e2b", source: "tpl1" });
		// Settings' "Try again": the details as they are, without a key.
		await store.set("e2b", { config: {} });
		expect(of(store, "e2b").update).toEqual({});
		expect(store.chosen).toBe("e2b");
		expect(store.host()).toMatchObject({ provider: "e2b", source: "tpl1" });
		answers["GET /templates/tpl1/builds/b2/status"] = () => Response.json({ status: "ready" });
		await store.refresh();
		expect(of(store, "e2b")).toMatchObject({ state: "ready" });
		expect(of(store, "e2b").update).toBeUndefined();
		// Another key may be another account's: its copy isn't there.
		await store.set("e2b", { key: "e2b_other" });
		expect(of(store, "e2b").state).toBe("building");
		expect(store.chosen).toBe("cloudflare");
	});

	it("says why a first build failed, and tries again with the key it has", async () => {
		const store = settings();
		await store.set("e2b", { key: "e2b_secret" });
		answers["GET /templates/tpl1/builds/b1/status"] = () => Response.json({ status: "error", reason: { message: "could not pull" } });
		await store.refresh();
		expect(of(store, "e2b")).toMatchObject({ state: "failed", reason: "could not pull" });
		await store.set("e2b", {});
		expect(of(store, "e2b").state).toBe("building");
	});

	it.each([
		["the stored key", {}],
		["a key typed", { key: FLY.key }],
	])("stores nothing from a save with %s that finishes checking after the provider was removed", async (_what, key) => {
		const store = settings();
		await store.set("fly", FLY);
		const machines = answers["GET /v1/apps/my-box/machines"]!;
		answers["GET /v1/apps/my-box/machines"] = (...args) => {
			store.remove("fly");
			return machines(...args);
		};
		await expect(store.set("fly", { config: FLY.config, ...key })).rejects.toThrow("Fly.io was changed or removed meanwhile, so this wasn't saved.");
		expect(of(store, "fly").state).toBe("off");
		expect(JSON.stringify([...kept])).not.toContain("my-box");
		// Removed and set up again meanwhile: the new one stands.
		answers["GET /v1/apps/my-box/machines"] = machines;
		await store.set("fly", FLY);
		let late: Promise<void> | undefined;
		answers["GET /v1/apps/my-box/machines"] = async (...args) => {
			answers["GET /v1/apps/my-box/machines"] = machines;
			store.remove("fly");
			await (late = store.set("fly", { ...FLY, config: { app: "my-box", region: "iad" } }));
			return machines(...args);
		};
		await expect(store.set("fly", { config: FLY.config, ...key })).rejects.toThrow("meanwhile");
		await late;
		store.choose("fly");
		expect(store.host()!.config).toEqual({ app: "my-box", region: "iad" });
	});

	it("doesn't undo a removal made while a build was asked about", async () => {
		const store = settings();
		await store.set("e2b", { key: "e2b_secret" });
		answers["GET /templates/tpl1/builds/b1/status"] = () => {
			store.remove("e2b");
			return Response.json({ status: "ready" });
		};
		await store.refresh();
		expect(of(store, "e2b").state).toBe("off");
	});
});
