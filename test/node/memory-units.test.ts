import { expect, it } from "vitest";
import { capText, entryToMessages } from "../../src/memory/log.ts";
import { mergeSystemMessages, rewriteRequest } from "../../src/memory/extension.ts";
import { cutBytes, snippet } from "../../src/memory/memory.ts";
import { compactRequest, SCALE } from "../../src/memory/prompts.ts";
import { bytes } from "../../src/memory/view.ts";

it("SCALE is exactly 512 UTF-8 bytes", () => {
	expect(bytes(SCALE)).toBe(512);
});

it("asks the compactor for one stretch, tagged apart from its context", () => {
	const text = (stretch: Parameters<typeof compactRequest>[0]) =>
		(compactRequest(stretch, "<chat>\nolder\n</chat>", 512)[0].content as { text: string }[]).map((block) => block.text);
	const [chat, leaf] = text("user: a long message");
	expect(chat).toBe("<chat>\nolder\n</chat>");
	expect(leaf).toContain(SCALE);
	expect(leaf).toMatch(/Compress this message .*\n<stretch>\nuser: a long message\n<\/stretch>$/);
	// Merge lines are one line each, however they were stored.
	expect(text(["user: a\nb", "talk: c"])[1]).toMatch(/Merge these two lines .*\n<stretch>\nuser: a b\ntalk: c\n<\/stretch>$/);
});

it("shows a recall hit on one line, cut around the first word found", () => {
	expect(snippet("short\n\nmessage", ["x"])).toBe("short message");
	const long = `${"a".repeat(500)} the Needle here ${"b".repeat(500)}`;
	const cut = snippet(long, ["missing", "needle"]);
	expect(cut).toMatch(/^…a+ the Needle here b+…$/);
	expect(cut.length).toBeLessThanOrEqual(402);
	// Case is folded for ASCII only, so a letter that grows when lowered (İ) doesn't shift the cut.
	const turkish = `${"İ".repeat(450)} needle ${"b".repeat(300)}`;
	expect(snippet(turkish, ["NEEDLE"])).toContain("needle");
	// No word found (a kind or date listing): the start.
	expect(snippet(long, [])).toMatch(/^a+…$/);
});

it("records a recall's result only as a note, like a zoom's", () => {
	const entry = { kind: "pi.tool-result", model: [{ role: "toolResult", toolName: "recall", content: [{ type: "text", text: "0+1|user: secret words" }] }] };
	expect(entryToMessages(entry as never)).toEqual([{ kind: "echo", text: "(recall output: messages already in memory)" }]);
});

it("cuts at a byte limit without splitting a character", () => {
	expect(cutBytes("abcdef", 3)).toBe("abc");
	const cut = cutBytes("aé€😀", 5); // 1 + 2 + 3 + 4 bytes
	expect(bytes(cut)).toBeLessThanOrEqual(5);
	expect(cut).toBe("aé");
	expect(cut).not.toContain("�");
});

it("maps entries to log messages, dropping thinking and capping tool output", () => {
	const assistant = {
		id: 7,
		kind: "pi.assistant",
		model: [
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "secret reasoning" },
					{ type: "text", text: "Let me check." },
					{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
					{ type: "text", text: "Done." },
				],
			},
		],
	};
	expect(entryToMessages(assistant as never)).toEqual([
		{ kind: "talk", text: "Let me check." },
		{ kind: "tool", text: 'bash {"command":"ls"}' },
		{ kind: "talk", text: "Done." },
	]);
	const result = { id: 8, kind: "pi.tool-result", model: [{ role: "toolResult", isError: true, content: [{ type: "text", text: "boom" }] }] };
	expect(entryToMessages(result as never)).toEqual([{ kind: "echo", text: "(failed) boom" }]);
	expect(entryToMessages({ id: 9, kind: "pi.system", model: [{ role: "system", content: "x" }] } as never)).toEqual([]);
	const capped = capText("a".repeat(40_000));
	expect(capped.length).toBeLessThan(30_100);
	expect(capped).toContain("characters cut");
});

