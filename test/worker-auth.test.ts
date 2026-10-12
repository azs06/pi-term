import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

it("rejects requests without the bearer token", async () => {
	expect((await exports.default.fetch("https://agent/inspect")).status).toBe(401);
	const wrong = await exports.default.fetch("https://agent/inspect", { headers: { authorization: "Bearer nope" } });
	expect(wrong.status).toBe(401);
	// The sidebar's lists are data too: no token, no list.
	for (const path of ["/helpers", "/apps"]) expect((await exports.default.fetch(`https://agent${path}`)).status).toBe(401);
});

it("keeps connectors behind the token, but lets a sign-in come back without it", async () => {
	for (const path of ["/connectors", "/connectors/mail/refresh"]) expect((await exports.default.fetch(`https://agent${path}`)).status).toBe(401);
	// The one-time state is the callback's credential: a made-up one goes back to the app with an error, no data.
	const back = await exports.default.fetch("https://agent/connector-callback?state=made-up&code=x", { redirect: "manual" });
	expect(back.status).toBe(302);
	expect(new URL(back.headers.get("location")!).searchParams.get("connector-error")).toContain("expired");
});
