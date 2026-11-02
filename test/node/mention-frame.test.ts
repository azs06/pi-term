import { expect, it } from "vitest";
import { mentionedAgents } from "../../src/clients.ts";

// A submit's tagged agents (src/agents/mentions.ts): only ids, each once, three at most (the rest counted, to be told); anything else is ignored.

it("takes only agent ids from a frame, each once, three at most", () => {
	expect(mentionedAgents({ agents: ["a1", "a1", "Main", 5, "a2", "a3", "a4", "a5"] })).toEqual({ agents: ["a1", "a2", "a3"], over: 2 });
	expect(mentionedAgents({ agents: ["a1", "a1"] })).toEqual({ agents: ["a1"], over: 0 });
	expect(mentionedAgents({ agents: ["main", "Main", "mainx"] })).toEqual({ agents: ["main"], over: 0 });
	expect(mentionedAgents(undefined)).toEqual({ agents: [], over: 0 });
	expect(mentionedAgents({ agents: "a1" })).toEqual({ agents: [], over: 0 });
});
