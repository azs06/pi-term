import { expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { groupTools, toolGroupSummary } from "../public/app/state.js";

const tool = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ kind: "tool", id, name, status: "done", ...extra });

it("summarizes a burst of tool calls in one line", () => {
	expect(toolGroupSummary([tool("1", "bash"), tool("2", "bash"), tool("3", "read"), tool("4", "github_api")])).toBe("Ran 2 commands, read 1 file, used github_api");
	expect(toolGroupSummary([tool("1", "web_search"), tool("2", "web_fetch", { isError: true })])).toBe("1 web search, read 1 web page · 1 failed");
});

it("says it in the present while the burst is still going", () => {
	expect(toolGroupSummary([tool("1", "bash"), tool("2", "read", { status: "running" }), tool("3", "github_api")], true)).toBe("Running 1 command, reading 1 file, using github_api");
	expect(toolGroupSummary([tool("1", "grep"), tool("2", "grep"), tool("3", "edit", { isError: true })], true)).toBe("Editing 1 file, searching files 2 times · 1 failed");
});

it("folds consecutive tool calls into groups between the prose", () => {
	const items = [
		{ kind: "user", id: "u" },
		tool("a", "bash"),
		tool("b", "read", { status: "running" }),
		{ kind: "assistant", id: "t" },
		tool("c", "edit"),
	];
	const grouped = groupTools(items);
	expect(grouped.map((g: { kind: string }) => g.kind)).toEqual(["user", "tools", "assistant", "tools"]);
	expect(grouped[1]).toMatchObject({ id: "group:a", summary: "Running 1 command, reading 1 file", active: true, failed: false });
	expect(grouped[3]).toMatchObject({ summary: "Edited 1 file", active: false });
});
