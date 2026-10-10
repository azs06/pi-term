import { defineExtension, defineTool, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { deleteApp, listApps, MAX_APP_BYTES, MAX_APP_FILES, PUBLIC_PREFIX, publicApp, publishApp } from "./store.ts";

/** The agent's side of hosted apps: publish (a new version goes live), list, and delete. */

const Parameters = Type.Object({
	action: Type.Union([Type.Literal("publish"), Type.Literal("list"), Type.Literal("delete")], { description: "publish an app (new version), list apps, or delete one" }),
	name: Type.Optional(Type.String({ description: "publish/delete: the app's name, lower-case letters, digits, dashes (its URL path)" })),
	files: Type.Optional(
		Type.Record(Type.String(), Type.String(), {
			description: "publish: every file of the app by relative path, e.g. {\"index.html\": \"…\", \"app.js\": \"…\"}; text only. A worker.js (an ES module exporting fetch) answers requests no file matches.",
		}),
	),
});

function text(value: string, isError = false) {
	return { content: [{ type: "text" as const, text: value }], ...(isError && { isError: true }) };
}

export function appsExtension(bucket: R2Bucket, appsUrl: string) {
	const base = appsUrl.replace(/\/$/, "");
	const app = defineTool({
		name: "app",
		description: `Build small web apps for the user and host them at ${base}/<name>/ (private, behind their sign-in): a tracker, a calculator, a dashboard for something you made. Only the user can make an app public, with the button under its link in the chat; a public link (${base}/${PUBLIC_PREFIX}/<name>/) keeps serving the version they approved, so a new publish stays private until they update it there. You can't make an app public. Send every file each time you publish; the new version replaces the old. Static files (HTML, CSS, JS, JSON, SVG) at most ${MAX_APP_FILES} files and ${MAX_APP_BYTES / 1024 / 1024} MB. An optional worker.js (an ES module with a default fetch handler) answers requests no file matches, e.g. /api/…; it runs with no network and no storage. Pages can only talk to their own origin. For lasting data, keep it in the page (localStorage).`,
		parameters: Parameters,
		async execute(args, api) {
			if (api.conversationId !== ROOT_CONVERSATION_ID) return text("Apps are only available in the main chat.", true);
			try {
				if (args.action === "list") {
					const apps = await listApps(bucket);
					const shared = await Promise.all(apps.map((a) => publicApp(bucket, a.name)));
					const line = (a: (typeof apps)[number], i: number) => {
						const pub = shared[i] === undefined ? "private" : `public v${shared[i]!.version} at ${base}/${PUBLIC_PREFIX}/${a.name}/`;
						return `${a.name}: v${a.version}, ${a.files.length} files${a.hasWorker ? " + worker" : ""} — ${base}/${a.name}/ (${pub})`;
					};
					return text(apps.length ? apps.map(line).join("\n") : "No apps yet.");
				}
				if (!args.name) return text(`${args.action} needs name`, true);
				if (args.action === "delete") return text((await deleteApp(bucket, args.name)) ? `Deleted ${args.name}.` : `There is no app ${args.name}.`);
				const manifest = await publishApp(bucket, args.name, args.files ?? {});
				return text(`Published ${manifest.name} v${manifest.version}: ${base}/${manifest.name}/ — give the user this link.`);
			} catch (error) {
				return text(error instanceof Error ? error.message : String(error), true);
			}
		},
	});
	return defineExtension({ name: "apps", tools: [app] });
}
