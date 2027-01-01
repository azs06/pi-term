import { env, runInDurableObject } from "cloudflare:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createAgentDeps, setAgentDepsFactory } from "../src/agent-do.ts";
import worker, { type Env, workspaceStub } from "../src/index.ts";
import { ROOT } from "../src/workspace/paths.ts";

// A backup (src/backup/export.ts) put into a new install (src/backup/restore.ts), as `pt restore` sends it.

const TOKEN = "test-restore-token";
const productionDeps = createAgentDeps;
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
const testEnv = () => ({ ...env, PI_TERM_TOKEN: TOKEN }) as Env;
const ask = (agent: string, path: string, init: RequestInit = {}) => worker.fetch(new Request(`https://pi.test${path}${path.includes("?") ? "&" : "?"}agent=${agent}`, { ...init, headers: { authorization: `Bearer ${TOKEN}` } }), testEnv());
const stubOf = (agent: string) => env.AGENT.get(env.AGENT.idFromName(agent));
const workspaceOf = (agent: string) => workspaceStub(testEnv(), new URL(`https://pi.test/?agent=${agent}`), true)!;

let faux: ReturnType<typeof fauxProvider>;
beforeEach(() => {
	faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider as never);
		return { models, model: { provider: "faux", modelId: "chat" }, approvals: false };
	});
});
afterEach(() => setAgentDepsFactory(productionDeps));

async function say(agent: string, text: string) {
	const stub = stubOf(agent);
	const { submissionId } = await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text }) })).json<{ submissionId: string }>();
	return (await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json<{ status: string }>()).status;
}
async function backupOf(agent: string): Promise<string[]> {
	const response = await ask(agent, "/backup");
	return (await new Response(response.body!.pipeThrough(new DecompressionStream("gzip"))).text()).trimEnd().split("\n");
}
/** Sends a backup's lines as `pt restore` does, `size` lines a batch. */
async function send(agent: string, lines: string[], size = 7) {
	expect((await ask(agent, "/restore?step=begin", { method: "POST" })).status).toBe(200);
	for (let n = 0, at = 0; at < lines.length; n++, at += size) {
		const response = await ask(agent, `/restore?step=lines&n=${n}`, { method: "POST", body: lines.slice(at, at + size).join("\n") });
		expect(response.status, await response.clone().text()).toBe(200);
	}
}
/** The install's first answer after it started again; the call that meets the ended object is made twice. */
const restarted = async (agent: string) => (await ask(agent, "/restore").catch(() => ask(agent, "/restore"))).json<{ pending: boolean; done: { counts: Record<string, number> } | null }>();
const transcript = (agent: string) => inside(stubOf(agent), async (instance) => JSON.stringify((await instance.root.entries({}, 50)).items));

async function source(agent: string) {
	faux.setResponses([fauxAssistantMessage("The harbour opens at nine.")]);
	expect(await say(agent, "When does the harbour open?")).toBe("done");
	await inside(stubOf(agent), (_instance, state) => {
		state.storage.kv.put("git-identity", { name: "Ada", email: "ada@example.com" });
		state.storage.kv.put("event-source:s1", { id: "s1", name: "Deploys", secret: "OLD-SECRET", urlKey: "OLD-KEY", createdAt: 1 });
	});
	const workspace = workspaceOf(agent);
	const big = new Uint8Array(700_000).map((_, index) => index % 251);
	await workspace.write(`${ROOT}/notes/plan.md`, new TextEncoder().encode("# Plan\n"), { by: "user", batch: "b1" }, { parents: true });
	await workspace.write(`${ROOT}/big.bin`, big, { by: "user", batch: "b2" });
	await workspace.write(`${ROOT}/empty.txt`, new Uint8Array(0), { by: "user", batch: "b3" });
	return { lines: await backupOf(agent), big };
}

