import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { agentAskParts, agentAskView, askNotSent, askNotSentBody, emptyState, groupTools, learnPluginLabels, linkTo, reportPieces, transcript } from "../../public/app/state.js";

const header = (name: string, id: string, ref: string) => `[Message from agent ${name} (${id}), not from the user · ref ${ref}]`;
const user = (id: number, text: string) => ({ id, kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text }], timestamp: 1_000 + id }] });
const ask = (id: number, args: object) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id: `call${id}`, name: "agents", arguments: args }], stopReason: "toolUse" }] });
const result = (id: number, call: number, text: string, details?: object) => ({ id, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: `call${call}`, toolName: "agents", content: [{ type: "text", text }], ...(details && { details }) }] });
const report = (id: number, data: object) => ({ id, kind: "pt.agent-report", data });
const scoutRow = (busy: boolean) => ({ id: 7, kind: "agent", title: "Scout", updatedAt: 1, pinned: false, busy, agent: { id: "a1scout", name: "Scout", avatar: "🔭", color: "blue", paused: false } });

const HN = ["news.ycombinator.com"];

describe("Main's message to an agent", () => {
	const asked = [user(1, "what's on HN about Durable Objects?"), ask(2, { action: "message", integration: "hn", text: "Find posts about Durable Objects from this week, with their points." })];
	const sent = result(3, 2, "Asked Scout: Find posts … Its answer comes in here as its message after your turn", { agentId: "a1scout", agentName: "Scout" });

	it("is a step of its own, not a burst of work, named for the agent that took it", () => {
		const items = groupTools(transcript({ ...emptyState(), entries: [...asked, sent], summaries: [scoutRow(false)] }));
		expect(items.map((item: any) => item.kind)).toEqual(["user", "agent-ask"]);
		expect(items[1]).toMatchObject({ agentId: "a1scout", name: "Scout", chat: 7, answered: false, working: false });
		expect(agentAskView(items[1])).toEqual({ line: "Asked Scout: Find posts about Durable Objects from this week, with their…", state: "" });
	});

	it("says what became of the message when the server knows (its handoff, by the call), over what the result's words suggest", () => {
		const handoff = (more: object) => ({ id: "1:call2", from: { id: "main", name: "Main" }, to: { id: "a1scout", name: "Scout" }, reached: false, createdAt: 1, updatedAt: 2, deadline: Date.now() + 3_600_000, ...more });
		const at = (more: object, entries = [...asked, sent]) => transcript({ ...emptyState(), entries, summaries: [scoutRow(false)], handoffs: [handoff(more)] })[1];
		const call = at({ status: "pending", wait: "limit" });
		// The handoff of this call, in this chat (Main's is conversation 1).
		expect(call.handoff?.id).toBe(`1:${call.callId}`);
		expect(agentAskView(call).state).toBe("waiting for its limit to reset");
		expect(agentAskView(at({ status: "pending", wait: "paused" })).state).toBe("waiting for it to be resumed");
		expect(agentAskView(at({ status: "working", reached: true }))).toEqual({ line: "Scout is working…", state: "" });
		expect(agentAskView(at({ status: "completed", reached: true })).state).toBe("completed");
		expect(agentAskView(at({ status: "expired" })).state).toBe("expired");
		expect(agentAskView(at({ status: "cancelled" })).state).toBe("cancelled");
		expect(agentAskView(at({ status: "declined", reached: true })).state).toBe("declined · left in its chat");
		// Delivered and nothing more known: as before, by the chat's run and the result.
		expect(agentAskView(at({ status: "accepted", reached: true })).state).toBe("");
		// Its answer came back: that is what the step says.
		const answer = user(5, `${header("Scout", "a1scout", "40:call9")}\n\nThree posts.`);
		expect(agentAskView(at({ status: "completed", reached: true }, [...asked, sent, answer])).state).toBe("answered");
		// Another call's handoff is not this one's.
		expect(transcript({ ...emptyState(), entries: [...asked, sent], summaries: [scoutRow(false)], handoffs: [{ ...handoff({ status: "expired" }), id: "1:other" }] })[1].handoff).toBeUndefined();
	});

	it("says the agent is working while its chat has a run going, and answered once its message comes in", () => {
		const working = transcript({ ...emptyState(), entries: [...asked, sent], summaries: [scoutRow(true)] });
		expect(agentAskView(working[1])).toEqual({ line: "Scout is working…", state: "" });
		const answer = user(5, `${header("Scout", "a1scout", "40:call9")}\n\nThree posts.`);
		const answered = transcript({ ...emptyState(), entries: [...asked, sent, answer], summaries: [scoutRow(true)] });
		expect(answered[1]).toMatchObject({ answered: true, working: false });
		expect(agentAskView(answered[1])).toEqual({ line: expect.stringMatching(/^Asked Scout: Find posts/), state: "answered" });
	});

	it("says it wasn't sent when no agent took it (an integration not set up), and keeps a renamed agent's name now", () => {
		const unset = transcript({ ...emptyState(), entries: [asked[0], ask(2, { action: "message", integration: "x", text: "Any mentions?" }), result(3, 2, "X isn't set up, so nothing was sent.")] });
		expect(agentAskView(unset[1])).toEqual({ line: "Asked the x agent: Any mentions?", state: "not sent" });
		const renamed = transcript({ ...emptyState(), entries: [...asked, sent], summaries: [{ ...scoutRow(false), agent: { ...scoutRow(false).agent, name: "Finder" } }] });
		expect(agentAskView(renamed[1]).line).toMatch(/^Asked Finder: /);
		expect(agentAskView({ ...renamed[1], result: "Asked Scout: … It waits for the Mac to answer (up to 6 hours)." }).state).toBe("waiting for the Mac");
		expect(agentAskView({ ...renamed[1], result: "Scout couldn't take it now (paused or over its limit); the request is in its chat for its next turn." }).state).toBe("waits for its next turn");
	});

	it("opened, says in the user's words that an integration not set up got nothing, with its setup chip, not Main's instruction", () => {
		learnPluginLabels([{ id: "x", label: "X" }]);
		const said = "X isn't set up, so nothing was sent. Tell the user it needs a one-time setup, with this link: [Set up X](#settings/connectors/x)";
		const unset = transcript({ ...emptyState(), entries: [asked[0], ask(2, { action: "message", integration: "x", text: "Any mentions?" }), result(3, 2, said)] });
		expect(askNotSent(unset[1])).toBe(true);
		expect(askNotSentBody(unset[1])).toEqual({ text: "Nothing was sent: X isn't set up.", setup: { id: "x", label: "Set up X" } });
		// A refusal says why as it is.
		expect(askNotSentBody({ args: { action: "message", agentId: "a1scout", text: "Again?" }, isError: true, result: "Scout is paused, so it takes no messages." })).toEqual({ text: "Scout is paused, so it takes no messages." });
	});

	it("says it wasn't sent when it was refused, and not of one sent before results named the agent", () => {
		const refused = transcript({ ...emptyState(), entries: [asked[0], ask(2, { action: "message", agentId: "a1scout", text: "Again?" }), { ...result(3, 2, "Scout is paused, so it takes no messages."), model: [{ ...result(3, 2, "Scout is paused, so it takes no messages.").model[0], isError: true }] }], summaries: [scoutRow(false)] });
		// Named as the app names it, from the sidebar's rows.
		expect(agentAskView(refused[1], new Map([["a1scout", "Scout"]]))).toEqual({ line: "Asked Scout: Again?", state: "not sent" });
		expect(askNotSent(refused[1])).toBe(true);
		// Already in Main's chat when this shipped: by id or by integration, a result with no details.
		const byId = transcript({ ...emptyState(), entries: [asked[0], ask(2, { action: "message", agentId: "a1scout", text: "Any news?" }), result(3, 2, "Sent to Scout. It will answer in its own chat; read it with agents read.")], summaries: [scoutRow(false)] });
		expect(byId[1]).toMatchObject({ agentId: "a1scout", name: "Scout", chat: 7 });
		expect(agentAskView(byId[1])).toEqual({ line: "Asked Scout: Any news?", state: "" });
		expect(askNotSent(byId[1])).toBe(false);
		const byIntegration = transcript({ ...emptyState(), entries: [...asked, result(3, 2, "Asked Scout: Find posts … Its answer comes in here as its message after your turn")] });
		expect(agentAskView(byIntegration[1]).state).toBe("");
		expect(askNotSent(byIntegration[1])).toBe(false);
	});

	it("splits verb, recipient, preview, and state for the left-ruled AgentAsk row across every delivery state", () => {
		const preview = "Find posts about Durable Objects from this week, with their points.";
		const working = transcript({ ...emptyState(), entries: [...asked, sent], summaries: [scoutRow(true)] });
		expect(agentAskParts(working[1])).toEqual({ verb: "Asked", who: "Scout", preview, state: "working…" });

		const answer = user(5, `${header("Scout", "a1scout", "40:call9")}\n\nThree posts.`);
		const answered = transcript({ ...emptyState(), entries: [...asked, sent, answer], summaries: [scoutRow(true)] });
		expect(agentAskParts(answered[1])).toEqual({ verb: "Asked", who: "Scout", preview, state: "answered" });

		expect(agentAskParts({ args: { action: "message", agentId: "a1scout", text: "Line one\nLine two" }, status: "running" }, new Map([["a1scout", "Scout"]]))).toEqual({ verb: "Asking", who: "Scout", preview: "Line one", state: "" });
		expect(agentAskParts({ ...working[1], working: false, result: "Asked Scout: … It waits for the Mac to answer (up to 6 hours)." })).toEqual({ verb: "Asked", who: "Scout", preview, state: "waiting for the Mac" });
		expect(agentAskParts({ ...working[1], working: false, result: "Scout couldn't take it now (paused or over its limit); the request is in its chat for its next turn." })).toEqual({ verb: "Asked", who: "Scout", preview, state: "waits for its next turn" });
		expect(agentAskParts({ ...working[1], working: false, isError: true, result: "Scout is paused." })).toEqual({ verb: "Asked", who: "Scout", preview, state: "not sent" });
		expect(agentAskParts({ ...working[1], working: false })).toEqual({ verb: "Asked", who: "Scout", preview, state: "" });
	});
});

