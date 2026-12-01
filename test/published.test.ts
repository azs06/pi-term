import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { deleteApp, makeAppPublic, publishApp } from "../src/apps/store.ts";
import { recordPublished } from "../src/published.ts";

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
const published = async (stub: DurableObjectStub, conversation: number) => (await (await stub.fetch(`https://agent/published?conversation=${conversation}`)).json()) as { items: any[]; preview?: unknown };

it("lists what a chat put online as it stands now: apps and shared files still there, with their public links", async () => {
	const stub = agent("published-route");
	const bucket = env.FILES!;
	await publishApp(bucket, "strip-app", { "index.html": "<h1>v1</h1>" });
	await publishApp(bucket, "strip-app", { "index.html": "<h1>v2</h1>" });
	await bucket.put("files/AAAAAAAAAAAAAAAAAAAAAA/report.pdf", "pdf", { httpMetadata: { contentType: "application/pdf" } });
	await inside(stub, (_instance, state) => {
		recordPublished(state.storage.kv, 1, "app", "strip-app", 1);
		recordPublished(state.storage.kv, 1, "file", "AAAAAAAAAAAAAAAAAAAAAA", 2);
		recordPublished(state.storage.kv, 1, "app", "never-there", 3);
	});
	let answer = await published(stub, 1);
	// Newest record first; one never there is left out.
	expect(answer.items.map((item) => [item.kind, item.name])).toEqual([
		["file", "report.pdf"],
		["app", "strip-app"],
	]);
	const app = answer.items.find((item) => item.name === "strip-app");
	expect(app).toMatchObject({ version: 2, publicUrl: null });
	expect(app.url).toMatch(/\/strip-app\/$/);
	expect(answer.items.find((item) => item.kind === "file")).toMatchObject({ id: "AAAAAAAAAAAAAAAAAAAAAA", publicUrl: null, contentType: "application/pdf" });
	expect(answer.preview).toBeUndefined();

	// Made public, then taken down elsewhere: it says so, then drops out.
	await makeAppPublic(bucket, "strip-app", 2);
	await bucket.put("public/AAAAAAAAAAAAAAAAAAAAAA", "");
	answer = await published(stub, 1);
	expect(answer.items.find((item) => item.name === "strip-app")).toMatchObject({ publicVersion: 2 });
	expect(answer.items.find((item) => item.kind === "file").publicUrl).toMatch(/\/s\/AAAAAAAAAAAAAAAAAAAAAA\/report\.pdf$/);
	await deleteApp(bucket, "strip-app");
	await bucket.delete(["files/AAAAAAAAAAAAAAAAAAAAAA/report.pdf", "public/AAAAAAAAAAAAAAAAAAAAAA"]);
	expect((await published(stub, 1)).items).toEqual([]);
	// Another chat's, and a bad id: nothing.
	expect((await published(stub, 5)).items).toEqual([]);
	expect((await published(stub, -1)).items).toEqual([]);
});
