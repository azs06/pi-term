import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { type AgentRow, agentLines, ChatFocus, chatLabel, chatTarget, composing, connectPlan, gateFor, OpenGate, parseArgs, promptFor, resolveAgent } from "../../cli/chat.ts";
import { itemText, LivePrinter } from "../../cli/printer.ts";
// @ts-expect-error plain JS module shared with the browser
import { emptyState, reduce, transcript } from "../../public/app/state.js";

const writer: AgentRow = { id: "a1", conversationId: 12, name: "Writer", avatar: "✍️", status: "active", purpose: "Drafts posts", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, dailyUsd: 0.5, today: { usd: 0.12, runs: 3 } };
const scout: AgentRow = { id: "a2", conversationId: 15, name: "Reddit scout", avatar: "🔭", status: "paused", pausedReason: "user" };

describe("pt --chat arguments", () => {
	it("reads the flag before the command, after attach or send, and as --chat=", () => {
		expect(parseArgs(["--chat", "Writer"])).toEqual({ command: "attach", args: [], chat: "Writer" });
		expect(parseArgs(["--chat=12", "send", "hi", "there"])).toEqual({ command: "send", args: ["hi", "there"], chat: "12" });
		expect(parseArgs(["send", "--chat", "Writer", "hi"])).toEqual({ command: "send", args: ["hi"], chat: "Writer" });
		expect(parseArgs(["attach", "--chat", "main"])).toEqual({ command: "attach", args: [], chat: "main" });
		// Only before the message: words after it are the message's.
		expect(parseArgs(["send", "use", "--chat", "x"])).toEqual({ command: "send", args: ["use", "--chat", "x"] });
	});

	it("sends a message given with --chat and no command, but never turns a mistyped command into one", () => {
		expect(parseArgs(["--chat", "Writer", "draft", "the intro"])).toEqual({ command: "send", args: ["draft", "the intro"], chat: "Writer" });
		expect(parseArgs(["--chat", "Writer", "status"])).toEqual({ command: "status", args: [], chat: "Writer" });
		expect(parseArgs(["stauts"])).toEqual({ command: "stauts", args: [] });
		// PI_TERM_CHAT picks the chat, not a message.
		expect(parseArgs(["stauts"], { PI_TERM_CHAT: "Writer" })).toEqual({ command: "stauts", args: [], chat: "Writer" });
	});

	it("takes PI_TERM_CHAT when there is no flag, and the flag over it", () => {
		expect(parseArgs([], { PI_TERM_CHAT: "Writer" })).toEqual({ command: "attach", args: [], chat: "Writer" });
		expect(parseArgs(["--chat", "main"], { PI_TERM_CHAT: "Writer" }).chat).toBe("main");
		expect(parseArgs([], { PI_TERM_CHAT: "  " }).chat).toBeUndefined();
		expect(() => parseArgs(["--chat"])).toThrow(/usage: pt --chat/);
		expect(() => parseArgs(["--chat="])).toThrow(/usage: pt --chat/);
	});

	it("reads main, new, temp and an id before a name", () => {
		expect(chatTarget("main")).toBe("main");
		expect(chatTarget("MAIN")).toBe("main");
		expect(chatTarget("1")).toBe("main");
		expect(chatTarget("new")).toEqual({ new: "thread" });
		expect(chatTarget("Temp")).toEqual({ new: "temp" });
		expect(chatTarget("42")).toEqual({ id: 42 });
		expect(chatTarget(" Reddit scout ")).toEqual({ name: "Reddit scout" });
		expect(chatTarget("4x")).toEqual({ name: "4x" });
		expect(() => chatTarget("0")).toThrow("no chat has id 0");
		expect(() => chatTarget("99999999999999999999")).toThrow(/no chat has id/);
	});

	it("connects to a chat by id with ?c=, and to a new one with an open", () => {
		expect(connectPlan("main")).toEqual({ query: "" });
		expect(connectPlan({ id: 12 })).toEqual({ query: "?c=12" });
		expect(connectPlan({ new: "temp" })).toEqual({ query: "", open: { new: "temp" } });
	});
});

