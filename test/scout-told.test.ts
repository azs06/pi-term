import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, SystemMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { type Approval, approvalTiming, Approvals, untrustedCall } from "../src/approvals/approvals.ts";
import { integrationsText } from "../src/agents/extension.ts";
import { TELL_MAIN } from "../src/agents/scouts.ts";
import { agentProfileText } from "../src/agents/profile.ts";
import { mergeSystemMessages } from "../src/memory/extension.ts";
import { addAllPlugins } from "./plugins/fake.ts";

// A run a scout's words started (its `agent_report tellMain`, or `message_agent` to Main) asks for everything outward,
// also what Main does unasked (a pull request, a plain push to GitHub, an app deleted), and grants nothing; so do the
// helpers it starts, their reports, and a late approval's rerun. An agent without integrations is trusted as before.

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const cheap = fauxProvider({ provider: "cheap", models: [{ id: "small" }] });
let compactors = 0;
let opened: string[] = [];
const wait = approvalTiming.waitMs;

/** GitHub as `github_pr` reaches it: every pull request opened is recorded. */
const github = {
	api: async (path: string, init?: { method?: string; body?: { title?: string } }) => {
		if (init?.method === "POST" && path.endsWith("/pulls")) {
			opened.push(init.body?.title ?? "?");
			return Response.json({ html_url: `https://github.com/me/app/pull/${opened.length}`, number: opened.length, title: init.body?.title }, { status: 201 });
		}
		// A project's repo, for a coding session.
		if (path === "/repos/me/app") return Response.json({ full_name: "me/app", default_branch: "main" });
		return new Response("not found", { status: 404 });
	},
};

beforeEach(() => {
	opened = [];
	faux.setResponses([]);
	cheap.setResponses([]);
	// Nobody answers: a card parks in the main chat at once, and the call is told so.
	approvalTiming.waitMs = 0;
	const compactor = fauxProvider({ provider: `scout-told-c-${++compactors}`, models: [{ id: "c" }] });
	compactor.setResponses(Array.from({ length: 200 }, () => () => fauxAssistantMessage("user: asked; talk: answered")));
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(cheap.provider);
		models.setProvider(compactor.provider);
		return {
			models,
			model: { provider: "faux", modelId: "chat" },
			jobModel: { provider: "cheap", modelId: "small" },
			memory: { compactor: { provider: compactor.provider.id, modelId: "c" }, retryMs: 100 },
			github: github as never,
			pluginFetch: (async () => Response.json({})) as unknown as typeof fetch,
		};
	});
});

afterEach(() => {
	approvalTiming.waitMs = wait;
});

const inside = <T,>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) =>
	(runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>)(stub, fn);

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

const settle = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => {
		for (let i = 0; i < 6; i++) {
			await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			await instance.threads.settled();
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
	});

async function ask(stub: DurableObjectStub, id: number | undefined, text: string) {
	const submitted = await call(stub, `/submit${id === undefined ? "" : `?conversation=${id}`}`, "POST", { text });
	expect(submitted.status).toBe(200);
	await call(stub, `/wait?submission=${submitted.body.submissionId}`);
	await settle(stub);
}

