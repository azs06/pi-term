import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { makeAppPublic, publishApp } from "../src/apps/store.ts";
import { galleryRoute } from "../src/gallery.ts";

const bucket = () => env.FILES!;
const list = async (apps = true) =>
	((await (await galleryRoute(new Request("https://pi.example/gallery"), bucket(), apps ? "https://apps.example/" : undefined, "https://pi.example/")).json()) as { items: Record<string, unknown>[] })
		.items;

it("lists apps, pages, and shared files newest first, each with its links", async () => {
	await publishApp(bucket(), "tracker", { "index.html": "<h1>t</h1>", "app.js": "1" }, 1_000);
	await publishApp(bucket(), "reading-list", { "index.html": "<h1>r</h1>", "style.css": "" }, 3_000);
	await makeAppPublic(bucket(), "tracker");
	await bucket().put("files/abc/report october.csv", "a,b", { httpMetadata: { contentType: "text/plain" }, customMetadata: { sharedAt: new Date(2_000).toISOString() } });
	await bucket().put("files/def/chart.png", "png", { httpMetadata: { contentType: "image/png" }, customMetadata: { sharedAt: new Date(4_000).toISOString() } });
	await bucket().put("public/def", new Uint8Array());
	// Not shared files: a chat attachment, and an app's own objects.
	await bucket().put("attachments/zzz/photo.jpg", "jpg");

	const items = await list();
	expect(items.map((item) => item.name)).toEqual(["chart.png", "reading-list", "report october.csv", "tracker"]);
	expect(items[0]).toEqual({
		kind: "file",
		id: "def",
		name: "chart.png",
		url: "https://pi.example/files/def/chart.png",
		publicUrl: "https://pi.example/s/def/chart.png",
		contentType: "image/png",
		size: 3,
		updatedAt: 4_000,
	});
	// An app with no script is a page; one with a script, or a worker, is an app.
	expect(items[1]).toMatchObject({ kind: "page", version: 1, url: "https://apps.example/reading-list/", publicUrl: null });
	expect(items[2]).toMatchObject({ kind: "file", url: "https://pi.example/files/abc/report%20october.csv", publicUrl: null });
	expect(items[3]).toMatchObject({ kind: "app", publicUrl: "https://apps.example/p/tracker/" });

	// Without hosted apps set up, only the files.
	expect((await list(false)).map((item) => item.kind)).toEqual(["file", "file"]);
});

it("answers only GET", async () => {
	expect((await galleryRoute(new Request("https://pi.example/gallery", { method: "POST" }), bucket(), undefined, "https://pi.example")).status).toBe(405);
});
