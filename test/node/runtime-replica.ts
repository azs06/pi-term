import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { runtimeServer } from "../../scripts/agent-runtime.ts";
import { MODEL } from "../../src/runtime/protocol.ts";

// Separate heaps, no shared replay map or credentials. Only the first replica proposes work.
const fake = fauxProvider({ api: "replica-test", provider: "anthropic", models: [{ id: MODEL }] });
fake.setResponses([process.argv[2] === "first" ?
	fauxAssistantMessage([fauxToolCall("remind", { action: "list" }, { id: "a" })], { stopReason: "toolUse" }) :
	fauxAssistantMessage("Recovered on another replica.")]);
const server = runtimeServer("runtime-test".repeat(4), "fake", fake.provider);
server.listen(0, "127.0.0.1", () => {
	const address = server.address();
	if (address && typeof address !== "string") process.send!(address.port);
});
process.on("disconnect", () => {
	server.close();
	server.closeAllConnections();
});
