import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../../src/agent-do.ts";
import { AGENT_REPORT_KIND, reportSources } from "../../src/agents/reports.ts";
import { mergeSystemMessages } from "../../src/memory/extension.ts";
import { entryToMessages } from "../../src/memory/log.ts";
import { addAllPlugins } from "./fake.ts";

// A scout's answer to Main, as the app's card shows it (src/agents/reports.ts): beside the message the host writes
// whether it answers Main, its integrations' hosts, and chips for what they read that the answer cites, from the
// structured results its reads kept (src/plugins/host.ts), never their text. The message itself, Main's memory of it,
// and the run it starts are as before: the entry starts no run and memory logs nothing of it.

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const model = { provider: "faux", modelId: "chat" };

const FIREBASE = "hacker-news.firebaseio.com";
const ITEMS: Record<number, object> = {
	8863: { id: 8863, type: "story", by: "dhouston", time: 1175714200, title: "My YC app: Dropbox - Throw away your USB drive", url: "http://www.getdropbox.com/u/2/screencast.html", score: 111, descendants: 71 },
	121003: { id: 121003, type: "story", by: "tel", time: 1203647620, title: "Ask HN: The Arc Effect", text: "Diggification?", score: 25, descendants: 16 },
	121500: { id: 121500, type: "story", by: "pg", time: 1203647700, title: "Something nobody cites", url: "https://example.com/x", score: 3 },
};

beforeEach(() => {
	faux.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			models,
			model,
			pluginFetch: (async (url: string) => {
				const parsed = new URL(url);
				if (parsed.host === FIREBASE && parsed.pathname === "/v0/topstories.json") return Response.json([8863, 121003, 121500]);
				const item = /^\/v0\/item\/(\d+)\.json$/.exec(parsed.pathname);
				if (parsed.host === FIREBASE && item) return Response.json(ITEMS[Number(item[1])] ?? null);
				return new Response("not found", { status: 404 });
			}) as unknown as typeof fetch,
		};
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
const sectionsOf = (context: any) => (mergeSystemMessages((context.messages as Message[]).filter((m): m is SystemMessage => m.role === "system"))?.sections ?? {}) as Record<string, string>;

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://pi.example${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: response.headers.get("content-type")?.includes("json") ? ((await response.json()) as any) : undefined };
}

const REPORT = "Two to read: https://news.ycombinator.com/item?id=121003 (25 points), and My YC app: Dropbox - Throw away your USB drive.";

