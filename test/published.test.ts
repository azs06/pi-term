import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { deleteApp, makeAppPublic, publishApp } from "../src/apps/store.ts";
import { MAX_SHOWN, publishedRecords, recordPublished } from "../src/published.ts";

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
		const now = Date.now();
		recordPublished(state.storage.kv, 1, "app", "strip-app", now);
		recordPublished(state.storage.kv, 1, "file", "AAAAAAAAAAAAAAAAAAAAAA", now + 1);
		recordPublished(state.storage.kv, 1, "app", "never-there", now + 2);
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

it("leaves out an app deleted and made again under the same name, a deleted chat's records, and drops what is gone", async () => {
	const stub = agent("published-incarnation");
	const bucket = env.FILES!;
	await publishApp(bucket, "again-app", { "index.html": "<h1>first</h1>" });
	await inside(stub, (instance) => instance.recordPublished(1, "app", "again-app"));
	expect((await published(stub, 1)).items.map((item) => item.name)).toEqual(["again-app"]);
	// Deleted, then another app takes the name: not this chat's to show or act on, and its record goes.
	await deleteApp(bucket, "again-app");
	await new Promise((resolve) => setTimeout(resolve, 5));
	await publishApp(bucket, "again-app", { "index.html": "<h1>second</h1>" });
	expect((await published(stub, 1)).items).toEqual([]);
	expect(await inside(stub, (_instance, state) => publishedRecords(state.storage.kv, 1))).toEqual([]);
	// Published again in this chat: shown again.
	await inside(stub, (instance) => instance.recordPublished(1, "app", "again-app"));
	expect((await published(stub, 1)).items.map((item) => item.name)).toEqual(["again-app"]);
	await deleteApp(bucket, "again-app");

	// A chat that isn't there keeps nothing, and is asked for nothing.
	await inside(stub, (instance) => instance.recordPublished(4242, "file", "AAAAAAAAAAAAAAAAAAAAAB"));
	expect(await inside(stub, (_instance, state) => publishedRecords(state.storage.kv, 4242))).toEqual([]);
	await inside(stub, (_instance, state) => recordPublished(state.storage.kv, 4242, "file", "AAAAAAAAAAAAAAAAAAAAAB"));
	expect((await published(stub, 4242)).items).toEqual([]);
});