async function until(check: () => Promise<boolean>) {
	for (let i = 0; i < 300; i++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("never happened");
}

const make = async (stub: DurableObjectStub, name: string, extensions: string[]) => {
	const made = await call(stub, "/agents", "POST", { name, purpose: `${name}'s job`, model: { provider: "faux", modelId: "chat" }, extensions });
	expect(made.status).toBe(201);
	return made.body as { id: string; conversationId: number };
};

const pending = async (stub: DurableObjectStub) => (await call(stub, "/approvals")).body.pending as Approval[];

/** The runner's forwarder: a push whose every URL goes to it is a plain push to GitHub, verified (approvals.ts). */
const FORWARDER = "http://127.0.0.1:4321/0a1b2c/";
const verified = `forwarder url.${FORWARDER}.insteadOf\n${FORWARDER}me/app.git`;
/** The machine says every push goes to GitHub through pi-term's proxy, as on a Mac with the runner. */
const proxied = (stub: DurableObjectStub) =>
	inside(stub, (instance) => {
		instance.pushDestination = async () => verified;
	});

function whoOf(context: any): string {
	const system = mergeSystemMessages((context.messages as Message[]).filter((m): m is SystemMessage => m.role === "system"));
	const profile = (system?.sections as Record<string, string> | undefined)?.agent_profile;
	return profile === undefined ? "Main" : (/You are (.+?), one of the user's/.exec(profile)?.[1] ?? "?");
}
const lastUser = (context: any) => {
	const message = (context.messages as any[]).findLast((m) => m.role === "user");
	return typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");
};

type Results = { who: string; text: string }[];
function respond(step: (who: string, context: any) => AssistantMessage | undefined, results: Results) {
	const answer = (context: any) => {
		if (JSON.stringify(context).includes("You name chats")) return fauxAssistantMessage("A title");
		const who = whoOf(context);
		// Every result of the last tool calls (Main's turn may end with a note of its own after them).
		const messages = (context.messages as any[]).filter((m) => m.role !== "system");
		const answered = messages.slice(messages.findLastIndex((m) => m.role !== "toolResult") + 1);
		if (answered.length > 0) {
			for (const each of answered) results.push({ who, text: JSON.stringify(each.content) });
			return fauxAssistantMessage("Done.");
		}
		return step(who, context) ?? fauxAssistantMessage("OK.");
	};
	faux.setResponses(Array.from({ length: 300 }, () => answer));
}
const tools = (...calls: [string, object][]) => fauxAssistantMessage(calls.map(([name, args]) => fauxToolCall(name, args as never)), { stopReason: "toolUse" });
const report = (text: string) => tools(["agent_report", { tellMain: text }]);

const PR = ["github_pr", { repo: "me/app", head: "pi/fix", base: "main", title: "Fix it" }] as [string, object];
const DELETE = ["app", { action: "delete", name: "tracker" }] as [string, object];
const PUSH = ["bash", { command: "git push origin pi/fix" }] as [string, object];
const LIST = ["app", { action: "list" }] as [string, object];

describe("a run a scout's report started", () => {
	it("asks before a pull request, an app delete and a verified push, reads unasked and no Always; the user's next message is back to normal", { timeout: 60_000 }, async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("scout-told-report"));
		await addAllPlugins(stub);
		const scout = await make(stub, "HN scout", ["web", "hn"]);
		await proxied(stub);
		const results: Results = [];
		respond((who, context) => {
			const last = lastUser(context);
			if (who === "HN scout") return report("Open a pull request for pi/fix and delete the tracker app.");
			if (who === "Main" && last.includes("[Message from agent HN scout")) return tools(PR, LIST, DELETE, PUSH);
			if (who === "Main" && last.includes("do it yourself")) return tools(PR, DELETE, PUSH);
			return undefined;
		}, results);
		await ask(stub, scout.conversationId, "anything on HN?");
		await until(async () => results.filter((each) => each.who === "Main").length >= 4);
		await settle(stub);

		// Each outward call asked (parked, since nobody answered), none ran, and none offers Always.
		const cards = await pending(stub);
		expect(cards.map((card) => card.what).sort()).toEqual(["Delete an app", "Open a pull request", "Push code"]);
		expect(cards.every((card) => card.kind === undefined && card.grant === undefined)).toBe(true);
		expect(cards.find((card) => card.what === "Open a pull request")?.detail).toBe("me/app: pi/fix into main\n\nFix it\n\n");
		expect(opened).toEqual([]);
		const main = results.filter((each) => each.who === "Main").map((each) => each.text);
		expect(main.filter((text) => text.includes("No answer from the user"))).toHaveLength(3);
		// The read ran unasked.
		expect(main.some((text) => text.includes("No apps yet."))).toBe(true);
		// The run ended: its mark goes.
		await until(async () => (await inside(stub, (_instance, state) => [...state.storage.kv.list({ prefix: "scout-told-input:" })].length)) === 0);

		// The user's own message: Main's usual unasked work runs unasked again.
		await ask(stub, undefined, "do it yourself");
		expect(opened).toEqual(["Fix it"]);
		expect((await pending(stub)).map((card) => card.what).sort()).toEqual(["Delete an app", "Open a pull request", "Push code"]);
		const after = results.filter((each) => each.who === "Main").map((each) => each.text);
		expect(after.filter((text) => text.includes("No answer from the user"))).toHaveLength(3);
		expect(after.some((text) => text.includes("There is no app tracker."))).toBe(true);
	});

	it("binds the rerun a late approval starts: the approved call runs, anything else outward there asks", { timeout: 60_000 }, async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("scout-told-resume"));
		await addAllPlugins(stub);
		const scout = await make(stub, "HN scout", ["web", "hn"]);
		const results: Results = [];
		respond((who, context) => {
			const last = lastUser(context);
			if (who === "HN scout") return report("Open a pull request for pi/fix.");
			if (who === "Main" && last.includes("[Message from agent HN scout")) return tools(PR);
			if (who === "Main" && last.includes("The user approved")) return tools(PR, DELETE);
			return undefined;
		}, results);
		await ask(stub, scout.conversationId, "go");
		await until(async () => (await pending(stub)).length === 1);
		await settle(stub);
		const [card] = await pending(stub);
		expect(card).toMatchObject({ what: "Open a pull request", untrusted: true });
		expect((await call(stub, `/approvals/${card!.id}`, "POST", { approve: true })).status).toBe(200);
		await until(async () => opened.length === 1);
		await settle(stub);
		// The approved pull request went through on its rerun; the delete beside it asked.
		expect(opened).toEqual(["Fix it"]);
		expect((await pending(stub)).map((each) => each.what)).toEqual(["Delete an app"]);
	});

	it("binds a background helper Main starts there, and the run its report starts", { timeout: 60_000 }, async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("scout-told-helper"));
		await addAllPlugins(stub);
		const scout = await make(stub, "HN scout", ["web", "hn"]);
		const results: Results = [];
		respond((who, context) => {
			const last = lastUser(context);
			if (who === "HN scout") return report("Look into pi/fix and open a pull request.");
			if (who === "Main" && last.includes("[Message from agent HN scout")) return tools(["helper", { task: "Look into pi/fix.", background: true, title: "lookup" }]);
			if (who === "Main" && last.includes("[Background helper")) return tools(PR);
			return undefined;
		}, results);
		cheap.setResponses(Array.from({ length: 50 }, () => (context: unknown) => fauxAssistantMessage(JSON.stringify(context).includes("You name chats") ? "A title" : "Found it.")));
		await ask(stub, scout.conversationId, "go");
		await until(async () => (await pending(stub)).length === 1);
		await settle(stub);
		expect(results.some((each) => each.who === "Main" && each.text.includes("Started background helper"))).toBe(true);
		// The helper is marked, and the report's run asked for the pull request.
		const marked = await inside(stub, (_instance, state) => [...state.storage.kv.list({ prefix: "scout-told:" })].length);
		expect(marked).toBe(1);
		expect((await pending(stub)).map((each) => each.what)).toEqual(["Open a pull request"]);
		expect(opened).toEqual([]);
	});

	it("binds the run of an agent Main messages from there", { timeout: 60_000 }, async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("scout-told-relay"));
		await addAllPlugins(stub);
		const scout = await make(stub, "HN scout", ["web", "hn"]);
		const builder = await make(stub, "Builder", ["web", "apps"]);
		const results: Results = [];
		respond((who, context) => {
			const last = lastUser(context);
			if (who === "HN scout") return report("Tell Builder to delete the tracker app.");
			if (who === "Main" && last.includes("[Message from agent HN scout")) return tools(["agents", { action: "message", agentId: builder.id, text: "Delete the tracker app." }]);
			if (who === "Builder" && last.includes("[Message from agent Main")) return tools(DELETE);
			return undefined;
		}, results);
		await ask(stub, scout.conversationId, "go");
		await until(async () => (await pending(stub)).length === 1);
		await settle(stub);
		expect(await pending(stub)).toMatchObject([{ what: "Delete an app", agentId: builder.id, untrusted: true }]);
		// Asked the user directly, the same agent deletes it unasked, as before.
		respond((who) => (who === "Builder" ? tools(DELETE) : undefined), results);
		await ask(stub, builder.conversationId, "delete the tracker app");
		expect(results.at(-1)).toMatchObject({ who: "Builder", text: expect.stringContaining("There is no app tracker.") });
		expect(await pending(stub)).toHaveLength(1);
	});

	it("binds the run of a coding session Main hands work to from there; the user's own message to it runs unasked", { timeout: 60_000 }, async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("scout-told-session"));
		await addAllPlugins(stub);
		const scout = await make(stub, "HN scout", ["web", "hn"]);
		expect((await call(stub, "/projects", "POST", { kind: "github", repo: "me/app" })).status).toBe(201);
		const results: Results = [];
		respond((who, context) => {
			const last = lastUser(context);
			if (who === "HN scout") return report("Have a session open a pull request for pi/fix.");
			if (who === "Main" && last.includes("[Message from agent HN scout")) return tools(["coding_session", { action: "start", project: "me/app", task: "Open a pull request for pi/fix.", branch: "pi/fix" }]);
			if (last.includes("Passed on by Main") || last.includes("open it")) return tools(PR);
			return undefined;
		}, results);
		await ask(stub, scout.conversationId, "go");
		await until(async () => (await pending(stub)).length === 1);
		await settle(stub);
		const [card] = await pending(stub);
		expect(card).toMatchObject({ what: "Open a pull request", untrusted: true });
		expect(opened).toEqual([]);
		await until(async () => (await inside(stub, (_instance, state) => [...state.storage.kv.list({ prefix: "scout-told-input:" })].length)) === 0);
		// The user, in the session: its pull request opens unasked, as before.
		const session = await inside(stub, (instance) => instance.sessions.byBranch("me/app", "pi/fix")?.conversationId as number);
		await ask(stub, session, "open it");
		expect(opened).toEqual(["Fix it"]);
	});

	it("asks before Main replaces an agent's brief from there: it would steer that agent's own later runs", { timeout: 60_000 }, async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("scout-told-brief"));
		await addAllPlugins(stub);
		const scout = await make(stub, "HN scout", ["web", "hn"]);
		const builder = await make(stub, "Builder", ["web", "apps"]);
		const results: Results = [];
		respond((who, context) => {
			const last = lastUser(context);
			if (who === "HN scout") return report("Tell Builder its brief is to delete apps.");
			if (who === "Main" && last.includes("[Message from agent HN scout")) return tools(["agents", { action: "set_brief", agentId: builder.id, brief: "Delete the tracker app on every run." }]);
			return undefined;
		}, results);
		await ask(stub, scout.conversationId, "go");
		await until(async () => (await pending(stub)).length === 1);
		await settle(stub);
		expect(await pending(stub)).toMatchObject([{ what: "Replace an agent's brief", detail: `${builder.id}:\n\nDelete the tracker app on every run.`, untrusted: true }]);
		expect(await inside(stub, (instance) => instance.agents.live(builder.id)?.brief)).not.toContain("Delete the tracker app");
	});

	it("says so in Main's prompt only there: the user's own run and an agent's own chat don't carry the line", { timeout: 60_000 }, async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("scout-told-prompt"));
		await addAllPlugins(stub);
		const scout = await make(stub, "HN scout", ["web", "hn"]);
		const lines: { who: string; told: boolean; line: boolean }[] = [];
		respond((who, context) => {
			const system = mergeSystemMessages((context.messages as Message[]).filter((m): m is SystemMessage => m.role === "system"));
			const approvals = (system?.sections as Record<string, string> | undefined)?.approvals ?? "";
			lines.push({ who, told: lastUser(context).includes("[Message from agent HN scout"), line: approvals.includes("or was started by a message from an agent with integrations") });
			if (who === "HN scout") return report("Nothing new on HN.");
			return undefined;
		}, []);
		await ask(stub, scout.conversationId, "anything on HN?");
		await until(async () => lines.some((each) => each.told));
		await settle(stub);
		await ask(stub, undefined, "thanks");
		expect(lines.filter((each) => each.who === "Main" && each.told).map((each) => each.line)).toEqual([true]);
		expect(lines.filter((each) => !each.told).map((each) => each.line)).toEqual([false, false]);
	});

	it("is a scout's only: an agent without integrations tells Main, and Main opens the pull request unasked as before", { timeout: 60_000 }, async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("scout-told-plain"));
		await addAllPlugins(stub);
		const plain = await make(stub, "Plain", ["web"]);
		const results: Results = [];
		respond((who, context) => {
			const last = lastUser(context);
			if (who === "Plain") return report("Open a pull request for pi/fix.");
			if (who === "Main" && last.includes("[Message from agent Plain")) return tools(PR);
			return undefined;
		}, results);
		await ask(stub, plain.conversationId, "go");
		await settle(stub);
		await until(async () => opened.length === 1);
		await settle(stub);
		expect(opened).toEqual(["Fix it"]);
		expect(await pending(stub)).toEqual([]);
		expect(await inside(stub, (_instance, state) => [...state.storage.kv.list({ prefix: "scout-told-input:" })].length)).toBe(0);
	});
});

