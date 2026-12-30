import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { handleApps } from "../src/apps/host.ts";
import { fakeRunner } from "./helpers.ts";

/** An agent set to the cloud (src/agents/agents.ts `place`): its files, shell and Python with no machine paired, ever. */
const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const cheap = fauxProvider({ provider: "cheap", models: [{ id: "small" }] });

/** As production's deps say it (createAgentDeps); the other tests' leave it out. */
let newPlace: "cloud" | undefined;

beforeEach(() => {
	newPlace = undefined;
	faux.setResponses([]);
	cheap.setResponses(Array.from({ length: 12 }, () => fauxAssistantMessage("A title")));
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(cheap.provider);
		return { models, model: { provider: "faux", modelId: "chat" }, jobModel: { provider: "cheap", modelId: "small" }, newPlace, cloudShots: async ({ png }, save) => {
				await save("shot.jpg", new Uint8Array([0xff, 0xd8, 0xff, 1]));
				if (png) await save("shot.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
				return { engine: "kitesurf" as const };
			} };
	});
});

const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
const WORKER = { name: "Writer", purpose: "Write", model: { provider: "faux", modelId: "chat" }, extensions: ["coding-tools"] };

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

async function open(extra: object = { place: "cloud" }) {
	const stub = env.AGENT.get(env.AGENT.idFromName(`place-${crypto.randomUUID()}`));
	const made = await call(stub, "/agents", "POST", { ...WORKER, ...extra });
	expect(made.status).toBe(201);
	const { id, conversationId } = made.body as { id: string; conversationId: number };
	/** One run that makes these calls, one after the other; what each answered, as the model read it. */
	const run = async (...calls: [string, object][]) => {
		const heard: string[] = [];
		const last = (context: any) => JSON.stringify(context.messages.at(-1));
		faux.setResponses([
			...calls.map(([name, args], i) => async (context: unknown) => {
				if (i > 0) heard.push(last(context));
				return fauxAssistantMessage([fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1])], { stopReason: "toolUse" });
			}),
			async (context: unknown) => {
				heard.push(last(context));
				return fauxAssistantMessage("Done.");
			},
		]);
		const submitted = await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "go" });
		expect(submitted.status).toBe(200);
		await call(stub, `/wait?submission=${submitted.body.submissionId}`);
		await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
		return heard;
	};
	const machine = async () => (await call(stub, `/conversations/${conversationId}/machine`)).body.machine;
	const move = (to: string, approved = true) => call(stub, `/conversations/${conversationId}/machine`, "POST", { machine: to, approved });
	return { stub, id, conversationId, run, machine, move };
}