it("puts a backup into a new install: its chat, settings and files, and the install then works", async () => {
	const { lines, big } = await source("restore-from");
	const to = "restore-to";
	await ask(to, "/restore");
	await send(to, lines);
	// Nothing of the install changed while the lines came.
	expect(await transcript(to)).not.toContain("harbour");
	const finished = await (await ask(to, "/restore?step=finish", { method: "POST" })).json<{ counts: Record<string, number>; pending: boolean }>();
	expect(finished).toMatchObject({ pending: true, counts: { rows: JSON.parse(lines.at(-1)!).rows } });
	await new Promise((done) => setTimeout(done, 400));
	expect(await restarted(to)).toMatchObject({ pending: false, done: { counts: finished.counts } });

	const text = await transcript(to);
	expect(text).toContain("When does the harbour open?");
	expect(text).toContain("The harbour opens at nine.");
	await inside(stubOf(to), (_instance, state) => {
		expect(state.storage.kv.get("git-identity")).toEqual({ name: "Ada", email: "ada@example.com" });
		// A webhook source comes back with a new secret and no URL: the old ones were never in the backup.
		const restoredSource = state.storage.kv.get<{ secret: string; urlKey?: string; name: string }>("event-source:s1")!;
		expect(restoredSource).toMatchObject({ name: "Deploys" });
		expect(restoredSource.secret).toMatch(/^[0-9a-f]{64}$/);
		expect(restoredSource.urlKey).toBeUndefined();
		expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'restore%'").toArray()[0]!.n).toBe(0);
	});
	const workspace = workspaceOf(to);
	const read = async (path: string) => {
		const reply = await workspace.stream(path);
		if (!reply.ok) throw new Error(reply.error.message);
		return new Uint8Array(await new Response(reply.value.body).arrayBuffer());
	};
	expect(new TextDecoder().decode(await read(`${ROOT}/notes/plan.md`))).toBe("# Plan\n");
	expect((await read(`${ROOT}/empty.txt`)).length).toBe(0);
	const got = await read(`${ROOT}/big.bin`);
	expect(got.length).toBe(big.length);
	expect(got.every((byte, index) => byte === big[index])).toBe(true);
	// It came over several batches: written once, with no half of it kept as a version and none of its parts left.
	expect(await workspace.versions(`${ROOT}/big.bin`)).toMatchObject({ ok: true, value: [] });
	expect(await workspace.list("/tmp")).toMatchObject({ ok: true, value: [] });

	// The chat goes on from where the backup left it, the model seeing what was said before.
	let seen = "";
	faux.setResponses([(context) => ((seen = JSON.stringify(context.messages)), fauxAssistantMessage("Still nine."))]);
	expect(await say(to, "And tomorrow?")).toBe("done");
	expect(seen).toContain("The harbour opens at nine.");
	// And it is in use now: a second restore is refused.
	const again = await ask(to, "/restore?step=begin", { method: "POST" });
	expect(again.status).toBe(409);
	expect(await again.text()).toContain("only into a new install");
});

it("takes a batch sent twice once, and refuses one out of turn", async () => {
	const { lines } = await source("restore-order-from");
	const to = "restore-order";
	await ask(to, "/restore?step=begin", { method: "POST" });
	const batch = (n: number, from: number, until: number) => ask(to, `/restore?step=lines&n=${n}`, { method: "POST", body: lines.slice(from, until).join("\n") });
	expect(await (await batch(0, 0, 5)).json()).toEqual({ next: 1 });
	expect(await (await batch(0, 0, 5)).json()).toEqual({ next: 1 });
	expect((await batch(2, 10, 15)).status).toBe(409);
	expect(await (await batch(1, 5, lines.length)).json()).toEqual({ next: 2 });
	expect((await ask(to, "/restore?step=finish", { method: "POST" })).status).toBe(200);
});

