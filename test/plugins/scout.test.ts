import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../../src/agent-do.ts";
import { SCOUT_REFUSES, scoutProblem } from "../../src/agents/agents.ts";

// What an integration's chat can't have besides it: an agent with one is refused files and shell, Claude Code, shared
// files, Artifacts, the browser, connectors, GitHub and hosted apps, and one saved with them before is held to that when
// it starts; one whose chat has talked can't cross that line either way; a thread with one on (a new one only) is held so
// (and has no USER.md) from then on; the helpers either starts get none of them; and a job an integration's watch wakes
// gets no machine, GitHub or hosted apps.

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const model = { provider: "faux", modelId: "chat" };

beforeEach(() => {
	faux.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model, jobModel: model, pluginFetch: (async () => Response.json({})) as unknown as typeof fetch };
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

const names = (change: { extensions?: { name: string }[] }) => (change.extensions ?? []).map((extension) => extension.name);
const scout = { name: "Scout", avatar: "🔭", purpose: "Read HN for me", model };

describe("an agent with an integration", () => {
	it("is refused what reaches the machine or private data, saying which", () => {
		expect(scoutProblem(["web", "hn", "helpers", "reminders", "ticker", "images"], ["hn", "x"])).toBeUndefined();
		expect(scoutProblem(["coding-tools", "github"], ["hn", "x"])).toBeUndefined();
		expect(scoutProblem(["hn", "x", "coding-tools", "claude-code"], ["hn", "x"])).toBe(
			"hn and x read what other people write and send searches out, so an agent with them can't also have coding-tools, claude-code, which reach your machine, notes, email, code or apps: give that work to another agent",
		);
		for (const each of ["coding-tools", "claude-code", "files", "artifacts", "browser", "connectors", "github", "apps"]) expect(scoutProblem(["hn", each], ["hn"])).toContain(`can't also have ${each}`);
	});

	it("can't be made or changed to have them besides it, and can have the rest", { timeout: 60_000 }, async () => {
		const stub = agent("scout-refused");
		const refused = await call(stub, "/agents", "POST", { ...scout, extensions: ["web", "hn", "coding-tools"] });
		expect(refused.status).toBe(400);
		expect(refused.body.error).toContain("hn reads what other people write and sends searches out, so an agent with it can't also have coding-tools");
		const made = await call(stub, "/agents", "POST", { ...scout, extensions: ["web", "hn", "helpers"] });
		expect(made.status).toBe(201);
		const changed = await call(stub, `/agents/${made.body.id}`, "PATCH", { extensions: ["web", "hn", "claude-code"] });
		expect(changed.status).toBe(400);
		expect(changed.body.error).toContain("can't also have claude-code");
		// A coding agent without an integration is as before.
		expect((await call(stub, "/agents", "POST", { ...scout, name: "Coder", extensions: ["coding-tools", "claude-code", "files", "web"] })).status).toBe(201);
	});

	it("can't be made from an agent whose chat has talked, nor given them back once its own has", { timeout: 60_000 }, async () => {
		const stub = agent("scout-crossing");
		const said = async (conversationId: number) => {
			faux.setResponses([fauxAssistantMessage("noted")]);
			const submitted = await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "my notes are in ~/private" });
			await call(stub, `/wait?submission=${submitted.body.submissionId}`);
		};
		// A coder that has talked: what it said or read could go out in a search.
		const coder = await call(stub, "/agents", "POST", { ...scout, name: "Coder", extensions: ["web", "coding-tools"] });
		await said(coder.body.conversationId);
		const made = await call(stub, `/agents/${coder.body.id}`, "PATCH", { extensions: ["web", "hn"] });
		expect(made.status).toBe(400);
		expect(made.body.error).toContain("Coder has talked already");
		expect((await call(stub, `/agents/${coder.body.id}`)).body.extensions).toEqual(["web", "coding-tools"]);
		// A scout that has talked: what it read could steer the machine.
		const reader = await call(stub, "/agents", "POST", { ...scout, extensions: ["web", "hn"] });
		await said(reader.body.conversationId);
		const back = await call(stub, `/agents/${reader.body.id}`, "PATCH", { extensions: ["web", "coding-tools"] });
		expect(back.status).toBe(400);
		expect(back.body.error).toContain("can't be given coding-tools");
		// Its other edits, and dropping the integration alone, are as before.
		expect((await call(stub, `/agents/${reader.body.id}`, "PATCH", { extensions: ["web", "hn", "helpers"] })).status).toBe(200);
		// A new agent's chat hasn't talked: either way is fine.
		const fresh = await call(stub, "/agents", "POST", { ...scout, name: "Fresh", extensions: ["web", "coding-tools"] });
		expect((await call(stub, `/agents/${fresh.body.id}`, "PATCH", { extensions: ["web", "hn"] })).status).toBe(200);
		expect((await call(stub, `/agents/${fresh.body.id}`, "PATCH", { extensions: ["web", "coding-tools"] })).status).toBe(200);
	});

	it("saved with them before this, starts without them", { timeout: 60_000 }, async () => {
		const stub = agent("scout-held");
		const spec = await inside(stub, (instance) => instance.agentSpec({ model, extensions: ["coding-tools", "web", "hn", "claude-code", "files", "apps", "helpers"] }));
		const held = names(spec);
		expect(held).toEqual(expect.arrayContaining(["web", "hn", "helpers"]));
		for (const each of SCOUT_REFUSES) expect(held).not.toContain(each);
		// No integration: every one it chose, and what comes with files and shell.
		const plain = names(await inside(stub, (instance) => instance.agentSpec({ model, extensions: ["coding-tools", "web", "claude-code"] })));
		expect(plain).toEqual(expect.arrayContaining(["coding-tools", "machine", "claude-code"]));
	});

	it("starts helpers with no machine, Artifacts or GitHub, even when one asks for the machine", { timeout: 60_000 }, async () => {
		const stub = agent("scout-helpers");
		const made = await call(stub, "/agents", "POST", { ...scout, extensions: ["web", "hn", "helpers"] });
		const coder = await call(stub, "/agents", "POST", { ...scout, name: "Coder", extensions: ["web", "coding-tools", "helpers"] });
		const helperOf = (parent: number) => inside(stub, (instance) => names(instance.background.deps.agentFor(true, parent)));
		const scouts = await helperOf(made.body.conversationId);
		expect(scouts).toEqual(expect.arrayContaining(["web", "hn"]));
		for (const each of SCOUT_REFUSES) expect(scouts).not.toContain(each);
		expect(await helperOf(coder.body.conversationId)).toEqual(expect.arrayContaining(["coding-tools", "machine"]));
	});
});

