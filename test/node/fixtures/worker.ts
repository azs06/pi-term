/**
 * The real Worker for the end-to-end tests, with a model that answers by itself: `wrangler dev`'s main file. A message
 * like `bash {"command": "id"}` is a tool to call; its result is the answer.
 */
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { setAgentDepsFactory } from "../../../src/agent-do.ts";

export { AgentDO, StorageProbeDO, WorkspaceDO, default } from "../../../src/index.ts";

setAgentDepsFactory(() => {
	const models = createModels();
	const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
	const answer = (messages: readonly { role: string; content: unknown }[]) => {
		const last = messages.at(-1);
		const text = typeof last?.content === "string" ? last.content : (last?.content as { text?: string }[] | undefined)?.map((part) => part.text ?? "").join("\n") ?? "";
		if (last?.role === "toolResult") return fauxAssistantMessage(`Result: ${text}`);
		const [, name, args] = /^(bash|read|write|use_machine) (\{.*\})$/m.exec(text) ?? [];
		return name === undefined ? fauxAssistantMessage("Hello from the agent.") : fauxAssistantMessage([fauxToolCall(name, JSON.parse(args!))], { stopReason: "toolUse" });
	};
	faux.setResponses(Array.from({ length: 50 }, () => ({ messages }) => answer(messages as never)));
	models.setProvider(faux.provider);
	return { models, model: { provider: "faux", modelId: "chat" }, cloud: { start: async () => {}, touch: async () => {} } };
});
