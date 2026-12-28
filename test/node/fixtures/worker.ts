/** The real Worker for test/node/pt-login-e2e.test.ts, with a model that answers by itself: `wrangler dev`'s main file. */
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { setAgentDepsFactory } from "../../../src/agent-do.ts";

export { AgentDO, StorageProbeDO, default } from "../../../src/index.ts";

setAgentDepsFactory(() => {
	const models = createModels();
	const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
	faux.setResponses(Array.from({ length: 50 }, () => fauxAssistantMessage("Hello from the agent.")));
	models.setProvider(faux.provider);
	return { models, model: { provider: "faux", modelId: "chat" }, cloud: { start: async () => {}, touch: async () => {} } };
});
