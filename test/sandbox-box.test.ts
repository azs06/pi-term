/** The Box with its machine at another provider (src/cloud/box.ts): started, watched, stopped, and never left behind. */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { Box, type BoxStart, IDLE_STOP_MS } from "../src/cloud/box.ts";
import { REMOTE_PROVIDERS, type SandboxApi, type SandboxSpec } from "../src/cloud/providers.ts";
import { type SandboxHost, sandboxVault } from "../src/cloud/sandbox.ts";
import { SandboxError } from "../src/cloud/sandbox-http.ts";
import type { Env } from "../src/index.ts";

const MINUTE = 60_000;
const START = Date.parse("2026-12-10T00:00:00Z");
const LABEL = "pi.example_root";

/** A provider's account: the machines on it, and what goes wrong. */
class FakeAccount implements SandboxApi {
	machines = new Map<string, SandboxSpec>();
	made = 0;
	refuse: Partial<Record<"create" | "list" | "destroy", string>> = {};
	/** Every call is refused, as with a revoked key. */
	revoked = false;
	/** Runs once a machine exists, before `create` answers. */
	created: () => Promise<void> = async () => {};
	/** Runs once a list is made up, before it is answered. */
	listed: () => Promise<void> = async () => {};
	/** `create` answers nothing in time and no machine is there yet: `appear` makes it later. */
	slow = false;
	/** What each start asked for, in order. */
	asked: SandboxSpec[] = [];
	/** The machine of the last start, or of the one before that (-2), now that it is there. */
	appear(start = -1) {
		const id = `m${++this.made}`;
		this.machines.set(id, this.asked.at(start)!);
		return id;
	}
	async create(spec: SandboxSpec) {
		if (this.revoked) throw new SandboxError("Fly.io refused the key", 401);
		this.asked.push(spec);
		if (this.slow) throw new SandboxError("Fly.io did not answer within 120 s");
		const id = `m${++this.made}`;
		this.machines.set(id, spec);
		await this.created();
		if (this.refuse.create !== undefined) throw new Error(this.refuse.create);
		return id;
	}
	async list(label: string) {
		if (this.revoked) throw new SandboxError("Fly.io refused the key", 401);
		if (this.refuse.list !== undefined) throw new Error(this.refuse.list);
		const found = [...this.machines].filter(([, spec]) => spec.label === label).map(([id]) => id);
		await this.listed();
		return found;
	}
	async destroy(id: string) {
		if (this.refuse.destroy !== undefined) throw new Error(this.refuse.destroy);
		this.machines.delete(id);
	}
}

class TestBox extends Box {
	accounts!: Record<string, SandboxApi>;
	protected override async account(host: SandboxHost): Promise<SandboxApi> {
		return this.accounts[host.provider]!;
	}
}

type Bench = { box: TestBox; fly: FakeAccount; e2b: FakeAccount; calls: string[]; agent: { busy: boolean; connected?: number; flushes: boolean; check?: () => Promise<boolean> }; alarmAt: () => number | null; at: (ms: number) => void; reopen: () => TestBox; kv: SyncKvStorage };

/** A Box over a fresh object's storage; its alarm is run by hand, and the time is the test's. */
async function bench(name: string, run: (bench: Bench) => Promise<void>) {
	let now = START;
	vi.spyOn(Date, "now").mockImplementation(() => now);
	await runInDurableObject(env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName(`box-${name}`)), async (_probe, state) => {
		let alarm: number | null = null;
		Object.assign(state.storage, { setAlarm: async (at: number) => void (alarm = at), getAlarm: async () => alarm, deleteAlarm: async () => void (alarm = null) });
		const calls: string[] = [];
		const agent: Bench["agent"] = { busy: false, flushes: true };
		const stub = {
			cloudBusy: async () => agent.check?.() ?? agent.busy,
			cloudStartConnected: async (stamp: number) => agent.check?.() ?? agent.connected === stamp,
			flushCloudNotes: async (last?: boolean) => (calls.push(`flush${last ? " last" : ""}`), agent.flushes ? { ok: true } : { ok: false, error: "git push: rejected" }),
			saveCloudWorkspace: async () => (calls.push("save"), { saved: true }),
			cloudNotesUnsaved: async () => void calls.push("unsaved"),
		};
		const accounts = { fly: new FakeAccount(), e2b: new FakeAccount() };
		const reopen = () => Object.assign(new TestBox(state, { ...env, AGENT: { idFromName: (id: string) => id, get: () => stub } } as unknown as Env), { accounts });
		await run({ box: reopen(), ...accounts, calls, agent, alarmAt: () => alarm, at: (ms) => (now = START + ms), reopen, kv: state.storage.kv });
	});
}

