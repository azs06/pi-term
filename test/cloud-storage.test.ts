/** Worker + AgentDO tests for /sandbox/storage routes (auth, asleep, wake, clean, forced save, failures, busy/restore guards, overlap) and cloud_machine storage/clean. */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { cloudTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import { WORKSPACE_KEY } from "../src/cloud/workspace.ts";
import worker, { type Env } from "../src/index.ts";
import { Sessions } from "../src/sessions/sessions.ts";
import type { CallFrame, FromRunner, RunnerHello } from "../src/runner/protocol.ts";
import { fakeRunner, mintReservedToken } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
let starts: { token: string }[];
let touches: number;

const CLOUD_HELLO: RunnerHello = {
	type: "hello",
	runnerId: "cloud",
	hostname: "cloud",
	platform: "linux",
	home: "/Users/test",
	version: "test",
	access: { folders: [{ path: "~/cloud", access: "read-write" }] },
	defaultCwd: "/Users/test/workspace",
};

beforeEach(() => {
	starts = [];
	touches = 0;
	cloudTiming.startMs = 5_000;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model: { provider: "faux", modelId: "tools" },
			cloud: {
				start: async (options) => void starts.push(options),
				touch: async () => void touches++,
			},
		};
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, {
		method,
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return { status: response.status, body: (await response.json()) as any };
}

const MEASURE_BEFORE = [
	"PI_DISK\t8388608\t6710886\t1677722",
	"PI_CLOUD\t6710886",
	"PI_CACHE\tnpm\t716800",
	"PI_CACHE\tuv\t102400",
	"PI_CACHE\tgo\t51200",
	"PI_NM\t4613734\t./sessions/azs06/pi-term/main-1/node_modules",
	"PI_NM_SKIP",
	"PI_NM_NOPKG",
	"PI_SESSION\t5000000\t4613734\tazs06/pi-term/main-1",
].join("\n");

const MEASURE_AFTER = [
	"PI_DISK\t8388608\t1228800\t7159808",
	"PI_CLOUD\t1228800",
	"PI_CACHE\tnpm\t0",
	"PI_CACHE\tuv\t0",
	"PI_CACHE\tgo\t0",
	"PI_NM_SKIP",
	"PI_NM_NOPKG",
	"PI_SESSION\t386266\t0\tazs06/pi-term/main-1",
].join("\n");

/** Fake cloud runner answering measure, clean, workspaceChanged (unchanged!), and saveWorkspace (pack + upload). */
async function connectCloud(
	stub: DurableObjectStub,
	options: {
		token?: string;
		tarFails?: boolean;
		workspaceUnchanged?: boolean;
		cleanBusyProc?: boolean;
		onClean?: () => void;
		onMeasure?: () => void;
		onSave?: () => Promise<void> | void;
		sessions?: () => string[];
		checkouts?: () => string[];
	} = {},
) {
	const token = options.token ?? (await mintReservedToken(stub, "cloud"));
	let cleaned = false;
	const seen: string[] = [];

	const handle = async (c: CallFrame, send: (frame: FromRunner) => void) => {
		if (c.method === "exec") {
			const cmd = String(c.args[0] ?? "");
			seen.push(cmd);
			const stream = (text: string) => send({ type: "output", id: c.id, text });

			if (cmd.includes("printf 'PI_CHECKOUT\\t")) {
				stream((options.checkouts?.() ?? []).map((name) => `PI_CHECKOUT\t${name}\n`).join(""));
				send({ type: "result", id: c.id, ok: true, value: { exitCode: 0 } });
				return;
			}
			if (cmd.includes("remove_checkout()")) {
				for (const [, name] of cmd.matchAll(/^remove_checkout '(.*)'$/gm)) stream(name!.includes("unsaved") ? `PI_CHECKOUT_KEPT\tcommits\t${name}\n` : `PI_CHECKOUT_REMOVED\t${name}\n`);
				send({ type: "result", id: c.id, ok: true, value: { exitCode: 0 } });
				return;
			}
			if (cmd.includes("PI_CLOUD")) {
				options.onMeasure?.();
				stream(`${cleaned ? MEASURE_AFTER : MEASURE_BEFORE}\n${(options.sessions?.() ?? []).map((name) => `PI_SESSION\t2\t1\t${name}\n`).join("")}`);
				send({ type: "result", id: c.id, ok: true, value: { exitCode: 0 } });
				return;
			}
			if (cmd.includes("PI_CLEAN_NM_REMOVED")) {
				options.onClean?.();
				if (options.cleanBusyProc) {
					stream("PI_CLEAN_BUSY\t4242\tnode\n");
					send({ type: "result", id: c.id, ok: true, value: { exitCode: 3 } });
					return;
				}
				cleaned = true;
				stream("PI_CLEAN_NM_REMOVED\nPI_CLEAN_NM_SKIP\nPI_CLEAN_NM_NOPKG\nPI_CLEAN_CACHE\tnpm\nPI_CLEAN_CACHE\tuv\nPI_CLEAN_CACHE\tgo\n");
				send({ type: "result", id: c.id, ok: true, value: { exitCode: 0 } });
				return;
			}
			if (cmd.includes("cmp -s - cloud/.pi-term-inventory")) {
				// Simulate workspaceChanged() reporting unchanged (node_modules/caches are excluded from inventory).
				stream("PI_DISK\t8388608\t6710886\t1677722\n");
				if (!options.workspaceUnchanged) stream("newer\n");
				send({ type: "result", id: c.id, ok: true, value: { exitCode: 0 } });
				return;
			}
			if (cmd.includes("-czf cloud/.pi-term-workspace.tgz")) {
				await options.onSave?.();
				if (options.tarFails) {
					stream("gzip: stdout: No space left on device\n__PI_TAR_FREE__=0\n");
					send({ type: "result", id: c.id, ok: true, value: { exitCode: 2 } });
					return;
				}
				send({ type: "result", id: c.id, ok: true, value: { exitCode: 0 } });
				return;
			}
			send({ type: "result", id: c.id, ok: true, value: { exitCode: 0 } });
			return;
		}
		if (c.method === "fileInfo") {
			send({ type: "result", id: c.id, ok: true, value: { name: ".pi-term-workspace.tgz", path: String(c.args[0]), kind: "file", size: 512 * 1024 * 1024, mtimeMs: 1 } });
			return;
		}
		if (c.method === "absolutePath") {
			send({ type: "result", id: c.id, ok: true, value: String(c.args[0]) });
			return;
		}
		if (c.method === "uploadFile") {
			const url = `${String(c.args[1])}&part=1`;
			const bytes = new Uint8Array([1, 2, 3, 4]);
			const res = await stub.fetch(url, { method: "PUT", headers: { "content-length": String(bytes.byteLength) }, body: bytes });
			expect(res.status).toBe(200);
			send({ type: "result", id: c.id, ok: true, value: { size: 512 * 1024 * 1024, parts: 1 } });
			return;
		}
		send({ type: "result", id: c.id, ok: true, value: {} });
	};

	const runner = await fakeRunner(stub, {
		runnerId: "cloud",
		token,
		hello: CLOUD_HELLO,
		onCall: (c, send) => void handle(c, send),
	});
	return { runner, seen };
}

describe("cloud storage routes, tool, busy guards, and forced save", () => {
	it("requires user auth on /sandbox/storage, /sandbox/storage/wake, and /sandbox/storage/clean", async () => {
		const authedEnv = { ...(env as unknown as Env), PI_TERM_TOKEN: "top-secret" };
		for (const [method, path] of [
			["GET", "/sandbox/storage"],
			["POST", "/sandbox/storage/wake"],
			["POST", "/sandbox/storage/clean"],
		] as const) {
			const unauthed = await worker.fetch(new Request(`https://pi.example${path}?agent=storage-auth`, { method }), authedEnv);
			expect(unauthed.status).toBe(401);
		}
		const authed = await worker.fetch(
			new Request("https://pi.example/sandbox/storage?agent=storage-auth", {
				method: "GET",
				headers: { authorization: "Bearer top-secret" },
			}),
			authedEnv,
		);
		expect(authed.status).toBe(200);
		expect(await authed.json()).toMatchObject({ configured: true, awake: false });
		// Reading storage while asleep never starts the cloud machine.
		expect(starts).toHaveLength(0);
	});

	it("returns last save, last failure, and last known figures while asleep, and wakes only on explicit POST /sandbox/storage/wake", async () => {
		const stub = agent("storage-asleep-wake");
		await inside(stub, (_instance, state) => {
			state.storage.kv.put("cloud-workspace", { savedAt: 1000, size: 2_700_000_000 });
			state.storage.kv.put("cloud-workspace-failed", { at: 2000, error: "tar exited with 2 (0 MB free on disk): No space left on device" });
			state.storage.kv.put("cloud-storage-last", {
				measuredAt: 1500,
				disk: { totalBytes: 8 * 1024 ** 3, usedBytes: 6 * 1024 ** 3, freeBytes: 2 * 1024 ** 3 },
				cloudBytes: 6 * 1024 ** 3,
				nodeModulesBytes: 4 * 1024 ** 3,
				nodeModulesCount: 3,
				skippedTrackedNodeModules: 0,
				cachesBytes: 700 * 1024 ** 2,
				caches: { npmBytes: 700 * 1024 ** 2, uvBytes: 0, goBytes: 0 },
				sessions: [],
			});
		});

		const asleep = await call(stub, "/sandbox/storage");
		expect(asleep.status).toBe(200);
		expect(asleep.body).toMatchObject({
			configured: true,
			awake: false,
			stale: true,
			lastSave: { savedAt: 1000, size: 2_700_000_000 },
			lastFailure: { at: 2000, error: expect.stringContaining("No space left on device") },
		});
		expect(starts).toHaveLength(0);

		// Clean while asleep is refused without waking.
		const cleanAsleep = await call(stub, "/sandbox/storage/clean", "POST", { scope: "all" });
		expect(cleanAsleep.status).toBe(409);
		expect(cleanAsleep.body.error).toContain("asleep");
		expect(starts).toHaveLength(0);

		// Explicit wake starts the cloud machine and returns live figures once connected.
		const waking = call(stub, "/sandbox/storage/wake", "POST");
		await expect.poll(() => starts.length).toBe(1);
		// Restore won't fetch real tarball since R2 has none unless seeded; clear cloud-workspace so restore is a no-op here.
		await inside(stub, (_instance, state) => state.storage.kv.delete("cloud-workspace"));
		const { runner } = await connectCloud(stub, { token: starts[0]!.token });
		const woken = await waking;
		expect(woken.status).toBe(200);
		expect(woken.body).toMatchObject({ configured: true, awake: true, stale: false });
		expect(woken.body.report.sessions[0].name).toBe("azs06/pi-term/main-1");
		runner.socket.close();
	});

	it("forces a full save after clean even when workspaceChanged() would say unchanged, and clears prior save failure", async () => {
		const stub = agent("storage-forced-save");
		await inside(stub, (_instance, state) => {
			state.storage.kv.put("cloud-workspace-failed", { at: 1000, error: "tar exited with 2 (0 MB free on disk)" });
		});
		const { runner, seen } = await connectCloud(stub, { workspaceUnchanged: true });

		const cleaned = await call(stub, "/sandbox/storage/clean", "POST", { scope: "all" });
		expect(cleaned.status).toBe(200);
		expect(cleaned.body.cleaned).toMatchObject({
			saved: true,
			removedNodeModules: 1,
			skippedTrackedNodeModules: 1,
			skippedNoPackageJson: 1,
			clearedCaches: ["npm", "uv", "go"],
			saveSize: 512 * 1024 * 1024,
		});
		expect(cleaned.body.cleaned.freedBytes).toBeGreaterThan(0);
		expect(cleaned.body.storage.lastFailure).toBeNull();
		expect(cleaned.body.storage.stale).toBe(false);
		expect(cleaned.body.storage.lastSave.size).toBe(512 * 1024 * 1024);
		// workspaceChanged() was NOT called to skip the save; tar ran directly!
		expect(seen.some((cmd) => cmd.includes("cmp -s - cloud/.pi-term-inventory"))).toBe(false);
		expect(seen.some((cmd) => cmd.includes("-czf cloud/.pi-term-workspace.tgz"))).toBe(true);
		expect(await env.FILES!.head(WORKSPACE_KEY)).not.toBeNull();
		runner.socket.close();
	});

	it("cleans only idle sessions' checkouts when asked to, named from the sessions' records", async () => {
		const stub = agent("storage-idle");
		const measured: { sessions: string[]; onMeasure?: () => void } = { sessions: [] };
		const { runner, seen } = await connectCloud(stub, { sessions: () => measured.sessions, onMeasure: () => measured.onMeasure?.() });
		const cleans = () => seen.filter((cmd) => cmd.includes("PI_CLEAN_NM_REMOVED"));

		expect((await call(stub, "/sandbox/storage/clean", "POST", { scope: "idle" })).status).toBe(409);
		expect((await call(stub, "/sandbox/storage/clean", "POST", { scope: "some" })).status).toBe(400);
		expect((await stub.fetch("https://agent/sandbox/storage/clean", { method: "POST", body: "{" })).status).toBe(400);
		expect((await stub.fetch("https://agent/sandbox/storage/clean", { method: "POST" })).status).toBe(400);
		expect(cleans()).toHaveLength(0);

		const day = 24 * 60 * 60_000;
		await inside(stub, (instance, state) => {
			const add = (id: number, branch: string, daysAgo: number, deleted = false) => {
				const at = Date.now() - daysAgo * day;
				state.storage.sql.exec("INSERT INTO pt_conversations (id, kind, created_at, updated_at, deleted_at) VALUES (?, 'session', ?, ?, ?)", id, at, at, deleted ? at : null);
				instance.sessions.add({ conversationId: id, projectId: "p", repo: "azs06/pi-term", branch, base: "main" });
			};
			add(901, "pi/old", 15);
			instance.sessions.setBranch(901, "pi/first");
			instance.sessions.setBranch(901, "pi/old");
			add(902, "pi/recent", 13);
			add(903, "pi/deleted", 1, true);
			add(904, "pi/used-meanwhile", 15);
			add(905, "pi/purged", 1, true);
			// One from before the digests were kept gets its own at the next start.
			state.storage.sql.exec("DELETE FROM pt_session_checkouts WHERE conversation_id = 905");
			new Sessions(state.storage);
			state.storage.sql.exec("DELETE FROM pt_sessions WHERE conversation_id = 905");
			state.storage.sql.exec("DELETE FROM pt_conversations WHERE id = 905");
		});
		// 905 was deleted and purged; the rest never were a session's, or aren't named as theirs.
		measured.sessions = ["901-pi-old", "902-pi-recent", "903-pi-deleted", "904-pi-used-meanwhile", "905-pi-purged", "main-1", "901-pi-other", "906-a b", "2026-experiment", "0905-manual", "905-backup", "901-pi-first"].map((name) => `azs06/pi-term/${name}`);
		const seenIdle = (await call(stub, "/sandbox/storage")).body.idleSessions.map((name: string) => name.split("/")[2]);
		expect(seenIdle).toEqual(["901-pi-old", "903-pi-deleted", "904-pi-used-meanwhile", "905-pi-purged"]);

		// Used while the disk is measured for the clean: not idle any more.
		measured.onMeasure = () => void inside(stub, (instance) => instance.conversations.touch(904));
		const cleaned = await call(stub, "/sandbox/storage/clean", "POST", { scope: "idle" });
		expect(cleaned.body.cleaned).toMatchObject({ saved: true });
		expect(cleans()).toHaveLength(1);
		expect(cleans()[0]!.match(/^clean_session '.*'$/gm)).toEqual(["901-pi-old", "903-pi-deleted", "905-pi-purged"].map((name) => `clean_session 'azs06/pi-term/${name}'`));
		expect(cleans()[0]).not.toContain("clean_cache");
		runner.socket.close();
	});

	it("removes finished sessions' checkouts before a stop's or a clean's save, and only those", async () => {
		const stub = agent("storage-finished");
		const names = ["921-pi-merged", "922-pi-open", "923-pi-closed", "924-pi-deleted", "925-pi-unsaved", "926-pi-running", "927-pi-reopened", "main-1"].map((name) => `azs06/pi-term/${name}`);
		const { runner, seen } = await connectCloud(stub, { sessions: () => names, checkouts: () => names });
		const removals = () => seen.filter((cmd) => cmd.includes("remove_checkout()")).map((cmd) => [...cmd.matchAll(/^remove_checkout '.*\/(\d+)-.*'$/gm)].map((found) => Number(found[1])));
		await inside(stub, (instance, state) => {
			const add = (id: number, branch: string, ended?: "merged" | "closed", deleted = false) => {
				state.storage.sql.exec("INSERT INTO pt_conversations (id, kind, created_at, updated_at, deleted_at) VALUES (?, 'session', ?, ?, ?)", id, id, id, deleted ? id : null);
				instance.sessions.add({ conversationId: id, projectId: "p", repo: "azs06/pi-term", branch, base: "main", pr: id });
				if (ended) instance.sessions.setPrState("azs06/pi-term", id, ended);
			};
			add(921, "pi/merged", "merged");
			add(922, "pi/open");
			add(923, "pi/closed", "closed");
			add(924, "pi/deleted", undefined, true);
			add(925, "pi/unsaved", "merged");
			add(926, "pi/running", "merged");
			add(927, "pi/reopened", "merged");
			instance.sessions.setPrState("azs06/pi-term", 927, undefined);
			const currentRun = instance.currentRun.bind(instance);
			instance.currentRun = async (id: number) => (id === 926 ? 1 : currentRun(id));
			instance.checkouts.set("921:cloud", {});
			instance.checkouts.set("922:cloud", {});
		});
		expect((await call(stub, "/sandbox/storage")).body.finishedSessions.map((each: any) => Number(each.name.split("/")[2].split("-")[0]))).toEqual([921, 923, 924, 925, 926]);

		// A run's end is no time for it, nor is a stop while something else is at work there.
		await inside(stub, (instance) => instance.saveCloud("run-end"));
		await inside(stub, async (instance) => {
			instance.earlyStarts.add(999);
			await instance.saveCloud("stop");
			instance.earlyStarts.delete(999);
		});
		expect(removals()).toEqual([]);

		await inside(stub, (instance) => instance.saveCloud("stop"));
		expect(removals()).toEqual([[921, 923, 924, 925]]);
		expect(seen.findLastIndex((cmd) => cmd.includes("remove_checkout()"))).toBeLessThan(seen.findLastIndex((cmd) => cmd.includes("-czf cloud/.pi-term-workspace.tgz")));
		// Asked again, it is prepared anew.
		expect(await inside(stub, (instance) => [...instance.checkouts.keys()])).toEqual(["922:cloud"]);
		const view = (await call(stub, "/sandbox/storage")).body.finishedSessions;
		expect(view.find((each: any) => each.name.includes("925"))).toEqual({ name: "azs06/pi-term/925-pi-unsaved", kept: "commits" });
		expect(view.find((each: any) => each.name.includes("926"))).toEqual({ name: "azs06/pi-term/926-pi-running" });

		expect((await call(stub, "/sandbox/storage/clean", "POST", { scope: "all" })).body.cleaned).toMatchObject({ saved: true });
		expect(removals()).toHaveLength(2);
		runner.socket.close();
	});

	it("never deletes a checkout under a run that begins meanwhile, nor one whose pull request is reopened", async () => {
		const stub = agent("storage-finished-races");
		const names = ["931-pi-starts", "932-pi-reopened"].map((name) => `azs06/pi-term/${name}`);
		const { runner, seen } = await connectCloud(stub, { checkouts: () => names });
		await inside(stub, async (instance, state) => {
			for (const [id, branch] of [[931, "pi/starts"], [932, "pi/reopened"]] as const) {
				state.storage.sql.exec("INSERT INTO pt_conversations (id, kind, created_at, updated_at) VALUES (?, 'session', ?, ?)", id, id, id);
				instance.sessions.add({ conversationId: id, projectId: "p", repo: "azs06/pi-term", branch, base: "main", pr: id });
				instance.sessions.setPrState("azs06/pi-term", id, "merged");
			}
			const link = instance.link("cloud");
			const dir = "/Users/test/cloud/sessions/azs06/pi-term/931-pi-starts";
			instance.checkouts.set("931:cloud", { link, dir, direct: false, result: Promise.resolve({ ok: true, dir }) });
			const prepared: number[] = [];
			instance.prepareCheckout = async (id: number) => {
				prepared.push(seen.filter((cmd) => cmd.includes("remove_checkout()")).length);
				return { ok: true, dir: `anew ${id}` };
			};
			let checkout: Promise<unknown> | undefined;
			const currentRun = instance.currentRun.bind(instance);
			instance.currentRun = async (id: number) => {
				// 931's run asks for its checkout, and 932's pull request is reopened, while the runs are looked up.
				if (id === 931) checkout ??= instance.sessionCheckout(931, "cloud");
				if (id === 932) instance.sessions.setPrState("azs06/pi-term", 932, undefined);
				return id === 931 || id === 932 ? undefined : currentRun(id);
			};
			await instance.saveCloud("stop");
			expect(await checkout).toEqual({ ok: true, dir: "anew 931" });
			expect(prepared).toEqual([1]);
		});
		const removal = seen.find((cmd) => cmd.includes("remove_checkout()"))!;
		expect(removal.match(/^remove_checkout '.*'$/gm)).toEqual([`remove_checkout '${names[0]}'`]);
		// What a delete cut off half way left is not packed.
		expect(seen.find((cmd) => cmd.includes("-czf cloud/.pi-term-workspace.tgz"))).toContain("--anchored --exclude=cloud/projects --exclude='cloud/.pi-term-removing.*' --exclude=cloud/.pi-term-snapshot --no-anchored");
		runner.socket.close();
	});

	it("tells clients when a save fails, on connecting too, and when a save works again", async () => {
		const stub = agent("storage-alert");
		const failing = await connectCloud(stub, { tarFails: true });
		const alerts: any[] = [];
		const watch = async () => {
			const response = await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } });
			const socket = response.webSocket!;
			socket.accept();
			socket.addEventListener("message", (event) => {
				const frame = JSON.parse(String(event.data));
				if (frame.type === "cloud_alert") alerts.push(frame.alert);
			});
			return socket;
		};
		const first = await watch();
		await expect.poll(() => alerts.length).toBe(1);
		expect(alerts[0]).toBeNull();

		await inside(stub, (instance) => instance.saveCloud("run-end"));
		await expect.poll(() => alerts.at(-1)?.kind).toBe("save-failed");
		first.close();

		alerts.length = 0;
		const second = await watch();
		await expect.poll(() => alerts.at(-1)?.kind).toBe("save-failed");
		failing.runner.socket.close();

		// The disk is measured even when nothing is there to save: packages alone can fill it.
		const { runner } = await connectCloud(stub, { workspaceUnchanged: true });
		await inside(stub, (_instance, state) => {
			state.storage.kv.delete("cloud-workspace-failed");
			// Packed on the same disk, which has 1.6 GB free.
			state.storage.kv.put("cloud-workspace", { savedAt: 1, size: 2.7 * 1024 ** 3 });
		});
		expect((await inside(stub, (instance) => instance.saveCloud("stop"))) as any).toMatchObject({ saved: false, error: "unchanged" });
		await expect.poll(() => alerts.at(-1)?.kind).toBe("disk-low");

		await call(stub, "/sandbox/storage/clean", "POST", { scope: "all" });
		await expect.poll(() => alerts.at(-1)).toBeNull();

		// Read while a save packs its archive on the disk: shown, not kept.
		await inside(stub, async (instance, state) => {
			const kept = state.storage.kv.get<any>("cloud-storage-last");
			instance.savingCloud = Promise.resolve();
			expect((await instance.cloudStorageView(true)).stale).toBe(false);
			expect(state.storage.kv.get("cloud-storage-last")).toEqual(kept);
			instance.savingCloud = undefined;
		});

		// A measurement that began before the clean's, or on a machine replaced since, changes nothing.
		await inside(stub, (instance, state) => {
			const newest = state.storage.kv.get<any>("cloud-storage-last");
			const full = { ...newest, disk: { totalBytes: 10, usedBytes: 9, freeBytes: 1 } };
			const start = instance.tokens.stamp("cloud");
			instance.keepCloudReport({ ...full, measuredAt: newest.measuredAt - 1 }, start);
			instance.keepCloudReport({ ...full, measuredAt: newest.measuredAt + 1 }, start - 1);
			expect(state.storage.kv.get("cloud-storage-last")).toEqual(newest);
			expect(instance.cloudAlert()).toBeUndefined();
			instance.keepCloudReport({ ...full, measuredAt: Date.now() + 1 }, start);
			expect(instance.cloudAlert()?.kind).toBe("disk-low");
		});
		runner.socket.close();
		second.close();
	});

	it("reports save failure honestly after clean instead of claiming done", async () => {
		const stub = agent("storage-failed-save");
		const { runner } = await connectCloud(stub, { tarFails: true, workspaceUnchanged: true });

		const cleaned = await call(stub, "/sandbox/storage/clean", "POST", { scope: "all" });
		expect(cleaned.status).toBe(200);
		expect(cleaned.body.cleaned.saved).toBe(false);
		expect(cleaned.body.cleaned.saveError).toContain("tar exited with 2 (0 MB free on disk): gzip: stdout: No space left on device");
		expect(cleaned.body.storage.lastFailure.error).toContain("No space left on device");
		runner.socket.close();
	});

	it("refuses clean when restore guards are set (cloud-restore-incomplete or restoringCloud)", async () => {
		const stub = agent("storage-restore-guard");
		const { runner, seen } = await connectCloud(stub);
		await inside(stub, (_instance, state) => state.storage.kv.put("cloud-restore-incomplete", true));

		const refused = await call(stub, "/sandbox/storage/clean", "POST", { scope: "all" });
		expect(refused.status).toBe(409);
		expect(refused.body.error).toContain("could not be restored");
		expect(seen.some((cmd) => cmd.includes("PI_CLEAN_NM_REMOVED"))).toBe(false);
		expect(seen.some((cmd) => cmd.includes("-czf cloud/.pi-term-workspace.tgz"))).toBe(false);
		runner.socket.close();
	});

	it("refuses clean when another chat, coding session, or background helper is using the cloud machine, and re-checks just before deleting", async () => {
		const stub = agent("storage-busy");
		const { runner, seen } = await connectCloud(stub);

		// 1. Coding session preparing checkout on cloud
		await inside(stub, (instance) => instance.preparingCloud.add(99));
		expect((await call(stub, "/sandbox/storage/clean", "POST", { scope: "all" })).status).toBe(409);
		await inside(stub, (instance) => instance.preparingCloud.delete(99));

		// 2. Coding session in earlyStarts
		await inside(stub, (instance) => instance.earlyStarts.add(88));
		expect((await call(stub, "/sandbox/storage/clean", "POST", { scope: "all" })).status).toBe(409);
		await inside(stub, (instance) => instance.earlyStarts.delete(88));

		// 3. Running background helper with machine access on cloud
		await inside(stub, (_instance, state) => {
			state.storage.kv.put("helper-run:bg1", { id: "bg1", title: "work", task: "x", machine: true, conversationId: 42, startedAt: Date.now() });
			state.storage.kv.put("pinned-runner:42", { runnerId: "cloud", run: 1 });
		});
		expect((await call(stub, "/sandbox/storage/clean", "POST", { scope: "all" })).status).toBe(409);
		await inside(stub, (_instance, state) => {
			state.storage.kv.delete("helper-run:bg1");
			state.storage.kv.delete("pinned-runner:42");
		});

		// 4. Another chat pinned to cloud with an active run
		await inside(stub, (instance, state) => {
			state.storage.kv.put("pinned-runner:7", { runnerId: "cloud", run: 5 });
			instance.currentRun = async (id: number) => (id === 7 ? 5 : undefined);
		});
		expect((await call(stub, "/sandbox/storage/clean", "POST", { scope: "all" })).status).toBe(409);

		// Clear chat 7's active run, then simulate a background shell process inside ~/cloud (PI_CLEAN_BUSY / exit 3).
		await inside(stub, (instance) => {
			instance.currentRun = async () => undefined;
		});
		runner.socket.close();

		const { runner: runnerProc } = await connectCloud(stub, { cleanBusyProc: true });
		const procBusy = await call(stub, "/sandbox/storage/clean", "POST", { scope: "all" });
		expect(procBusy.status).toBe(409);
		expect(procBusy.body.error).toContain("background process");
		expect(procBusy.body.error).toContain("node (pid 4242)");
		runnerProc.socket.close();

		// Simulate another chat becoming busy DURING measurement (re-checked right before deleting!).
		const { runner: runner2, seen: seen2 } = await connectCloud(stub, {
			onMeasure: () => {
				void inside(stub, (instance) => instance.earlyStarts.add(77));
			},
		});
		const midBusy = await call(stub, "/sandbox/storage/clean", "POST", { scope: "all" });
		expect(midBusy.status).toBe(409);
		expect(midBusy.body.error).toContain("started using the cloud machine");
		expect(seen.some((cmd) => cmd.includes("PI_CLEAN_NM_REMOVED"))).toBe(false);
		expect(seen2.some((cmd) => cmd.includes("PI_CLEAN_NM_REMOVED"))).toBe(false);
		await inside(stub, (instance) => instance.earlyStarts.delete(77));
		runner2.socket.close();
	});

	it("Main's own run does not block itself when calling cloud_machine storage and clean, tells the agent to run npm ci, and reports failed saves", async () => {
		const stub = agent("storage-tool-main");
		const { runner } = await connectCloud(stub, { workspaceUnchanged: true });

		// Pin Main (conversation 1) to cloud and invoke cloud_machine storage + clean from Main's own run!
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("cloud_machine", { action: "storage" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("cloud_machine", { action: "clean" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Cleaned and saved."),
		]);
		const submitted = (await call(stub, "/submit?conversation=1", "POST", { text: "check and clean cloud storage" })).body;
		await call(stub, `/wait?submission=${submitted.submissionId}`);
		const entries = (await call(stub, "/context?conversation=1")).body;
		const results = entries.filter((m: any) => m.role === "toolResult").map((m: any) => ({ text: m.content.map((b: any) => b.text).join(""), isError: m.isError }));

		expect(results[0]!.isError).toBeFalsy();
		expect(results[0]!.text).toContain("azs06/pi-term/main-1");
		expect(results[0]!.text).toContain("Removable node_modules");
		expect(results[0]!.text).toContain("1 without package.json kept");

		expect(results[1]!.isError).toBeFalsy();
		expect(results[1]!.text).toContain("Freed");
		expect(results[1]!.text).toContain("without package.json");
		expect(results[1]!.text).toContain("Saved ~/cloud");
		expect(results[1]!.text).toContain("npm ci");

		// Now test failed save via cloud_machine clean: must return isError: true and explain the save failure.
		runner.socket.close();
		const { runner: runnerFail } = await connectCloud(stub, { tarFails: true, workspaceUnchanged: true });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("cloud_machine", { action: "clean" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Save failed."),
		]);
		const sub2 = (await call(stub, "/submit?conversation=1", "POST", { text: "clean again" })).body;
		await call(stub, `/wait?submission=${sub2.submissionId}`);
		const entries2 = (await call(stub, "/context?conversation=1")).body;
		const lastResult = entries2.filter((m: any) => m.role === "toolResult").at(-1);
		expect(lastResult.isError).toBe(true);
		expect(lastResult.content.map((b: any) => b.text).join("")).toContain("saving ~/cloud FAILED");
		expect(lastResult.content.map((b: any) => b.text).join("")).toContain("No space left on device");
		runnerFail.socket.close();
	});

	it("serializes clean+save with an in-flight save so they never overlap", async () => {
		const stub = agent("storage-no-overlap");
		const order: string[] = [];
		let releaseFirstSave!: () => void;
		const firstSaveGate = new Promise<void>((resolve) => (releaseFirstSave = resolve));
		let saveCount = 0;

		const { runner } = await connectCloud(stub, {
			onSave: async () => {
				saveCount++;
				order.push(`save-${saveCount}-start`);
				if (saveCount === 1) await firstSaveGate;
				order.push(`save-${saveCount}-end`);
			},
			onClean: () => {
				order.push("clean");
			},
		});

		// Start a normal save in the background, then kick off a clean while it's in flight.
		const firstSave = inside(stub, (instance) => instance.saveCloud("run-end"));
		await expect.poll(() => order).toContain("save-1-start");
		const cleanReq = call(stub, "/sandbox/storage/clean", "POST", { scope: "all" });
		await new Promise((r) => setTimeout(r, 30));
		// Clean must NOT have started while save-1 is still running!
		expect(order).toEqual(["save-1-start"]);
		releaseFirstSave();
		await firstSave;
		const cleanRes = await cleanReq;
		expect(cleanRes.status).toBe(200);
		expect(cleanRes.body.cleaned.saved).toBe(true);
		expect(order).toEqual(["save-1-start", "save-1-end", "clean", "save-2-start", "save-2-end"]);
		runner.socket.close();
	});
});
