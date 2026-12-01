import { listApps, PUBLIC_PREFIX, publicApp } from "./apps/store.ts";

/**
 * What the agent made, for the app's Artifacts (the sidebar's count and the page): the hosted apps (src/apps/) and the
 * files it shared (src/files/), newest first, each with its private link and, if the user made one, its public link.
 * Named apart from src/artifacts/, which is Cloudflare Artifacts, where the notes repo lives.
 */

export type GalleryItem =
	| {
			/** An app with no script or worker is a page. */
			readonly kind: "app" | "page";
			/** A site the agent hosted from a machine's build folder (src/apps/demo.ts). */
			readonly demo?: true;
			readonly name: string;
			readonly version: number;
			readonly url: string;
			readonly publicUrl: string | null;
			/** The version the public link serves (the one the user made public), null when not public; older than `version` once the app has been published again. */
			readonly publicVersion: number | null;
			readonly updatedAt: number;
	  }
	| {
			readonly kind: "file";
			readonly id: string;
			readonly name: string;
			readonly url: string;
			readonly publicUrl: string | null;
			readonly contentType: string;
			readonly size: number;
			readonly updatedAt: number;
	  };

/** The newest this many shared files are listed. */
export const MAX_FILES = 500;
/** Files with nothing that runs: an app made only of these is a page. */
const STATIC = /\.(html?|css|md|txt|json|png|jpe?g|gif|svg|webp|avif|ico|woff2?)$/i;

/** The shared files (src/files/), newest first, at most `MAX_FILES`. */
export async function sharedFiles(bucket: R2Bucket, base: string): Promise<GalleryItem[]> {
	const shared = new Set<string>();
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix: "public/", cursor });
		for (const object of page.objects) shared.add(object.key.slice("public/".length));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	const files: GalleryItem[] = [];
	do {
		const page = await bucket.list({ prefix: "files/", cursor, include: ["httpMetadata", "customMetadata"] });
		for (const object of page.objects) {
			const [, id = "", ...rest] = object.key.split("/");
			const name = rest.join("/");
			if (!id || !name) continue;
			const link = `${id}/${encodeURIComponent(name)}`;
			files.push({
				kind: "file",
				id,
				name,
				url: `${base}/files/${link}`,
				publicUrl: shared.has(id) ? `${base}/s/${link}` : null,
				contentType: object.httpMetadata?.contentType ?? "application/octet-stream",
				size: object.size,
				updatedAt: Date.parse(object.customMetadata?.sharedAt ?? "") || object.uploaded.getTime(),
			});
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return files.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_FILES);
}

/** GET `/gallery`: `{ items }`, newest first. Apps are left out when they are not set up (no `APPS_URL`). */
export async function galleryRoute(request: Request, bucket: R2Bucket, appsUrl: string | undefined, baseUrl: string, demosUrl?: string): Promise<Response> {
	if (request.method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
	const base = baseUrl.replace(/\/$/, "");
	const appsBase = appsUrl?.replace(/\/$/, "");
	// A demo is served by the demos host (src/apps/demo.ts).
	const demosBase = demosUrl?.replace(/\/$/, "") ?? appsBase;
	const apps: GalleryItem[] =
		appsBase === undefined
			? []
			: await Promise.all(
					(await listApps(bucket)).map(async (app) => {
						const shared = await publicApp(bucket, app.name);
						return {
							kind: !app.demo && !app.hasWorker && app.files.every((file) => STATIC.test(file)) ? ("page" as const) : ("app" as const),
							...(app.demo ? { demo: true as const } : {}),
							name: app.name,
							version: app.version,
							url: `${app.demo ? demosBase : appsBase}/${app.name}/`,
							publicUrl: shared === undefined ? null : `${app.demo ? demosBase : appsBase}/${PUBLIC_PREFIX}/${app.name}/`,
							publicVersion: shared?.version ?? null,
							updatedAt: app.updatedAt,
						};
					}),
				);
	const items = [...apps, ...(await sharedFiles(bucket, base))].sort((a, b) => b.updatedAt - a.updatedAt);
	return Response.json({ items });
}
