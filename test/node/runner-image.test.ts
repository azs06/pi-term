/** Whether anyone can pull the cloud machine's published image (scripts/runner-image.ts), as the sandbox providers will. */
import { expect, it } from "vitest";
import { pullable } from "../../scripts/runner-image.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `ghcr.io/me/pi-term-runner@${DIGEST}`;

/** A registry that answers a manifest only with a token, and gives anyone a token when the package is public. */
function registry(isPublic: boolean) {
	const asked: string[] = [];
	const fetcher = (async (input: string, init?: RequestInit) => {
		asked.push(input);
		if (input.startsWith("https://ghcr.io/token?")) return isPublic ? Response.json({ token: "anyone" }) : Response.json({ errors: [] }, { status: 403 });
		if (new Headers(init?.headers).get("authorization") === "Bearer anyone") return new Response("{}");
		return new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:user/image:pull"' } });
	}) as typeof fetch;
	return { asked, fetcher };
}

it("asks as the providers will: signed in as no one", async () => {
	const { asked, fetcher } = registry(true);
	expect(await pullable(IMAGE, fetcher)).toBe(true);
	expect(asked).toEqual([`https://ghcr.io/v2/me/pi-term-runner/manifests/${DIGEST}`, "https://ghcr.io/token?service=ghcr.io&scope=repository%3Ame%2Fpi-term-runner%3Apull", `https://ghcr.io/v2/me/pi-term-runner/manifests/${DIGEST}`]);
});

it("finds a private package, and a reference without a digest, not pullable", async () => {
	expect(await pullable(IMAGE, registry(false).fetcher)).toBe(false);
	expect(await pullable("ghcr.io/me/pi-term-runner:latest", registry(true).fetcher)).toBe(false);
});