describe("a thread with an integration on", () => {
	it("has no USER.md, nor its helpers, and starts helpers with no machine, still once it is off", { timeout: 60_000 }, async () => {
		const stub = agent("scout-thread");
		const thread = (await call(stub, "/conversations", "POST", { kind: "thread" })).body.id as number;
		const shares = (id: number) => inside(stub, (instance) => instance.sharesUserMd(id));
		const helper = (id: number) => inside(stub, (instance) => names(instance.background.deps.agentFor(true, id)));
		expect(await shares(thread)).toBe(true);
		expect(await helper(thread)).toContain("coding-tools");

		expect((await call(stub, `/conversations/${thread}`, "PATCH", { plugins: { hn: true } })).status).toBe(200);
		expect(await shares(thread)).toBe(false);
		const held = await helper(thread);
		for (const each of SCOUT_REFUSES) expect(held).not.toContain(each);
		// A helper it starts is held so too: no USER.md in its prompt.
		await inside(stub, (instance) => instance.attributeHelper(9_999, thread));
		expect(await shares(9_999)).toBe(false);

		// Off, it stays held: what the integration read is in its history, and the machine would be in reach of it.
		expect((await call(stub, `/conversations/${thread}`, "PATCH", { plugins: { hn: false } })).status).toBe(200);
		expect(await shares(thread)).toBe(false);
		for (const each of SCOUT_REFUSES) expect(await helper(thread)).not.toContain(each);
	});
});

describe("a job an integration's watch wakes", () => {
	it("can't ask for a machine, and runs with no machine, GitHub or hosted apps", { timeout: 60_000 }, async () => {
		const stub = agent("scout-job");
		const gate = { plugin: "hn", watch: "search_new", params: { query: "pi-term" } };
		const draft = { title: "HN", prompt: "tell me", schedule: { every: 30 }, gate };
		const problem = (machine: string) => inside(stub, (instance) => instance.jobs.problem({ ...draft, machine }, () => undefined));
		expect(await problem("any")).toContain('runs with machine "none"');
		expect(await problem("mac")).toContain('runs with machine "none"');
		expect(await problem("none")).toBeUndefined();
		const run = await inside(stub, (instance) => names(instance.jobs.deps.agentFor({ machine: "any", gate })));
		expect(run).toContain("hn");
		expect(run).not.toContain("coding-tools");
		expect(run).not.toContain("machine");
		expect(run).not.toContain("apps");
		// A job with no watch keeps the machine it asked for, and apps.
		const plain = await inside(stub, (instance) => names(instance.jobs.deps.agentFor({ machine: "any", gate: { url: "https://example.com" } })));
		expect(plain).toEqual(expect.arrayContaining(["coding-tools", "apps"]));
	});
});
