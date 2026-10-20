import { type ConversationId, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { AGENT_BRIEF_CHARS, type AgentRecord } from "./agents.ts";

/**
 * Main's `agents` tool (docs/threads.md §18.9), root only. So far its one action is `set_brief`, which answers a brief
 * request (the New agent form's "Main writes it a short brief", or settings' "Ask Main to refresh": src/agent-do.ts
 * `requestBrief`). It needs no card (§18.15, 6): settings shows the brief as Main's, with its date. The rest of the
 * actions (list, read, message, pause, resume, propose_agent, propose_edit) join it in PR 9.
 */

export type AgentsExtensionDeps = {
	readonly isRoot: (conversationId: ConversationId) => boolean;
	/** A live agent by id (Main is "main", which has no record). */
	readonly live: (agentId: string) => AgentRecord | undefined;
	/** Store a brief, dated now. */
	readonly setBrief: (agentId: string, brief: string) => void;
};

const out = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], ...(isError && { isError: true }) });

const Parameters = Type.Object({
	action: Type.Union([Type.Literal("set_brief")], { description: "set_brief: replace an agent's brief from you" }),
	agentId: Type.String({ description: "The agent's id, as the request named it" }),
	brief: Type.String({ maxLength: AGENT_BRIEF_CHARS, description: `set_brief: what the agent needs to know from your memory, plain notes, under ${AGENT_BRIEF_CHARS.toLocaleString("en-US")} characters` }),
});

export function agentsExtension(deps: AgentsExtensionDeps) {
	const agents = defineTool({
		name: "agents",
		description: `The user's dedicated agents. set_brief writes an agent's brief: what it needs from your memory for its purpose (decisions, preferences, what was tried or ruled out), and nothing else; under ${AGENT_BRIEF_CHARS.toLocaleString("en-US")} characters. It replaces the brief the agent has, and the agent sees it at its next turn. The agent can ask your memory more later with ask_main. Main chat only.`,
		parameters: Parameters,
		// A replacement: running it twice leaves the same brief.
		replay: "safe",
		async execute(args, api) {
			if (!deps.isRoot(api.conversationId)) return out("Only the main chat manages agents.", true);
			const agent = deps.live(args.agentId);
			if (agent === undefined) return out(`There is no agent ${args.agentId}.`, true);
			const brief = args.brief.trim();
			if (brief === "") return out("A brief needs some text.", true);
			if (brief.length > AGENT_BRIEF_CHARS) return out(`A brief can be at most ${AGENT_BRIEF_CHARS.toLocaleString("en-US")} characters; this one is ${brief.length.toLocaleString("en-US")}. Shorten it and send it again.`, true);
			deps.setBrief(agent.id, brief);
			return out(`Saved the brief for ${agent.name} (${brief.length} characters).`);
		},
	});
	return defineExtension({ name: "agents", tools: [agents] });
}