it("merges system messages: sections replaced by name or removed, tools added and removed", () => {
	const tool = (name: string) => ({ name, description: name, parameters: { type: "object" } });
	const merged = mergeSystemMessages([
		{ role: "system", content: "", sections: { a: "A1", b: "B1" }, toolsAdded: [tool("read"), tool("bash")], timestamp: 1 },
		{ role: "system", content: "", sections: { a: "A2", c: "C1" }, toolsRemoved: [{ name: "read" }], timestamp: 2 },
		{ role: "system", content: "", sections: { b: null }, toolsAdded: [tool("zoom")], timestamp: 3 },
	] as never);
	expect(merged?.sections).toEqual({ a: "A2", c: "C1" });
	expect(merged?.toolsAdded?.map((t) => t.name)).toEqual(["bash", "zoom"]);
	expect(merged?.timestamp).toBe(1);
});

it("keeps a tool a message removes and adds again: that redefines it (a deploy that adds a tool re-sends the set)", () => {
	const tool = (name: string) => ({ name, description: name, parameters: { type: "object" } });
	const names = (list: string[]) => list.map(tool);
	// The pattern the live conversation holds: each deploy that changed the tool set re-declared every tool.
	const merged = mergeSystemMessages([
		{ role: "system", content: "", toolsAdded: names(["read", "write", "edit", "bash"]), timestamp: 1 },
		{ role: "system", content: "", toolsAdded: names(["zoom", "date"]), timestamp: 2 },
		{
			role: "system",
			content: "",
			toolsAdded: names(["read", "write", "edit", "bash", "web_search", "web_fetch", "zoom", "date"]),
			toolsRemoved: ["read", "write", "edit", "bash", "zoom", "date"].map((name) => ({ name })),
			timestamp: 3,
		},
		{ role: "system", content: "", toolsAdded: names(["github_pr"]), timestamp: 4 },
	] as never);
	expect(merged?.toolsAdded?.map((t) => t.name).sort()).toEqual(["bash", "date", "edit", "github_pr", "read", "web_fetch", "web_search", "write", "zoom"]);
});

it("rewrites a request to [system] [view + first message] [rest of the run]", () => {
	const messages = [
		{ role: "system", content: "", sections: { s: "S" }, timestamp: 1 },
		{ role: "user", content: "old question", timestamp: 2 },
		{ role: "assistant", content: [{ type: "text", text: "old answer" }], timestamp: 3 },
		{ role: "user", content: "new question", timestamp: 4 },
		{ role: "assistant", content: [{ type: "toolCall", id: "t", name: "date", arguments: { id: 0 } }], timestamp: 5 },
		{ role: "toolResult", toolCallId: "t", content: [{ type: "text", text: "today" }], timestamp: 6 },
	];
	const out = rewriteRequest(messages as never, 3, ["<chat>\nVIEW\n</chat>"]);
	expect(out.map((m) => m.role)).toEqual(["system", "user", "assistant", "toolResult"]);
	expect(out[1].content).toEqual([
		{ type: "text", text: "<chat>\nVIEW\n</chat>" },
		{ type: "text", text: "new question" },
	]);
	expect(JSON.stringify(out)).not.toContain("old");
	// A folded view comes in two blocks, the settled lines first.
	const split = rewriteRequest(messages as never, 3, ["<chat>\nOLD\n", "NEW\n</chat>"]);
	expect(split[1].content).toEqual([
		{ type: "text", text: "<chat>\nOLD\n" },
		{ type: "text", text: "NEW\n</chat>" },
		{ type: "text", text: "new question" },
	]);
});

it("records zoom results as a note, not a copy of what memory already holds", () => {
	const result = { id: 4, kind: "pi.tool-result", model: [{ role: "toolResult", toolName: "zoom", content: [{ type: "text", text: "0+0|user: my words" }] }] };
	expect(entryToMessages(result as never)).toEqual([{ kind: "echo", text: "(zoom output: lines already in memory)" }]);
});

import { locateRunStart } from "../../src/memory/extension.ts";

it("places the run start by entry position, not by timestamp alone", () => {
	const q1 = { role: "user", content: "first question", timestamp: 1000 };
	const q2 = { role: "user", content: "second question", timestamp: 1000 }; // same millisecond
	const messages = [{ role: "system", timestamp: 1 }, q1, { role: "assistant", timestamp: 1000 }, q2];
	expect(locateRunStart(messages, 3, q2)).toBe(3);
	// Position off (e.g. reordered tool results): a single exact match is still accepted.
	expect(locateRunStart(messages, 2, q2)).toBe(3);
	// Ambiguous: two identical messages in the same millisecond, and the position does not confirm either.
	const twin = { ...q2 };
	expect(locateRunStart([...messages, twin], 0, q2)).toBeUndefined();
});
