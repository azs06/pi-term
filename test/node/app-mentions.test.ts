import { beforeEach, describe, expect, it } from "vitest";
import { mentionFor, splitTags, tagLine, transcript } from "../../public/app/state.js";
import { app, newDraft, patch } from "../../public/app/store/app.ts";
import { resetBridge } from "../../public/app/store/conversation.ts";
import { protocol } from "../../public/app/store/protocol.ts";
import type { Mention } from "../../public/app/store/types.ts";
import { submit } from "../../public/app/ui/composer/compose.ts";
import { agentCandidate, type Candidate, fileQuery, insert, keptMentions, MAIN_TAG, MAX_TAGGED_AGENTS, rank, sandboxTag, tokenAt } from "../../public/app/ui/composer/mentions.ts";
import { MAIN_MENTION, MAX_MENTIONED_AGENTS, mentionHeader, mentionRefs, parseMention } from "../../src/agents/mentions.ts";

beforeEach(() => {
	resetBridge({ schedule: () => {} });
	protocol.outbox.clear();
	patch("composer", { draft: newDraft() });
});

describe("an agent's row in the picker", () => {
	it("says each agent's state as its sidebar row does: the dot and the word, its face to match, nothing when idle", () => {
		const owl = { id: "owl", name: "Night owl", avatar: "", face: "moggy", paused: true };
		expect(agentCandidate(owl, "paused")).toMatchObject({ label: "Night owl", detail: "Paused", tone: "idle", expression: "asleep", tile: { name: "Night owl", face: "moggy" }, mention: { kind: "agent", id: "owl", label: "Night owl" } });
		expect(agentCandidate({ ...owl, pausedReason: "main" }, "paused").detail).toBe("Paused by Main");
		expect(agentCandidate({ id: "trip", name: "Trip planner", avatar: "", color: "orange", paused: false }, "over")).toMatchObject({ detail: "Over today's limit", tone: "stopped", expression: "asleep" });
		expect(agentCandidate({ id: "trip", name: "Trip planner", avatar: "", color: "orange", paused: false, dailyUsd: 0.5, runsPerDay: 24, today: { usd: 0.09, runs: 24, overLimit: true } }, "over")).toMatchObject({ detail: "Daily run limit reached", tone: "stopped", expression: "asleep" });
		expect(agentCandidate({ id: "trip", name: "Trip planner", avatar: "", color: "orange", paused: false, dailyUsd: 0.5, runsPerDay: 24, today: { usd: 0.6, runs: 1, overLimit: true } }, "over")).toMatchObject({ detail: "Over today's budget", tone: "stopped", expression: "asleep" });
		expect(agentCandidate({ id: "scout", name: "Scout", avatar: "", face: "fox", paused: false }, "working")).toMatchObject({ detail: "Working", tone: "working", expression: "working" });
		expect(agentCandidate({ id: "inbox", name: "Inbox", avatar: "", face: "boo", paused: false }, "waiting")).toMatchObject({ detail: "Waiting for your approval", tone: "turn", expression: "turn" });
		expect(agentCandidate({ id: "price", name: "Price watch", avatar: "", color: "teal", paused: false }, "failed")).toMatchObject({ detail: "Last run failed", tone: "failed" });
		const idle = agentCandidate({ id: "reader", name: "Reader", avatar: "", face: "prof", paused: false }, undefined);
		expect(idle.detail).toBeUndefined();
		expect(idle.tone).toBeUndefined();
		expect(idle.expression).toBeUndefined();
		expect(agentCandidate({ id: "trip", name: "Trip planner", avatar: "", color: "orange", paused: true }, "paused").tile).toEqual({ name: "Trip planner", avatar: "", color: "orange" });
	});

	it("lists every agent, however many: none is left out of the picker for its state or its place", () => {
		const agents: Candidate[] = Array.from({ length: 9 }, (_, i) => ({ key: `agent:a${i}`, section: "Agents", label: `Agent ${i}` }));
		expect(rank(agents, "").filter((c) => c.section === "Agents")).toHaveLength(9);
	});
});