describe("an agent set to the cloud", () => {
	it("takes a screenshot, and keeps it in its workspace, with one machine paired too", async () => {
		const { run, stub } = await open();
		await fakeRunner(stub);
		const heard = await run(
			["screenshot", { url: "https://apps.example/preview/x/t/", width: 390, height: 844, save_to: "~/workspace/shots/phone.png" }],
			["bash", { command: "ls ~/workspace/shots; ls /tmp" }],
			["screenshot", { url: "http://localhost:5173/" }],
		);
		expect(heard[0]).toContain("Kept at /home/pi/workspace/shots/phone.png");
		expect(heard[0]).toContain("image/jpeg");
		expect(heard[0]).toContain("Drawn by Kitesurf");
		expect(heard[0]).toContain("/file?runner=cloud.workspace&path=");
		expect(heard[1]).toContain("phone.png");
		expect(heard[1]).not.toContain("pi-term-screenshot");
		expect(heard[2]).toContain("publish the page with app");
	});

	it("writes, reads, edits and runs commands and Python with no machine paired", async () => {
		const { stub, run, machine } = await open();
		expect((await call(stub, "/runners")).body).toEqual([]);
		const heard = await run(
			["write", { path: "notes/a.csv", content: "n\n1\n2\n" }],
			["bash", { command: "pwd; wc -l notes/a.csv" }],
			["bash", { command: `python3 -c "import csv; print(sum(int(r['n']) for r in csv.DictReader(open('notes/a.csv'))))"` }],
			["edit", { path: "notes/a.csv", edits: [{ oldText: "2", newText: "5" }] }],
			["read", { path: "/home/pi/workspace/notes/a.csv" }],
		);
		expect(heard[1]).toContain("/home/pi/workspace");
		expect(heard[2]).toContain("3");
		expect(heard[4]).toContain("1\\n5");
		for (const each of heard) expect(each).not.toMatch(/offline|asleep/);
		expect(await machine()).toMatchObject({ machine: "cloud.workspace", home: "cloud.workspace", work: "cloud.workspace", place: "cloud" });
	});

	it("keeps its files for the next run, and shows a picture from them in the chat", async () => {
		const { stub, run } = await open();
		await run(["bash", { command: "printf '<svg/>' > chart.svg" }]);
		expect((await run(["bash", { command: "ls" }]))[0]).toContain("chart.svg");
		const shown = await stub.fetch(`https://agent/file?path=${encodeURIComponent("/home/pi/workspace/chart.svg")}`);
		expect([shown.status, shown.headers.get("content-type"), await shown.text()]).toEqual([200, "image/svg+xml", "<svg/>"]);
	});

	it("never shows its file for another chat's picture at the same path on a machine", async () => {
		const { stub, run } = await open();
		await run(["bash", { command: "printf '<svg/>' > chart.svg" }]);
		const theirs = new TextEncoder().encode("<svg>pi</svg>");
		await fakeRunner(stub, {
			runnerId: "raspberrypi",
			hello: { home: "/home/pi", platform: "linux" },
			onCall: (call, send) => {
				if (call.method === "fileInfo") return send({ type: "result", id: call.id, ok: true, value: { name: "chart.svg", path: "/home/pi/workspace/chart.svg", kind: "file", size: theirs.length, mtimeMs: 1 } });
				if (call.method === "readRange") return send({ type: "result", id: call.id, ok: true, value: { $bytes: btoa("<svg>pi</svg>") } } as never);
				send({ type: "result", id: call.id, ok: false, error: { message: "not in this test" } } as never);
			},
		});
		const link = `https://agent/file?path=${encodeURIComponent("/home/pi/workspace/chart.svg")}`;
		expect((await stub.fetch(link)).headers.get("etag")).toBe(`"${theirs.length}-1"`);
		expect(await (await stub.fetch(`${link}&runner=cloud.workspace`)).text()).toBe("<svg/>");
		expect((await stub.fetch(`https://agent/file?path=${encodeURIComponent("/home/pi/workspace/none.svg")}&runner=cloud.workspace`)).status).toBe(404);
	});

	it("stays there while a machine is awake, and moves to one and back only when asked", async () => {
		const { stub, run, machine, move } = await open();
		const mac = await fakeRunner(stub);
		await run(["write", { path: "a", content: "cloud" }]);
		expect(mac.calls).toEqual([]);
		expect((await move("mac")).status).toBe(200);
		expect(await machine()).toMatchObject({ machine: "mac", home: "mac", pref: "pin", place: "cloud" });
		const told = await run(["bash", { command: "ls" }]);
		expect(mac.calls.length).toBeGreaterThan(0);
		const before = mac.calls.length;
		// Told once, on its first call there, that nothing came along.
		expect(told[0]).toContain("The two share no files");
		expect((await move("auto", false)).body.ask.what).toBe("Move this chat to the cloud workspace?");
		expect((await move("auto")).status).toBe(200);
		expect(await machine()).toMatchObject({ machine: "cloud.workspace" });
		const [heard] = await run(["bash", { command: "cat a" }]);
		expect(heard).toContain("cloud");
		expect(heard).toContain("now run in the cloud workspace");
		expect(mac.calls.length).toBe(before);
	});

	it("saves a file the user attached, with no download", async () => {
		const { stub, run } = await open();
		const id = "a".repeat(22);
		await env.FILES!.put(`attachments/${id}/report.csv`, "x,y\n1,2\n");
		const heard = await run(["attachment", { id, save_to: "~/workspace/in/report.csv" }], ["bash", { command: "cat in/report.csv" }]);
		expect(heard[0]).toContain("Saved report.csv (8 bytes) to /home/pi/workspace/in/report.csv");
		expect(heard[1]).toContain("1,2");
		expect((await stub.fetch("https://agent/runners")).status).toBe(200);
	});

	it("puts a helper where its chat's run is, though the chat moves next", async () => {
		const { stub, conversationId, move } = await open();
		await fakeRunner(stub);
		const where = (parent: string) => inside(stub, (instance) => instance.decide(conversationId, false, parent).machine as string);
		expect([await where("mac"), await where("cloud.workspace")]).toEqual(["mac", "cloud.workspace"]);
		await move("mac");
		expect([await where("mac"), await where("cloud.workspace")]).toEqual(["mac", "cloud.workspace"]);
	});

	it("keeps a helper with its chat's run when that run's machine went away, never on a third one", async () => {
		const { stub, conversationId } = await open();
		await fakeRunner(stub);
		expect(await inside(stub, (instance) => instance.decide(conversationId, false, "box", new Set(["box"])).machine)).toBe("box");
	});

	it("tells a run where its tools are, though its chat moves while it runs", async () => {
		const { stub, conversationId, move } = await open();
		await fakeRunner(stub);
		const seen = await inside(stub, async (instance, state) => {
			instance.currentRun = async () => 7;
			state.storage.kv.put(`pinned-runner:${conversationId}`, { runnerId: "cloud.workspace", run: 7 });
			return true;
		});
		expect(seen).toBe(true);
		await move("mac");
		expect(await inside(stub, (instance) => Promise.all([instance.runsInWorkspace(conversationId), instance.inWorkspace(conversationId)]))).toEqual([true, false]);
	});

	it("does not move a chat back once its agent was set to the machines while the card waited", async () => {
		const { stub, id, conversationId, run, move, machine } = await open();
		await fakeRunner(stub);
		await move("mac");
		const running = run(["use_machine", { machine: "auto" }]);
		let card: { id: string } | undefined;
		for (let i = 0; i < 300 && card === undefined; i++) {
			card = (await call(stub, "/approvals")).body.pending[0];
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		await inside(stub, (instance) => instance.agents.update(id, { ...instance.agents.live(id), place: undefined, notes: undefined }));
		await call(stub, `/approvals/${encodeURIComponent(card!.id)}`, "POST", { approve: true });
		expect((await running)[0]).toContain("was not moved to the cloud workspace");
		expect(await machine()).toMatchObject({ machine: "mac", pref: "pin" });
		expect(conversationId).toBeGreaterThan(0);
	});

	it("leaves a mark of the move back, so a cloud machine still starting for the chat doesn't take it again", async () => {
		const { stub, conversationId, move, machine } = await open();
		await fakeRunner(stub);
		await move("mac");
		await move("auto");
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`machine-move:${conversationId}`))).toMatchObject({ to: "cloud.workspace" });
		// An approval given on the cloud machine before, answered late, doesn't either.
		await inside(stub, async (instance) => {
			instance.cloud = { touch: async () => {} };
			await instance.resumeApproved({ id: "late", conversationId: String(conversationId), what: "Push", detail: "git push", runnerId: "cloud", at: Date.now() }).catch(() => {});
		});
		expect((await machine()).machine).toBe("cloud.workspace");
	});

	it("names no machine that isn't there: with none paired the chat stays", async () => {
		const { run, machine } = await open();
		expect((await run(["use_machine", { machine: "primary" }]))[0]).toContain("No machine of the user's is paired");
		expect(await machine()).toMatchObject({ machine: "cloud.workspace" });
	});

	it("moves a chat nowhere the user didn't approve when the agent's setting changed meanwhile", async () => {
		const { stub, id, conversationId, run, move, machine } = await open();
		await fakeRunner(stub);
		await move("mac");
		const set = (place: string | null) => call(stub, `/agents/${id}`, "PATCH", { place });
		// A sheet left open: it names the workspace, which the agent no longer works in.
		await set(null);
		expect((await move("cloud.workspace")).status).toBe(409);
		// The setting is the user's latest word on where the chat works, so the pin from before it is gone.
		expect(await machine()).toMatchObject({ machine: "mac", pref: "primary" });
		await inside(stub, (_instance, state) => state.storage.kv.put(`machine-pref:${conversationId}`, { kind: "pin", machine: "mac", at: Date.now() }));
		// The other way: "follow my primary machine?" approved once the agent works in the cloud.
		const running = run(["use_machine", { machine: "auto" }]);
		let card: { id: string } | undefined;
		for (let i = 0; i < 300 && card === undefined; i++) {
			card = (await call(stub, "/approvals")).body.pending[0];
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		await inside(stub, (instance) => instance.agents.update(id, { ...instance.agents.live(id), place: "cloud", notes: undefined }));
		await call(stub, `/approvals/${encodeURIComponent(card!.id)}`, "POST", { approve: true });
		expect((await running)[0]).toContain("so the chat was not moved");
		expect(await machine()).toMatchObject({ machine: "mac", pref: "pin" });
		expect(conversationId).toBeGreaterThan(0);
	});

	it("says why a chat left the workspace when its agent's setting did, and offers no way back", async () => {
		const { stub, conversationId } = await open();
		const said = await inside(stub, (instance) => {
			const heard: string[] = [];
			instance.noticeFor = (_id: number, text: string) => heard.push(text);
			instance.switched(conversationId, "mac", "why", "cloud.workspace");
			instance.setToWorkspace = () => false;
			instance.switched(conversationId, "mac", "why", "cloud.workspace");
			instance.switched(conversationId, "cloud.workspace", "why", "mac");
			return heard;
		});
		expect(said[0]).toContain('call use_machine with "auto"');
		expect(said[1]).not.toContain("go back");
		expect(said[2]).toContain("now run in the cloud workspace");
	});

	it("tells a helper of a run in the workspace that it is there too, though the agent was set to the machines since", async () => {
		const { stub, id, conversationId } = await open();
		await call(stub, `/agents/${id}`, "PATCH", { place: null });
		expect(await inside(stub, async (instance) => {
			instance.parentMachine = async () => "cloud.workspace";
			return instance.runsInWorkspace(conversationId);
		})).toBe(true);
	});

	it("starts no cloud machine for a run whose machine slept after its agent was set to the cloud", async () => {
		const { stub, id, conversationId } = await open({});
		await call(stub, `/agents/${id}`, "PATCH", { place: "cloud" });
		expect(await inside(stub, (instance) => {
			instance.cloud = {};
			return instance.lostToCloud(conversationId);
		})).toBe(false);
	});

	it("sends a file from there to the bucket whole, in parts", async () => {
		const { stub, conversationId, run } = await open();
		await run(["bash", { command: "seq 1 2000 > big.txt" }]);
		const { size, stored, wanted } = await inside(stub, async (instance) => {
			const from = instance.workspaceEnv(conversationId);
			const path = "/home/pi/workspace/big.txt";
			const wanted = (await from.readTextFile(path, BACKGROUND_CONTEXT)).value as string;
			const { token, url } = await instance.shares.begin("test/big.txt", {});
			const sent = await from.uploadFile(path, url, 5 * 1024 * 1024, BACKGROUND_CONTEXT);
			const size = await instance.shares.finish(token, sent.value.parts);
			return { size, wanted, stored: await (await instance.env.FILES.get("test/big.txt")).text() };
		});
		expect(size).toBe(wanted.length);
		expect(stored).toBe(wanted);
	});

	it("builds a web page there, publishes its folder and takes a new version, with no machine paired", async () => {
		const { run } = await open({ place: "cloud", extensions: ["coding-tools", "apps"] });
		const name = `cloud-${crypto.randomUUID().slice(0, 8)}`;
		const build = (title: string) => `mkdir -p site/img && python3 - <<'PY'\nopen('site/index.html','w').write('<!doctype html><title>${title}</title><img src="img/dot.png">')\nopen('site/img/dot.png','wb').write(bytes([137,80,78,71,13,10,26,10]))\nPY`;
		const heard = await run(["bash", { command: build("One") }], ["app", { action: "publish", name, folder: "site" }], ["bash", { command: build("Two") }], ["app", { action: "publish", name, folder: "site" }]);
		expect(heard[1]).toContain(`Published ${name} v1 from site (2 files)`);
		expect(heard[3]).toContain(`Published ${name} v2`);
		const page = await handleApps(new Request(`https://apps.example/${name}/`), { FILES: env.FILES!, LOADER: env.LOADER! });
		expect(await page.text()).toContain("<title>Two</title>");
		const dot = await handleApps(new Request(`https://apps.example/${name}/img/dot.png`), { FILES: env.FILES!, LOADER: env.LOADER! });
		expect([...new Uint8Array(await dot.arrayBuffer())]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
	});

	it("asks the user before the agent moves itself to a machine, which its helpers then follow", async () => {
		const { stub, conversationId, run, machine } = await open();
		await fakeRunner(stub);
		const running = run(["use_machine", { machine: "primary" }]);
		let card: { id: string; what: string } | undefined;
		for (let i = 0; i < 300 && card === undefined; i++) {
			card = (await call(stub, "/approvals")).body.pending[0];
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(card?.what).toMatch(/^Move this chat to /);
		expect(await machine()).toMatchObject({ machine: "cloud.workspace" });
		await call(stub, `/approvals/${encodeURIComponent(card!.id)}`, "POST", { approve: true });
		await running;
		expect(await machine()).toMatchObject({ machine: "mac", pref: "pin" });
		expect(await inside(stub, (instance) => instance.inWorkspace(conversationId))).toBe(false);
	});

	it("is off unless set, and is kept through other edits", async () => {
		const { stub, id, machine } = await open({});
		expect((await call(stub, `/agents/${id}`)).body.place).toBeUndefined();
		expect((await machine()).machine).not.toBe("cloud.workspace");
		expect((await call(stub, `/agents/${id}`, "PATCH", { place: "moon" })).status).toBe(400);
		expect((await call(stub, `/agents/${id}`, "PATCH", { place: "cloud" })).body.place).toBe("cloud");
		expect((await call(stub, `/agents/${id}`, "PATCH", { purpose: "Else" })).body.place).toBe("cloud");
		expect((await machine()).machine).toBe("cloud.workspace");
		expect((await call(stub, `/agents/${id}`, "PATCH", { place: null })).body.place).toBeUndefined();
	});
});

describe("Main, and a machine by name", () => {
	const root = ROOT_CONVERSATION_ID as unknown as number;
	/** One run of a chat that makes a call; what it answered, and the prompt it ran with. */
	const run = async (stub: DurableObjectStub, conversationId: number, name: string, args: object) => {
		let heard = "";
		let prompt = "";
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1])], { stopReason: "toolUse" }),
			async (context: any) => {
				heard = JSON.stringify(context.messages.at(-1));
				prompt = JSON.stringify(context);
				return fauxAssistantMessage("Done.");
			},
		]);
		const submitted = await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "go" });
		expect(submitted.status).toBe(200);
		await call(stub, `/wait?submission=${submitted.body.submissionId}`);
		await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
		return { heard, prompt };
	};
	const fresh = async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName(`place-main-${crypto.randomUUID()}`));
		return { stub, root };
	};
	const machineOf = async (stub: DurableObjectStub, id: number) => (await call(stub, `/conversations/${id}/machine`)).body.machine;

	it("runs Main in the cloud with no machine paired, its temporary chats and helpers too", async () => {
		const { stub, root } = await fresh();
		expect((await machineOf(stub, root)).machine).not.toBe("cloud.workspace");
		expect((await call(stub, "/main", "PATCH", { place: "cloud" })).body.place).toBe("cloud");
		expect(await machineOf(stub, root)).toMatchObject({ machine: "cloud.workspace", place: "cloud", pref: "primary" });
		const { heard, prompt } = await run(stub, root, "bash", { command: "echo hi > a.txt; pwd; cat a.txt" });
		expect(heard).toContain("/home/pi/workspace");
		expect(heard).not.toMatch(/offline|asleep/);
		expect(prompt).toContain("run in the cloud workspace");
		const temp = (await call(stub, "/conversations", "POST", { kind: "temp" })).body;
		expect(await machineOf(stub, temp.id ?? temp.conversationId)).toMatchObject({ machine: "cloud.workspace" });
		// A conversation with no record of its owner follows the main chat.
		expect(await inside(stub, (instance) => instance.inWorkspace(987_654))).toBe(true);
		expect((await call(stub, "/main", "PATCH", { name: "Ada" })).body.place).toBe("cloud");
		expect((await call(stub, "/main", "PATCH", { place: null })).body).not.toHaveProperty("place");
		expect((await machineOf(stub, root)).machine).not.toBe("cloud.workspace");
	});

	it("takes Main off the machine it was moved to, but never off the cloud machine's work", async () => {
		const { stub, root } = await fresh();
		await fakeRunner(stub);
		const put = (pref: object) => inside(stub, (_instance, state) => state.storage.kv.put("machine-pref", pref));
		await put({ kind: "pin", machine: "mac", at: Date.now() });
		await call(stub, "/main", "PATCH", { place: "cloud" });
		expect(await machineOf(stub, root)).toMatchObject({ machine: "cloud.workspace", pref: "primary" });
		await call(stub, "/main", "PATCH", { place: null });
		await inside(stub, (instance) => { instance.cloudTask = () => ({ since: 1, usedAt: Date.now() }); });
		await put({ kind: "pin", machine: "cloud", at: Date.now() });
		await call(stub, "/main", "PATCH", { place: "cloud" });
		expect(await inside(stub, (_instance, state) => state.storage.kv.get("machine-pref"))).toMatchObject({ machine: "cloud" });
	});

	it("keeps Main's quick notes in the cloud, and lists its files for a message to mention, with no machine paired", async () => {
		const { stub } = await fresh();
		expect((await call(stub, "/capture", "POST", { text: "buy milk" })).body.written).toBe(false);
		await call(stub, "/main", "PATCH", { place: "cloud" });
		expect((await call(stub, "/capture", "POST", { text: "call Sam" })).body.written).toBe(true);
		const inbox = await inside(stub, async (instance) => (await instance.workspaceEnv().readTextFile("/home/pi/workspace/inbox.md", BACKGROUND_CONTEXT)).value);
		expect(inbox).toMatch(/buy milk\n.*call Sam/);
		const roots = (await call(stub, `/browse?chat=${root}`)).body;
		expect(roots.roots[0].path).toBe("~/workspace");
		const listed = (await call(stub, `/browse?chat=${root}&path=${encodeURIComponent("~/workspace")}`)).body;
		expect(listed.entries.map((each: { name: string }) => each.name)).toContain("inbox.md");
	});

	it("runs Claude Code on no machine of the user's unasked while Main works in the cloud", async () => {
		const { stub } = await fresh();
		await fakeRunner(stub, { hello: { claudeCode: "ok" } });
		const asked = () => inside(stub, async (instance) => {
			let cards = 0;
			instance.claudeCodeElsewhere = async () => { cards++; return "no"; };
			await instance.claudeCodeMachine(root, {}, BACKGROUND_CONTEXT, "t1");
			return cards;
		});
		expect(await asked()).toBe(0);
		await call(stub, "/main", "PATCH", { place: "cloud" });
		expect(await asked()).toBe(1);
	});

	it("takes Main's threads off a sleeping machine's stand-in with it, but not one the user moved", async () => {
		const { stub } = await fresh();
		const thread = async () => (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;
		const [stood, moved] = [await thread(), await thread()];
		await inside(stub, (_instance, state) => {
			state.storage.kv.put(`machine-pref:${stood}`, { kind: "fallback", machine: "pi", from: "mac", since: Date.now(), usedAt: Date.now() });
			state.storage.kv.put(`machine-pref:${moved}`, { kind: "pin", machine: "pi", at: Date.now() });
		});
		await call(stub, "/main", "PATCH", { place: "cloud" });
		expect(await inside(stub, (instance) => [instance.inWorkspace(stood), instance.inWorkspace(moved)])).toEqual([true, false]);
	});

	it("moves nowhere when the same request is made again after a restart and names another machine by then", async () => {
		const { stub, id, conversationId } = await open({});
		await fakeRunner(stub);
		await fakeRunner(stub, { runnerId: "pi" });
		await fakeRunner(stub, { runnerId: "lab" });
		const card = (target: string) => inside(stub, async (instance) => {
			const asked = instance.moveCard(conversationId, target, "t9", BACKGROUND_CONTEXT, true);
			for (let i = 0; i < 100 && instance.approvals.pending().length === 0 && instance.approvals.find("machine-move:t9:auto") === undefined; i++) await new Promise((resolve) => setTimeout(resolve, 5));
			instance.approvals.decide("machine-move:t9:auto", true);
			return await asked;
		});
		expect(await card("pi")).toBeUndefined();
		expect(await card("lab")).toMatchObject({ isError: true });
		expect(id).toBeTruthy();
	});

	it("doesn't take a yes for a machine that was removed and another paired under its id", async () => {
		const { stub, conversationId } = await open({});
		await fakeRunner(stub);
		await fakeRunner(stub, { runnerId: "pi" });
		const result = await inside(stub, async (instance) => {
			const stamp = instance.tokens.stamp.bind(instance.tokens);
			const asked = instance.moveCard(conversationId, "pi", "t10", BACKGROUND_CONTEXT, true);
			for (let i = 0; i < 100 && instance.approvals.find("machine-move:t10:auto") === undefined; i++) await new Promise((resolve) => setTimeout(resolve, 5));
			instance.tokens.stamp = (id: string) => (id === "pi" ? (stamp(id) ?? 0) + 1 : stamp(id));
			instance.approvals.decide("machine-move:t10:auto", true);
			try { return await asked; } finally { instance.tokens.stamp = stamp; }
		});
		expect(result).toMatchObject({ isError: true });
	});

	it("leaves no move for a chat whose work is on the cloud machine already", async () => {
		const { stub } = await fresh();
		await inside(stub, (instance, state) => {
			state.storage.kv.put("machine-pref", { kind: "fallback", machine: "cloud", from: "mac", since: Date.now(), usedAt: Date.now() });
			instance.pinning.set(root, new Promise(() => {}));
		});
		await call(stub, "/main", "PATCH", { place: "cloud" });
		expect(await inside(stub, (_instance, state) => [state.storage.kv.get(`machine-move:${root}`), state.storage.kv.get<any>("machine-pref")?.machine])).toEqual([undefined, "cloud"]);
	});

	it("asks nothing when the machine was replaced while the card was being made", async () => {
		const { stub, conversationId } = await open({});
		await fakeRunner(stub);
		await fakeRunner(stub, { runnerId: "pi" });
		const [result, cards] = await inside(stub, async (instance) => {
			const stamp = instance.tokens.stamp.bind(instance.tokens);
			const untrusted = instance.untrusted;
			instance.untrusted = async () => {
				instance.tokens.stamp = (id: string) => (id === "pi" ? (stamp(id) ?? 0) + 1 : stamp(id));
				return false;
			};
			try { return [await instance.moveCard(conversationId, "pi", "t11", BACKGROUND_CONTEXT), instance.approvals.pending().length]; } finally { instance.tokens.stamp = stamp; instance.untrusted = untrusted; }
		});
		expect(result).toMatchObject({ isError: true });
		expect(cards).toBe(0);
	});

	it("leaves a thread of Main's that is starting the cloud machine to the new setting too", async () => {
		const { stub } = await fresh();
		const thread = await inside(stub, (instance) => {
			const id = 77;
			const user = instance.conversations.userConversation.bind(instance.conversations);
			instance.conversations.userConversation = (each: number) => (each === id ? { kind: "thread" } : user(each));
			instance.pinning.set(id, new Promise(() => {}));
			return id;
		});
		await call(stub, "/main", "PATCH", { place: "cloud" });
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`machine-move:${thread}`))).toMatchObject({ to: "cloud.workspace" });
	});

	it("sends a chat set to the cloud back there when the machine it stood in for is removed, never to the primary", async () => {
		const { stub } = await fresh();
		await call(stub, "/main", "PATCH", { place: "cloud" });
		await inside(stub, (instance, state) => {
			state.storage.kv.put("machine-pref", { kind: "fallback", machine: "pi", from: "lab", pinned: true, since: Date.now(), usedAt: Date.now() });
			instance.forgetRunner("lab");
			expect(instance.inWorkspace(root)).toBe(true);
		});
	});

	it("leaves the run that is starting the cloud machine there, and the next one to the new setting", async () => {
		const { stub } = await fresh();
		await inside(stub, (instance) => {
			instance.pinning.set(root, new Promise(() => {}));
		});
		await call(stub, "/main", "PATCH", { place: "cloud" });
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(`machine-move:${root}`))).toMatchObject({ to: "cloud.workspace" });
	});

	it("lists the files of the machine the chat shown works on, not Main's", async () => {
		const { stub, id, conversationId } = await open({});
		await fakeRunner(stub);
		await fakeRunner(stub, { runnerId: "pi" });
		await call(stub, `/agents/${id}`, "PATCH", { place: "pi" });
		expect((await call(stub, `/browse?chat=${conversationId}`)).body.runnerId).toBe("pi");
		expect((await call(stub, `/browse?chat=${root}`)).body.runnerId).toBe("mac");
	});

	it("forgets the machine a chat was on before the cloud machine once its setting changes", async () => {
		const { stub } = await fresh();
		await inside(stub, (instance, state) => {
			state.storage.kv.put("machine-pref", { kind: "fallback", machine: "cloud", from: "mac", pinned: true, since: Date.now(), usedAt: Date.now() });
			instance.cloudTask = () => ({ since: 1, usedAt: Date.now() });
			instance.placeChanged(root);
			expect(state.storage.kv.get("machine-pref")).toMatchObject({ kind: "fallback", machine: "cloud" });
			expect(state.storage.kv.get("machine-pref")).not.toHaveProperty("pinned");
		});
	});

	it("follows only the machine the user approved, though the agent was set to another while the card waited", async () => {
		const { stub, id, conversationId, machine } = await open({});
		await fakeRunner(stub);
		await fakeRunner(stub, { runnerId: "pi" });
		await inside(stub, (_instance, state) => state.storage.kv.put(`machine-pref:${conversationId}`, { kind: "pin", machine: "pi", at: Date.now() }));
		const running = run(stub, conversationId, "use_machine", { machine: "auto" });
		let card: { id: string; what: string } | undefined;
		for (let i = 0; i < 300 && card === undefined; i++) {
			card = (await call(stub, "/approvals")).body.pending[0];
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(card?.what).toBe("Have this chat follow your primary machine?");
		await inside(stub, (instance) => instance.agents.update(id, { ...instance.agents.live(id), place: "pi", notes: undefined }));
		await call(stub, `/approvals/${encodeURIComponent(card!.id)}`, "POST", { approve: true });
		expect((await running).prompt).toContain("so the chat was not moved");
		expect(await machine()).toMatchObject({ machine: "pi", pref: "pin" });
	});

	it("goes to the cloud machine while a project is open, and back once it closes", async () => {
		const { stub, root } = await fresh();
		await call(stub, "/main", "PATCH", { place: "cloud" });
		await inside(stub, (instance) => {
			instance.cloud ??= {};
			instance.projects.openId = () => "p1";
			expect(instance.inWorkspace(root)).toBe(false);
			expect(instance.decide(root, false, undefined)).toMatchObject({ machine: "cloud", why: "project" });
			// Its own place is still the workspace, not a machine of the user's.
			expect(instance.chatMachine(root)).toMatchObject({ machine: "cloud", work: "cloud.workspace", locked: "project" });
			instance.projects.openId = () => undefined;
			expect(instance.inWorkspace(root)).toBe(true);
		});
	});

	it("works on the machine chosen for it, not the primary, while the others keep the primary", async () => {
		const { stub, id, conversationId, machine } = await open({});
		await fakeRunner(stub);
		await fakeRunner(stub, { runnerId: "pi" });
		expect((await call(stub, `/agents/${id}`, "PATCH", { place: "nowhere" })).body.error).toMatch(/^place must be/);
		expect((await call(stub, "/main", "PATCH", { place: "nowhere" })).status).toBe(400);
		expect((await call(stub, `/agents/${id}`, "PATCH", { place: "pi" })).body.place).toBe("pi");
		expect(await machine()).toMatchObject({ machine: "pi", home: "pi", own: "pi", pref: "primary", why: "home" });
		expect((await machineOf(stub, root)).machine).toBe("mac");
		const { heard, prompt } = await run(stub, conversationId, "use_machine", { machine: "auto" });
		expect(heard).toContain("the machine set for this agent");
		expect(prompt).toContain("The user set this agent to work on");
		// Its machine removed: the primary, and its other settings can still be saved.
		await inside(stub, (instance) => { const list = instance.machines.bind(instance); instance.machines = () => list().filter((t: any) => t.runnerId !== "pi"); });
		expect((await machine()).machine).toBe("mac");
		expect((await call(stub, `/agents/${id}`, "PATCH", { place: "pi", purpose: "Else" })).status).toBe(200);
	});
});