describe("agent names", () => {
	it("finds a live agent by its name in any case, paused or not", () => {
		expect(resolveAgent("writer", [writer, scout])).toBe(writer);
		expect(resolveAgent("  WRITER ", [writer, scout])).toBe(writer);
		expect(resolveAgent("reddit Scout", [writer, scout])).toBe(scout);
	});

	it("refuses an unknown name, listing the agents", () => {
		expect(() => resolveAgent("Writr", [writer, scout])).toThrow('no agent called "Writr". Your agents:\n  ✍️ Writer (active)\n  🔭 Reddit scout (paused by you)');
		expect(() => resolveAgent("Writer", [])).toThrow("you have no agents");
		// No prefix matches: a name is the whole name.
		expect(() => resolveAgent("Writ", [writer])).toThrow(/no agent called "Writ"/);
		// A deleted one (should GET ever list it) isn't found.
		expect(() => resolveAgent("Writer", [{ ...writer, deletedAt: 1 }])).toThrow(/you have no agents/);
	});

	it("refuses a name that more than one agent has, naming their chats", () => {
		const twin = { ...writer, id: "a3", conversationId: 20, name: "WRITER" };
		expect(() => resolveAgent("writer", [writer, twin])).toThrow('more than one agent is called "writer"; use its chat\'s id (--chat <id>):\n  Writer: --chat 12\n  WRITER: --chat 20');
	});

	it("lists agents for /agents, the one shown marked", () => {
		expect(agentLines([writer, scout], 12)).toEqual([
			"* ✍️ Writer  ·  active  ·  anthropic/claude-sonnet-5-5  ·  $0.12 of $0.50 · 3 runs today  ·  Drafts posts",
			"  🔭 Reddit scout  ·  paused by you",
		]);
		expect(agentLines([{ ...writer, dailyUsd: null, today: { usd: 0, runs: 1 }, purpose: "x".repeat(80) }])[0]).toContain(`$0.00 · 1 run today  ·  ${"x".repeat(59)}…`);
		expect(agentLines([])).toEqual(["no agents yet (make one in the app, or ask Main)"]);
	});
});

describe("the prompt", () => {
	it("names the chat a line goes to", () => {
		expect(promptFor({})).toBe("Main › ");
		expect(promptFor({ focusId: 1, focus: { kind: "main", title: "" } })).toBe("Main › ");
		expect(promptFor({ focusId: 12, focus: { kind: "agent", title: "Writer" } })).toBe("Writer › ");
		expect(promptFor({ focusId: 7, focus: { kind: "thread", title: "Trip plans" } })).toBe("Trip plans › ");
		expect(chatLabel({ focusId: 7, focus: { kind: "thread", title: "" } })).toBe("Chat 7");
		expect(chatLabel({ focusId: 9, focus: { kind: "temp", title: "" } })).toBe("Temp chat");
	});
});

