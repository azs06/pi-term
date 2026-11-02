import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createProvider } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";

/**
 * OpenAI's models with the user's API key (the Worker secret OPENAI_API_KEY), billed to their OpenAI credit. Not the
 * `openai` provider: that id is the ChatGPT subscription relayed through the Mac, whose calls the Usage view counts as
 * free, so these are `openai-api` throughout (registry, transcripts, usage). Only the API key is taken from pi-ai's
 * provider, never its ChatGPT sign-in. A chat switched between the two is a different provider to pi-ai: earlier
 * replies go over as plain text, without their reasoning.
 */
export const OPENAI_API_PROVIDER = "openai-api";

export function openaiApiProvider(): Provider<Api> {
	return createProvider({
		id: OPENAI_API_PROVIDER,
		name: "OpenAI API",
		baseUrl: "https://api.openai.com/v1",
		auth: { apiKey: openaiProvider().auth.apiKey },
		// createProvider keeps each model's own provider, and replies are stamped with it.
		models: Object.values(OPENAI_MODELS).map((model) => ({ ...model, provider: OPENAI_API_PROVIDER }) as Model<Api>),
		api: openAIResponsesApi(),
	}) as unknown as Provider<Api>;
}
