import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { env } from "cloudflare:workers";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { type DemoMachine, demoContentType, publishDemo } from "../src/apps/demo.ts";
import { appsExtension } from "../src/apps/extension.ts";
import { cssUnderBase, DEMO_WORKER, demoPath, demoRedirect, handleApps, handlePreviewApps, handlePublicApps, redirectFor, srcsetUnderBase, svelteKitBase, underBase } from "../src/apps/host.ts";
import { createPreview, currentApp, deleteApp, fileKeyOf, makeAppPublic, publishApp } from "../src/apps/store.ts";
import { mainChatOnly } from "../src/conversations/deliver.ts";

const bucket = () => env.FILES!;
const context = BACKGROUND_CONTEXT;

/**
 * A machine whose files are `tree` (path → contents; a "→target" value is a symlink), under /site. `real` gives a
 * path's real place where it isn't its own (a symlink swapped in after the folder was listed).
 */
function machine(tree: Record<string, string>, real: Record<string, string> = {}): DemoMachine {
	const ok = <T>(value: T) => ({ ok: true as const, value });
	const dirs = new Set<string>(["/site"]);
	for (const path of Object.keys(tree)) {
		const parts = path.split("/");
		for (let i = 1; i < parts.length; i++) dirs.add(`/site/${parts.slice(0, i).join("/")}`);
	}
	return {
		absolutePath: async (path) => ok(path.startsWith("/") ? path.replace(/\/$/, "") : `/site`),
		fileInfo: async (path) => ok({ name: path.split("/").at(-1)!, path, kind: dirs.has(path) ? "directory" : "file", size: 0, mtimeMs: 0 }),
		listDir: async (folder) => {
			const prefix = folder === "/site" ? "" : `${folder.slice("/site/".length)}/`;
			const names = new Set<string>();
			for (const path of Object.keys(tree)) if (path.startsWith(prefix)) names.add(path.slice(prefix.length).split("/")[0]!);
			return ok(
				[...names].map((name) => {
					const path = `/site/${prefix}${name}`;
					const value = tree[`${prefix}${name}`];
					return { name, path, kind: dirs.has(path) ? ("directory" as const) : value?.startsWith("→") ? ("symlink" as const) : ("file" as const), size: value?.length ?? 0, mtimeMs: 0 };
				}),
			);
		},
		canonicalPath: async (path) => ok(real[path] ?? path),
		uploadFile: async () => {
			throw new Error("not used: the fake store writes directly");
		},
	};
}

/** FileShares.store, writing the machine's file into the bucket at once; `fail` makes one path's upload fail. */
const store = (tree: Record<string, string>, fail?: string, grown?: string, during?: () => Promise<void>) => ({
	store: async (_machine: unknown, absolute: string, size: number, key: string, _context: unknown, contentType?: string) => {
		const path = absolute.slice("/site/".length);
		if (path === fail) throw new Error("connection lost");
		await during?.();
		await bucket().put(key, tree[path]!, { httpMetadata: { contentType } });
		return path === grown ? size + 10 : size;
	},
});

/** The ROLE each host has. */
const APPS = { FILES: env.FILES! };
const DEMOS = { FILES: env.FILES!, ROLE: "demos" };
const dirs = async (name: string) => [...new Set((await bucket().list({ prefix: `apps/${name}/v` })).objects.map((o) => o.key.split("/")[2]))].sort();

const SITE: Record<string, string> = {
	"index.html": '<html><head><title>t</title></head><body><script>__sveltekit_x = { base: "", env: null }; import("/_app/env.js"); fetch("/api/x");</script><script type="application/ld+json">{"u":"/_app/x"}</script><a href="/services/ai/">AI</a><img src="/img/logo.png" srcset="/img/logo.png 1x, /img/logo@2x.png 2x"><a href="https://example.com/x">out</a><a href="//cdn.example/x">cdn</a><a href="./_app/a.js">rel</a>',
	"services/ai/index.html": '<link rel="stylesheet" href="/_app/style.css"><form action="/contact/"></form>',
	"about.html": "<h1>about</h1>",
	"404.html": "<h1>lost</h1>",
	"_app/style.css": "body{background:url(/img/bg.png)} @import '/_app/more.css'; .a{background:url(//cdn/x.png)} .b{background:url('img/rel.png')}",
	"img/logo.png": "PNG",
	"_redirects": "# moved\n/old/   /services/ai/   301\n/blog/*  /news/:splat  301\n/temp /about 302\n/rewrite /about 200",
	"_app/start.js": 'const a="/_app/immutable/x.png";import("/_app/b.js");const c="/elsewhere/y";',
	"index.html.br": "compressed",
	"lone.txt.gz": "kept: nothing beside it",
	".env": "SECRET=1",
	"node_modules/x/index.js": "x",
	"link.html": "→/etc/passwd",
};

