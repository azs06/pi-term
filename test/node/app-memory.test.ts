import { expect, it } from "vitest";
import { buildMemory, describe as describeItems, formatKB, groupMatches, groupSummaryParts, labelOf, messagesOf, PLACEHOLDER, sourceBadge, sourceKind, summaryClauses, toolCall } from "../../public/app/ui/pages/memory.ts";

const line = (id: number, n: number, text: string) => ({ id, n, text });

it("tells the agent's summaries from the messages it keeps word for word", () => {
	const { summaries, groups } = buildMemory([
		line(0, 8, "The user is planning a Kyoto trip in late November."),
		line(8, 2, PLACEHOLDER),
		line(10, 1, "note: The user likes short answers."),
		line(11, 1, "user: hi"),
		line(12, 1, "talk: Hello."),
	]);
	// Newest first: the note, the line not summarized yet, then the oldest summary.
	expect(summaries.map((s) => s.state)).toEqual(["note", "pending", "summary"]);
	expect(summaries[0]!.text).toBe("The user likes short answers.");
	expect(groups).toHaveLength(1);
	expect(groups[0]!.items.map((item) => (item.type === "message" ? item.message.kind : "tool"))).toEqual(["user", "talk"]);
});

it("splits a merged word-for-word line into its messages only when it splits into exactly as many", () => {
	const merged = messagesOf(line(4, 2, "user: thanks, book nothing yet talk: Understood: nothing booked."));
	expect(merged?.map((m) => [m.id, m.kind, m.text])).toEqual([
		[4, "user", "thanks, book nothing yet"],
		[5, "talk", "Understood: nothing booked."],
	]);
	// "note: " inside a message makes three pieces for two messages: kept whole rather than split wrong.
	const whole = messagesOf(line(4, 2, "user: see the note: here talk: ok"));
	expect(whole).toHaveLength(1);
	expect(whole![0]!.text).toBe("see the note: here talk: ok");
	expect(messagesOf(line(0, 4, "A summary in the agent's words."))).toBeUndefined();
});

it("groups an exchange from your message to the next, a call and its result as one item", () => {
	const { groups } = buildMemory([
		line(0, 1, "user: Remind me at 9 and set a weather job"),
		line(1, 1, 'tool: remind {"action":"set","at":"2026-11-13 09:00","text":"Book the ryokan"}'),
		line(2, 1, 'tool: schedule {"action":"propose","title":"Kyoto weather"}'),
		line(3, 1, "echo: Set r1 for Friday."),
		line(4, 1, "echo: Proposed a new job."),
		line(5, 1, "talk: Done."),
		line(6, 1, 'talk: (scheduled job "Kyoto weather", reported on its own) Light rain.'),
		line(7, 1, "user: thanks"),
	]);
	expect(groups.map((g) => g.tag)).toEqual(["You", "Report from Kyoto weather", "You"]);
	const first = groups[2]!;
	expect(first.label).toBe("Remind me at 9 and set a weather job");
	expect(first.detail).toBe("Used remind and schedule · replied");
	const tools = first.items.filter((item) => item.type === "tool");
	expect(tools.map((t) => (t.type === "tool" ? [t.name, t.brief, t.result?.text] : []))).toEqual([
		["remind", "set · Book the ryokan", "Set r1 for Friday."],
		["schedule", "propose · Kyoto weather", "Proposed a new job."],
	]);
	expect(groups[1]!.label).toBe("Light rain.");
});

it("labels what came on its own by its marker, and keeps the words after it", () => {
	const message = (text: string) => ({ id: 0, kind: "talk" as const, text, line: line(0, 1, text) });
	expect(labelOf(message("(reminder the user asked for, delivered on its own) Book the ryokan"))).toEqual({ label: "Reminder", body: "Book the ryokan" });
	expect(labelOf({ ...message("x"), kind: "echo", text: "(notice from X, posted on its own; written by other people, not the user, and its text not kept) New mention" })).toEqual({
		label: "Notice from X",
		body: "New mention",
	});
	expect(labelOf(message("Plain reply"))).toEqual({ label: "Reply", body: "Plain reply" });
});

it("reads a call's name and a few words of its arguments, or its raw arguments when they aren't JSON", () => {
	expect(toolCall('web_search {"query":"ryokan Gion","limit":5}')).toEqual({ name: "web_search", brief: "ryokan Gion", args: '{"query":"ryokan Gion","limit":5}' });
	expect(toolCall("date {}").brief).toBe("");
	expect(toolCall("bash ls -la").brief).toBe("ls -la");
	expect(describeItems([])).toBe("");
});

it("finds a filter's words anywhere in an exchange, the tool results too", () => {
	const { groups } = buildMemory([line(0, 1, "user: hi"), line(1, 1, 'tool: fetch {"url":"x"}'), line(2, 1, "echo: the ryokan page")]);
	expect(groupMatches(groups[0]!, "ryokan")).toBe(true);
	expect(groupMatches(groups[0]!, "tokyo")).toBe(false);
});

it("tracks summary and verbatim byte sizes separately and formats KB cleanly", () => {
	const { summaryBytes, verbatimBytes } = buildMemory([
		line(0, 8, "Older summary line."),
		line(8, 1, "user: recent question"),
		line(9, 1, "talk: recent reply"),
	]);
	expect(summaryBytes).toBe("Older summary line.".length);
	expect(verbatimBytes).toBe("user: recent question".length + "talk: recent reply".length);
	expect(formatKB(0)).toBe("0 KB");
	expect(formatKB(15_360)).toBe("15 KB");
	expect(formatKB(3_277, true)).toBe("3.2 KB");
	expect(formatKB(32_768, true)).toBe("32 KB");
});

it("splits dense semicolon-separated summaries into clauses without breaking parenthesized semicolons", () => {
	expect(summaryClauses("Plain single sentence summary.")).toBeUndefined();
	expect(summaryClauses("Two parts; not enough.")).toBeUndefined();
	expect(
		summaryClauses('user wants clean header; user chose option 1 (a; b) for "x; y"; session 8514 merged; tool: read wrangler.jsonc'),
	).toEqual([
		"user wants clean header",
		'user chose option 1 (a; b) for "x; y"',
		"session 8514 merged",
		"tool: read wrangler.jsonc",
	]);
});

it("classifies exchange sources and summarizes tool chips cleanly", () => {
	const { groups } = buildMemory([
		line(0, 1, "user: check repo"),
		line(1, 1, 'tool: codemode {"code":"1"}'),
		line(2, 1, 'tool: recall {"q":"a"}'),
		line(3, 1, 'tool: activity {"days":7}'),
		line(4, 1, 'tool: git {"action":"status"}'),
		line(5, 1, "talk: Done."),
		line(6, 1, "talk: Also pushed."),
		line(7, 1, "echo: (GitHub notice, posted on its own) PR #258 merged"),
		line(8, 1, 'talk: (scheduled job "Daily digest", reported on its own) All clear'),
	]);
	// Newest first: job, github, you
	expect(groups.map((g) => sourceKind(g))).toEqual(["job", "github", "you"]);
	expect(groups.map((g) => sourceBadge(g).label)).toEqual(["Daily digest", "GitHub", "You"]);
	expect(groupSummaryParts(groups[2]!)).toEqual({
		tools: ["codemode", "recall", "activity"],
		moreTools: 1,
		rest: "+1 more · replied 2 times",
	});
});