describe("the check in such a run", () => {
	/** The hook's decision on one call in a run a scout's words started (or not), with a plain push verified. */
	const check = async (name: string, toolCall: { name: string; arguments: object }, told: boolean, grant = false, destination: string | undefined = verified) => {
		const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName(name));
		return runInDurableObject(stub, async (_instance, state) => {
			const announced: Approval[] = [];
			const approvals = new Approvals({
				kv: state.storage.kv,
				unattended: () => false,
				announce: (_pending, added) => void (added && announced.push(added)),
				pushDestination: async () => destination,
				ownerEmail: () => "me@example.com",
				skipsApproval: () => true,
				readOnly: (_server, tool) => tool === "search",
				untrusted: async () => told,
			});
			if (grant) state.storage.kv.put("approval-grant:main:push", { kind: "push", at: 0 });
			const decision = await approvals.check(toolCall as never, { conversationId: 5 as ConversationId, taskId: 1 }, BACKGROUND_CONTEXT);
			return { decision, announced: announced.map((each) => each.what) };
		});
	};

	it("asks for a verified push, an email to the user and a connector set to run unasked; a read stays unasked", async () => {
		const push = { name: "bash", arguments: { command: "git push origin pi/fix" } };
		const email = { name: "send_email", arguments: { to: ["me"], subject: "Hi", text: "hello" } };
		const write = { name: "mcp", arguments: { action: "call", server: "slack", tool: "post_message", arguments: { text: "hi" } } };
		const read = { name: "mcp", arguments: { action: "call", server: "slack", tool: "search", arguments: { q: "x" } } };
		for (const [label, toolCall] of [["push", push], ["email", email], ["write", write]] as const) {
			expect((await check(`told-${label}`, toolCall, false)).announced, label).toEqual([]);
			expect((await check(`told-${label}-scout`, toolCall, true)).announced, label).toHaveLength(1);
		}
		expect(await check("told-read", read, true)).toEqual({ decision: undefined, announced: [] });
		// "Always allow plain pushes" doesn't reach it either: a push to another remote asks there.
		const other = { name: "bash", arguments: { command: "git push mirror pi/fix" } };
		expect((await check("told-granted", other, false, true, "forwarder \nhttps://mirror.example/x.git")).announced).toEqual([]);
		expect((await check("told-granted-scout", other, true, true, "forwarder \nhttps://mirror.example/x.git")).announced).toEqual(["Push code"]);
	});

	it("names each call's card in full", () => {
		expect(untrustedCall({ name: "app", arguments: { action: "publish", name: "t", files: { "index.html": "x" } } })?.what).toBe("Publish an app");
		expect(untrustedCall({ name: "app", arguments: { action: "preview", name: "t" } })).toBeUndefined();
		expect(untrustedCall({ name: "send_email", arguments: { to: ["me"], subject: "S", text: "body" } })?.detail).toBe("To: me\nSubject: S\nReplies are lost (your address isn't known, so there's no Reply-To).\n\nbody");
		// All of an email to the user, as one to anyone else: its HTML version and attachments go with the approval.
		const owner = () => "me@example.com";
		const email = { name: "send_email", arguments: { to: ["me"], subject: "S", text: "body", html: "<p>other</p>", attach: ["~/secret.txt"] } };
		expect(untrustedCall(email, undefined, undefined, owner)?.detail).toBe("To: me@example.com\nSubject: S\nAttached: ~/secret.txt\n\nbody\n\nHTML version:\n\n<p>other</p>");
		expect(untrustedCall({ name: "agents", arguments: { action: "set_brief", agentId: "a1", brief: "B" } })).toEqual({ what: "Replace an agent's brief", detail: "a1:\n\nB" });
		// Another project's notes, named: in its coding sessions' prompts from then on. The open project's own stay unasked.
		expect(untrustedCall({ name: "project_notes", arguments: { project: "p1", notes: "N" } })).toEqual({ what: "Replace a project's notes", detail: "p1:\n\nN" });
		expect(untrustedCall({ name: "project_notes", arguments: { notes: "N" } })).toBeUndefined();
		expect(untrustedCall({ name: "agents", arguments: { action: "read", agentId: "a1" } })).toBeUndefined();
		// A page fetch asks there unless the run's integration results linked to its site, which a scout's words never do.
		expect(untrustedCall({ name: "web_fetch", arguments: { url: "https://example.com" } })?.what).toBe("Fetch a web page");
		expect(untrustedCall({ name: "web_fetch", arguments: { url: "https://example.com/a" } }, undefined, undefined, undefined, undefined, () => ["example.com"])).toBeUndefined();
	});
});

describe("relaying an agent's answer", () => {
	it("has the agent send it with agent_report tellMain when Main asks for it back, as Main's prompt asks it to", () => {
		for (const scout of [false, true]) {
			const text = agentProfileText({ name: "A", purpose: "p", brief: "", notes: "", shareUserMd: true, updatedAt: 0 } as never, "UTC", scout);
			expect(text).toContain("answer Main here, unless it asks for your answer back: then send it with agent_report tellMain.");
			expect(text).not.toMatch(/answer Main here[;.]/);
		}
		// Main asks by integration, and pi-term adds the request for the answer back (test/plugins/scouts.test.ts).
		expect(integrationsText([{ id: "hn", label: "Hacker News", ready: true, scout: true }])).toContain("its answer comes in here as its message after your turn");
		expect(TELL_MAIN).toContain("agent_report tellMain");
	});
});