describe("open before submit", () => {
	const snapshot = (conversationId: number) => ({ type: "snapshot", conversationId });

	it("is ready only once the agent's chat is announced and its snapshot is in", () => {
		const gate = new OpenGate({ id: 12 });
		expect(gate.frame({ type: "summaries" }).step).toBe("wait");
		expect(gate.frame({ type: "events", conversationId: 12 }).step).toBe("wait");
		// A snapshot before the chat is announced doesn't count, even one that names it.
		expect(gate.frame(snapshot(12)).step).toBe("wait");
		expect(gate.frame({ type: "opened", conversationId: 12, kind: "agent", title: "Writer" }).step).toBe("wait");
		expect(gate.frame(snapshot(12))).toEqual({ step: "ready", conversationId: 12 });
		expect(gate.settled).toBe(true);
	});

	it("fails, with the server's reason, when a chat by id falls back to the main chat", () => {
		// As src/clients.ts sends it for a `?c=` it can't show: an error, `opened` for the main chat, its snapshot.
		const gate = new OpenGate({ id: 99 });
		expect(gate.frame({ type: "error", message: "that chat is gone (unknown conversation); showing the main chat" }).step).toBe("wait");
		expect(gate.frame({ type: "opened", conversationId: 1, kind: "main", title: "" })).toEqual({ step: "fail", reason: "that chat is gone (unknown conversation); showing the main chat" });
		// The main chat's snapshot after it never makes the gate ready.
		expect(gate.frame(snapshot(1)).step).toBe("fail");
		expect(new OpenGate({ id: 99 }).frame({ type: "opened", conversationId: 1, kind: "main", title: "" })).toEqual({ step: "fail", reason: "chat 99 isn't open (the server showed chat 1)" });
	});

	it("waits past the main chat's snapshot for a new chat's open, matched by its requestId", () => {
		const gate = new OpenGate({ new: "temp", requestId: "r1" });
		expect(gate.frame(snapshot(1)).step).toBe("wait");
		// Another client's open isn't this one's.
		expect(gate.frame({ type: "opened", conversationId: 30, kind: "temp", requestId: "other" }).step).toBe("wait");
		expect(gate.frame(snapshot(30)).step).toBe("wait");
		expect(gate.frame({ type: "opened", conversationId: 31, kind: "temp", requestId: "r1" }).step).toBe("wait");
		expect(gate.frame(snapshot(31))).toEqual({ step: "ready", conversationId: 31 });
	});

	it("fails when a new chat's open is refused", () => {
		const gate = new OpenGate({ new: "thread", requestId: "r1" });
		expect(gate.frame({ type: "error", requestId: "r1", message: "can't open that chat (no); showing the main chat" })).toEqual({ step: "fail", reason: "can't open that chat (no); showing the main chat" });
		expect(gate.frame({ type: "opened", conversationId: 1, kind: "main", requestId: "r1" }).step).toBe("fail");
		expect(new OpenGate({ new: "thread", requestId: "r1" }).frame({ type: "opened", conversationId: 1, kind: "main", requestId: "r1" }).step).toBe("fail");
	});

	it("is ready for the main chat at its first snapshot", () => {
		expect(new OpenGate({ main: true }).frame(snapshot(1))).toEqual({ step: "ready", conversationId: 1 });
		// An older server names no conversation.
		expect(new OpenGate({ main: true }).frame({ type: "snapshot" })).toEqual({ step: "ready", conversationId: 1 });
	});
});

