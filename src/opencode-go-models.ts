import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createProvider } from "@earendil-works/pi-ai/models";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { OPENCODE_GO_MODELS } from "@earendil-works/pi-ai/providers/opencode-go.models";
import { withOpenCodeSessionHeader } from "@earendil-works/pi-ai/providers/opencode-headers";

/**
 * Who is calling, in the `x-opencode-client` header the pi coding agent sends beside each conversation's session id
 * (`x-opencode-session`, pi-ai's own). PiTerm's own name, not `pi`: Go asks a client to say what it is.
 */
export const OPENCODE_CLIENT = "pi-term";

/**
 * pi-ai's OpenCode Go provider (the user's subscription, Worker secret OPENCODE_API_KEY), as pi-ai builds it, with
 * every model's requests naming PiTerm as the client. The user agent (`pi (…)`) and the session header stay pi-ai's.
 */
export function opencodeGoClientProvider(): Provider<Api> {
	return createProvider({
		id: "opencode-go",
		name: "OpenCode Go",
		auth: { apiKey: opencodeGoProvider().auth.apiKey },
		models: Object.values(OPENCODE_GO_MODELS).map((model) => ({ ...model, headers: { ...model.headers, "x-opencode-client": OPENCODE_CLIENT } }) as Model<Api>),
		api: {
			"anthropic-messages": withOpenCodeSessionHeader(anthropicMessagesApi()),
			"google-generative-ai": withOpenCodeSessionHeader(googleGenerativeAIApi()),
			"openai-completions": withOpenCodeSessionHeader(openAICompletionsApi()),
			"openai-responses": withOpenCodeSessionHeader(openAIResponsesApi()),
		},
	}) as unknown as Provider<Api>;
}
