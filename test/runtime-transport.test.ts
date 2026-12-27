import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { remoteGeneration } from "../src/runtime/client.ts";
import { MODEL } from "../src/runtime/protocol.ts";

it("constructs a streaming request accepted by workerd and refuses redirects", async () => {
	const { provider } = fauxProvider({ provider: "anthropic", models: [{ id: MODEL }] });
	const model = provider.getModels()[0]!;
	const requests: Request[] = [];
	const runtime = {
		origin: "https://runtime.invalid", token: "t".repeat(32),
		fetch: (async (url, init) => {
			// workerd validates redirect modes here, even when Node accepts them.
			requests.push(new Request(url, init));
			return Response.redirect("https://elsewhere.invalid", 307);
		}) as typeof fetch,
	};
	const result = await remoteGeneration(runtime, model, { messages: [{ role: "user", content: "Hello", timestamp: 1 }] }, {}).result();
	expect(requests).toHaveLength(1);
	expect(requests[0]!.redirect).toBe("manual");
	expect(new TextDecoder().decode(await requests[0]!.arrayBuffer())).toContain("Hello");
	expect(result.stopReason).toBe("error");
});