afterEach(() => vi.restoreAllMocks());

const host = (provider: "fly" | "e2b"): SandboxHost => ({ provider, config: {}, key: { iv: "", data: "" }, source: `${provider}-source` });
const starting = (provider: "fly" | "e2b" = "fly"): BoxStart => ({ agent: "root", token: "t", url: "https://pi.example", home: "/Users/me", author: { name: "Me", email: "me@example.com" }, host: host(provider) });

it("starts the runner there with what the container gets, and a limit of its own", async () => {
	await bench("start", async ({ box, fly, alarmAt }) => {
		await box.start(starting());
		expect([...fly.machines.values()]).toEqual([
			expect.objectContaining({
				label: expect.stringMatching(new RegExp(`^${LABEL}_[0-9a-f]{16}$`)),
				source: "fly-source",
				deadlineS: 135 * 60,
				env: expect.objectContaining({ HOME: "/Users/me", PI_TERM_URL: "https://pi.example", PI_TERM_AGENT: "root", PI_TERM_RUNNER: "cloud", PI_TERM_RUNNER_TOKEN: "t", GIT_AUTHOR_NAME: "Me" }),
			}),
		]);
		expect(alarmAt()).toBe(START + IDLE_STOP_MS);
	});
});

it("stops one nobody uses, once its work is saved, and counts its time at the provider's price", async () => {
	await bench("idle", async ({ box, fly, calls, agent, alarmAt, at }) => {
		await box.start(starting("fly"));
		at(5 * MINUTE);
		agent.busy = true;
		await box.alarm();
		expect(fly.machines.size).toBe(1);
		expect(alarmAt()).toBe(START + 10 * MINUTE);
		at(10 * MINUTE);
		agent.busy = false;
		await box.alarm();
		expect(calls).toEqual(["flush", "save"]);
		expect(fly.machines.size).toBe(0);
		expect(alarmAt()).toBeNull();
		at(60 * MINUTE);
		const usage = await box.usage("UTC");
		expect(usage).toMatchObject({ awake: false, awakeMs: 10 * MINUTE });
		expect(usage.floorUsd).toBeCloseTo(0.03718 / 6, 5);
	});
});

it("stops one at its provider's own lifetime, whatever uses it", async () => {
	await bench("lifetime", async ({ box, e2b, calls, agent, alarmAt, at }) => {
		await box.start(starting("e2b"));
		agent.busy = true;
		// Nor does it wait for its notes to go through: the provider ends it soon after.
		agent.flushes = false;
		at(43 * MINUTE);
		await box.touch();
		expect(alarmAt()).toBe(START + 45 * MINUTE);
		at(45 * MINUTE);
		await box.alarm();
		expect(calls).toEqual(["flush last", "save", "unsaved"]);
		expect(e2b.machines.size).toBe(0);
	});
});

it("replaces a machine that is up, also when the next one is at another provider", async () => {
	await bench("replace", async ({ box, fly, e2b }) => {
		await box.start(starting("fly"));
		await box.start(starting("fly"));
		expect([...fly.machines.keys()]).toEqual(["m2"]);
		await box.start(starting("e2b"));
		expect([fly.machines.size, e2b.machines.size]).toEqual([0, 1]);
	});
});

