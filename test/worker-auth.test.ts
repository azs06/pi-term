import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

it("rejects requests without the bearer token", async () => {
	expect((await exports.default.fetch("https://agent/inspect")).status).toBe(401);
	const wrong = await exports.default.fetch("https://agent/inspect", { headers: { authorization: "Bearer nope" } });
	expect(wrong.status).toBe(401);
	// The sidebar's lists are data too: no token, no list.
	for (const path of ["/helpers", "/apps"]) expect((await exports.default.fetch(`https://agent${path}`)).status).toBe(401);
});
