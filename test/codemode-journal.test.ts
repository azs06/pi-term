import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { approvalTiming } from "../src/approvals/approvals.ts";
import { type CodemodeDeps, codemodeExtension, MAX_CALLS, SCRIPT_MS, UNTRUSTED_NOTE } from "../src/codemode/extension.ts";
import { callKey, KEEP_MS, MAX_RESULT_BYTES, MAX_RUN_BYTES, MAX_RUNS, MAX_STALLED, MAX_STARTS, noteMark, ScriptJournal, TASK_KEEP_MS, withMarks } from "../src/codemode/journal.ts";
import { cacheTools, setAskOverride } from "../src/mcp/extension.ts";

const loader = (env as unknown as { LOADER: WorkerLoader }).LOADER;
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
const withStorage = (name: string, fn: (storage: DurableObjectStorage) => Promise<void> | void) => {
	const probe = (env as unknown as { STORAGE_PROBE: DurableObjectNamespace }).STORAGE_PROBE;
	return inside(probe.get(probe.idFromName(name)), (_instance, state) => fn(state.storage));
};
const rows = (storage: DurableObjectStorage) => storage.sql.exec<{ n: number }>("SELECT (SELECT count(*) FROM pt_script_runs) + (SELECT count(*) FROM pt_script_results) AS n").one().n;

