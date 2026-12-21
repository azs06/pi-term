import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { env } from "cloudflare:workers";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import type { DemoMachine } from "../src/apps/demo.ts";
import { appsExtension } from "../src/apps/extension.ts";
import { publishAppFolder, rootLinks } from "../src/apps/folder.ts";
import { handleApps, handlePublicApps } from "../src/apps/host.ts";
import { currentApp, deleteApp, makeAppPublic, publishApp } from "../src/apps/store.ts";
import { untrustedCall } from "../src/approvals/approvals.ts";
import { mainChatOnly } from "../src/conversations/deliver.ts";

const bucket = () => env.FILES!;
const context = BACKGROUND_CONTEXT;
const APPS = { FILES: env.FILES! };
const MB = 1024 * 1024;

type Tree = Record<string, string | Uint8Array>;
const bytes = (value: string | Uint8Array) => (typeof value === "string" ? new TextEncoder().encode(value) : value);

/**
 * A machine whose folder /dist holds `tree` (path → contents; a "→target" value is a symlink). `sizes` gives a file a
 * size without its contents (it is never uploaded), `real` a path's real place where that isn't its own.
 */
function machine(tree: Tree, { sizes = {}, real = {} }: { sizes?: Record<string, number>; real?: Record<string, string> } = {}): DemoMachine {
	const ok = <T>(value: T) => ({ ok: true as const, value });
	const all = [...new Set([...Object.keys(tree), ...Object.keys(sizes)])];
	const dirs = new Set<string>(["/dist"]);
	for (const path of all) {
		const parts = path.split("/");
		for (let i = 1; i < parts.length; i++) dirs.add(`/dist/${parts.slice(0, i).join("/")}`);
	}
	return {
		absolutePath: async (path) => ok(path.startsWith("/") ? path.replace(/\/$/, "") : "/dist"),
		fileInfo: async (path) => ok({ name: path.split("/").at(-1)!, path, kind: dirs.has(path) ? "directory" : "file", size: 0, mtimeMs: 0 }),
		listDir: async (folder) => {
			const prefix = folder === "/dist" ? "" : `${folder.slice("/dist/".length)}/`;
			const names = new Set(all.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length).split("/")[0]!));
			return ok(
				[...names].map((name) => {
					const path = `/dist/${prefix}${name}`;
					const value = tree[`${prefix}${name}`];
					const kind = dirs.has(path) ? ("directory" as const) : typeof value === "string" && value.startsWith("→") ? ("symlink" as const) : ("file" as const);
					return { name, path, kind, size: sizes[`${prefix}${name}`] ?? (value === undefined ? 0 : bytes(value).byteLength), mtimeMs: 0 };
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
const store = (tree: Tree, fail?: string) => {
	const uploaded: string[] = [];
	return {
		uploaded,
		store: async (_machine: unknown, absolute: string, size: number, key: string, _context: unknown, contentType?: string) => {
			const path = absolute.slice("/dist/".length);
			if (path === fail) throw new Error("connection lost");
			uploaded.push(path);
			await bucket().put(key, tree[path]!, { httpMetadata: { contentType } });
			return size;
		},
	};
};

const keys = async (name: string) => (await bucket().list({ prefix: `apps/${name}/` })).objects.map((o) => o.key);
const publish = (name: string, tree: Tree, options?: Parameters<typeof machine>[1]) => publishAppFolder(bucket(), store(tree), machine(tree, options), name, "/dist", context);
const get = (path: string) => handleApps(new Request(`https://apps.example${path}`), APPS);

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
/** As large as the bundle that couldn't be typed. */
const BUNDLE = `﻿${"const x=1;/*é*/".repeat(40_000)}`;
const DIST: Tree = {
	"index.html": '<script type="module" src="app.js"></script><link rel="stylesheet" href="style.css">',
	"style.css": "body{background:url(img/hero.png)}",
	"app.js": BUNDLE,
	"app.js.br": "compressed",
	"worker.js": "export default { fetch: () => new Response('ok') }",
	"data/scores.csv": "a,b\n1,2\n",
	"img/hero.png": PNG,
	"img/empty.json": "",
	".env": "SECRET=1",
	"node_modules/x/index.js": "x",
	"secrets.txt": "→/home/me/.ssh/id_ed25519",
};

describe("publishing an app from a folder", () => {
	it("publishes a built folder byte for byte, text as files and the rest as assets, and leaves no upload behind", async () => {
		const made = await publish("three", DIST);
		expect(made).toMatchObject({ version: 1, hasWorker: true });
		expect(made.files).toEqual(["app.js", "data/scores.csv", "img/empty.json", "img/hero.png", "index.html", "style.css", "worker.js"]);
		expect([...made.leftOut].sort()).toEqual([".env", "app.js.br", "node_modules/", "secrets.txt"]);
		expect((await keys("three")).sort()).toEqual([...made.files.map((file) => `apps/three/v1/${file}`), "apps/three/current.json"].sort());

		const js = await get("/three/app.js");
		expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
		expect(new Uint8Array(await js.arrayBuffer())).toEqual(bytes(BUNDLE));
		const png = await get("/three/img/hero.png");
		expect(png.headers.get("content-type")).toBe("image/png");
		expect(png.headers.get("content-security-policy")).toContain("sandbox");
		expect(new Uint8Array(await png.arrayBuffer())).toEqual(PNG);
		expect((await get("/three/data/scores.csv")).headers.get("content-type")).toBe("text/plain; charset=utf-8");
		expect((await get("/three/")).headers.get("content-security-policy")).toContain("default-src 'self'");
		await deleteApp(bucket(), "three");
	});

	it("keeps the public link on the approved version, and bundles own-origin file links in the folder's text", async () => {
		const id = "FolderLinkId1234567890";
		await bucket().put(`files/${id}/cat.jpg`, new Uint8Array([0xff, 0xd8, 0xff]), { httpMetadata: { contentType: "image/jpeg" } });
		await publish("approved", { "index.html": "<p>one</p>" });
		await makeAppPublic(bucket(), "approved", 1);
		const tree = { "index.html": `<img src="https://pi.example/files/${id}/cat.jpg">` };
		const made = await publishAppFolder(bucket(), store(tree), machine(tree), "approved", "/dist", context, { sharedOrigins: ["https://pi.example"] });
		expect(made.version).toBe(2);
		expect(made.files).toEqual([`_files/${id}/cat.jpg`, "index.html"]);
		expect(await (await get("/approved/")).text()).toBe(`<img src="_files/${id}/cat.jpg">`);
		expect(await (await handlePublicApps(new Request("https://apps.example/p/approved/"), APPS)).text()).toBe("<p>one</p>");
		await deleteApp(bucket(), "approved");
		await bucket().delete(`files/${id}/cat.jpg`);
	});

	it("refuses what an app can't hold, naming the file and the limit, before uploading anything", async () => {
		const index = { "index.html": "x" };
		const refused = async (tree: Tree, message: string | RegExp, options?: Parameters<typeof machine>[1]) => {
			const shares = store(tree);
			await expect(publishAppFolder(bucket(), shares, machine(tree, options), "refused", "/dist", context)).rejects.toThrow(message);
			expect(shares.uploaded).toEqual([]);
			expect(await keys("refused")).toEqual([]);
		};
		await refused({ ...index, "app.js.map": "{}" }, "app.js.map: an app can't take this type of file");
		await refused({ ...index, "engine.wasm": "x" }, "engine.wasm: an app can't take");
		await refused({ ...index, "feed.xml": "x" }, "feed.xml: an app can't take");
		await refused({ ...index, "a@2x.png": "x" }, "a@2x.png is not a plain relative path");
		await refused({ ...index, "my photo.png": "x" }, "my photo.png: rename it");
		await refused(index, "the files total more than 2 MB: the largest is big.js (2.5 MB)", { sizes: { "big.js": 2.5 * MB } });
		await refused(index, "the assets total more than 25 MB: the largest is film.mp4 (26.0 MB)", { sizes: { "film.mp4": 26 * MB } });
		await refused(index, "the assets total more than 25 MB: the largest is a.mp4 (13.0 MB)", { sizes: { "a.mp4": 13 * MB, "b.mp4": 13 * MB } });
		await refused(Object.fromEntries(Array.from({ length: 41 }, (_, i) => [i === 0 ? "index.html" : `f${String(i).padStart(2, "0")}.js`, "x"])), /more than 40 files, an app's limit \(\S+ is number 41\)/);
		await refused({ "a.js": "x", "index.html": "→/elsewhere" }, "/dist has no index.html (or a worker.js that answers its pages) (left out: index.html)");
		await expect(publishAppFolder(bucket(), store(index), machine(index), "Bad Name", "/dist", context)).rejects.toThrow("lower-case");
		await expect(publishAppFolder(bucket(), store(index), machine(index), "p", "/dist", context)).rejects.toThrow("reserved");
	});

	it("changes nothing when an upload or a check of the uploaded files fails", async () => {
		await publish("kept", { "index.html": "<p>v1</p>" });
		const before = await keys("kept");
		const tree = { "index.html": "<p>v2</p>", "app.js": "1", "pic.png": PNG };
		await expect(publishAppFolder(bucket(), store(tree, "pic.png"), machine(tree), "kept", "/dist", context)).rejects.toThrow("nothing changed: connection lost");
		await expect(publish("kept", tree, { real: { "/dist/app.js": "/home/me/.ssh/id_ed25519" } })).rejects.toThrow("app.js leads outside the folder");
		await expect(publish("kept", { ...tree, "app.js": new Uint8Array([0x22, 0xe9, 0x22]) })).rejects.toThrow("app.js is not UTF-8 text");
		expect(await keys("kept")).toEqual(before);
		expect((await currentApp(bucket(), "kept"))?.version).toBe(1);
		await deleteApp(bucket(), "kept");
	});

	it("offers the app tool `folder` when it has file uploads, and refuses mixing it with files or assets", async () => {
		const told: string[] = [];
		const make = (shares?: ReturnType<typeof store>, job = false) =>
			(appsExtension(bucket(), "https://apps.example/", false, false, mainChatOnly, () => job, (_id, name) => told.push(name), undefined, [], shares) as any).tools[0];
		const tree = { "index.html": "<p>built</p>", ".DS_Store": "x" };
		const tool = make(store(tree));
		expect(tool.parameters.properties.folder.description).toContain("publish: a folder on the machine");
		expect(tool.parameters.properties.folder.description).not.toContain("demo:");
		expect(tool.description).toContain("publish with name and `folder`");
		const api = { conversationId: ROOT_CONVERSATION_ID, env: machine(tree) };
		const run = (args: object, on = tool, at: object = api) => on.execute({ action: "publish", name: "built", ...args }, at, context);

		const done = await run({ folder: "dist", files: {}, assets: {} });
		expect(done.output[0].text).toBe("Published built v1 from dist (1 files): https://apps.example/built/ — give the user this link. Left out, as always from a folder: .DS_Store.");
		expect(told).toEqual(["built"]);
		expect((await run({ folder: "dist", files: { "index.html": "x" } })).output[0].text).toContain("not both");
		expect((await run({ folder: "dist", assets: { "a.png": "x" } })).output[0].text).toContain("not both");
		expect((await run({ folder: "dist" }, tool, { conversationId: ROOT_CONVERSATION_ID })).output[0].text).toContain("No machine is available");
		expect((await run({ folder: "dist" }, make(store(tree), true), { conversationId: 7, env: machine(tree) })).output[0].text).toContain("scheduled job can't publish from a folder");
		expect((await run({ folder: "dist" }, make())).output[0].text).toContain("isn't set up here");
		expect((await currentApp(bucket(), "built"))?.version).toBe(1);

		// Without folder, as before: no machine needed, uploads or not.
		for (const on of [tool, make()]) expect((await run({ files: { "index.html": "typed" } }, on, { conversationId: ROOT_CONVERSATION_ID })).isError).toBeUndefined();
		expect(make().parameters.properties.folder).toBeUndefined();
		expect(make().description).not.toContain("`folder`");
		await deleteApp(bucket(), "built");
	});

	it("warns of links that start at the host's root, which an app under /<name>/ can't load", async () => {
		const id = "FolderLinkId1234567890";
		expect(
			rootLinks({
				"index.html": `<script type="module" crossorigin src="/assets/app.js"></script><link href='/assets/app.css'><a href=/about>x</a><img src="/assets/app.js"><img src="//cdn.example/x.png"><img src="/files/${id}/cat.jpg"><img src="ok.png"><a href="https://x.example/a">y</a>`,
				"css/a.css": "a{background:url(/img/a.png)}b{background:url( '/img/b.png' )}i{background:url(../img/c.png)}",
				"app.js": 'const x = "/api/sum"; s = \' src="/no"\'',
			}),
		).toEqual(["index.html: /assets/app.js", "index.html: /assets/app.css", "index.html: /about", "css/a.css: /img/a.png", "css/a.css: /img/b.png"]);

		const say = async (tree: Tree) => {
			const tool = (appsExtension(bucket(), "https://apps.example/", false, false, mainChatOnly, () => false, () => {}, undefined, [], store(tree)) as any).tools[0];
			return (await tool.execute({ action: "publish", name: "rooted", folder: "dist" }, { conversationId: ROOT_CONVERSATION_ID, env: machine(tree) }, context)).output[0].text as string;
		};
		expect(await say({ "index.html": '<script src="/assets/app.js"></script>', "assets/app.js": "1" })).toContain("won't load under /rooted/: index.html: /assets/app.js.");
		expect(await say({ "index.html": '<script src="./assets/app.js"></script>', "assets/app.js": "1" })).not.toContain("Warning");
		await deleteApp(bucket(), "rooted");
	});

	it("won't publish over a demo", async () => {
		await bucket().put("apps/shown/current.json", JSON.stringify({ name: "shown", version: 1, files: ["index.html"], updatedAt: 1, hasWorker: false, demo: true }));
		await expect(publish("shown", { "index.html": "x" })).rejects.toThrow("demo called shown");
		await expect(publishApp(bucket(), "shown", { "index.html": "x" })).rejects.toThrow("demo called shown");
		await deleteApp(bucket(), "shown");
	});

	it("says which folder is uploaded on an untrusted run's card", () => {
		const card = untrustedCall({ name: "app", arguments: { action: "publish", name: "three", folder: "~/code/three/dist" } as never });
		expect(card?.what).toBe("Publish an app");
		expect(card?.detail).toContain("uploads ~/code/three/dist from the machine");
	});
});