it("starts elsewhere even when the last provider can't be reached, and stops that one once it can", async () => {
	await bench("unreachable", async ({ box, fly, e2b, at }) => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		await box.start(starting("fly"));
		fly.refuse = { list: "down", destroy: "down" };
		await box.start(starting("e2b"));
		expect([fly.machines.size, e2b.machines.size]).toEqual([1, 1]);
		fly.refuse = {};
		at(MINUTE);
		await box.alarm();
		expect([fly.machines.size, e2b.machines.size]).toEqual([0, 1]);
	});
});

it("clears away what a failed start left, and says why it failed", async () => {
	await bench("failed", async ({ box, fly, kv }) => {
		fly.refuse.create = "Fly.io did not answer within 120 s";
		await expect(box.start(starting())).rejects.toThrow("did not answer");
		expect(fly.machines.size).toBe(0);
		expect(kv.get("remote")).toBeUndefined();
		expect(await box.usage("UTC")).toMatchObject({ awake: false });
	});
});

it("counts nothing for a start refused outright: no machine is looked for afterwards", async () => {
	await bench("refused", async ({ box, fly, at, kv }) => {
		fly.revoked = true;
		await expect(box.start(starting())).rejects.toThrow("refused the key");
		expect(kv.get("remote")).toBeUndefined();
		at(60 * MINUTE);
		expect(await box.usage("UTC")).toMatchObject({ awake: false, awakeMs: 0 });
	});
});

it("finds and stops a machine whose start was cut off or couldn't be cleared away, without saving or telling", async () => {
	await bench("cut-off", async ({ box, fly, calls, alarmAt, at, reopen }) => {
		fly.refuse = { create: "no answer" };
		fly.created = async () => void (fly.refuse.list = "down");
		await expect(box.start(starting())).rejects.toThrow("no answer");
		expect(fly.machines.size).toBe(1);
		fly.refuse = {};
		at(MINUTE);
		expect(alarmAt()).toBe(START + MINUTE);
		await reopen().alarm();
		expect(fly.machines.size).toBe(0);
		at(5 * MINUTE);
		await reopen().alarm();
		expect(await box.usage("UTC")).toMatchObject({ awake: false });
		expect(calls).toEqual([]);
	});
});

it("asks again when the provider won't destroy one, telling nothing twice, until it has ended by itself", async () => {
	await bench("refusing", async ({ box, fly, calls, alarmAt, at, kv }) => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		await box.start(starting());
		fly.refuse.destroy = "down";
		at(5 * MINUTE);
		await box.alarm();
		expect(alarmAt()).toBe(START + 6 * MINUTE);
		at(6 * MINUTE);
		await box.alarm();
		expect(alarmAt()).toBe(START + 8 * MINUTE);
		expect(calls).toEqual(["flush", "save"]);
		expect(await box.usage("UTC")).toMatchObject({ awake: true });
		// Used meanwhile: it is in use again, and stopped as usual later.
		await box.touch();
		expect(alarmAt()).toBe(START + 11 * MINUTE);
		at(136 * MINUTE);
		await box.alarm();
		expect(kv.get("remote")).toBeUndefined();
	});
});

it("forgets a machine that ended by itself, counting its time only to soon after it was last seen", async () => {
	await bench("gone", async ({ box, fly, calls, at }) => {
		await box.start(starting());
		fly.machines.clear();
		at(20 * MINUTE);
		await box.alarm();
		expect(calls).toEqual([]);
		expect(await box.usage("UTC")).toMatchObject({ awake: false, awakeMs: 7 * MINUTE });
	});
});

it("a stop that is late never takes the machine a newer start made", async () => {
	await bench("late", async ({ box, fly, at, alarmAt }) => {
		await box.start(starting());
		at(5 * MINUTE);
		// The alarm's stop is destroying as a run starts the machine again.
		const [, second] = await Promise.all([box.alarm(), box.start(starting())]);
		expect(second).toBeUndefined();
		expect([...fly.machines.keys()]).toEqual(["m2"]);
		expect(alarmAt()).toBe(START + 10 * MINUTE);
	});
});