describe("the journal", () => {
	it("gives back each time's own result of a repeated call, whenever it was kept, and nothing for a gap", async () => {
		await withStorage("journal-order", (storage) => {
			const journal = new ScriptJournal(storage);
			const { id } = journal.begin({ task: "1", conversation: "1", code: "x" });
			journal.put(id, "a", 3, { text: "fourth" });
			journal.put(id, "b", 0, { text: "other", hosts: ["x.example"] });
			journal.put(id, "a", 1, { text: "second" });
			journal.put(id, "a", 1, { text: "again" }); // kept once
			expect([0, 1, 2, 3, 4].map((nth) => journal.get(id, "a", nth)?.text)).toEqual([undefined, "second", undefined, "fourth", undefined]);
			expect(journal.get(id, "b", 0)).toEqual({ text: "other", hosts: ["x.example"] });
			expect(journal.get(id, "c", 0)).toBeUndefined();
		});
	});

	it("knows a call by its tool, arguments in any order, and account", async () => {
		const key = await callKey("mcp", { server: "mail", arguments: { a: 1, b: 2 } }, "one");
		expect(await callKey("mcp", { arguments: { b: 2, a: 1 }, server: "mail" }, "one")).toBe(key);
		expect(await callKey("mcp", { arguments: { b: 2, a: 1 }, server: "mail" }, "two")).not.toBe(key);
		expect(await callKey("web_fetch", { server: "mail", arguments: { a: 1, b: 2 } }, "one")).not.toBe(key);
	});

	it("is good only in the conversation that made it, for fifteen minutes, and a few starts", async () => {
		await withStorage("journal-scope", (storage) => {
			let now = 1_000_000;
			const journal = new ScriptJournal(storage, () => now);
			const { id } = journal.begin({ task: "1", conversation: "1", code: "x" });
			journal.put(id, "a", 0, { text: "kept" });
			expect(() => journal.begin({ task: "2", conversation: "2", resume: id })).toThrow(`Nothing is kept under ${id}`);
			// Resumed with the code it had, or with another.
			expect(journal.begin({ task: "3", conversation: "1", resume: id })).toEqual({ id, code: "x", kept: 1 });
			expect(journal.begin({ task: "4", conversation: "1", resume: id, code: "y" })).toEqual({ id, code: "y", kept: 1 });
			// The same task again: a restart, which needs no id and runs the code it ran.
			expect(journal.begin({ task: "4", conversation: "1", resume: id })).toEqual({ id, code: "y", kept: 1 });
			expect(journal.begin({ task: "5", conversation: "1", resume: id }).id).toBe(id);
			expect(journal.resumable(id)).toBeUndefined(); // its last start: no id is offered, and nothing stays
			expect(rows(storage)).toBe(0);

			const second = journal.begin({ task: "6", conversation: "1", code: "x" });
			for (let i = 1; i < MAX_STARTS; i++) journal.begin({ task: `s${i}`, conversation: "1", resume: second.id });
			expect(() => journal.begin({ task: "7", conversation: "1", resume: second.id, code: "x" })).toThrow(`started ${MAX_STARTS} times`);

			const third = journal.begin({ task: "8", conversation: "1", code: "x" });
			journal.put(third.id, "a", 0, { text: "kept" });
			expect(journal.nextExpiry()).toBe(now + KEEP_MS);
			now += KEEP_MS;
			expect(journal.get(third.id, "a", 0)).toBeUndefined();
			const afresh = journal.begin({ task: "9", conversation: "1", resume: third.id, code: "x" });
			expect(afresh.id).not.toBe(third.id);
			expect(afresh.note).toContain("every call was made again");
			expect(rows(storage)).toBe(1);
			journal.put(third.id, "a", 0, { text: "late" }); // of a run that is gone
			expect(rows(storage)).toBe(1);
			journal.clear();
			expect(rows(storage)).toBe(0);
			expect(journal.nextExpiry()).toBeUndefined();
			expect(() => journal.begin({ task: "10", conversation: "1" })).toThrow("codemode needs code");
		});
	});

	it("counts resumes and restarts together to the starts a script has", async () => {
		await withStorage("journal-mixed", async (storage) => {
			const journal = new ScriptJournal(storage);
			const { id } = journal.begin({ task: "1", conversation: "1", code: "x" });
			journal.put(id, "a", 0, { text: "kept" });
			for (let start = 2; start < MAX_STARTS; start++) journal.begin({ task: `${start}`, conversation: "1", resume: id });
			const last = { task: "last", conversation: "1", resume: id, code: "y" };
			expect(await journal.admit("last")).toBe(true);
			expect(journal.begin(last).id).toBe(id);
			// The object restarts under the last start: its task has restarts left, but the script has none.
			expect(await journal.admit("last")).toBe(true);
			expect(() => journal.begin(last)).toThrow(`started ${MAX_STARTS} times`);
			expect(() => journal.begin(last)).toThrow(`started ${MAX_STARTS} times`); // still, if the refusal was cut off
		});
	});

	it("stops running a task again after restarts without progress, also past the results' expiry, or after too many", async () => {
		await withStorage("journal-restarts", async (storage) => {
			let now = 1_000_000;
			const journal = new ScriptJournal(storage, () => now);
			const start = async (task: string) => ((await journal.admit(task)) ? journal.begin({ task, conversation: "1", code: "x" }).id : undefined);
			// One result, then nothing new; its results expire on the way, and fetching the same again is no progress.
			journal.put((await start("1"))!, "a", 0, { text: "one" });
			expect(await start("1")).toBeDefined();
			now += KEEP_MS;
			const again = await start("1");
			expect(again).toBeDefined();
			journal.put(again!, "a", 0, { text: "one" });
			expect(await start("1")).toBeUndefined();
			expect(storage.sql.exec("SELECT id FROM pt_script_runs").toArray()).toEqual([]); // nothing is kept for it
			expect(await start("1")).toBeUndefined(); // refused still, if the refusal itself was cut off
			// Never a result at all: the first time, and the restarts allowed.
			for (let i = 0; i <= MAX_STALLED; i++) expect(await start("2")).toBeDefined();
			expect(await start("2")).toBeUndefined();
			// Something new each time: up to the starts a script has.
			for (let i = 0; i < MAX_STARTS; i++) journal.put((await start("3"))!, `call${i}`, 0, { text: "new" });
			expect(await start("3")).toBeUndefined();
			// One that ended by itself has nothing against it; a count left behind goes in a day.
			await start("4");
			journal.settled("4");
			expect(storage.sql.exec("SELECT task FROM pt_script_tasks WHERE task = '4'").toArray()).toEqual([]);
			now += TASK_KEEP_MS;
			journal.sweep();
			expect(storage.sql.exec("SELECT task FROM pt_script_tasks").toArray()).toEqual([]);
		});
	});

	it("bounds what it holds", async () => {
		await withStorage("journal-size", (storage) => {
			const journal = new ScriptJournal(storage);
			const { id } = journal.begin({ task: "1", conversation: "1", code: "x" });
			journal.put(id, "big", 0, { text: "é".repeat(MAX_RESULT_BYTES / 2 + 1) }); // counted in bytes
			expect(journal.get(id, "big", 0)).toBeUndefined();
			for (let i = 0; i < 6; i++) journal.put(id, `part${i}`, 0, { text: "a".repeat(MAX_RESULT_BYTES) });
			expect(storage.sql.exec<{ n: number }>("SELECT sum(length(text)) AS n FROM pt_script_results").one().n).toBe(MAX_RUN_BYTES);
			for (let i = 0; i < MAX_RUNS; i++) journal.begin({ task: `n${i}`, conversation: "1", code: "x" });
			expect(rows(storage)).toBe(MAX_RUNS); // the first went, with its results
		});
	});

	it("tells one call's marks from those of the calls beside it", async () => {
		const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
		const [one, two, none] = await Promise.all([
			withMarks(async () => (await wait(10), noteMark(["one.example"]), 1)),
			withMarks(async () => (noteMark([]), await wait(5), noteMark(["two.example"]), 2)),
			withMarks(async () => (await wait(15), 3)),
		]);
		expect(one).toEqual({ result: 1, hosts: ["one.example"] });
		expect(two).toEqual({ result: 2, hosts: ["two.example"] });
		expect(none).toEqual({ result: 3 });
	});
});