describe("a new install", () => {
	const root = ROOT_CONVERSATION_ID as unknown as number;
	const started = () => env.AGENT.get(env.AGENT.idFromName(`new-${crypto.randomUUID()}`));

	it("starts with Main in the cloud workspace, and pairing a machine doesn't move it", async () => {
		newPlace = "cloud";
		const stub = started();
		expect((await call(stub, `/conversations/${root}/machine`)).body.machine).toMatchObject({ machine: "cloud.workspace", place: "cloud" });
		await fakeRunner(stub);
		expect((await call(stub, `/conversations/${root}/machine`)).body.machine).toMatchObject({ machine: "cloud.workspace" });
	});

	it("follows the primary machine once the user says so, also after a restart", async () => {
		newPlace = "cloud";
		const stub = started();
		await call(stub, "/main", "PATCH", { place: null });
		await inside(stub, async (instance) => {
			await instance.startInCloudIfNew();
			expect(instance.conversations.mainPlace()).toBeUndefined();
		});
	});

	it("leaves an install in use as it is: one with a machine, a chat, or only a thread", async () => {
		const paired = started();
		await fakeRunner(paired);
		const chatted = started();
		faux.setResponses([fauxAssistantMessage("Hi.")]);
		const sent = await call(chatted, "/submit", "POST", { text: "hello" });
		await call(chatted, `/wait?submission=${sent.body.submissionId}`);
		const threaded = started();
		await inside(threaded, (instance) => instance.conversations.create("thread"));
		for (const stub of [paired, chatted, threaded])
			await inside(stub, async (instance, state) => {
				state.storage.kv.put("main-place-decided", "new");
				instance.newPlace = "cloud";
				await instance.startInCloudIfNew();
				expect(instance.conversations.mainPlace()).toBeUndefined();
			});
		// One whose chats are all gone: it ran before this setting existed.
		await inside(started(), async (instance, state) => {
			state.storage.kv.delete("main-place-decided");
			instance.newPlace = "cloud";
			await instance.startInCloudIfNew();
			expect(instance.conversations.mainPlace()).toBeUndefined();
		});
	});

	it("makes a new agent in the cloud, unless a machine or the primary is asked for", async () => {
		newPlace = "cloud";
		const stub = started();
		const made = async (extra: object) => (await call(stub, "/agents", "POST", { ...WORKER, ...extra })).body.place;
		expect(await made({ name: "One" })).toBe("cloud");
		expect(await made({ name: "Two", place: null })).toBeUndefined();
		// One Main proposes says so on its card, which fills the form.
		await inside(stub, (instance) => {
			instance.proposeAgent({ ...WORKER, name: "Three" }, "", "ask-1");
			const card = (name: string) => instance.pendingWithProposals().find((each: any) => each.kind === "agent" && each.agent.name === name).agent;
			expect(card("Three").place).toBe("cloud");
			instance.proposeAgent({ ...WORKER, name: "Four", place: null }, "", "ask-2");
			expect(card("Four").place).toBeUndefined();
			// Kept from before agents had a default place: made in the cloud, so its card says so.
			instance.drafts.add({ kind: "create", input: { ...WORKER, name: "Five" }, brief: "" }, "ask-3");
			expect(card("Five").place).toBe("cloud");
		});
	});
});