it("says so when the stored key can't be opened any more", async () => {
	await bench("key", async ({ kv }) => {
		await runInDurableObject(env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("box-key-real")), async (_probe, state) => {
			Object.assign(state.storage, { setAlarm: async () => {}, getAlarm: async () => null, deleteAlarm: async () => {} });
			const box = new Box(state, { ...env, CONNECTORS_KEY: "another" } as unknown as Env);
			const key = await sandboxVault("one").seal("fly", "FlyV1 secret");
			await expect(box.start({ ...starting(), host: { ...host("fly"), key } })).rejects.toThrow("can't be read any more");
		});
		expect(kv.get("remote")).toBeUndefined();
	});
});

it("starts it at the size asked for, and prices it so", async () => {
	await bench("size", async ({ box, fly, at }) => {
		const size = { vcpu: 8, memoryMib: 12_288, diskMb: 8000 };
		await box.start({ ...starting("fly"), size });
		expect([...fly.machines.values()][0]!.size).toEqual(size);
		at(60 * MINUTE);
		expect((await box.usage("UTC")).floorUsd).toBeCloseTo(3600 * (12 * 0.000002316 + 8 * 0.000000266), 5);
	});
});

it("makes way for another size at once when nothing uses it, its work saved, and not while a run does", async () => {
	await bench("resize", async ({ box, fly, calls, agent, alarmAt, at }) => {
		await box.stopIfIdle();
		expect(alarmAt()).toBeNull();
		await box.start(starting("fly"));
		at(MINUTE);
		agent.busy = true;
		await box.stopIfIdle();
		expect(alarmAt()).toBe(START + MINUTE);
		await box.alarm();
		expect(fly.machines.size).toBe(1);
		expect(alarmAt()).toBe(START + MINUTE + IDLE_STOP_MS);
		agent.busy = false;
		await box.stopIfIdle();
		await box.alarm();
		expect(calls).toEqual(["flush", "save"]);
		expect(fly.machines.size).toBe(0);
	});
});

it("leaves a machine a run picks up while the stop asks the provider what to destroy, and stops it later with that run's work", async () => {
	await bench("resumed", async ({ box, fly, calls, alarmAt, at, kv }) => {
		await box.start(starting());
		at(5 * MINUTE);
		let lists = 0;
		// The first list is the alarm's look; the second comes once everything is saved.
		fly.listed = async () => {
			if (++lists !== 2) return;
			expect(calls).toEqual(["flush", "save"]);
			await box.touch();
		};
		await box.alarm();
		expect(lists).toBe(2);
		expect([...fly.machines.keys()]).toEqual(["m1"]);
		expect(kv.get("remote")).toMatchObject({ id: "m1" });
		expect(kv.get("stopping")).toBeUndefined();
		expect(await box.usage("UTC")).toMatchObject({ awake: true });
		expect(alarmAt()).toBe(START + 10 * MINUTE);
		at(10 * MINUTE);
		await box.alarm();
		expect(calls).toEqual(["flush", "save", "flush", "save"]);
		expect(fly.machines.size).toBe(0);
		expect(alarmAt()).toBeNull();
	});
});

it("finds a machine that appears after a start timed out and its clean-up saw nothing, however late, also after a restart of the object", async () => {
	await bench("appears", async ({ box, fly, calls, alarmAt, at, reopen, kv }) => {
		fly.slow = true;
		await expect(box.start(starting())).rejects.toThrow("did not answer");
		expect(kv.get("remote")).toBeUndefined();
		expect(alarmAt()).toBe(START + MINUTE);
		// Not there at the first looks, nor at the idle stop's time.
		for (const minute of [1, 2, 4, 5]) {
			at(minute * MINUTE);
			await reopen().alarm();
		}
		fly.appear();
		expect(alarmAt()).toBe(START + 8 * MINUTE);
		at(8 * MINUTE);
		await reopen().alarm();
		expect(fly.machines.size).toBe(0);
		expect(calls).toEqual([]);
		// Looked for until such a machine would have ended by itself, then no more.
		for (let i = 0; i < 40 && alarmAt() !== null; i++) {
			at(alarmAt()! - START);
			await box.alarm();
		}
		expect(alarmAt()).toBeNull();
		expect(Date.now()).toBe(START + 135 * MINUTE);
		expect(kv.get("unsure-starts")).toBeUndefined();
	});
});