it("refuses a backup that isn't whole, and leaves the install as it was", async () => {
	const { lines } = await source("restore-short-from");
	const to = "restore-short";
	await send(to, lines.slice(0, -1));
	const cut = await ask(to, "/restore?step=finish", { method: "POST" });
	expect(cut.status).toBe(409);
	expect(await cut.text()).toContain("end didn't come");
	// A row lost on the way: the counts don't agree.
	const at = lines.findIndex((line) => line.startsWith('{"row"'));
	await send(to, [...lines.slice(0, at), ...lines.slice(at + 1)]);
	const fewer = await ask(to, "/restore?step=finish", { method: "POST" });
	expect(fewer.status).toBe(409);
	expect(await fewer.text()).toMatch(/says it has \d+ rows and \d+ came/);
	expect((await ask(to, "/restore?step=cancel", { method: "POST" })).status).toBe(200);
	expect(await inside(stubOf(to), (_instance, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'restore%'").toArray()[0]!.n)).toBe(0);
	expect(await say(to, "hello")).not.toBe(undefined);
});

it("lets in no key the backup wouldn't have held, and no backup of a newer PiTerm", async () => {
	const { lines } = await source("restore-plant-from");
	const end = JSON.parse(lines.at(-1)!);
	const planted = [...lines.slice(0, -1), JSON.stringify({ key: "runner-token:mac", value: { hash: "PLANTED" } }), JSON.stringify({ ...end, keys: end.keys + 1 })];
	const to = "restore-plant";
	await send(to, planted);
	expect((await ask(to, "/restore?step=finish", { method: "POST" })).status).toBe(200);
	await new Promise((done) => setTimeout(done, 400));
	await restarted(to);
	expect(await inside(stubOf(to), (_instance, state) => [state.storage.kv.get("runner-token:mac"), state.storage.kv.get<{ name: string }>("git-identity")?.name])).toEqual([undefined, "Ada"]);

	const newer = lines.map((line) => (line.includes('"table":"pt_schema"') ? `${line}\n${JSON.stringify({ row: { version: 999, at: 1, app: "later" } })}` : line)).join("\n").split("\n");
	const refused = "restore-newer";
	await ask(refused, "/restore?step=begin", { method: "POST" });
	const response = await ask(refused, "/restore?step=lines&n=0", { method: "POST", body: newer.join("\n") });
	expect(response.status).toBe(409);
	expect(await response.text()).toContain("newer PiTerm");
});

it("restores a backup made while the install worked, whose counters are behind its rows", async () => {
	const { lines } = await source("restore-behind-from");
	// As read before the chat's rows were written: the counters a new install starts with.
	const at = lines.findIndex((line) => line.includes('"table":"durable_metadata"'));
	const behind = [...lines];
	behind[at + 1] = JSON.stringify({ row: { singleton: 1, next_id: "2", next_seq: 1 } });
	const to = "restore-behind";
	await send(to, behind);
	expect((await ask(to, "/restore?step=finish", { method: "POST" })).status).toBe(200);
	await new Promise((done) => setTimeout(done, 400));
	expect(await restarted(to)).toMatchObject({ pending: false, done: {} });
	faux.setResponses([fauxAssistantMessage("Still nine.")]);
	expect(await say(to, "And tomorrow?")).toBe("done");
	expect(await transcript(to)).toContain("The harbour opens at nine.");
});

it("gives up a swap that can't be done, and the install starts as it was", async () => {
	const { lines } = await source("restore-broken-from");
	const broken = lines.map((line) => (line.includes('"table":"entries"') ? JSON.stringify({ ...JSON.parse(line), indexes: ["CREATE INDEX broken ON no_such_table (id)"] }) : line));
	const to = "restore-broken";
	await send(to, broken);
	expect((await ask(to, "/restore?step=finish", { method: "POST" })).status).toBe(200);
	await new Promise((done) => setTimeout(done, 400));
	expect(await restarted(to)).toMatchObject({ pending: false, done: null, failed: { error: expect.stringContaining("no_such_table") } });
	expect(await transcript(to)).not.toContain("harbour");
	faux.setResponses([fauxAssistantMessage("Hello.")]);
	expect(await say(to, "hello")).toBe("done");
});

it("refuses to finish over an install that came into use while the backup was sent", async () => {
	const { lines } = await source("restore-late-from");
	const to = "restore-late";
	await send(to, lines);
	faux.setResponses([fauxAssistantMessage("Hello.")]);
	expect(await say(to, "hello")).toBe("done");
	const finish = await ask(to, "/restore?step=finish", { method: "POST" });
	expect(finish.status).toBe(409);
	expect(await finish.text()).toContain("came into use");
});

it("restores a long file through R2 as it comes, holding it once, and a try given up leaves nothing of it", async () => {
	const from = "restore-long-from";
	faux.setResponses([fauxAssistantMessage("Noted.")]);
	expect(await say(from, "Keep the film.")).toBe("done");
	// Longer than two of the workspace's R2 parts (8 MiB each, the least R2 takes being 5 MiB).
	const size = 17 * 1024 * 1024 + 321;
	const film = new Uint8Array(size).map((_, index) => index % 251);
	expect(await workspaceOf(from).write(`${ROOT}/film.bin`, film, { by: "user", batch: "b1" })).toMatchObject({ ok: true });
	const lines = await backupOf(from);
	const to = "restore-long";
	const held = () =>
		inside(workspaceOf(to) as unknown as DurableObjectStub, (_instance, state) => {
			const count = (sql: string) => Number(state.storage.sql.exec<{ n: number | null }>(sql).one().n ?? 0);
			return { arriving: count("SELECT count(*) AS n FROM arriving"), loose: count("SELECT count(*) AS n FROM r2_loose"), inSqlite: count("SELECT sum(length(data)) AS n FROM chunks"), files: count("SELECT count(*) AS n FROM nodes WHERE kind = 'file'") };
		});
	const batch = (n: number, at: number, count: number) => ask(to, `/restore?step=lines&n=${n}`, { method: "POST", body: lines.slice(at, at + count).join("\n") });

	// A first try, cut off in the middle of the file.
	const first = lines.findIndex((line) => line.startsWith('{"bytes"'));
	expect((await ask(to, "/restore?step=begin", { method: "POST" })).status).toBe(200);
	expect((await batch(0, 0, first + 20)).status).toBe(200);
	expect((await batch(1, first + 20, 20)).status).toBe(200);
	// Half way it is no file, and SQLite holds less than one part of it: the rest is in R2 already.
	const half = await held();
	expect(half).toMatchObject({ arriving: 1, loose: 1, files: 0 });
	expect(half.inSqlite).toBeLessThanOrEqual(8 * 1024 * 1024);
	expect((await ask(to, "/restore?step=begin", { method: "POST" })).status).toBe(200);
	expect(await held()).toEqual({ arriving: 0, loose: 0, inSqlite: 0, files: 0 });

	// The whole of it. One batch in the middle of the file fails after the workspace took a piece of it (20 lines are
	// 5 MB, and a piece is handed over at 4), and is sent again: the workspace takes that piece once.
	const taken = () => inside(workspaceOf(to) as unknown as DurableObjectStub, (_instance, state) => Number(state.storage.sql.exec<{ taken: number }>("SELECT taken FROM arriving").one().taken));
	let failed = false;
	for (let n = 0, at = 0; at < lines.length; n++, at += 20) {
		if (!failed && at > first && lines[at + 20]?.startsWith('{"bytes"') === true) {
			failed = true;
			const before = await taken();
			const bad = await ask(to, `/restore?step=lines&n=${n}`, { method: "POST", body: [...lines.slice(at, at + 20), JSON.stringify({ nonsense: true })].join("\n") });
			expect(bad.status).toBe(409);
			expect(await taken()).toBe(before + 1);
			expect((await batch(n, at, 20)).status).toBe(200);
			expect(await taken()).toBe(before + 2);
			continue;
		}
		expect((await batch(n, at, 20)).status).toBe(200);
		expect((await held()).inSqlite).toBeLessThanOrEqual(8 * 1024 * 1024);
	}
	expect(failed).toBe(true);
	expect((await ask(to, "/restore?step=finish", { method: "POST" })).status).toBe(200);
	expect(await held()).toEqual({ arriving: 0, loose: 0, inSqlite: 0, files: 1 });
	const workspace = workspaceOf(to);
	expect(await workspace.usage()).toMatchObject({ ok: true, value: { files: 1, bytes: size, versionBytes: 0 } });
	const reply = await workspace.stream(`${ROOT}/film.bin`);
	if (!reply.ok) throw new Error(reply.error.message);
	const got = new Uint8Array(await new Response(reply.value.body).arrayBuffer());
	expect(got.length).toBe(size);
	expect(got.every((byte, index) => byte === film[index])).toBe(true);
	expect(await workspace.list("/tmp")).toMatchObject({ ok: true, value: [] });
	await new Promise((done) => setTimeout(done, 400));
	expect(await restarted(to)).toMatchObject({ pending: false, done: {} });
});

it("refuses a file fewer of whose bytes came than the backup says, and a restore an older version left in the middle of a file", async () => {
	const { lines } = await source("restore-bytes-from");
	const at = lines.findIndex((line, index) => line.startsWith('{"bytes"') && lines[index + 1]!.startsWith('{"bytes"'));
	const to = "restore-bytes";
	await ask(to, "/restore?step=begin", { method: "POST" });
	const lost = await ask(to, "/restore?step=lines&n=0", { method: "POST", body: [...lines.slice(0, at), ...lines.slice(at + 1)].join("\n") });
	expect(lost.status).toBe(409);
	expect(await lost.text()).toMatch(/big\.bin has 700000 bytes and \d+ came/);
	expect((await workspaceOf(to).stream(`${ROOT}/big.bin`)).ok).toBe(false);

	// As the version before kept a long file: its parts as scratch files, and no name of its own for the restore.
	const old = "restore-old-state";
	await ask(old, "/restore?step=begin", { method: "POST" });
	expect((await ask(old, "/restore?step=lines&n=0", { method: "POST", body: lines.slice(0, at + 1).join("\n") })).status).toBe(200);
	await inside(stubOf(old), (_instance, state) => {
		const { id: _id, pieces: _pieces, ...kept } = state.storage.kv.get<Record<string, unknown>>("restore-state")!;
		state.storage.kv.put("restore-state", { ...kept, parts: ["/tmp/restore-parts/3-0"] });
	});
	const next = await ask(old, "/restore?step=lines&n=1", { method: "POST", body: lines.slice(at + 1).join("\n") });
	expect(next.status).toBe(409);
	expect(await next.text()).toContain("Begin it again");
	expect((await ask(old, "/restore?step=finish", { method: "POST" })).status).toBe(409);
});