describe("an agent's message in Main's chat", () => {
	const words = "Two posts stand out: https://news.ycombinator.com/item?id=41234567 (412 points), and an article at https://blog.example.com/do. More at https://news.ycombinator.com:8443/x.";
	const message = user(5, `${header("Scout", "a1scout", "40:call9")}\n\n${words}`);
	const chips = [
		{ source: "Hacker News", title: "Durable Objects in production", figure: "412 points", url: "https://news.ycombinator.com/item?id=41234567" },
		{ source: "Hacker News", title: "Not the integration's host", url: "https://blog.example.com/do" },
	];

	it("is a card with the host's chips, those on its integrations' hosts only, and the agent as it is now", () => {
		const items = transcript({ ...emptyState(), entries: [report(4, { ref: "40:call9", agentId: "a1scout", answers: true, hosts: HN, sources: chips, at: 1 }), message], summaries: [scoutRow(false)] });
		expect(items.map((item: any) => item.kind)).toEqual(["report"]);
		expect(items[0]).toMatchObject({ name: "Scout", agentId: "a1scout", answers: true, hosts: HN, chat: 7, tile: { name: "Scout", avatar: "🔭", color: "blue" } });
		expect(items[0].sources).toEqual([chips[0]]);
		expect(items[0].text).toBe(words);
	});

	it("is a card still without what the host writes beside it (one from before, another chat's ref), its links all text", () => {
		const items = transcript({ ...emptyState(), entries: [report(4, { ref: "other", agentId: "a1scout", answers: true, hosts: HN, sources: chips }), message] });
		expect(items[0]).toMatchObject({ kind: "report", name: "Scout", answers: false, hosts: [], sources: [] });
		expect(items[0].chat).toBeUndefined();
		expect(reportPieces(items[0].text, items[0].hosts)).toEqual([{ text: words }]);
	});

	it("links only HTTPS URLs to its integrations' hosts, on their default port, without a closing mark", () => {
		expect(reportPieces(words, HN)).toEqual([
			{ text: "Two posts stand out: " },
			{ text: "https://news.ycombinator.com/item?id=41234567", href: "https://news.ycombinator.com/item?id=41234567" },
			{ text: " (412 points), and an article at https://blog.example.com/do. More at https://news.ycombinator.com:8443/x." },
		]);
		expect(reportPieces("See https://x.com/alice/status/1.", ["x.com"])).toEqual([{ text: "See " }, { text: "https://x.com/alice/status/1", href: "https://x.com/alice/status/1" }, { text: "." }]);
		for (const url of ["http://news.ycombinator.com/", "https://user@news.ycombinator.com/", "https://news.ycombinator.com.evil.example/", "javascript:alert(1)", "not a url"]) expect(linkTo(url, HN)).toBeUndefined();
	});
});