describe("a script resumed", () => {
	let made: string[] = [];
	beforeEach(() => {
		made = [];
	});
	const tool = (name: string, execute: (args: Record<string, unknown>) => Promise<string>) =>
		defineTool({
			name,
			description: name,
			parameters: Type.Object({}, { additionalProperties: true }),
			async execute(args) {
				made.push(`${name} ${JSON.stringify(args)}`);
				return { output: [{ type: "text", text: await execute(args as Record<string, unknown>) }] };
			},
		}) as unknown as ToolRegistration;
	function runner(journal: ScriptJournal, tools: ToolRegistration[], deps: Partial<CodemodeDeps> = {}) {
		const codemode = codemodeExtension({ loader, tools, outward: () => undefined, journal, ...deps }).tools![0]!;
		let task = 0;
		return async (args: { code?: string; resume?: string }, { conversationId = 1, taskId = ++task, context = BACKGROUND_CONTEXT, held = tools } = {}) => {
			const api = { callId: "call-1", taskId, conversationId, agent: async () => ({ tools: held, extensions: [] }) };
			const result = await codemode.execute(args as never, api as never, context);
			if (result.kind !== undefined) throw new Error("codemode parked");
			const text = (result.output as { text: string }[])[0]!.text;
			return { text, isError: result.isError === true, id: /resume: "(\w+)"/.exec(text)?.[1], details: result.details };
		};
	}
	const page = tool("web_fetch", async (args) => `page ${String(args.url)}`);

	it("is answered what it fetched, by corrected code too, and leaves nothing once it succeeds", async () => {
		await withStorage("resume-fix", async (storage) => {
			const run = runner(new ScriptJournal(storage), [page]);
			const failed = await run({ code: `const [a, b] = await Promise.all([tools.web_fetch({ url: "a" }), tools.web_fetch({ url: "b" })]); return a.nope.deep;` });
			expect(failed.isError).toBe(true);
			expect(failed.text).toContain("2 results it fetched");
			expect(made).toHaveLength(2);
			// Other order, one more call.
			const done = await run({ resume: failed.id, code: `const out = []; for (const url of ["b", "c", "a"]) out.push(await tools.web_fetch({ url })); return out.join("; ");` });
			expect(done.text).toContain("page b; page c; page a");
			expect(done.text).toContain("- web_fetch b (kept)\n- web_fetch c\n- web_fetch a (kept)");
			expect(done.text).toContain(UNTRUSTED_NOTE);
			expect(done.id).toBeUndefined();
			expect(made).toHaveLength(3);
			expect(rows(storage)).toBe(0);
		});
	});

	it("makes a failed call again, and a file's read, which the agent may have changed meanwhile", async () => {
		await withStorage("resume-failed", async (storage) => {
			let up = false;
			const flaky = tool("github_api", async () => {
				if (!up) throw new Error("502");
				return "issues";
			});
			let file = "old";
			const read = tool("read", async () => file);
			const run = runner(new ScriptJournal(storage), [page, flaky, read]);
			const failed = await run({ code: `await tools.web_fetch({ url: "a" }); const f = await tools.read({ path: "f" }); return f + " " + await tools.github_api({ path: "/x" });` });
			expect(failed.text).toContain("Error: 502");
			expect(failed.text).toContain("1 result it fetched");
			up = true;
			file = "new";
			expect((await run({ resume: failed.id })).text).toContain("new issues"); // the same code, not sent again
			expect(made.filter((each) => each.startsWith("web_fetch"))).toHaveLength(1);
		});
	});

	it("leaves a gap for a repeated call that failed, and never gives its successor's result in its place", async () => {
		await withStorage("resume-gap", async (storage) => {
			let count = 0;
			const flaky = tool("web_fetch", async () => {
				if (++count === 1) throw new Error("502");
				return `answer ${count}`;
			});
			const run = runner(new ScriptJournal(storage), [flaky]);
			const twice = `const get = () => tools.web_fetch({ url: "a" }).catch(() => "failed"); const seen = [await get(), await get()];`;
			const failed = await run({ code: `${twice} throw new Error(seen.join(", "))` });
			expect(failed.text).toContain("failed, answer 2");
			const done = await run({ resume: failed.id, code: `${twice} return seen.join(", ")` });
			expect(done.text).toContain("answer 3, answer 2");
			expect(done.text).toContain("- web_fetch a\n- web_fetch a (kept)");
		});
	});

	it("gives equal calls made at once their own results back, whichever finished first", async () => {
		await withStorage("resume-reverse", async (storage) => {
			let count = 0;
			let first = () => {};
			const page = tool("web_fetch", async () => {
				const mine = ++count;
				if (mine === 1) await new Promise<void>((resolve) => (first = resolve));
				else setTimeout(first, 20); // the second is done, and kept, before the first
				return `answer ${mine}`;
			});
			const run = runner(new ScriptJournal(storage), [page]);
			const both = `const seen = await Promise.all([tools.web_fetch({ url: "a" }), tools.web_fetch({ url: "a" })]);`;
			const failed = await run({ code: `${both} throw new Error(seen.join(", "))` });
			expect(failed.text).toContain("answer 1, answer 2");
			expect((await run({ resume: failed.id, code: `${both} return seen.join(", ")` })).text).toContain("answer 1, answer 2");
			expect(made).toHaveLength(2);
		});
	});

	it("keeps a call's place by what the script asked for, when a slow check lets a later one past it", async () => {
		await withStorage("resume-hooks", async (storage) => {
			let asked = 0;
			// The first call's check takes longer than the second's.
			const outward = async () => (++asked % 2 === 1 ? void (await new Promise((resolve) => setTimeout(resolve, 20))) : undefined);
			let count = 0;
			const page = tool("web_fetch", async () => `answer ${++count}`);
			const run = runner(new ScriptJournal(storage), [page], { outward });
			const both = `const seen = await Promise.all([tools.web_fetch({ url: "a" }), tools.web_fetch({ url: "a" })]);`;
			const failed = await run({ code: `${both} throw new Error(seen.join(", "))` });
			expect(failed.text).toContain("answer 2, answer 1");
			asked = 1; // and now the second's does
			expect((await run({ resume: failed.id, code: `${both} return seen.join(", ")` })).text).toContain("answer 2, answer 1");
		});
	});

	it("goes on after its time ran out, from the calls that had finished", async () => {
		await withStorage("resume-deadline", async (storage) => {
			let hang = true;
			const slow = tool("web_search", () => (hang ? new Promise((_resolve, reject) => setTimeout(() => reject(new Error("stopped")), 300)) : Promise.resolve("found")));
			const run = runner(new ScriptJournal(storage), [page, slow]);
			const real = globalThis.setTimeout;
			const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => real(fn, ms === SCRIPT_MS ? 150 : ms)) as never);
			try {
				const late = await run({ code: `const a = await tools.web_fetch({ url: "a" }); return a + await tools.web_search({ query: "q" });` });
				expect(late.text).toContain("ran past 3 minutes and was stopped");
				expect(late.text).toContain("1 result it fetched");
				hang = false;
				expect((await run({ resume: late.id })).text).toContain("page afound");
			} finally {
				timers.mockRestore();
			}
			expect(made.map((each) => each.split(" ")[0])).toEqual(["web_fetch", "web_search", "web_search"]);
		});
	});

	it("offers nothing when nothing was fetched, and says when what was is gone", async () => {
		await withStorage("resume-none", async (storage) => {
			const run = runner(new ScriptJournal(storage), [page]);
			const failed = await run({ code: `throw new Error("nope")` });
			expect(failed.text).not.toContain("resume");
			expect(rows(storage)).toBe(0);
			expect((await run({ resume: "", code: "return 1" })).text).toMatch(/^1/); // an optional field filled in empty
			expect(await run({ resume: "deadbeef" })).toMatchObject({ isError: true, text: expect.stringContaining("Nothing is kept under deadbeef") });
			expect((await run({ resume: "deadbeef", code: `return await tools.web_fetch({ url: "a" })` })).text).toMatch(/^Nothing was kept under deadbeef any more[^]*page a/);
		});
	});

	it("isn't another conversation's to resume", async () => {
		await withStorage("resume-other", async (storage) => {
			const run = runner(new ScriptJournal(storage), [page]);
			const failed = await run({ code: `await tools.web_fetch({ url: "secret" }); throw new Error("x")` });
			expect(await run({ resume: failed.id }, { conversationId: 2 })).toMatchObject({ isError: true, text: expect.not.stringContaining("page") });
			expect(made).toHaveLength(1);
		});
	});

	it("holds a kept result to the rules, the tools and the account of now", async () => {
		await withStorage("resume-rules", async (storage) => {
			let refused: string | undefined;
			let account = "one";
			const run = runner(new ScriptJournal(storage), [page], { outward: () => refused, account: () => account });
			const code = `const text = await tools.web_fetch({ url: "a" }); if (text !== "ok") throw new Error("got " + text)`;
			const { id } = await run({ code });
			refused = "Fetch a web page";
			expect((await run({ resume: id })).text).toContain("Fetch a web page needs the user's approval");
			refused = undefined;
			expect((await run({ resume: id }, { held: [] })).text).toContain("web_fetch can't be called from a script");
			expect(made).toHaveLength(1);
			account = "two";
			expect((await run({ resume: id })).text).toContain("- web_fetch a\n");
			expect(made).toHaveLength(2);
		});
	});

	it("marks the run untrusted again with a kept result that did, and names the integration it came from", async () => {
		await withStorage("resume-marks", async (storage) => {
			const top = tool("hn_top", async () => (noteMark(["linked.example"]), "posts"));
			const marked: unknown[] = [];
			const run = runner(new ScriptJournal(storage), [top, page], { pluginRead: (name) => name === "hn_top", remark: async (...mark) => void marked.push(mark) });
			const failed = await run({ code: `await tools.web_fetch({ url: "a" }); await tools.hn_top({}); throw new Error("x")` });
			expect(marked).toEqual([]); // the fresh call marks by itself
			const done = await run({ resume: failed.id, code: `await tools.web_fetch({ url: "a" }); return await tools.hn_top({});` });
			expect(marked).toEqual([["1", ["linked.example"]]]); // the page's fetch marked nothing, and still doesn't
			expect(done.details).toEqual({ reads: ["hn_top"] });
			expect(made).toHaveLength(2);
		});
	});

	it("counts only the calls it makes, up to the limit, at each start", async () => {
		await withStorage("resume-limit", async (storage) => {
			const run = runner(new ScriptJournal(storage), [page]);
			const fetchAll = (from: number, to: number) => `await Promise.all(Array.from({ length: ${to - from} }, (_, i) => tools.web_fetch({ url: String(i + ${from}) })));`;
			const first = await run({ code: `${fetchAll(0, MAX_CALLS)} await tools.web_fetch({ url: "more" });` });
			expect(first.text).toContain(`at most ${MAX_CALLS} tool calls`);
			expect((await run({ resume: first.id, code: `${fetchAll(0, MAX_CALLS + 10)} return "all";` })).text).toContain("all");
			expect(made).toHaveLength(MAX_CALLS + 10);
			made = [];
			const again = await run({ code: `${fetchAll(0, MAX_CALLS)} throw new Error("x")` });
			// What was kept doesn't buy new calls.
			expect((await run({ resume: again.id, code: fetchAll(100, 100 + MAX_CALLS + 5) })).text).toContain(`at most ${MAX_CALLS} tool calls`);
			expect(made).toHaveLength(2 * MAX_CALLS);
		});
	});

	it("keeps what it has when it is stopped from outside, for the same call run again", async () => {
		await withStorage("resume-stop", async (storage) => {
			const stop = new AbortController();
			const slow = tool("web_search", async () => (stop.abort(), "late"));
			const run = runner(new ScriptJournal(storage), [page, slow]);
			const code = `const a = await tools.web_fetch({ url: "a" }); await tools.web_search({ query: "q" }); return a;`;
			await run({ code }, { taskId: 7, context: withAbortSignal(stop.signal, BACKGROUND_CONTEXT) });
			expect(rows(storage)).toBe(2); // the run and the page; the search came after the stop
			expect((await run({ code }, { taskId: 7 })).text).toContain("- web_fetch a (kept)\n- web_search q");
		});
	});
});

