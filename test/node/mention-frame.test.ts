import { expect, it } from "vitest";
import { mentionedAgents } from "../../src/clients.ts";

// A submit's tagged agents (src/agents/mentions.ts): only ids, each once, three at most; anything else is ignored.

it("takes only agent ids from a frame, each once, three at most", () => {
	expect(mentionedAgents({ agents: ["a1", "a1", "main", 5, "a2", "a3", "a4"] })).toEqual(["a1", "a2", "a3"]);
	expect(mentionedAgents(undefined)).toEqual([]);
	expect(mentionedAgents({ agents: "a1" })).toEqual([]);
});
