import { appPdf } from "./pdf.ts";
import { APP_NAME, currentApp, deleteApp, listApps, makeAppPrivate, makeAppPublic, PUBLIC_PREFIX, publicApp } from "./store.ts";

/**
 * The user's control over an app's public link (pi-term's Worker, behind sign-in; the agent has no way to call it):
 * GET `/apps` lists every app, newest first (the app's Artifacts page reads `/gallery`, src/gallery.ts); GET `/apps/<name>` reports one; POST
 * `/apps/<name>/public` makes the current version public (or moves the public link to it); DELETE takes it down. DELETE
 * `/apps/<name>` removes the app, every version and its public link. GET `/apps/<name>/pdf` downloads it as a PDF (pdf.ts).
 */
export async function appsRoute(request: Request, bucket: R2Bucket, appsUrl: string, path: string, demosUrl?: string, browser?: BrowserRun): Promise<Response> {
	const appsBase = appsUrl.replace(/\/$/, "");
	const demosBase = demosUrl?.replace(/\/$/, "") ?? appsBase;
	const describe = (name: string, version: number, shared: { version: number } | undefined, demo?: true) => {
		const base = demo ? demosBase : appsBase;
		return { name, version, url: `${base}/${name}/`, publicVersion: shared?.version ?? null, publicUrl: shared === undefined ? null : `${base}/${PUBLIC_PREFIX}/${name}/` };
	};
	if (path === "") {
		if (request.method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
		const apps = await listApps(bucket);
		return Response.json({ apps: await Promise.all(apps.map(async (app) => ({ ...describe(app.name, app.version, await publicApp(bucket, app.name), app.demo), updatedAt: app.updatedAt }))) });
	}
	const [name = "", action, ...extra] = path.split("/");
	if (!APP_NAME.test(name) || extra.length > 0 || (action !== undefined && action !== "public" && action !== "pdf")) return Response.json({ error: "not found" }, { status: 404 });
	if (action === "pdf") {
		// Only the app's name comes from the request: the address rendered is built here (never one from the caller).
		return request.method === "GET" ? appPdf(bucket, browser, appsUrl, name) : Response.json({ error: "method not allowed" }, { status: 405 });
	}
	if (action === undefined && request.method === "DELETE") {
		return (await deleteApp(bucket, name)) ? Response.json({ deleted: true }) : Response.json({ error: `there is no app ${name}` }, { status: 404 });
	}
	if (action === "public" && request.method === "POST") await makeAppPublic(bucket, name);
	else if (action === "public" && request.method === "DELETE") await makeAppPrivate(bucket, name);
	else if (request.method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
	const app = await currentApp(bucket, name);
	if (app === undefined) return Response.json({ error: `there is no app ${name}` }, { status: 404 });
	return Response.json(describe(name, app.version, await publicApp(bucket, name), app.demo));
}