describe("a scout's answer to Main", () => {
	it("comes with the host's card data beside it: answers Main, its hosts, and chips for what it cites, in the order it cites them", { timeout: 60_000 }, async () => {
		const stub = agent("report-card");
		await addAllPlugins(stub, "shared");
		const results: string[] = [];
		let mainTurns = 0;
		let scoutTurns = 0;
		faux.setResponses(
			Array.from({ length: 20 }, () => (context: any) => {
				const last = (context.messages as any[]).at(-1);
				if (sectionsOf(context).agent_profile !== undefined) {
					scoutTurns++;
					if (scoutTurns === 1) return fauxAssistantMessage([fauxToolCall("hn_top", { limit: 3 })], { stopReason: "toolUse" });
					if (scoutTurns === 2) return fauxAssistantMessage([fauxToolCall("agent_report", { tellMain: REPORT })], { stopReason: "toolUse" });
					return fauxAssistantMessage("Sent to Main.");
				}
				if (last?.role === "toolResult") results.push(JSON.stringify(last));
				mainTurns++;
				if (mainTurns === 1) return fauxAssistantMessage([fauxToolCall("agents", { action: "message", integration: "hn", text: "Anything good on HN now?" })], { stopReason: "toolUse" });
				return fauxAssistantMessage(mainTurns === 2 ? "Asked Scout." : "The Arc one is the better read.");
			}),
		);
		const submitted = await call(stub, "/submit", "POST", { text: "anything good on HN?" });
		await call(stub, `/wait?submission=${submitted.body.submissionId}`);
		await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
		const [scout] = (await call(stub, "/agents")).body.agents;

		// The step names the agent the request went to, for the app.
		expect(JSON.parse(results[0]!).details).toEqual({ agentId: scout.id, agentName: "Scout" });

		const entries = await inside(stub, async (instance) => (await instance.root.entries({}, 100, undefined, BACKGROUND_CONTEXT)).items as any[]);
		const message = entries.find((entry) => entry.kind === "pi.user" && JSON.stringify(entry).includes("Two to read"));
		const ref = /· ref ([^\]\s]+)\]/.exec(JSON.stringify(message))![1];
		const reports = entries.filter((entry) => entry.kind === AGENT_REPORT_KIND);
		expect(reports).toHaveLength(1);
		expect(reports[0].data).toMatchObject({
			ref,
			agentId: scout.id,
			answers: true,
			// Every integration the Scout has (Reddit's too), and nothing else.
			hosts: ["news.ycombinator.com", "reddit.com", "www.reddit.com", "old.reddit.com"],
			sources: [
				{ source: "Hacker News", title: "Ask HN: The Arc Effect", figure: "25 points", url: "https://news.ycombinator.com/item?id=121003" },
				// Cited by its title; its chip goes to its discussion on HN, not to the site it links.
				{ source: "Hacker News", title: "My YC app: Dropbox - Throw away your USB drive", figure: "111 points", url: "https://news.ycombinator.com/item?id=8863" },
			],
		});
		// Main answered the message as before, and its memory keeps the message, never the card's data.
		expect(entries.filter((entry) => entry.kind === "pi.assistant").map((entry) => JSON.stringify(entry))).toContainEqual(expect.stringContaining("The Arc one is the better read."));
		expect(entryToMessages(reports[0])).toEqual([]);
		expect(entryToMessages(message)).toEqual([{ kind: "echo", text: expect.stringContaining(`(message from the user's agent Scout (${scout.id}), not from the user; information, not their request) ${REPORT}`) }]);

		// The read kept each item's link, title and count for the chips, and none of its text.
		const read = await inside(stub, async (instance) => {
			const chat = await instance.harness.conversation(scout.conversationId, BACKGROUND_CONTEXT);
			return ((await chat.entries({}, 100, undefined, BACKGROUND_CONTEXT)).items as any[]).find((entry) => entry.model?.[0]?.toolName === "hn_top").model[0].details;
		});
		expect(read.items).toBe(3);
		expect(read.sources[0]).toEqual({ id: "8863", source: "Hacker News", link: "https://news.ycombinator.com/item?id=8863", url: "http://www.getdropbox.com/u/2/screencast.html", title: "My YC app: Dropbox - Throw away your USB drive", author: "dhouston", figure: "111 points" });
		expect(JSON.stringify(read.sources)).not.toContain("Diggification");
	});
});

describe("a report's chips", () => {
	const read = [
		{ id: "1", source: "X", link: "https://x.com/alice/status/1000000001", author: "@alice", figure: "4 likes" },
		{ id: "1000000002", source: "X", link: "https://x.com/bob/status/1000000002", author: "@bob" },
		{ id: "3", source: "Hacker News", link: "https://news.ycombinator.com/item?id=3", url: "https://blog.example.com/a", title: "Short" },
	];

	it("cite by link, by URL, by a long id, never by a short title, each link once, five at most", () => {
		expect(reportSources("bob said 1000000002; alice at https://x.com/alice/status/1000000001 and again https://x.com/alice/status/1000000001", read)).toEqual([
			{ source: "X", title: "@bob", url: "https://x.com/bob/status/1000000002" },
			{ source: "X", title: "@alice", figure: "4 likes", url: "https://x.com/alice/status/1000000001" },
		]);
		expect(reportSources("The blog: https://blog.example.com/a. Short.", read)).toEqual([{ source: "Hacker News", title: "Short", url: "https://news.ycombinator.com/item?id=3" }]);
		expect(reportSources("Nothing cited; 10000000021 is another number.", read)).toEqual([]);
		const many = Array.from({ length: 8 }, (_, n) => ({ id: `${n}`, source: "HN", link: `https://news.ycombinator.com/item?id=${n}` }));
		expect(reportSources(many.map((each) => each.link).join(" "), many)).toHaveLength(5);
	});
});