describe("demos", () => {
	it("hosts a build folder: binaries too, never dotfiles, node_modules or symlinks", async () => {
		const made = await publishDemo(bucket(), store(SITE), machine(SITE), "site-demo", "/site", context, 1);
		expect(made.version).toBe(1);
		expect([...made.files].sort()).toEqual(["404.html", "_app/start.js", "_app/style.css", "_redirects", "about.html", "img/logo.png", "index.html", "lone.txt.gz", "services/ai/index.html"]);
		const live = (await currentApp(bucket(), "site-demo"))!;
		expect(live.demo).toBe(true);
		// Its files are under a folder of this upload's own.
		expect(live.dir).toMatch(/^v1-[0-9a-f]{8}$/);
		expect((await bucket().head(fileKeyOf(live, "img/logo.png")))?.httpMetadata?.contentType).toBe("image/png");
		// An app can't take a demo's name.
		await expect(publishApp(bucket(), "site-demo", { "index.html": "x" })).rejects.toThrow("demo called site-demo");
		expect(demoContentType("font.woff2")).toBe("font/woff2");
		await deleteApp(bucket(), "site-demo");
	});

	it("refuses a folder with no index.html, an app's name, and leaves nothing behind when an upload fails", async () => {
		await expect(publishDemo(bucket(), store({ "a.html": "x" }), machine({ "a.html": "x" }), "no-index", "/site", context)).rejects.toThrow("no index.html");
		await publishApp(bucket(), "taken-app", { "index.html": "x" });
		await expect(publishDemo(bucket(), store(SITE), machine(SITE), "taken-app", "/site", context)).rejects.toThrow("app called taken-app");
		await deleteApp(bucket(), "taken-app");
		await expect(publishDemo(bucket(), store(SITE), machine(SITE), "services", "/site", context)).rejects.toThrow("its own services/");
		await expect(publishDemo(bucket(), store(SITE, "about.html"), machine(SITE), "half-demo", "/site", context)).rejects.toThrow("nothing changed");
		expect(await currentApp(bucket(), "half-demo")).toBeUndefined();
		expect((await bucket().list({ prefix: "apps/half-demo/" })).objects).toEqual([]);
		// A file whose real place is outside the folder (swapped for a symlink after the walk), or that grew: refused, undone.
		await expect(publishDemo(bucket(), store(SITE), machine(SITE, { "/site/about.html": "/Users/me/.ssh/id_ed25519" }), "escape", "/site", context)).rejects.toThrow("about.html leads outside the folder");
		await expect(publishDemo(bucket(), store(SITE, undefined, "about.html"), machine(SITE), "grown", "/site", context)).rejects.toThrow("about.html changed while it was uploaded");
		expect((await bucket().list({ prefix: "apps/escape/" })).objects).toEqual([]);
		expect((await bucket().list({ prefix: "apps/grown/" })).objects).toEqual([]);
	});

	it("never writes over another publish of the same demo: the one that went live first wins, the other is undone", async () => {
		await publishDemo(bucket(), store(SITE), machine(SITE), "race", "/site", context);
		// A second publish goes live while this one uploads.
		let once = false;
		const meanwhile = async () => {
			if (once) return;
			once = true;
			await publishDemo(bucket(), store(SITE), machine(SITE), "race", "/site", context);
		};
		await expect(publishDemo(bucket(), store(SITE, undefined, undefined, meanwhile), machine(SITE), "race", "/site", context)).rejects.toThrow("another publish of race went live");
		const live = (await currentApp(bucket(), "race"))!;
		expect(live.version).toBe(2);
		// The live version's files are all there.
		for (const file of live.files) expect(await bucket().head(fileKeyOf(live, file))).not.toBeNull();
		await deleteApp(bucket(), "race");
	});

	it("keeps the newest version, the one before, the public one and any a live preview serves", async () => {
		const v = async () => (await publishDemo(bucket(), store(SITE), machine(SITE), "versions", "/site", context)).dir!;
		const first = await v();
		await makeAppPublic(bucket(), "versions", 1);
		const second = await v();
		const preview = await createPreview(bucket(), "versions");
		const third = await v();
		const fourth = await v();
		const fifth = await v();
		expect(await dirs("versions")).toEqual([first, second, fourth, fifth].sort());
		expect(third).toBeDefined();
		// The preview of v2 still opens, its files there.
		const shown = await handlePreviewApps(new Request(`https://demos.example/preview/versions/${preview!.token}/about`), DEMOS);
		expect(await shown.text()).toMatch(/^<h1>about<\/h1><script>/);
		await deleteApp(bucket(), "versions");
	});

	it("serves a demo with its root links under its base, folders by their index, and its own 404", async () => {
		await publishDemo(bucket(), store(SITE), machine(SITE), "rt", "/site", context);
		const get = (path: string) => handleApps(new Request(`https://demos.example${path}`), DEMOS);
		const index = await get("/rt/");
		const html = await index.text();
		expect(html).toContain('href="/rt/services/ai/"');
		expect(html).toContain('src="/rt/img/logo.png"');
		expect(html).toContain('srcset="/rt/img/logo.png 1x, /rt/img/logo@2x.png 2x"');
		expect(html).toContain('href="https://example.com/x"');
		expect(html).toContain('href="//cdn.example/x"');
		expect(html).toContain('href="./_app/a.js"');
		// Scripts are left as they are: the demo's service worker takes the URLs they make. The boot script, first in its head, installs it.
		// SvelteKit's base becomes the demo's; the script's own URLs stay (the worker takes them).
		expect(html).toContain('__sveltekit_x = { base: "/rt", env: null }; import("/_app/env.js");');
		expect(html.indexOf("<head><script>(function(){var b=\"/rt/\"")).toBeGreaterThan(-1);
		expect(html).toContain(DEMO_WORKER);
		expect(html.match(/serviceWorker\.register/g)).toHaveLength(1);
		expect(await (await get("/rt/_app/start.js")).text()).toBe('const a="/_app/immutable/x.png";import("/_app/b.js");const c="/elsewhere/y";');
		const worker = await get(`/rt/${DEMO_WORKER}`);
		expect(worker.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
		expect(await worker.text()).toContain("self.registration.scope");
		// An app's strict policy, and no cookie.
		expect(index.headers.get("content-security-policy")).toBe("default-src 'self' 'unsafe-inline' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
		expect(index.headers.get("set-cookie")).toBeNull();
		// A folder without its slash gets it; with it, its page, links and form under the base.
		const bare = await get("/rt/services/ai");
		expect(bare.status).toBe(301);
		expect(bare.headers.get("location")).toBe("https://demos.example/rt/services/ai/");
		const page = await (await get("/rt/services/ai/")).text();
		expect(page).toContain('href="/rt/_app/style.css"');
		expect(page).toContain('action="/rt/contact/"');
		expect(await (await get("/rt/about")).text()).toMatch(/^<h1>about<\/h1><script>/);
		const css = await (await get("/rt/_app/style.css")).text();
		expect(css).toBe("body{background:url(/rt/img/bg.png)} @import '/rt/_app/more.css'; .a{background:url(//cdn/x.png)} .b{background:url('img/rel.png')}");
		expect((await get("/rt/img/logo.png")).headers.get("content-type")).toBe("image/png");
		const moved = await get("/rt/old");
		expect(moved.status).toBe(301);
		expect(moved.headers.get("location")).toBe("https://demos.example/rt/services/ai/");
		const lost = await get("/rt/nowhere/");
		expect(lost.status).toBe(404);
		expect(await lost.text()).toMatch(/^<h1>lost<\/h1><script>/);
		expect((await get("/rt/.env")).status).toBe(404);

		// A demo's own service worker is refused (ours is served); nothing at the host's root is the demo's.
		expect((await handleApps(new Request("https://demos.example/rt/_app/start.js", { headers: { "service-worker": "script" } }), DEMOS)).status).toBe(403);
		expect((await handleApps(new Request(`https://demos.example/rt/${DEMO_WORKER}`, { headers: { "service-worker": "script" } }), DEMOS)).status).toBe(200);
		expect((await get("/services/ai/")).status).toBe(404);
		// A rule that would leave the demo is ignored.
		expect(demoRedirect("https://demos.example", "/rt/", "/a/")).toBe("https://demos.example/rt/a/");
		expect(demoRedirect("https://demos.example", "/rt/", "/../other/")).toBeUndefined();
		expect(demoRedirect("https://demos.example", "/rt/", "//evil.example/")).toBeUndefined();
		expect(demoRedirect("https://demos.example", "/rt/", "https://evil.example/")).toBeUndefined();
		expect(demoRedirect("https://demos.example", "/rt/", "/\\evil.example")).toBeUndefined();
		// Only the demos host serves it; the apps host has it as no app at all, and its listing leaves it out.
		expect((await handleApps(new Request("https://apps.example/rt/"), APPS)).status).toBe(404);
		expect(await (await handleApps(new Request("https://apps.example/"), APPS)).text()).not.toContain("rt/");

		// Its public link: the links under /p/rt/, and no cookie.
		await makeAppPublic(bucket(), "rt");
		const pub = await handlePublicApps(new Request("https://demos.example/p/rt/"), DEMOS);
		expect(await pub.text()).toContain('href="/p/rt/services/ai/"');
		expect((await handlePublicApps(new Request("https://apps.example/p/rt/"), APPS)).status).toBe(404);
		await deleteApp(bucket(), "rt");
		// Gone: its worker, still in a browser, is answered with one that unregisters itself.
		const retired = await get(`/rt/${DEMO_WORKER}`);
		expect(await retired.text()).toContain("self.registration.unregister()");
		expect(await (await handlePublicApps(new Request(`https://demos.example/p/rt/${DEMO_WORKER}`), DEMOS)).text()).toContain("unregister");
	});

	it("puts the boot script in a page without a head, and the demos host serves no app", async () => {
		const tree = { "index.html": "<p>no head</p>", "body.html": "<body><p>body only</p></body>" };
		await publishDemo(bucket(), store(tree), machine(tree), "bare", "/site", context);
		expect(await (await handleApps(new Request("https://demos.example/bare/"), DEMOS)).text()).toContain("serviceWorker.register");
		expect(await (await handleApps(new Request("https://demos.example/bare/body"), DEMOS)).text()).toMatch(/^<body><script>/);
		await deleteApp(bucket(), "bare");
		await publishApp(bucket(), "plain-app", { "index.html": "<p>app</p>" });
		expect((await handleApps(new Request("https://demos.example/plain-app/"), DEMOS)).status).toBe(404);
		expect((await handleApps(new Request("https://apps.example/plain-app/"), APPS)).status).toBe(200);
		await deleteApp(bucket(), "plain-app");
	});

	it("offers the agent demo when it can, and tells of each demo published", async () => {
		const told: string[] = [];
		const calls: unknown[][] = [];
		const demo = async (...args: unknown[]) => {
			calls.push(args);
			return { version: 2, files: ["index.html", "a.png"], bytes: 3 * 1024 * 1024 };
		};
		const tool = (appsExtension(bucket(), "https://apps.example/", false, false, mainChatOnly, () => false, (_id, name) => told.push(name), { url: "https://demos.example/", publish: demo }) as any).tools[0];
		expect(JSON.stringify(tool.parameters)).toContain('"demo"');
		expect(tool.description).toContain("Cloudflare branch preview, which you can't take down");
		const machineEnv = { machine: true };
		const done = await tool.execute({ action: "demo", name: "rt", folder: "build" }, { conversationId: ROOT_CONVERSATION_ID, env: machineEnv }, context);
		expect(done.content[0].text).toBe("Published demo rt v2 (2 files, 3.0 MB): https://demos.example/rt/ — only the user can open it (behind their sign-in). Give the user this link; delete takes it down.");
		expect(calls[0]?.slice(0, 3)).toEqual([machineEnv, "rt", "build"]);
		expect(told).toEqual(["rt"]);
		expect((await tool.execute({ action: "demo", name: "rt" }, { conversationId: ROOT_CONVERSATION_ID, env: machineEnv }, context)).isError).toBe(true);
		expect((await tool.execute({ action: "demo", name: "rt", folder: "b" }, { conversationId: ROOT_CONVERSATION_ID }, context)).isError).toBe(true);
		// A scheduled job may not: it could reach a machine its schedule didn't give it.
		const jobTool = (appsExtension(bucket(), "https://apps.example/", false, false, mainChatOnly, () => true, () => {}, { url: "https://demos.example/", publish: demo }) as any).tools[0];
		expect((await jobTool.execute({ action: "demo", name: "rt", folder: "b" }, { conversationId: 7, env: machineEnv }, context)).content[0].text).toContain("scheduled job can't publish a demo");
		// Without the uploads set up, no demo action.
		const plain = (appsExtension(bucket(), "https://apps.example/", false, false) as any).tools[0];
		expect(JSON.stringify(plain.parameters)).not.toContain('"demo"');
	});
});

it("finds a demo's file by path, and puts root URLs under a base", () => {
	const files = new Set(["index.html", "a/index.html", "b.html", "c d.html"]);
	expect(demoPath(files, [""])).toBe("index.html");
	expect(demoPath(files, ["a", ""])).toBe("a/index.html");
	expect(demoPath(files, ["a"])).toBe("a/index.html");
	expect(demoPath(files, ["b"])).toBe("b.html");
	expect(demoPath(files, ["c%20d.html"])).toBe("c d.html");
	expect(demoPath(files, ["%E0%A4%A"])).toBeUndefined();
	// An encoded slash is no separator.
	expect(demoPath(files, ["a%2Findex.html"])).toBeUndefined();
	expect(underBase("/x", "/d/")).toBe("/d/x");
	expect(underBase("/d/x", "/d/")).toBe("/d/x");
	expect(underBase("//cdn/x", "/d/")).toBe("//cdn/x");
	expect(underBase("x", "/d/")).toBe("x");
	expect(underBase("/d?x=1", "/d/")).toBe("/d?x=1");
	expect(underBase("/d", "/d/")).toBe("/d");
	expect(underBase("/dx", "/d/")).toBe("/d/dx");
	expect(srcsetUnderBase("/a.png 1x,/b.png 2x", "/d/")).toBe("/d/a.png 1x, /d/b.png 2x");
	expect(srcsetUnderBase("data:image/png;base64,AA,BB 1x, /c.png 2x", "/d/")).toBe("data:image/png;base64,AA,BB 1x, /d/c.png 2x");
	expect(srcsetUnderBase("/a.png, /b.png", "/d/")).toBe("/d/a.png, /d/b.png");
	expect(cssUnderBase('a{b:url("/x.png")}', "/d/")).toBe('a{b:url("/d/x.png")}');
	expect(cssUnderBase("a{b:URL(/x.png)}", "/d/")).toBe("a{b:url(/d/x.png)}");
	expect(svelteKitBase('__sveltekit_1x = {\n\tbase: "",\n\tenv: null', "/p/d/")).toBe('__sveltekit_1x = {\n\tbase: "/p/d",\n\tenv: null');
	expect(svelteKitBase('const base = ""', "/p/d/")).toBe('const base = ""');
	const rules = "# c\n/a/ /b/ 301\n/c /d 302\n/x/* /y/:splat 301\n/r /s 200\n/q /t 301 Country=bd";
	expect(redirectFor(rules, "/a")).toEqual({ to: "/b/", status: 301 });
	expect(redirectFor(rules, "/c/")).toEqual({ to: "/d", status: 302 });
	expect(redirectFor(rules, "/x/1")).toBeUndefined();
	expect(redirectFor(rules, "/r")).toBeUndefined();
	expect(redirectFor(rules, "/q")).toBeUndefined();
});