it("destroys what a timed-out start made late, never the machine a newer start made, whose idle stop stays when it was", async () => {
	await bench("newer", async ({ box, fly, e2b, calls, alarmAt, at }) => {
		fly.slow = true;
		await expect(box.start(starting())).rejects.toThrow("did not answer");
		fly.slow = false;
		at(30_000);
		await box.start(starting());
		const late = fly.appear(-2);
		expect([...fly.machines.keys()]).toEqual(["m1", late]);
		at(MINUTE);
		await box.alarm();
		expect([...fly.machines.keys()]).toEqual(["m1"]);
		expect(alarmAt()).toBe(START + 2 * MINUTE);
		at(2 * MINUTE);
		await box.alarm();
		at(4 * MINUTE);
		await box.alarm();
		expect(alarmAt()).toBe(START + 30_000 + IDLE_STOP_MS);
		expect(calls).toEqual([]);
		// Also once the newer one is at another provider.
		await box.start(starting("e2b"));
		fly.appear(-2);
		at(8 * MINUTE);
		await box.alarm();
		expect(fly.machines.size).toBe(0);
		expect(e2b.machines.size).toBe(1);
	});
});

it("takes on a machine that appeared late and is in use, rather than destroying it", async () => {
	await bench("adopted", async ({ box, fly, calls, agent, alarmAt, at }) => {
		fly.slow = true;
		await expect(box.start(starting())).rejects.toThrow("did not answer");
		const late = fly.appear();
		// It connected, and a run uses it.
		at(50_000);
		await box.touch();
		at(MINUTE);
		await box.alarm();
		expect([...fly.machines.keys()]).toEqual([late]);
		expect(await box.usage("UTC")).toMatchObject({ awake: true });
		agent.busy = true;
		at(6 * MINUTE);
		await box.alarm();
		expect(fly.machines.size).toBe(1);
		agent.busy = false;
		at(11 * MINUTE);
		await box.alarm();
		expect(calls).toEqual(["flush", "save"]);
		expect(fly.machines.size).toBe(0);
		expect(alarmAt()).not.toBeNull(); // the start is still looked for
	});
});

it("keeps looking for a late machine when the provider can't be asked", async () => {
	await bench("unasked", async ({ box, fly, at }) => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		fly.slow = true;
		await expect(box.start(starting())).rejects.toThrow("did not answer");
		fly.appear();
		fly.refuse.list = "down";
		at(MINUTE);
		await box.alarm();
		expect(fly.machines.size).toBe(1);
		fly.refuse = {};
		at(3 * MINUTE);
		await box.alarm();
		expect(fly.machines.size).toBe(0);
	});
});

it("makes way for another size at once also while an unsure start is still looked for", async () => {
	await bench("resize-unsure", async ({ box, fly, calls, at }) => {
		fly.slow = true;
		await expect(box.start(starting())).rejects.toThrow("did not answer");
		fly.slow = false;
		await box.start(starting());
		at(30_000);
		await box.stopIfIdle();
		await box.alarm();
		expect(calls).toEqual(["flush", "save"]);
		expect(fly.machines.size).toBe(0);
	});
});

