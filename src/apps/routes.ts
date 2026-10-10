import { APP_NAME, currentApp, makeAppPrivate, makeAppPublic, PUBLIC_PREFIX, publicApp } from "./store.ts";

/**
 * The user's control over an app's public link (pi-term's Worker, behind sign-in; the agent has no way to call it):
 * GET `/apps/<name>` reports it; POST `/apps/<name>/public` makes the current version public (or moves the public link
 * to it); DELETE takes it down.
 */
export async function appsRoute(request: Request, bucket: R2Bucket, appsUrl: string, path: string): Promise<Response> {
	const [name = "", action, ...extra] = path.split("/");
	if (!APP_NAME.test(name) || extra.length > 0 || (action !== undefined && action !== "public")) return Response.json({ error: "not found" }, { status: 404 });
	if (action === "public" && request.method === "POST") await makeAppPublic(bucket, name);
	else if (action === "public" && request.method === "DELETE") await makeAppPrivate(bucket, name);
	else if (request.method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
	const app = await currentApp(bucket, name);
	if (app === undefined) return Response.json({ error: `there is no app ${name}` }, { status: 404 });
	const shared = await publicApp(bucket, name);
	const base = appsUrl.replace(/\/$/, "");
	return Response.json({
		name,
		version: app.version,
		url: `${base}/${name}/`,
		publicVersion: shared?.version ?? null,
		publicUrl: shared === undefined ? null : `${base}/${PUBLIC_PREFIX}/${name}/`,
	});
}
