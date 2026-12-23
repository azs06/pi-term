import { env } from "cloudflare:workers";
import { type ConversationId, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { appsExtension } from "../src/apps/extension.ts";
import { mainChatOnly } from "../src/conversations/deliver.ts";
import appsWorker from "../apps/worker.ts";
import { errorPage, handleApps, handlePreviewApps, handlePublicApps } from "../src/apps/host.ts";
import { appsRoute } from "../src/apps/routes.ts";
import { createPreview, deleteApp, listApps, makeAppPublic, MAX_APP_ASSET_BYTES, MAX_APP_FILES, PREVIEW_MS, publishApp } from "../src/apps/store.ts";
import { galleryRoute } from "../src/gallery.ts";
import { untrustedCall } from "../src/approvals/approvals.ts";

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
		const missing = await get("/nope/");
		expect(missing.status).toBe(404);
		// A PiTerm page that says why, not a bare heading.
		const page = await missing.text();
		expect(page).toContain("<h1>No such app</h1>");
		expect(page).toContain("PiTerm</div>");
		expect(page).toContain('<span class="status">404</span>');
		const list = await (await get("/")).text();
		expect(list).toContain('<a href="/notes-view/">notes-view</a>');
		expect(list).toContain("PiTerm</div>");
	});

	it("escapes what an error page says", async () => {
		const page = await errorPage("<b>x</b>", 404, `"quoted" & <i>`).text();
		expect(page).toContain("<h1>&#60;b&#62;x&#60;/b&#62;</h1>");
		expect(page).toContain("<p>&#34;quoted&#34; &#38; &#60;i&#62;</p>");
		expect(page).not.toContain("<b>x</b>");
	});

	it("passes other requests to the app's worker, loaded with no bindings and no network", async () => {
		await publishApp(bucket(), "calc", { "index.html": "<p>calc</p>", "worker.js": "export default { fetch: () => new Response('42') }" });
		let code: any;
		let seen: Request | undefined;
		const loader = {
			get: (_name: string, getCode: () => Promise<unknown>) => ({
				getEntrypoint: () => ({
					fetch: async (request: Request) => {
						code = await getCode();
						seen = request;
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

		await makeAppPublic(bucket(), "calc", 1);
		const preview = (await createPreview(bucket(), "calc"))!;
		for (const [handle, path] of [
			[handlePublicApps, "/p/calc/api/sum?a=1"],
			[handlePreviewApps, `/preview/calc/${preview.token}/api/sum?a=1`],
		] as const) {
			const res = await handle(new Request(`https://apps.example${path}`, { method: "POST", body: "2+2" }), { FILES: bucket(), LOADER: loader });
			expect(await res.text()).toBe("42");
			expect(seen!.url).toBe("https://apps.example/calc/api/sum?a=1");
			expect(seen!.method).toBe("POST");
			expect(await seen!.text()).toBe("2+2");
		}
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
		const listed = (await (await route("GET", "")).json()) as { apps: { name: string }[] };
		expect(listed.apps.find((app) => app.name === "meds")).toMatchObject({ version: 1, url: "https://apps.example/meds/", publicUrl: "https://apps.example/p/meds/" });
		expect((await route("POST", "")).status).toBe(405);
		const live = await pub("/p/meds/");
		expect(await live.text()).toBe("<h1>v1</h1>");
		expect(live.headers.get("x-robots-tag")).toBe("noindex, nofollow, noarchive");
		const bare = await pub("/p/meds");
		expect(bare.headers.get("location")).toBe("https://apps.example/p/meds/");
		expect((await handleApps(new Request("https://apps.example/meds/"), { FILES: bucket() })).headers.get("x-robots-tag")).toBeNull();

		await publishApp(bucket(), "meds", { "index.html": "<h1>v2</h1>" });
		expect(await (await pub("/p/meds/")).text()).toBe("<h1>v1</h1>");
		expect(await (await route("GET", "meds")).json()).toMatchObject({ version: 2, publicVersion: 1 });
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

	it("serves a preview of the version it was made for, until it expires", async () => {
		const at = 1_000_000;
		const look = (path: string, now = at) => handlePreviewApps(new Request(`https://apps.example${path}`), { FILES: bucket() }, now);
		await expect(publishApp(bucket(), "preview", { "index.html": "x" })).rejects.toThrow("reserved");
		expect(await createPreview(bucket(), "nope", at)).toBeUndefined();
		await publishApp(bucket(), "board", { "index.html": "<h1>v1</h1>", "style.css": "h1{}" });
		const first = (await createPreview(bucket(), "board", at))!;
		expect(first).toMatchObject({ expiresAt: at + PREVIEW_MS, app: { version: 1 } });
		expect(first.token).toMatch(/^[0-9a-f]{32}$/);
		const base = `/preview/board/${first.token}/`;
		const index = await look(base);
		expect(await index.text()).toBe("<h1>v1</h1>");
		expect(index.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		expect(index.headers.get("referrer-policy")).toBe("no-referrer");
		expect(index.headers.get("x-robots-tag")).toBe("noindex, nofollow, noarchive");
		expect((await look(`${base}style.css`)).headers.get("content-type")).toBe("text/css; charset=utf-8");
		const bare = await look(base.slice(0, -1));
		expect(bare.headers.get("location")).toBe(`https://apps.example${base}`);
		expect(bare.headers.get("x-robots-tag")).toBe("noindex, nofollow, noarchive");

		await publishApp(bucket(), "board", { "index.html": "<h1>v2</h1>" });
		expect(await (await look(base)).text()).toBe("<h1>v1</h1>");
		const second = (await createPreview(bucket(), "board", at))!;
		expect(await (await look(`/preview/board/${second.token}/`)).text()).toBe("<h1>v2</h1>");

		expect((await look(`/preview/board/${"0".repeat(32)}/`)).status).toBe(404);
		await publishApp(bucket(), "other", { "index.html": "o" });
		expect((await look(`/preview/other/${first.token}/`)).status).toBe(404);
		expect((await look("/preview/board/../")).status).toBe(404);
		await publishApp(bucket(), "secret", { "index.html": "<h1>secret</h1>" });
		for (const path of [`${base}..%2F..%2Fsecret%2Findex.html`, `${base}%2e%2e/%2e%2e/secret/index.html`, `/preview/secret/${first.token}/`, `/preview/board/${first.token}%2F..%2F/`]) {
			const res = await look(path);
			expect(await res.text()).not.toContain("secret</h1>");
		}
		expect((await look(base, at + PREVIEW_MS)).status).toBe(404);
		expect((await look(base, at + PREVIEW_MS - 1)).status).toBe(200);

		await createPreview(bucket(), "board", at + PREVIEW_MS);
		const left = await bucket().list({ prefix: "apps/board/previews/" });
		expect(left.objects).toHaveLength(1);
		await deleteApp(bucket(), "board");
		expect((await bucket().list({ prefix: "apps/board/previews/" })).objects).toHaveLength(0);
	});

	it("sweeps expired previews across every page of the listing", async () => {
		await publishApp(bucket(), "many", { "index.html": "m" });
		for (let at = 0; at < 5; at++) await createPreview(bucket(), "many", at);
		// A bucket that lists two at a time, so the sweep has to follow the cursor.
		const paged = new Proxy(bucket(), {
			get: (target, key) => (key === "list" ? (options: R2ListOptions) => target.list({ ...options, limit: 2 }) : Reflect.get(target, key).bind(target)),
		});
		const fresh = (await createPreview(paged, "many", PREVIEW_MS + 4))!;
		const left = (await bucket().list({ prefix: "apps/many/previews/" })).objects.map((o) => o.key);
		expect(left).toEqual([`apps/many/previews/${fresh.token}.json`]);
	});

	it("serves previews and public links before sign-in, and nothing else without it", async () => {
		await publishApp(bucket(), "gate", { "index.html": "<h1>gate</h1>" });
		const preview = (await createPreview(bucket(), "gate"))!;
		const call = (path: string, env: Record<string, string> = {}) => appsWorker.fetch(new Request(`https://apps.example${path}`), { FILES: bucket(), ...env });
		const access = { ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "aud" };
		expect((await call("/gate/")).status).toBe(503);
		expect((await call("/gate/", access)).status).toBe(401);
		const refused = await call("/", access);
		expect(refused.status).toBe(401);
		expect(await refused.text()).toContain("<h1>Sign in to see your apps</h1>");
		expect(await (await call(`/preview/gate/${preview.token}/`, access)).text()).toBe("<h1>gate</h1>");
		expect(await (await call(`/preview/gate/${preview.token}/`)).text()).toBe("<h1>gate</h1>");
		expect((await call("/p/gate/", access)).status).toBe(404);
		expect((await call(`/previewx/gate/${preview.token}/`, access)).status).toBe(401);
		expect((await call("/gate/preview/", access)).status).toBe(401);
	});

	it("gives the agent a preview link, and tells it to look when it has the browser", async () => {
		const tool = (canLook: boolean) => (appsExtension(bucket(), "https://apps.example/", true, canLook) as any).tools[0];
		expect(tool(true).description).toContain("open the link with the browser tool");
		expect(tool(false).description).not.toContain("browser tool");
		const run = (args: object) => tool(true).execute(args, { conversationId: ROOT_CONVERSATION_ID });
		await publishApp(bucket(), "look", { "index.html": "<h1>look</h1>" });
		const result = await run({ action: "preview", name: "look" });
		const link = result.output[0].text.match(/https:\/\/apps\.example\/preview\/look\/[0-9a-f]{32}\//)?.[0];
		expect(link).toBeDefined();
		expect(result.output[0].text).toContain("not for sharing");
		expect(await (await handlePreviewApps(new Request(link!), { FILES: bucket() })).text()).toBe("<h1>look</h1>");
		expect((await run({ action: "preview", name: "missing" })).isError).toBe(true);
	});

	it("lets a scheduled job list and delete apps, but never share them, and refuses other conversations", async () => {
		const job = 7 as unknown as ConversationId;
		const other = 8 as unknown as ConversationId;
		const tool = (appsExtension(bucket(), "https://apps.example/", true, false, mainChatOnly, (id) => id === job) as any).tools[0];
		await publishApp(bucket(), "daily-2026-10-20", { "index.html": "<h1>old</h1>" });
		expect((await tool.execute({ action: "list" }, { conversationId: job })).output[0].text).toContain("daily-2026-10-20");
		expect((await tool.execute({ action: "share", name: "daily-2026-10-20", version: 1 }, { conversationId: job })).isError).toBe(true);
		expect((await tool.execute({ action: "unshare", name: "daily-2026-10-20" }, { conversationId: job })).isError).toBe(true);
		expect((await tool.execute({ action: "list" }, { conversationId: other })).isError).toBe(true);
		expect((await tool.execute({ action: "delete", name: "daily-2026-10-20" }, { conversationId: job })).output[0].text).toBe("Deleted daily-2026-10-20.");
	});

	it("tells of each app published, with the chat it was published in", async () => {
		const told: [unknown, string][] = [];
		const tool = (appsExtension(bucket(), "https://apps.example/", false, false, mainChatOnly, () => false, (id, name) => told.push([id, name])) as any).tools[0];
		await tool.execute({ action: "publish", name: "told-app", files: { "index.html": "<h1>hi</h1>" } }, { conversationId: ROOT_CONVERSATION_ID });
		await tool.execute({ action: "list" }, { conversationId: ROOT_CONVERSATION_ID });
		expect(told).toEqual([[ROOT_CONVERSATION_ID, "told-app"]]);
		await deleteApp(bucket(), "told-app");
	});

	it("lets the agent offer an app as a PDF on publishing, or later without a new version", async () => {
		const tool = (appsExtension(bucket(), "https://apps.example/") as any).tools[0];
		const run = async (args: object) => tool.execute(args, { conversationId: ROOT_CONVERSATION_ID });
		const files = { "index.html": "<h1>trip</h1>", "map.js": "1" };
		const line = async () => ((await run({ action: "list" })).output[0].text as string).split("\n").find((l) => l.startsWith("trip:"));
		await run({ action: "publish", name: "trip", files });
		expect(await line()).not.toContain("PDF download");
		expect((await run({ action: "pdf", name: "trip", pdf: true })).output[0].text).toBe("trip now has Download PDF, in its menu on the Artifacts page.");
		expect(await line()).toContain("trip: v1, 2 files, PDF download");
		await run({ action: "publish", name: "trip", files, pdf: false });
		expect(await line()).not.toContain("PDF download");
		expect((await run({ action: "pdf", name: "trip" })).isError).toBe(true);
		expect((await run({ action: "pdf", name: "missing", pdf: true })).isError).toBe(true);
		await bucket().put("apps/a-site/current.json", JSON.stringify({ name: "a-site", version: 1, files: ["index.html"], updatedAt: 1, hasWorker: false, demo: true }));
		expect((await run({ action: "pdf", name: "a-site", pdf: true })).output[0].text).toContain("a demo can't be downloaded");
		await deleteApp(bucket(), "trip");
		await deleteApp(bucket(), "a-site");
	});

	it("bundles shared-file assets explicitly and serves them privately, publicly, and in previews", async () => {
		const id = "DTuMYHkzsdYIWRbkgNAiUQ";
		const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
		await bucket().put(`files/${id}/neon-cat.jpg`, jpeg, { httpMetadata: { contentType: "image/jpeg" } });
		const manifest = await publishApp(
			bucket(),
			"neon-explicit",
			{ "index.html": '<img src="images/cat.jpg">' },
			10,
			{ assets: { "images/cat.jpg": `https://pi.example/files/${id}/neon-cat.jpg`, "copy.jpg": id } },
		);
		expect(manifest.files).toEqual(["copy.jpg", "images/cat.jpg", "index.html"]);

		// Deleting the original shared file leaves the published app's bundled copy intact.
		await bucket().delete(`files/${id}/neon-cat.jpg`);

		await makeAppPublic(bucket(), "neon-explicit", 1);
		const preview = (await createPreview(bucket(), "neon-explicit"))!;
		for (const [handle, path] of [
			[handleApps, "/neon-explicit/images/cat.jpg"],
			[handlePublicApps, "/p/neon-explicit/images/cat.jpg"],
			[handlePreviewApps, `/preview/neon-explicit/${preview.token}/images/cat.jpg`],
		] as const) {
			const res = await handle(new Request(`https://apps.example${path}`), { FILES: bucket() });
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toBe("image/jpeg");
			expect(res.headers.get("content-security-policy")).toContain("sandbox");
			expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
			expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
			expect(new Uint8Array(await res.arrayBuffer())).toEqual(jpeg);
		}
		const head = await handlePublicApps(new Request("https://apps.example/p/neon-explicit/copy.jpg", { method: "HEAD" }), { FILES: bucket() });
		expect(head.status).toBe(200);
		expect(head.headers.get("content-type")).toBe("image/jpeg");
		expect(await head.text()).toBe("");
		await deleteApp(bucket(), "neon-explicit");
	});

	it("auto-bundles own-origin, protocol-relative, and root-relative shared-file URLs across HTML and nested CSS", async () => {
		const id = "AbCdEfGhIjKlMnOpQrStUv";
		const id2 = "ZyXwVuTsRqPoNmLkJiHgFe";
		const id3 = "MnOpQrStUvWxYz01234567";
		const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
		const jpg = new Uint8Array([0xff, 0xd8, 0xff]);
		await bucket().put(`files/${id}/my cat (1).png`, png, { httpMetadata: { contentType: "image/png" } });
		await bucket().put(`files/${id2}/bg.webp`, webp, { httpMetadata: { contentType: "image/webp" } });
		await bucket().put(`files/${id3}/a,b.jpg`, jpg, { httpMetadata: { contentType: "image/jpeg" } });

		const manifest = await publishApp(
			bucket(),
			"neon-auto",
			{
				"index.html": [
					`<img src="https://pi.example/files/${id}/my%20cat%20(1).png?v=2#top">`,
					`<a href="http://OLD.EXAMPLE/s/${id}/different-name.png">open</a>`,
					`<img src="//PI.EXAMPLE/files/${id2}/bg.webp">`,
					`<img src="/files/${id3}/a,b.jpg">`,
					`<img src="https://other.example/files/${id}/my%20cat%20(1).png">`,
					`<a href="https://x.com/?u=https://pi.example/files/${id}/my%20cat%20(1).png">q</a>`,
				].join(""),
				"styles/main.css": `.hero{background:url(https://pi.example/files/${id}/my%20cat%20(1).png);border-image:url("https://pi.example/files/${id2}/bg.webp")}`,
			},
			20,
			{
				assets: { "bg.webp": id2 },
				sharedOrigins: ["https://pi.example/", "https://old.example"],
			},
		);
		expect(manifest.files).toEqual([`_files/${id}/my_cat__1_.png`, `_files/${id3}/a_b.jpg`, "bg.webp", "index.html", "styles/main.css"]);

		await makeAppPublic(bucket(), "neon-auto", 1);
		const html = await (await handlePublicApps(new Request("https://apps.example/p/neon-auto/"), { FILES: bucket() })).text();
		expect(html).toContain(`<img src="_files/${id}/my_cat__1_.png?v=2#top">`);
		expect(html).toContain(`<a href="_files/${id}/my_cat__1_.png">open</a>`);
		expect(html).toContain('<img src="bg.webp">');
		expect(html).toContain(`<img src="_files/${id3}/a_b.jpg">`);
		// Unrelated external origin and embedded query param URL are left untouched.
		expect(html).toContain(`https://other.example/files/${id}/my%20cat%20(1).png`);
		expect(html).toContain(`https://x.com/?u=https://pi.example/files/${id}/my%20cat%20(1).png`);

		const css = await (await handlePublicApps(new Request("https://apps.example/p/neon-auto/styles/main.css"), { FILES: bucket() })).text();
		expect(css).toBe(`.hero{background:url(../_files/${id}/my_cat__1_.png);border-image:url("../bg.webp")}`);

		const servedPng = await handlePublicApps(new Request(`https://apps.example/p/neon-auto/_files/${id}/my_cat__1_.png`), { FILES: bucket() });
		expect(servedPng.status).toBe(200);
		expect(servedPng.headers.get("content-type")).toBe("image/png");
		expect(servedPng.headers.get("content-security-policy")).toContain("sandbox");
		expect(new Uint8Array(await servedPng.arrayBuffer())).toEqual(png);

		await deleteApp(bucket(), "neon-auto");
		await bucket().delete([`files/${id}/my cat (1).png`, `files/${id2}/bg.webp`, `files/${id3}/a,b.jpg`]);
	});

	it("refuses unsafe, SVG, XML, oversized, or missing assets and cleans up on midway failure", async () => {
		const imgId = "1234567890123456789012";
		const htmlId = "abcdefghijklmnopqrstuv";
		const svgId = "svgsvgsvgsvgsvgsvgsvg1";
		const xmlId = "xmlxmlxmlxmlxmlxmlxml1";
		await bucket().put(`files/${imgId}/pic.png`, new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: "image/png" } });
		await bucket().put(`files/${htmlId}/evil.html`, "<script>alert(1)</script>", { httpMetadata: { contentType: "text/html ; charset=utf-8" } });
		await bucket().put(`files/${svgId}/evil.svg`, "<svg onload=alert(1)/>", { httpMetadata: { contentType: "image/svg+xml" } });
		await bucket().put(`files/${xmlId}/feed.xml`, "<x/>", { httpMetadata: { contentType: "application/xml" } });

		await expect(publishApp(bucket(), "bad-asset", { "index.html": "x" }, 1, { assets: { "../pic.png": imgId } })).rejects.toThrow("plain relative path");
		await expect(publishApp(bucket(), "bad-asset", { "index.html": "x" }, 1, { assets: { "worker.js": imgId } })).rejects.toThrow("worker.js");
		await expect(publishApp(bucket(), "bad-asset", { "index.html": "x" }, 1, { assets: { "page.html": imgId } })).rejects.toThrow("raster images");
		await expect(publishApp(bucket(), "bad-asset", { "index.html": "x" }, 1, { assets: { "icon.svg": imgId } })).rejects.toThrow("raster images");
		await expect(publishApp(bucket(), "bad-asset", { "index.html": "x" }, 1, { assets: { "pic.png": htmlId } })).rejects.toThrow("raster images");
		await expect(publishApp(bucket(), "bad-asset", { "index.html": "x" }, 1, { assets: { "pic.png": svgId } })).rejects.toThrow("raster images");
		await expect(publishApp(bucket(), "bad-asset", { "index.html": "x" }, 1, { assets: { "pic.png": xmlId } })).rejects.toThrow("raster images");
		await expect(publishApp(bucket(), "bad-asset", { "index.html": "x", "pic.png": "x" }, 1, { assets: { "pic.png": imgId } })).rejects.toThrow("only text files");
		await expect(publishApp(bucket(), "bad-asset", { "index.html": "x", "data.json": "{}" }, 1, { assets: { "data.json": imgId } })).rejects.toThrow("both files and assets");
		await expect(publishApp(bucket(), "bad-asset", { "index.html": "x" }, 1, { assets: { "pic.png": "not-an-id" } })).rejects.toThrow("not a shared file");
		await expect(publishApp(bucket(), "bad-asset", { "index.html": "x" }, 1, { assets: { "pic.png": "ZZZZZZZZZZZZZZZZZZZZZZ" } })).rejects.toThrow("no shared file");

		// Auto-bundling skips HTML, SVG, XML shared files and missing ids instead of turning them into active pages.
		const manifest = await publishApp(
			bucket(),
			"safe-auto",
			{
				"index.html": `<a href="https://pi.example/files/${htmlId}/evil.html">e</a><img src="https://pi.example/files/${svgId}/evil.svg"><a href="https://pi.example/files/${xmlId}/feed.xml">x</a><img src="https://pi.example/files/ZZZZZZZZZZZZZZZZZZZZZZ/missing.png">`,
			},
			1,
			{ sharedOrigins: ["https://pi.example"] },
		);
		expect(manifest.files).toEqual(["index.html"]);
		await deleteApp(bucket(), "safe-auto");

		// Enforces MAX_APP_ASSET_BYTES without writing anything.
		const hugeBucket = new Proxy(bucket(), {
			get(target, key) {
				if (key === "list") {
					return async (opts?: R2ListOptions) => {
						const res = await target.list(opts);
						return {
							...res,
							objects: res.objects.map((o) => ({ key: o.key, size: MAX_APP_ASSET_BYTES + 1, httpMetadata: o.httpMetadata })),
						};
					};
				}
				return Reflect.get(target, key).bind(target);
			},
		});
		await expect(publishApp(hugeBucket, "too-big", { "index.html": "x" }, 1, { assets: { "pic.png": imgId } })).rejects.toThrow("assets total more than");

		// Midway failure (source disappears before get) cleans up any already-written v1 objects.
		const vanishingBucket = new Proxy(bucket(), {
			get(target, key) {
				if (key === "get") {
					return async (k: string) => (k === `files/${imgId}/pic.png` ? null : target.get(k));
				}
				return Reflect.get(target, key).bind(target);
			},
		});
		await expect(publishApp(vanishingBucket, "rollback-app", { "index.html": "<h1>hi</h1>" }, 1, { assets: { "pic.png": imgId } })).rejects.toThrow("is gone");
		expect((await bucket().list({ prefix: "apps/rollback-app/" })).objects).toHaveLength(0);

		await bucket().delete([`files/${imgId}/pic.png`, `files/${htmlId}/evil.html`, `files/${svgId}/evil.svg`, `files/${xmlId}/feed.xml`]);
	});

	it("bounds auto-bundle R2 lookups and rejects more than MAX_APP_FILES total files", async () => {
		let lists = 0;
		const counted = new Proxy(bucket(), {
			get(target, key) {
				if (key === "list") {
					return (opts?: R2ListOptions) => {
						lists++;
						return target.list(opts);
					};
				}
				return Reflect.get(target, key).bind(target);
			},
		});
		const fakeLinks = Array.from({ length: MAX_APP_FILES + 20 }, (_, i) => `<img src="https://pi.example/files/${`fakeid00000000000000${String(i).padStart(2, "0")}`.slice(-22)}/x.png">`).join("");
		await publishApp(counted, "many-missing", { "index.html": fakeLinks }, 1, { sharedOrigins: ["https://pi.example"] });
		expect(lists).toBeLessThanOrEqual(MAX_APP_FILES);
		await deleteApp(bucket(), "many-missing");

		// Exceeding MAX_APP_FILES via auto-bundled real files throws clearly.
		const realIds = Array.from({ length: MAX_APP_FILES }, (_, i) => `realid00000000000000${String(i).padStart(2, "0")}`.slice(-22));
		await Promise.all(realIds.map((id) => bucket().put(`files/${id}/a.png`, new Uint8Array([1]), { httpMetadata: { contentType: "image/png" } })));
		const tooMany = realIds.map((id) => `<img src="https://pi.example/files/${id}/a.png">`).join("");
		await expect(publishApp(bucket(), "too-many-files", { "index.html": tooMany }, 1, { sharedOrigins: ["https://pi.example"] })).rejects.toThrow(`at most ${MAX_APP_FILES} files`);
		await bucket().delete(realIds.map((id) => `files/${id}/a.png`));
	});

	it("gates untrusted preview/demo, lists asset sources on publish cards, and keeps media pages labelled as pages", async () => {
		const id = "MediaPageId12345678901";
		await bucket().put(`files/${id}/clip.mp4`, new Uint8Array([0, 0, 0, 1]), { httpMetadata: { contentType: "video/mp4" } });
		await publishApp(bucket(), "media-page", { "index.html": '<video src="clip.mp4"></video>' }, { assets: { "clip.mp4": id } });
		const gallery = (await (await galleryRoute(new Request("https://pi.example/gallery"), bucket(), "https://apps.example/", "https://pi.example/")).json()) as { items: { name?: string; kind: string }[] };
		expect(gallery.items.find((item) => item.name === "media-page")?.kind).toBe("page");
		await deleteApp(bucket(), "media-page");
		await bucket().delete(`files/${id}/clip.mp4`);

		const previewCard = untrustedCall({ name: "app", arguments: { action: "preview", name: "neon-cat" } as never });
		expect(previewCard?.what).toBe("Preview an app");
		expect(previewCard?.detail).toContain("without signing in");
		expect(untrustedCall({ name: "app", arguments: { action: "demo", name: "site", folder: "dist" } as never })?.what).toBe("Publish a demo");
		const publishCard = untrustedCall({
			name: "app",
			arguments: { action: "publish", name: "neon-cat", files: { "index.html": "<img/>" }, assets: { "cat.jpg": `https://pi.example/files/${id}/cat.jpg` } } as never,
		});
		expect(publishCard?.detail).toContain(`cat.jpg ← ${id}`);
		expect(publishCard?.detail).toContain("own-origin file links");
	});

	it("lets the app tool publish with assets and auto-bundle own-origin links", async () => {
		const id = "QwErTyUiOpAsDfGhJkLzXc";
		const jpg = new Uint8Array([0xff, 0xd8, 0xff]);
		await bucket().put(`files/${id}/cat.jpg`, jpg, { httpMetadata: { contentType: "image/jpeg" } });
		const tool = (appsExtension(bucket(), "https://apps.example/", false, false, mainChatOnly, () => false, () => {}, undefined, ["https://pi.example"]) as any).tools[0];
		const res = await tool.execute(
			{ action: "publish", name: "tool-cat", files: { "index.html": `<img src="https://pi.example/files/${id}/cat.jpg">` } },
			{ conversationId: ROOT_CONVERSATION_ID },
		);
		expect(res.isError).toBeUndefined();
		const served = await handleApps(new Request(`https://apps.example/tool-cat/_files/${id}/cat.jpg`), { FILES: bucket() });
		expect(served.status).toBe(200);
		expect(served.headers.get("content-type")).toBe("image/jpeg");
		await deleteApp(bucket(), "tool-cat");
		await bucket().delete(`files/${id}/cat.jpg`);
	});

	it("deletes every version", async () => {
		await publishApp(bucket(), "gone", { "index.html": "x" });
		expect(await deleteApp(bucket(), "gone")).toBe(true);
		expect(await deleteApp(bucket(), "gone")).toBe(false);
	});
});
