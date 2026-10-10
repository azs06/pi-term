import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { handleApps, handlePublicApps } from "../src/apps/host.ts";
import { appsRoute } from "../src/apps/routes.ts";
import { deleteApp, listApps, makeAppPublic, publishApp } from "../src/apps/store.ts";

const bucket = () => env.FILES!;

describe("hosted apps", () => {
	it("publishes versions, refusing unsafe paths, binary types, and apps without a page", async () => {
		await expect(publishApp(bucket(), "Bad Name", { "index.html": "x" })).rejects.toThrow("lower-case");
		await expect(publishApp(bucket(), "app", { "../index.html": "x" })).rejects.toThrow("plain relative path");
		await expect(publishApp(bucket(), "app", { "index.html": "x", "a.exe": "x" })).rejects.toThrow("only text files");
		await expect(publishApp(bucket(), "app", { "app.js": "x" })).rejects.toThrow("needs index.html");
		expect(await publishApp(bucket(), "tally", { "index.html": "<h1>v1</h1>" }, 1)).toMatchObject({ version: 1, hasWorker: false });
		expect(await publishApp(bucket(), "tally", { "index.html": "<h1>v2</h1>", "app.js": "1" }, 2)).toMatchObject({ version: 2, files: ["app.js", "index.html"] });
		expect((await listApps(bucket())).find((a) => a.name === "tally")?.version).toBe(2);
	});

	it("serves the live version's files with a strict policy, and nothing else", async () => {
		await publishApp(bucket(), "notes-view", { "index.html": "<h1>hi</h1>", "style.css": "h1{}" });
		const get = (path: string) => handleApps(new Request(`https://apps.example${path}`), { FILES: bucket() });
		const index = await get("/notes-view/");
		expect(index.status).toBe(200);
		expect(await index.text()).toBe("<h1>hi</h1>");
		expect(index.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(index.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		expect((await get("/notes-view/style.css")).headers.get("content-type")).toBe("text/css; charset=utf-8");
		expect((await get("/notes-view")).status).toBe(302);
		expect((await get("/notes-view/missing.js")).status).toBe(404);
		expect((await get("/nope/")).status).toBe(404);
		expect(await (await get("/")).text()).toContain('<a href="/notes-view/">notes-view</a>');
	});

	it("passes other requests to the app's worker, loaded with no bindings and no network", async () => {
		await publishApp(bucket(), "calc", { "index.html": "<p>calc</p>", "worker.js": "export default { fetch: () => new Response('42') }" });
		let code: any;
		const loader = {
			get: (_name: string, getCode: () => Promise<unknown>) => ({
				getEntrypoint: () => ({
					fetch: async () => {
						code = await getCode();
						return new Response("42", { headers: { "content-security-policy": "none" } });
					},
				}),
			}),
		} as unknown as WorkerLoader;
		const response = await handleApps(new Request("https://apps.example/calc/api/sum"), { FILES: bucket(), LOADER: loader });
		expect(await response.text()).toBe("42");
		expect(response.headers.get("content-security-policy")).toContain("default-src 'self'");
		expect(code).toMatchObject({ mainModule: "worker.js", env: {}, globalOutbound: null, limits: { subRequests: 0 } });
		expect(Object.keys(code.modules)).toEqual(["worker.js"]);
		expect((await handleApps(new Request("https://apps.example/calc/worker.js"), { FILES: bucket(), LOADER: loader })).status).toBe(200);
	});

	it("serves a public link only for the version the user approved", async () => {
		const pub = (path: string) => handlePublicApps(new Request(`https://apps.example${path}`), { FILES: bucket() });
		await expect(publishApp(bucket(), "p", { "index.html": "x" })).rejects.toThrow("reserved");
		await publishApp(bucket(), "meds", { "index.html": "<h1>v1</h1>" });
		expect((await pub("/p/meds/")).status).toBe(404);
		expect((await pub("/p/nope/")).status).toBe(404);

		const route = (method: string, path: string) => appsRoute(new Request("https://pi.example", { method }), bucket(), "https://apps.example/", path);
		expect(await (await route("GET", "meds")).json()).toMatchObject({ version: 1, publicVersion: null, publicUrl: null });
		expect(await (await route("POST", "meds/public")).json()).toMatchObject({ version: 1, publicVersion: 1, publicUrl: "https://apps.example/p/meds/" });
		expect(await (await pub("/p/meds/")).text()).toBe("<h1>v1</h1>");
		const bare = await pub("/p/meds");
		expect(bare.headers.get("location")).toBe("https://apps.example/p/meds/");

		// The agent's next publish stays private until the user moves the public link.
		await publishApp(bucket(), "meds", { "index.html": "<h1>v2</h1>" });
		expect(await (await pub("/p/meds/")).text()).toBe("<h1>v1</h1>");
		expect(await (await route("GET", "meds")).json()).toMatchObject({ version: 2, publicVersion: 1 });
		// The agent's share names the version the user approved; a newer publish since then is refused.
		await expect(makeAppPublic(bucket(), "meds", 1)).rejects.toThrow("at v2 now");
		expect(await (await pub("/p/meds/")).text()).toBe("<h1>v1</h1>");
		await makeAppPublic(bucket(), "meds", 2);
		expect(await (await pub("/p/meds/")).text()).toBe("<h1>v2</h1>");

		expect(await (await route("DELETE", "meds/public")).json()).toMatchObject({ publicUrl: null });
		expect((await pub("/p/meds/")).status).toBe(404);
		await route("POST", "meds/public");
		await deleteApp(bucket(), "meds");
		expect((await pub("/p/meds/")).status).toBe(404);
		expect((await route("GET", "meds")).status).toBe(404);
		expect((await route("PUT", "meds/public")).status).toBe(405);
		expect((await route("GET", "meds/other")).status).toBe(404);
	});

	it("deletes every version", async () => {
		await publishApp(bucket(), "gone", { "index.html": "x" });
		expect(await deleteApp(bucket(), "gone")).toBe(true);
		expect(await deleteApp(bucket(), "gone")).toBe(false);
	});
});