describe("switching chats while attached", () => {
	const snapshot = (conversationId: number) => ({ type: "snapshot", conversationId });
	/** Connected to Writer (12) by `?c=`, its snapshot in. */
	const inWriter = () => {
		const focus = new ChatFocus(gateFor({ id: 12 }, "r0", false));
		focus.frame({ type: "opened", conversationId: 12, kind: "agent" });
		focus.frame(snapshot(12));
		return focus;
	};
	const settles = async (promise: Promise<void>) => {
		let done = false;
		void promise.then(() => (done = true));
		await new Promise((resolve) => setTimeout(resolve, 0));
		return done;
	};

	it("holds lines until the chat switched to is streaming, then sends them there", async () => {
		const focus = inWriter();
		expect(focus.conversationId).toBe(12);
		const ticket = focus.ticket();
		const switched = focus.open(gateFor({ id: 15 }, "r1", true));
		expect(focus.conversationId).toBeUndefined();
		// The last chat's frames, and another `open`'s `opened`, don't end the wait.
		expect(focus.frame(snapshot(12))?.step).toBe("wait");
		expect(focus.frame({ type: "opened", conversationId: 15, kind: "agent", requestId: "other" })?.step).toBe("wait");
		expect(focus.frame(snapshot(15))?.step).toBe("wait");
		expect(await settles(switched)).toBe(false);
		expect(focus.frame({ type: "opened", conversationId: 15, kind: "agent", requestId: "r1" })?.step).toBe("wait");
		expect(focus.frame(snapshot(15))).toEqual({ step: "ready", conversationId: 15 });
		expect(await settles(switched)).toBe(true);
		expect(focus.conversationId).toBe(15);
		// A line typed while the switch was under way is for the chat switched to.
		expect(focus.stale(ticket)).toBe(false);
	});

	it("doesn't send lines queued behind a switch that failed, which would land in Main", async () => {
		// `/chat 999`, then "yes": the server says why, shows the main chat, and "yes" must not confirm Main's proposal.
		const focus = inWriter();
		const queued = focus.ticket();
		const switched = focus.open(gateFor({ id: 999 }, "r1", true));
		expect(focus.frame({ type: "error", requestId: "r1", message: "can't open that chat (unknown conversation); showing the main chat" })).toEqual({ step: "fail", reason: "can't open that chat (unknown conversation); showing the main chat" });
		expect(focus.frame({ type: "opened", conversationId: 1, kind: "main", requestId: "r1" })).toBeUndefined();
		expect(await settles(switched)).toBe(false);
		focus.frame(snapshot(1));
		expect(await settles(switched)).toBe(true);
		expect(focus.conversationId).toBe(1);
		expect(focus.stale(queued)).toBe(true);
		// A line typed after the failure goes to the main chat the prompt now names.
		expect(focus.stale(focus.ticket())).toBe(false);
	});

	it("waits for the main chat's own `opened` on /main, not the snapshot of it any frame brings", async () => {
		const focus = inWriter();
		const switched = focus.open(gateFor("main", "r1", true));
		expect(focus.frame(snapshot(1))?.step).toBe("wait");
		expect(focus.frame({ type: "opened", conversationId: 1, kind: "main", requestId: "r1" })?.step).toBe("wait");
		expect(focus.frame(snapshot(1))).toEqual({ step: "ready", conversationId: 1 });
		expect(await settles(switched)).toBe(true);
	});

	it("fails a switch to a chat deleted as it opens, and a new chat the server won't make", () => {
		const focus = inWriter();
		const ticket = focus.ticket();
		focus.open(gateFor({ id: 15 }, "r1", true));
		// As src/clients.ts attach sends it: the chat is gone between `open` and its stream.
		expect(focus.frame({ type: "error", message: "that chat is gone (unknown conversation); showing the main chat" })?.step).toBe("wait");
		expect(focus.frame({ type: "opened", conversationId: 1, kind: "main", requestId: "r1" })).toEqual({ step: "fail", reason: "that chat is gone (unknown conversation); showing the main chat" });
		focus.frame(snapshot(1));
		expect(focus.stale(ticket)).toBe(true);
		const next = focus.ticket();
		focus.open(gateFor({ new: "temp" }, "r2", true));
		expect(focus.frame({ type: "error", requestId: "r2", message: "can't open that chat (no); showing the main chat" })?.step).toBe("fail");
		expect(focus.stale(next)).toBe(true);
	});

	it("doesn't send lines typed before the server moved the socket off a deleted chat", () => {
		const focus = inWriter();
		const typed = focus.ticket();
		// Writer is deleted while shown (src/clients.ts evict): an error, `opened` for the main chat (no requestId) and its snapshot.
		expect(focus.frame({ type: "error", message: "that chat was deleted; showing the main chat" })).toBeUndefined();
		expect(focus.frame({ type: "opened", conversationId: 1, kind: "main" })).toBeUndefined();
		expect(focus.conversationId).toBe(12);
		focus.frame(snapshot(1));
		expect(focus.conversationId).toBe(1);
		expect(focus.stale(typed)).toBe(true);
		// A resync of the chat shown moves nothing.
		const now = focus.ticket();
		focus.frame(snapshot(1));
		expect(focus.stale(now)).toBe(false);
	});

	it("doesn't send lines queued behind a switch that failed before it was asked of the server", async () => {
		// From Main: `/agent Writr`, then "approve" queued behind it. The lookup throws before any `open`, and "approve"
		// must not confirm Main's pending job. So too a bad id, a missing name, and GET /agents failing.
		const failures: [string, () => Promise<void>][] = [
			["lookup", async () => void resolveAgent("Writr", [writer])],
			["validation", async () => void chatTarget("0")],
			["usage", async () => Promise.reject(new Error("usage: /agent <name>"))],
			["http", async () => Promise.reject(new Error("/agents: 500 oops"))],
		];
		for (const [what, run] of failures) {
			const focus = new ChatFocus(gateFor("main", "r0", false));
			focus.frame(snapshot(1));
			const queued = focus.ticket();
			await expect(focus.switching(run), what).rejects.toThrow();
			expect(focus.conversationId, what).toBe(1);
			expect(focus.stale(queued), what).toBe(true);
			expect(focus.stale(focus.ticket()), what).toBe(false);
		}
		// One that opens keeps the lines behind it, for the chat it opened.
		const focus = new ChatFocus(gateFor("main", "r0", false));
		focus.frame(snapshot(1));
		const queued = focus.ticket();
		const switched = focus.switching(async () => {
			const agent = resolveAgent("writer", [writer]);
			const open = focus.open(gateFor({ id: agent.conversationId }, "r1", true));
			focus.frame({ type: "opened", conversationId: 12, kind: "agent", requestId: "r1" });
			focus.frame(snapshot(12));
			await open;
		});
		await switched;
		expect(focus.conversationId).toBe(12);
		expect(focus.stale(queued)).toBe(false);
	});

	it("doesn't send a line half typed in Writer when Writer is deleted under it, once Enter is pressed in Main", async () => {
		const focus = inWriter();
		const input = new PassThrough();
		const rl = createInterface({ input, terminal: false });
		focus.composing = composing(rl, input);
		const lines: { text: string; stale: boolean }[] = [];
		rl.on("line", (text) => lines.push({ text, stale: focus.stale(focus.ticket()) }));
		const tick = () => new Promise((resolve) => setImmediate(resolve));
		input.write("appr");
		await tick();
		input.write("ove");
		await tick();
		// Writer is deleted elsewhere: the server falls back to the main chat.
		focus.frame({ type: "error", message: "that chat was deleted; showing the main chat" });
		focus.frame({ type: "opened", conversationId: 1, kind: "main" });
		focus.frame(snapshot(1));
		expect(focus.conversationId).toBe(1);
		input.write("\nhello\n");
		await tick();
		// "approve" was begun in Writer; "hello" was typed in Main and goes there.
		expect(lines).toEqual([
			{ text: "approve", stale: true },
			{ text: "hello", stale: false },
		]);
		// With nothing half typed, a move strands only lines entered before it; the next one goes to the chat shown.
		const next = focus.ticket();
		focus.frame(snapshot(12));
		expect(focus.conversationId).toBe(12);
		expect(focus.stale(next)).toBe(true);
		expect(focus.stale(focus.ticket())).toBe(false);
		rl.close();
	});

	/** "appr" typed, then `moved` (the server refusing a chat), then "ove", Enter, and "hello" typed in the chat shown. */
	const draftAcross = async (focus: ChatFocus, moved: () => void) => {
		const input = new PassThrough();
		const rl = createInterface({ input, terminal: false });
		focus.composing = composing(rl, input);
		const lines: { text: string; stale: boolean }[] = [];
		rl.on("line", (text) => lines.push({ text, stale: focus.stale(focus.ticket()) }));
		const tick = () => new Promise((resolve) => setImmediate(resolve));
		input.write("appr");
		await tick();
		moved();
		input.write("ove\nhello\n");
		await tick();
		rl.close();
		return lines;
	};

	it("doesn't send a line half typed during a switch the server refused, once Enter is pressed in Main", async () => {
		// `/chat 999`, then "approve" begun while it opens: the server refuses and shows the main chat.
		const focus = inWriter();
		const switched = focus.open(gateFor({ id: 999 }, "r1", true));
		const lines = await draftAcross(focus, () => {
			focus.frame({ type: "error", requestId: "r1", message: "can't open that chat (unknown conversation); showing the main chat" });
			focus.frame({ type: "opened", conversationId: 1, kind: "main", requestId: "r1" });
			focus.frame(snapshot(1));
		});
		expect(await settles(switched)).toBe(true);
		expect(focus.conversationId).toBe(1);
		expect(lines).toEqual([
			{ text: "approve", stale: true },
			{ text: "hello", stale: false },
		]);
	});

	it("doesn't send a line half typed while `--chat` opens a chat the server falls back from", async () => {
		const focus = new ChatFocus(gateFor({ id: 999 }, "r0", false));
		const lines = await draftAcross(focus, () => {
			focus.frame(snapshot(1));
			focus.frame({ type: "error", message: "can't open that chat (unknown conversation); showing the main chat" });
			focus.frame({ type: "opened", conversationId: 1, kind: "main" });
			focus.frame(snapshot(1));
		});
		expect(focus.conversationId).toBe(1);
		expect(lines).toEqual([
			{ text: "approve", stale: true },
			{ text: "hello", stale: false },
		]);
	});

	it("tells a half typed line on a terminal by what readline holds", () => {
		const input = new PassThrough();
		const rl = createInterface({ input, output: new PassThrough(), terminal: true });
		const typing = composing(rl, input);
		expect(typing()).toBe(false);
		rl.write("approve");
		expect(typing()).toBe(true);
		rl.close();
	});
});

