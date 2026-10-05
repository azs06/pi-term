import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

it("rejects requests without the bearer token", async () => {
	expect((await exports.default.fetch("https://agent/inspect")).status).toBe(401);
	const wrong = await exports.default.fetch("https://agent/inspect", { headers: { authorization: "Bearer nope" } });
	expect(wrong.status).toBe(401);
});
