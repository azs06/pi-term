import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { USER_EMAIL_HEADER } from "../src/auth.ts";
import { OWNER_EMAIL_KEY } from "../src/email/recipients.ts";
import { mintRunnerToken } from "./helpers.ts";

it("rejects requests without the bearer token", async () => {
	expect((await exports.default.fetch("https://agent/inspect")).status).toBe(401);
	const wrong = await exports.default.fetch("https://agent/inspect", { headers: { authorization: "Bearer nope" } });
	expect(wrong.status).toBe(401);
	// The sidebar's lists are data too: no token, no list.
	for (const path of ["/helpers", "/apps", "/conversations", "/conversations/2"]) expect((await exports.default.fetch(`https://agent${path}`)).status).toBe(401);
});

it("keeps connectors behind the token, but lets a sign-in come back without it", async () => {
	for (const path of ["/connectors", "/connectors/mail/refresh"]) expect((await exports.default.fetch(`https://agent${path}`)).status).toBe(401);
	// The one-time state is the callback's credential: a made-up one goes back to the app with an error, no data.
	const back = await exports.default.fetch("https://agent/connector-callback?state=made-up&code=x", { redirect: "manual" });
	expect(back.status).toBe(302);
	expect(new URL(back.headers.get("location")!).searchParams.get("connector-error")).toContain("expired");
});

it("passes a runner's WebSocket through to the AgentDO, without a client's claim to be the user", async () => {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "tools" } };
	});
	const stub = env.AGENT.get(env.AGENT.idFromName("email-forged"));
	const token = await mintRunnerToken(stub, "mac");
	const response = await exports.default.fetch("https://agent/runner?runner=mac&agent=email-forged", {
		headers: { upgrade: "websocket", authorization: `Bearer ${token}`, [USER_EMAIL_HEADER]: "eve@example.org" },
	});
	expect(response.status).toBe(101);
	response.webSocket!.accept();
	response.webSocket!.close();
	await runInDurableObject(stub, (_instance, state) => {
		expect(state.storage.kv.get(OWNER_EMAIL_KEY)).toBeUndefined();
	});
});