it("hides an artifact from a chat's strip and brings it back, by its publish", async () => {
	const stub = agent("published-dismiss");
	const bucket = env.FILES!;
	await publishApp(bucket, "dismiss-app", { "index.html": "<h1>v1</h1>" });
	const at = Date.now();
	await inside(stub, (_instance, state) => recordPublished(state.storage.kv, 1, "app", "dismiss-app", at));
	const patch = (body: unknown) => stub.fetch("https://agent/published", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	let item = (await published(stub, 1)).items[0];
	expect(item).toMatchObject({ name: "dismiss-app", publishedAt: at });
	expect(item.dismissedAt).toBeUndefined();
	// A stale hide (another publish) changes nothing; the right one hides it, and the app stays.
	expect(await (await patch({ conversation: 1, kind: "app", key: "dismiss-app", dismissed: true, at: at - 1 })).json()).toEqual({ ok: true, updated: false });
	expect(await (await patch({ conversation: 1, kind: "app", key: "dismiss-app", dismissed: true, at })).json()).toEqual({ ok: true, updated: true });
	item = (await published(stub, 1)).items[0];
	expect(item.dismissedAt).toBeTypeOf("number");
	expect(item.url).toMatch(/\/dismiss-app\/$/);
	await patch({ conversation: 1, kind: "app", key: "dismiss-app", dismissed: false, at });
	expect((await published(stub, 1)).items[0].dismissedAt).toBeUndefined();
	// Bad asks: a chat that isn't there, a bad kind or flag.
	expect((await patch({ conversation: 4242, kind: "app", key: "dismiss-app", dismissed: true })).status).toBe(404);
	expect((await patch({ conversation: 1, kind: "page", key: "dismiss-app", dismissed: true })).status).toBe(400);
	expect((await patch({ conversation: 1, kind: "app", key: "dismiss-app", dismissed: "yes" })).status).toBe(400);
	await deleteApp(bucket, "dismiss-app");
});

it("shows a chat's newest few only", async () => {
	const stub = agent("published-cap");
	const bucket = env.FILES!;
	const id = (i: number) => `C${String(i).padStart(21, "0")}`;
	for (let i = 0; i < MAX_SHOWN + 5; i++) await bucket.put(`files/${id(i)}/f${i}.txt`, "x");
	await inside(stub, (_instance, state) => {
		for (let i = 0; i < MAX_SHOWN + 5; i++) recordPublished(state.storage.kv, 1, "file", id(i), Date.now() + i);
	});
	const items = (await published(stub, 1)).items;
	expect(items).toHaveLength(MAX_SHOWN);
	expect(items[0].name).toBe(`f${MAX_SHOWN + 4}.txt`);
	for (let i = 0; i < MAX_SHOWN + 5; i++) await bucket.delete(`files/${id(i)}/f${i}.txt`);
});

it("asks GitHub for a session's preview once at a time, keeps a pending build short, and backs off after a refusal", async () => {
	const stub = agent("published-preview");
	const result = await inside(stub, async (instance) => {
		let calls = 0;
		let answer: () => Response = () => Response.json({ check_runs: [{ name: "Workers Builds: site", status: "in_progress", app: { slug: "cloudflare-workers-and-pages" }, output: { summary: "Building" } }] });
		instance.conversations.isSession = () => true;
		instance.sessions.get = () => ({ repo: "o/site", branch: "pi/x" });
		instance.github = {
			api: async () => {
				calls++;
				await new Promise((resolve) => setTimeout(resolve, 5));
				return answer();
			},
		};
		const [a, b] = await Promise.all([instance.branchPreviewOf(77), instance.branchPreviewOf(77)]);
		const afterTwo = calls;
		// Within its short keep, the same answer without asking.
		const c = await instance.branchPreviewOf(77);
		const afterCached = calls;
		// The build done: once the pending keep runs out, the preview.
		instance.previews.set(77, { ...instance.previews.get(77), until: 0 });
		answer = () => Response.json({ check_runs: [{ name: "Workers Builds: site", status: "completed", conclusion: "success", app: { slug: "cloudflare-workers-and-pages" }, output: { summary: "Preview Alias URL: https://pi-x-site.acct.workers.dev" } }] });
		const done = await instance.branchPreviewOf(77);
		// A rate limit: the last preview stands, and GitHub isn't asked again at once.
		instance.previews.set(77, { ...instance.previews.get(77), until: 0 });
		answer = () => new Response("slow down", { status: 429 });
		const limited = await instance.branchPreviewOf(77);
		const callsAfterLimit = calls;
		const again = await instance.branchPreviewOf(77);
		return { a, b, afterTwo, c, afterCached, done, limited, callsAfterLimit, again, finalCalls: calls, keptFor: instance.previews.get(77).until - Date.now() };
	});
	expect(result.afterTwo).toBe(1);
	expect(result.a).toEqual({ pending: true });
	expect(result.b).toEqual({ pending: true });
	expect(result.c).toEqual({ pending: true });
	expect(result.afterCached).toBe(1);
	expect(result.done).toEqual({ preview: { url: "https://pi-x-site.acct.workers.dev", name: "Workers Builds: site", state: "ready" }, pending: false });
	expect(result.limited.preview?.url).toBe("https://pi-x-site.acct.workers.dev");
	expect(result.finalCalls).toBe(result.callsAfterLimit);
	expect(result.again.preview?.url).toBe("https://pi-x-site.acct.workers.dev");
	expect(result.keptFor).toBeGreaterThan(60_000);
});