it("an older unsure start's look never takes a newer unsure start's machine, which is in use", async () => {
	await bench("two-unsure", async ({ box, fly, calls, agent, alarmAt, at, kv }) => {
		fly.slow = true;
		await expect(box.start(starting())).rejects.toThrow("did not answer");
		at(30_000);
		await expect(box.start(starting())).rejects.toThrow("did not answer");
		expect(fly.asked[0]!.label).not.toBe(fly.asked[1]!.label);
		at(50_000);
		const newer = fly.appear();
		const older = fly.appear(-2);
		agent.busy = true;
		await box.touch();
		// The older start's look comes first: its own machine goes, the other stays.
		expect(alarmAt()).toBe(START + MINUTE);
		at(MINUTE);
		await box.alarm();
		expect([...fly.machines.keys()]).toEqual([newer]);
		expect(older).not.toBe(newer);
		expect(alarmAt()).toBe(START + 90_000);
		at(90_000);
		await box.alarm();
		expect(kv.get("remote")).toMatchObject({ id: newer });
		expect(calls).toEqual([]);
		// Stopped like any other once nothing uses it.
		agent.busy = false;
		for (let i = 0; i < 9 && fly.machines.size > 0; i++) {
			at(alarmAt()! - START);
			await box.alarm();
		}
		expect(calls).toEqual(["flush", "save"]);
		expect(fly.machines.size).toBe(0);
	});
});

it.each(["before the start gives up", "while the start's machine is looked for", "with nobody to say what is there"])("keeps a machine that connected and is in use though its start timed out: used %s", async (when) => {
	await bench(`timed-out-used ${when}`, async ({ box, fly, calls, agent, alarmAt, at, kv }) => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const use = async () => {
			agent.busy = true;
			await box.touch();
		};
		if (when.startsWith("while")) fly.listed = async () => void ((fly.listed = async () => {}), await use());
		else fly.created = use;
		fly.refuse.create = "Fly.io did not answer within 120 s";
		if (when.startsWith("with")) fly.refuse.list = "down";
		await expect(box.start(starting())).rejects.toThrow("did not answer");
		expect([...fly.machines.keys()]).toEqual(["m1"]);
		expect(calls).toEqual([]);
		expect(kv.get("stopping")).toBeUndefined();
		expect(await box.usage("UTC")).toMatchObject({ awake: true });
		// The provider still not answering, or answering again: the busy run keeps it through every look.
		for (const minute of [1, 2, 4, 5]) {
			at(minute * MINUTE);
			await box.alarm();
		}
		expect([...fly.machines.keys()]).toEqual(["m1"]);
		fly.refuse = {};
		at(8 * MINUTE);
		await box.alarm();
		expect(kv.get("remote")).toMatchObject({ id: "m1" });
		expect(calls).toEqual([]);
		agent.busy = false;
		for (let i = 0; i < 9 && fly.machines.size > 0; i++) {
			at(alarmAt()! - START);
			await box.alarm();
		}
		expect(calls).toEqual(["flush", "save"]);
		expect(fly.machines.size).toBe(0);
		expect(await box.usage("UTC")).toMatchObject({ awake: false });
	});
});

/** E2B's own adapter over a fake HTTP: one sandbox, whose answer to the runner's start is lost. */
function e2bLosing(onBoot: () => Promise<void>) {
	const sandboxes = new Map<string, string>();
	const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const { pathname } = new URL(String(input));
		if (pathname === "/process.Process/Start") {
			await onBoot();
			throw new TypeError("connection reset");
		}
		if (init?.method === "DELETE") return new Response(null, { status: sandboxes.delete(pathname.split("/").at(-1)!) ? 204 : 404 });
		if (init?.method === "POST") {
			sandboxes.set("sbx1", JSON.parse(String(init.body)).metadata.pi_term);
			return Response.json({ sandboxID: "sbx1", envdAccessToken: "envd-token" });
		}
		return Response.json([...sandboxes].map(([sandboxID, label]) => ({ sandboxID, metadata: { pi_term: label } })));
	}) as typeof fetch;
	return { sandboxes, api: REMOTE_PROVIDERS.e2b.connect({ config: {}, key: "e2b_secret", fetch: fetcher }) };
}

it("keeps an E2B sandbox in use though the answer to its runner's start was lost, and stops it later, its work saved", async () => {
	await bench("e2b-lost-used", async ({ box, calls, agent, alarmAt, at, kv }) => {
		const { sandboxes, api } = e2bLosing(async () => {
			agent.busy = true;
			await box.touch();
		});
		box.accounts.e2b = api;
		await expect(box.start(starting("e2b"))).rejects.toThrow("connection reset");
		expect([...sandboxes.keys()]).toEqual(["sbx1"]);
		expect(kv.get("remote")).toMatchObject({ id: "sbx1" });
		expect(calls).toEqual([]);
		agent.busy = false;
		for (let i = 0; i < 9 && sandboxes.size > 0; i++) {
			at(alarmAt()! - START);
			await box.alarm();
		}
		expect(calls).toEqual(["flush", "save"]);
		expect(sandboxes.size).toBe(0);
	});
});

