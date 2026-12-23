import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { appsRoute } from "../src/apps/routes.ts";
import { currentApp, makeAppPublic, publicApp, publishApp } from "../src/apps/store.ts";
import { deleteSharedFile, sharedFileId } from "../src/files/shares.ts";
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
	expect(items[1]).toMatchObject({ kind: "page", version: 1, url: "https://apps.example/reading-list/", publicUrl: null, publicVersion: null });
	expect(items[2]).toMatchObject({ kind: "file", url: "https://pi.example/files/abc/report%20october.csv", publicUrl: null });
	expect(items[3]).toMatchObject({ kind: "app", publicUrl: "https://apps.example/p/tracker/", publicVersion: 1 });

	expect((await list(false)).map((item) => item.kind)).toEqual(["file", "file"]);
});

it("says which version an app's public link serves, once the app has moved on", async () => {
	await publishApp(bucket(), "drifting", { "index.html": "1" }, 1_000);
	await makeAppPublic(bucket(), "drifting");
	await publishApp(bucket(), "drifting", { "index.html": "2" }, 2_000);
	const item = (await list()).find((entry) => entry.name === "drifting");
	expect(item).toMatchObject({ version: 2, publicVersion: 1, publicUrl: "https://apps.example/p/drifting/" });
});

it("offers a PDF where the agent chose to, else only of a page", async () => {
	const pdf = async (name: string) => (await list()).find((entry) => entry.name === name)?.pdf === true;
	const script = { "index.html": "<h1>x</h1>", "app.js": "1" };
	await publishApp(bucket(), "plain-page", { "index.html": "<h1>x</h1>" });
	await publishApp(bucket(), "plain-app", script);
	await publishApp(bucket(), "chart-report", script, { pdf: true });
	await publishApp(bucket(), "poster-page", { "index.html": "<h1>x</h1>" }, { pdf: false });
	expect(await Promise.all(["plain-page", "plain-app", "chart-report", "poster-page"].map(pdf))).toEqual([true, false, true, false]);
	// A later version keeps the choice until one says otherwise.
	await publishApp(bucket(), "chart-report", script);
	expect(await pdf("chart-report")).toBe(true);
	await publishApp(bucket(), "chart-report", script, { pdf: false });
	expect(await pdf("chart-report")).toBe(false);
});

it("answers only GET", async () => {
	expect((await galleryRoute(new Request("https://pi.example/gallery", { method: "POST" }), bucket(), undefined, "https://pi.example")).status).toBe(405);
});

it("deletes a shared file with its public link, and only that file", async () => {
	const id = "a".repeat(22);
	const other = "b".repeat(22);
	await bucket().put(`files/${id}/notes.txt`, "x");
	await bucket().put(`public/${id}`, new Uint8Array());
	await bucket().put(`files/${other}/keep.txt`, "y");

	expect(await deleteSharedFile(bucket(), id)).toBe(true);
	expect(await bucket().head(`files/${id}/notes.txt`)).toBeNull();
	expect(await bucket().head(`public/${id}`)).toBeNull();
	expect(await bucket().head(`files/${other}/keep.txt`)).not.toBeNull();
	expect(await deleteSharedFile(bucket(), id)).toBe(false);
	expect(await deleteSharedFile(bucket(), "../apps")).toBe(false);
});

it("reads a shared file's id from the id or either link", () => {
	const id = "Ab_-".repeat(5) + "xy";
	expect(sharedFileId(id)).toBe(id);
	expect(sharedFileId(`https://pi.example/files/${id}/report.csv`)).toBe(id);
	expect(sharedFileId(`https://pi.example/s/${id}/report.csv`)).toBe(id);
	expect(sharedFileId(`/files/${id}`)).toBe(id);
	expect(sharedFileId("report.csv")).toBeUndefined();
	expect(sharedFileId(`https://pi.example/apps/${id}/`)).toBeUndefined();
});

it("deletes an app with every version and its public link", async () => {
	await publishApp(bucket(), "doomed", { "index.html": "1" }, 1_000);
	await publishApp(bucket(), "doomed", { "index.html": "2" }, 2_000);
	await makeAppPublic(bucket(), "doomed");
	const del = (name: string) => appsRoute(new Request(`https://pi.example/apps/${name}`, { method: "DELETE" }), bucket(), "https://apps.example/", name);

	expect((await del("doomed")).status).toBe(200);
	expect(await currentApp(bucket(), "doomed")).toBeUndefined();
	expect(await publicApp(bucket(), "doomed")).toBeUndefined();
	expect((await bucket().list({ prefix: "apps/doomed/" })).objects).toEqual([]);
	expect((await del("doomed")).status).toBe(404);
});