describe("the token at the caret", () => {
	it("opens on an @ at the start or after a space, and not inside a word or after a finished tag", () => {
		expect(tokenAt("@", 1)).toEqual({ start: 0, query: "" });
		expect(tokenAt("ask @wri", 8)).toEqual({ start: 4, query: "wri" });
		expect(tokenAt("line\n@notes/to", 14)).toEqual({ start: 5, query: "notes/to" });
		expect(tokenAt("me@example.com", 14)).toBeUndefined();
		expect(tokenAt("@Writer ", 8)).toBeUndefined();
		// Only up to the caret: a token before it isn't the one being typed.
		expect(tokenAt("@wri more", 9)).toBeUndefined();
		expect(tokenAt("@wri more", 4)).toEqual({ start: 0, query: "wri" });
	});

	it("types the pick with a space after it, or a folder's path to keep going", () => {
		expect(insert("ask @wr now", { start: 4, query: "wr" }, 7, "Writer")).toEqual({ text: "ask @Writer now", caret: 12 });
		expect(insert("ask @wr", { start: 4, query: "wr" }, 7, "Writer")).toEqual({ text: "ask @Writer ", caret: 12 });
		expect(insert("@no", { start: 0, query: "no" }, 3, "notes/", true)).toEqual({ text: "@notes/", caret: 7 });
	});

	it("ranks a label's start over a word's start over anywhere, sections in order", () => {
		const c = (section: Candidate["section"], label: string): Candidate => ({ key: `${section}:${label}`, section, label });
		const ranked = rank([c("Chats", "Reading list"), c("Agents", "Scout"), c("Agents", "Reddit scout"), c("Agents", "Writer")], "sc");
		expect(ranked.map((x) => x.label)).toEqual(["Scout", "Reddit scout"]);
		expect(rank([c("Projects", "pi"), c("Agents", "Writer")], "").map((x) => x.section)).toEqual(["Agents", "Projects"]);
	});

	it("lists files under the workspace, or at a path typed from ~ or /", () => {
		expect(fileQuery("not", "~/workspace")).toEqual({ folder: "~/workspace", prefix: "not", base: "" });
		expect(fileQuery("notes/to", "~/workspace/")).toEqual({ folder: "~/workspace/notes", prefix: "to", base: "notes/" });
		expect(fileQuery("~/code/p", undefined)).toEqual({ folder: "~/code", prefix: "p", base: "~/code/" });
		// At the root the slash stays, so a pick types "@/Users/", still a path on the machine.
		expect(fileQuery("/Us", "~/workspace")).toEqual({ folder: "/", prefix: "Us", base: "/" });
		expect(insert("@/Us", { start: 0, query: "/Us" }, 4, `${fileQuery("/Us", undefined)?.base}Users/`, true).text).toBe("@/Users/");
		expect(fileQuery("x", undefined)).toBeUndefined();
	});
});