it.each([true, false])("a touch during cleanup can stand in for a hello only on legacy starts (legacy=%s)", async (legacy) => {
	await bench(`e2b-touch-during-check-${legacy}`, async ({ box, agent, kv }) => {
		const { sandboxes, api } = e2bLosing(async () => {});
		box.accounts.e2b = api;
		agent.check = async () => {
			await box.touch();
			return false;
		};
		const options = starting("e2b");
		await expect(box.start(legacy ? options : { ...options, stamp: 42 })).rejects.toThrow("connection reset");
		expect(sandboxes.size).toBe(legacy ? 1 : 0);
		if (legacy) expect(kv.get("remote")).toMatchObject({ id: "sbx1" });
		else expect(kv.get("remote")).toBeUndefined();
	});
});

it.each(["empty", "failed", "short"])("saves a connected E2B sandbox without a touch after a lost start response (%s)", async (mode) => {
	await bench(`e2b-lost-${mode}`, async ({ box, calls, agent, alarmAt, at, kv, reopen }) => {
		const { sandboxes, api } = e2bLosing(async () => {});
		const list = api.list.bind(api);
		api.list = async () => {
			api.list = list;
			if (mode === "failed") throw new Error("list failed");
			return [];
		};
		box.accounts.e2b = api;
		await expect(box.start({ ...starting("e2b"), stamp: 42 })).rejects.toThrow("connection reset");
		agent.connected = 42;
		agent.busy = mode !== "short";
		at(MINUTE);
		await reopen().alarm();
		expect(sandboxes.size).toBe(1);
		expect(kv.get("remote")).toMatchObject({ id: "sbx1" });
		expect(calls).toEqual([]);
		agent.busy = false;
		for (let i = 0; i < 9 && sandboxes.size > 0; i++) {
			at(alarmAt()! - START);
			await box.alarm();
		}
		expect(calls).toEqual(["flush", "save"]);
		expect(sandboxes.size).toBe(0);
	});
});

it("a second tool touching a failed start cannot keep a never-connected machine alive", async () => {
	await bench("touch-after-failure", async ({ box, agent, fly, at, reopen, calls }) => {
		fly.slow = true;
		agent.busy = true;
		await expect(box.start({ ...starting(), stamp: 42 })).rejects.toThrow("did not answer");
		await box.touch();
		fly.appear();
		at(MINUTE);
		await reopen().alarm();
		expect(fly.machines.size).toBe(0);
		expect(calls).toEqual([]);
	});
});

it("deletes a never-connected sandbox even while its run is pinned and the previous start connected", async () => {
	await bench("e2b-pinned-unused", async ({ box, calls, agent, kv }) => {
		const { sandboxes, api } = e2bLosing(async () => {});
		box.accounts.e2b = api;
		agent.busy = true;
		agent.connected = 41;
		await expect(box.start({ ...starting("e2b"), stamp: 42 })).rejects.toThrow("connection reset");
		expect(sandboxes.size).toBe(0);
		expect(kv.get("remote")).toBeUndefined();
		expect(calls).toEqual([]);
	});
});

it("destroys an E2B sandbox nobody uses at once when the answer to its runner's start was lost", async () => {
	await bench("e2b-lost-unused", async ({ box, calls, kv }) => {
		const { sandboxes, api } = e2bLosing(async () => {});
		box.accounts.e2b = api;
		await expect(box.start(starting("e2b"))).rejects.toThrow("connection reset");
		expect(sandboxes.size).toBe(0);
		expect(kv.get("remote")).toBeUndefined();
		expect(calls).toEqual([]);
	});
});