describe("the live printer", () => {
	const plain = (text: string) => text;
	const printer = () => {
		let printed = "";
		return { printed: () => printed, printer: new LivePrinter({ write: (text) => (printed += text), bold: plain, dim: plain, amber: plain, red: plain }) };
	};
	const snapshot = (conversationId: number, live?: string) => ({
		type: "snapshot",
		conversationId,
		snapshot: { type: "snapshot", entries: [], ...(live === undefined ? {} : { generation: { message: { role: "assistant", content: [{ type: "text", text: live }] } } }) },
		truncated: 0,
		runners: [],
		choices: [],
	});
	const start = { type: "message_start", message: { role: "assistant", content: [] } };
	const block = { type: "message_update", changes: [{ type: "text_start", contentIndex: 0, block: { type: "text", text: "" } }] };
	const delta = (text: string) => ({ type: "message_update", changes: [{ type: "text_delta", contentIndex: 0, delta: text }] });
	const opened = (state: any, conversationId: number) => reduce(state, { type: "opened", conversationId, kind: conversationId === 1 ? "main" : "agent", title: "" });

	it("prints the next chat's answer whole after a switch made while the last one streamed", () => {
		const { printed, printer: live } = printer();
		let state = reduce(emptyState(), snapshot(1));
		live.shown(state);
		for (const event of [start, block, delta("m".repeat(100))]) state = live.event(state, event);
		// Switched to Writer before Main's answer ended.
		state = reduce(opened(state, 12), snapshot(12));
		live.shown(state);
		const before = printed().length;
		for (const event of [start, block, delta("Writer's short answer")]) state = live.event(state, event);
		expect(printed().slice(before)).toBe("\nWriter's short answer");
	});

	it("counts the live answer a snapshot printed, so only what streams after it prints", () => {
		const { printed, printer: live } = printer();
		let state = reduce(opened(emptyState(), 12), snapshot(12, "Half an"));
		live.shown(state);
		state = live.event(state, delta(" answer"));
		expect(printed()).toBe(" answer");
	});

	it("prints what streamed during a resync's gap", () => {
		const { printed, printer: live } = printer();
		let state = reduce(emptyState(), snapshot(1));
		live.shown(state);
		for (const event of [start, block, delta("Hello")]) state = live.event(state, event);
		state = reduce(state, snapshot(1, "Hello there"));
		live.resynced(state);
		expect(printed()).toBe("\nHello there");
	});

	it("prints the rest of an answer that finished during a resync's gap, and an answer begun in it whole", () => {
		const answer = (text: string, timestamp: number) => ({ role: "assistant", content: [{ type: "text", text }], timestamp });
		const resync = (entries: any[], live?: any) => ({ ...snapshot(1), snapshot: { type: "snapshot", entries, ...(live ? { generation: { message: live } } : {}) } });
		const entry = (id: number, message: any) => ({ id, kind: "pi.assistant", model: [message] });
		const begin = (timestamp: number) => ({ type: "message_start", message: { role: "assistant", content: [], timestamp } });

		const { printed, printer: live } = printer();
		let state = reduce(emptyState(), snapshot(1));
		live.shown(state);
		for (const event of [begin(100), block, delta("Hello")]) state = live.event(state, event);
		// The answer ended in the gap: it is committed, and nothing is live.
		state = reduce(state, resync([entry(7, answer("Hello there", 100))]));
		live.resynced(state);
		expect(printed()).toBe("\nHello there");

		// The answer ended, and the next run's began, in the gap: the rest of the first, then the second whole.
		const two = printer();
		state = reduce(emptyState(), snapshot(1));
		two.printer.shown(state);
		for (const event of [begin(100), block, delta("Hello")]) state = two.printer.event(state, event);
		state = reduce(state, resync([entry(7, answer("Hello there", 100))], answer("Next", 200)));
		two.printer.resynced(state);
		expect(two.printed()).toBe("\nHello there\n\nNext");
		state = two.printer.event(state, delta(" one"));
		expect(two.printed()).toBe("\nHello there\n\nNext one");
	});

	it("prints an answer begun and ended in a resync's gap, and what else was committed there, once", () => {
		const answer = (text: string, timestamp: number) => ({ role: "assistant", content: [{ type: "text", text }], timestamp });
		const resync = (entries: any[]) => ({ ...snapshot(1), snapshot: { type: "snapshot", entries } });
		const asked = { id: 3, kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: "Earlier" }] }] };
		const { printed, printer: live } = printer();
		// Idle, with one message already shown.
		let state = reduce(emptyState(), resync([asked]));
		live.shown(state);
		// In the gap: the app sends a message and the whole answer to it is committed; nothing is live.
		const sent = { id: 4, kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: "From the app" }] }] };
		state = reduce(state, resync([asked, sent, { id: 5, kind: "pi.assistant", model: [answer("Whole", 100)] }]));
		live.resynced(state);
		expect(printed()).toBe("\nyou  From the app\n\nWhole\n");
		// The same snapshot again prints nothing more.
		live.resynced(state);
		expect(printed()).toBe("\nyou  From the app\n\nWhole\n");
	});

	it("doesn't print again on a resync what streamed and ended before it", () => {
		const { printed, printer: live } = printer();
		let state = reduce(emptyState(), snapshot(1));
		live.shown(state);
		const begin = { type: "message_start", message: { role: "assistant", content: [], timestamp: 100 } };
		for (const event of [begin, block, delta("Done")]) state = live.event(state, event);
		const entry = { id: 6, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "Done" }], timestamp: 100 }] };
		state = live.event(state, { type: "message_end", message: entry.model[0], entry });
		const before = printed();
		live.resynced(reduce(state, { ...snapshot(1), snapshot: { type: "snapshot", entries: [entry] } }));
		expect(printed()).toBe(before);
	});
});

describe("printing the transcript", () => {
	const plain = (text: string) => text;
	const style = { bold: plain, dim: plain, amber: plain, red: plain };

	it("shows a request from Main by its sender and pi-term's notices in an agent's history", () => {
		expect(itemText({ kind: "agent-message", id: 3, name: "Main", text: "Draft the intro" }, style)).toBe("\nfrom Main  Draft the intro");
		expect(itemText({ kind: "notice", id: 4, text: "Skipped a scheduled run: over today's limit" }, style)).toBe("\nSkipped a scheduled run: over today's limit");
		expect(itemText({ kind: "user", id: 5, text: "hi" }, style)).toBe("\nyou  hi");
	});

	it("prints them from the entries an agent's chat holds", () => {
		const opened = reduce(emptyState(), { type: "opened", conversationId: 12, kind: "agent", title: "Writer" });
		const state = reduce(opened, {
			type: "snapshot",
			conversationId: 12,
			snapshot: { type: "snapshot", entries: [{ id: 1, kind: "pt.agent-notice", data: { text: "Paused: over today's limit" } }] },
			truncated: 0,
			runners: [],
			choices: [],
		});
		expect(transcript(state).map((item: any) => itemText(item, style))).toEqual(["\nPaused: over today's limit"]);
	});
});