describe("sending tags", () => {
	const writer: Mention = { kind: "agent", id: "a1b2", label: "Writer" };
	const plan: Mention = { kind: "file", label: "notes/plan.md", path: "/Users/me/workspace/notes/plan.md", machine: "Mac" };

	it("keeps the tags whose @name is still in the text, each once", () => {
		expect(keptMentions("@Writer look at @notes/plan.md", [writer, plan, writer])).toEqual([writer, plan]);
		expect(keptMentions("Writer, look", [writer])).toEqual([]);
		expect(keptMentions("@Writer2 look", [writer])).toEqual([]);
		expect(keptMentions("ask @Writer, then @notes/plan.md.", [writer, plan])).toEqual([writer, plan]);
	});

	it("puts a line per tag under the message and names the agents in the frame", () => {
		patch("composer", { draft: { ...app.getState().composer.draft, text: "@Writer draft from @notes/plan.md", mentions: [writer, plan, { kind: "chat", id: 7, label: "Gone" }] } });
		submit(false);
		const [sent] = [...protocol.outbox.values()];
		expect(sent).toMatchObject({ type: "submit", mentions: { agents: ["a1b2"] } });
		expect(sent?.text).toBe(["@Writer draft from @notes/plan.md", tagLine(writer), tagLine(plan)].join("\n"));
		expect(app.getState().composer.draft.mentions).toEqual([]);
	});

	it("offers as many agents as the server hands a message on to, and Main by the id it knows", () => {
		expect(MAX_TAGGED_AGENTS).toBe(MAX_MENTIONED_AGENTS);
		expect(MAIN_TAG).toBe(MAIN_MENTION);
	});

	it("sends the sandbox size a message names, picked or typed out, for its work", () => {
		expect(sandboxTag("@sandbox-small tidy up")).toEqual({ kind: "sandbox", label: "sandbox-small", size: "tiny" });
		expect(sandboxTag("Build it (@Sandbox-Large).")).toEqual({ kind: "sandbox", label: "Sandbox-Large", size: "large" });
		expect(sandboxTag("@sandbox-tiny, no, @sandbox-standard")?.size).toBe("standard");
		for (const none of ["@sandbox", "@sandbox-larger", "@sandbox-large-2", "me@sandbox-large", "sandbox-large"]) expect(sandboxTag(none)).toBeUndefined();
		patch("composer", { draft: { ...app.getState().composer.draft, text: "@Writer @sandbox-large go", mentions: [writer] } });
		submit(false);
		const [sent] = [...protocol.outbox.values()];
		expect(sent).toMatchObject({ mentions: { agents: ["a1b2"], sandbox: "large" } });
		expect(splitTags(String(sent?.text))).toEqual({ text: "@Writer @sandbox-large go", tags: [{ kind: "agent", label: "Writer" }, { kind: "sandbox", label: "sandbox-large" }] });
	});

	it("finds the tiny size as small too", () => {
		const sizes: Candidate[] = ["tiny", "standard", "large"].map((id) => ({ key: id, section: "Sandbox", label: `sandbox-${id}`, ...(id === "tiny" && { aka: "sandbox-small" }) }));
		expect(rank(sizes, "sandbox-sm").map((c) => c.label)).toEqual(["sandbox-tiny"]);
		expect(rank(sizes, "sand")).toHaveLength(3);
	});

	it("sends no mentions field without an agent tagged", () => {
		patch("composer", { draft: { ...app.getState().composer.draft, text: "see @notes/plan.md", mentions: [plan] } });
		submit(false);
		const [sent] = [...protocol.outbox.values()];
		expect(sent).not.toHaveProperty("mentions");
	});
});

describe("showing tags", () => {
	it("takes the tag lines off a message as chips, and leaves other text alone", () => {
		const text = ["@Writer see @a\"b", tagLine({ kind: "agent", id: "a1", label: "Writer" }), tagLine({ kind: "artifact", label: 'a"b', url: "/apps/ab/", what: "app" })].join("\n");
		expect(splitTags(text)).toEqual({ text: '@Writer see @a"b', tags: [{ kind: "agent", label: "Writer" }, { kind: "artifact", label: 'a"b' }] });
		expect(splitTags("[Tagged nothing]")).toEqual({ text: "[Tagged nothing]", tags: [] });
	});

	it("reads the header a tagged agent gets, on both sides, and never as a message from an agent", () => {
		const header = mentionHeader("Trip [plans]", "r1:a1", true);
		expect(parseMention(`${header}\n\nhello`)).toEqual({ from: "Trip plans", ref: "r1:a1", body: "hello" });
		expect(mentionFor(`${header}\n\nhello`)).toEqual({ from: "Trip plans", text: "hello" });
		expect(mentionRefs([`${header}\n\nx`, "plain", `${mentionHeader("Main", "r2:a1")}\n\ny`])).toEqual(["r1:a1", "r2:a1"]);
		const items = transcript({ ...emptyish(), focusId: 5, entries: [{ id: 1, kind: "pi.user", model: [{ role: "user", content: `${header}\n\nhello @Scout\n${tagLine({ kind: "agent", id: "a9", label: "Scout" })}` }] }] });
		expect(items[0]).toMatchObject({ kind: "user", via: "Trip plans", text: "hello @Scout", tags: [{ kind: "agent", label: "Scout" }] });
	});

	it("shows a tagged agent's answer as its card in Main and its bubble elsewhere", () => {
		const entry = { id: 2, kind: "pt.mention-answer", data: { ref: "r:a1", agentId: "a1", name: "Writer", text: "Here's the draft.", at: 1 } };
		expect(transcript({ ...emptyish(), entries: [entry] })[0]).toMatchObject({ kind: "report", name: "Writer", agentId: "a1", text: "Here's the draft.", answers: true });
		expect(transcript({ ...emptyish(), focusId: 5, entries: [entry] })[0]).toMatchObject({ kind: "agent-message", name: "Writer", agentId: "a1", text: "Here's the draft." });
	});
});

function emptyish(): any {
	return { entries: [], live: null, tools: new Map(), summaries: [], focusId: 1 };
}