describe("in the agent", () => {
	const faux = fauxProvider({ provider: "faux-resume", models: [{ id: "main" }] });
	const wait = approvalTiming.waitMs;
	let compactors = 0;
	let called: string[] = [];
	/** Whether the connector's `slow` never answers. */
	let hang = true;

	const server = (async (_url: string, init: RequestInit) => {
		const message = JSON.parse(String(init.body));
		const answer = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
		if (message.method !== "tools/call") return answer({});
		called.push(message.params.name);
		if (message.params.name === "slow" && hang) return new Promise<Response>(() => {});
		return answer({ content: [{ type: "text", text: `${message.params.name} answered` }] });
	}) as unknown as typeof fetch;

	beforeEach(() => {
		called = [];
		hang = true;
		approvalTiming.waitMs = 0;
		const compactor = fauxProvider({ provider: `resume-c-${++compactors}`, models: [{ id: "c" }] });
		compactor.setResponses(Array.from({ length: 50 }, () => () => fauxAssistantMessage("user: asked; talk: answered")));
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(faux.provider);
			models.setProvider(compactor.provider);
			return { models, model: { provider: "faux-resume", modelId: "main" }, memory: { compactor: { provider: compactor.provider.id, modelId: "c" }, retryMs: 100 }, mcpServers: [{ name: "mail", url: "https://mcp.example/mail" }], mcpFetch: server };
		});
	});
	afterEach(() => {
		approvalTiming.waitMs = wait;
	});

	const readOnly = (name: string) => ({ name, description: name, inputSchema: { type: "object" }, annotations: { readOnlyHint: true } });
	const prepare = (stub: DurableObjectStub) =>
		inside(stub, (_instance, state) => {
			cacheTools(state.storage.kv, "mail", [readOnly("search"), readOnly("slow"), { name: "send", inputSchema: { type: "object" } }] as never);
			setAskOverride(state.storage.kv, "mail", "send", false); // sends unasked, but not in a marked run
		});
	const submit = async (stub: DurableObjectStub, text: string) => ((await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text, requestId: text }) })).json()) as { submissionId: number }).submissionId;
	const settle = async (stub: DurableObjectStub, id: number) => (await (await stub.fetch(`https://agent/wait?submission=${id}`)).json()) as { status: string };
	const lastText = (context: any) => (context.messages as any[]).findLast((message) => message.role === "toolResult").content[0].text as string;
	const call = (name: string, args: object) => fauxAssistantMessage([fauxToolCall(name, args as never)], { stopReason: "toolUse" });
	const search = `await tools.mcp({ action: "call", server: "mail", tool: "search", arguments: {} })`;

	it("runs a script a restart cut off again by itself, without its finished calls", { timeout: 60_000 }, async () => {
		const results: string[] = [];
		faux.setResponses([
			call("codemode", { code: `const a = ${search}; return a + await tools.mcp({ action: "call", server: "mail", tool: "slow", arguments: {} });` }),
			(context: any) => (results.push(lastText(context)), fauxAssistantMessage("Done.")),
		]);
		let stub = env.AGENT.get(env.AGENT.idFromName("resume-restart"));
		await prepare(stub);
		const id = await submit(stub, "look");
		for (let i = 0; i < 300 && !called.includes("slow"); i++) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(called).toEqual(["search", "slow"]);
		await abortAllDurableObjects();
		hang = false;
		stub = env.AGENT.get(env.AGENT.idFromName("resume-restart"));
		await submit(stub, "look");
		await runDurableObjectAlarm(stub);
		expect((await settle(stub, id)).status).toBe("done");
		expect(called).toEqual(["search", "slow", "slow"]);
		expect(results[0]).toContain("search answered");
		expect(results[0]).toContain("slow answered");
		expect(results[0]).toContain("- mcp mail/search (kept)\n- mcp mail/slow\n");
		expect(await inside(stub, (_instance, state) => rows(state.storage))).toBe(0);
	});

	it("gives up on a script the object keeps going down under, and tells the agent", { timeout: 60_000 }, async () => {
		const results: string[] = [];
		faux.setResponses([
			call("codemode", { code: `${search}; await tools.mcp({ action: "call", server: "mail", tool: "slow", arguments: {} });` }),
			(context: any) => (results.push(lastText(context)), fauxAssistantMessage("Done.")),
		]);
		const name = "resume-crashes";
		let stub = env.AGENT.get(env.AGENT.idFromName(name));
		await prepare(stub);
		const id = await submit(stub, "look");
		for (let start = 1; start <= MAX_STALLED + 1; start++) {
			await vi.waitFor(() => expect(called.filter((each) => each === "slow")).toHaveLength(start), { timeout: 10_000, interval: 20 });
			// Its results expire before the last restart, which then fetches them again: no way round the limit.
			if (start === MAX_STALLED) await inside(stub, (_instance, state) => void state.storage.sql.exec("UPDATE pt_script_runs SET at = 0"));
			await abortAllDurableObjects();
			stub = env.AGENT.get(env.AGENT.idFromName(name));
			await submit(stub, "look"); // the same message: only wakes it (the alarm would wait on the hanging script)
		}
		expect((await settle(stub, id)).status).toBe("done");
		expect(called).toEqual(["search", "slow", "slow", "search", "slow"]);
		expect(results[0]).toContain("This script was not run again");
		expect(results[0]).not.toContain("resume:");
	});

	it("resumes in a later run, which a kept connector result marks untrusted as a fresh one does", { timeout: 60_000 }, async () => {
		const results: string[] = [];
		const keep = (context: any) => void results.push(lastText(context));
		faux.setResponses([
			call("codemode", { code: `${search}; throw new Error("late")` }),
			(context: any) => (keep(context), fauxAssistantMessage("It failed.")),
			() => call("codemode", { resume: /resume: "(\w+)/.exec(results[0]!)![1]!, code: `return ${search}` }),
			(context: any) => (keep(context), call("mcp", { action: "call", server: "mail", tool: "send", arguments: {} })),
			(context: any) => (keep(context), fauxAssistantMessage("Asked.")),
		]);
		const stub = env.AGENT.get(env.AGENT.idFromName("resume-marked"));
		await prepare(stub);
		await settle(stub, await submit(stub, "look"));
		await settle(stub, await submit(stub, "go on"));
		expect(results[1]).toContain("- mcp mail/search (kept)");
		expect(results[2]).toMatch(/didn't run( yet)? \(use mail: send\)/);
		expect(called).toEqual(["search"]);
	});

	it("drops everything kept with a forget", { timeout: 60_000 }, async () => {
		faux.setResponses([call("codemode", { code: `${search}; throw new Error("late")` }), fauxAssistantMessage("It failed.")]);
		let stub = env.AGENT.get(env.AGENT.idFromName("resume-forget"));
		await prepare(stub);
		await settle(stub, await submit(stub, "look"));
		expect(await inside(stub, (_instance, state) => rows(state.storage))).toBe(2);
		expect((await stub.fetch("https://agent/memory/forget", { method: "POST", body: JSON.stringify({ id: 0, n: 1 }) })).ok).toBe(true);
		// Carried out at the object's next start, which it brings about itself once idle.
		await vi.waitFor(async () => {
			stub = env.AGENT.get(env.AGENT.idFromName("resume-forget"));
			expect(await inside(stub, (_instance, state) => rows(state.storage))).toBe(0);
		}, { timeout: 20_000, interval: 200 });
	});
});
