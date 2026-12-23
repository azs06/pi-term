import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { type ChatOf, mainChatOnly } from "../conversations/deliver.ts";
import type { FileShares } from "../files/shares.ts";
import type { DemoMachine } from "./demo.ts";
import { listed, publishAppFolder } from "./folder.ts";
import { createPreview, currentApp, deleteApp, listApps, makeAppPrivate, makeAppPublic, MAX_APP_ASSET_BYTES, MAX_APP_BYTES, MAX_APP_FILES, offersPdf, PREVIEW_MS, PREVIEW_PREFIX, PUBLIC_PREFIX, publicApp, publishApp, setAppPdf } from "./store.ts";

/**
 * The agent's side of hosted apps: publish (a new version goes live), list, delete, preview (a 30-minute link the
 * browser tool can open, to look at what it built), and, only while approvals are on (src/approvals/), share (make a
 * version public once the user approves) and unshare. It also says which are worth a PDF (`pdf`, on publish or alone). In any of the user's chats (a temporary one too: an app is work
 * the user asked for, kept like a file), never in a helper's or job's run.
 */

const actions = (canShare: boolean, canDemo: boolean) => {
	const demo = canDemo ? [Type.Literal("demo")] : [];
	const demoWords = canDemo ? ", demo (host a built site's folder from the machine)" : "";
	return canShare
		? Type.Union([Type.Literal("publish"), ...demo, Type.Literal("list"), Type.Literal("delete"), Type.Literal("preview"), Type.Literal("pdf"), Type.Literal("share"), Type.Literal("unshare")], {
				description: `publish an app (new version)${demoWords}, list apps, delete one (an app or a demo: takes it down), preview it (a link to look at it), pdf (turn its Download PDF on or off without publishing), share (make a version public, after the user approves) or unshare it`,
			})
		: Type.Union([Type.Literal("publish"), ...demo, Type.Literal("list"), Type.Literal("delete"), Type.Literal("preview"), Type.Literal("pdf")], { description: `publish an app (new version)${demoWords}, list apps, delete one (an app or a demo: takes it down), preview it (a link to look at it), or pdf (turn its Download PDF on or off without publishing)` });
};

const WHERE = "on the machine (absolute, ~/..., or relative to the working folder), e.g. build/ or dist/ after a";

const folderWords = (canDemo: boolean, canRead: boolean) =>
	[
		...(canRead ? [`publish: a folder ${WHERE} build, to read the app's files from instead of \`files\` and \`assets\` (use it for built bundles and anything too large to type)`] : []),
		...(canDemo ? [`demo: the build's output folder ${WHERE} static build`] : []),
	].join("; ");

const parameters = (canShare: boolean, canDemo: boolean, canRead: boolean) =>
	Type.Object({
		action: actions(canShare, canDemo),
		...((canDemo || canRead) && { folder: Type.Optional(Type.String({ description: folderWords(canDemo, canRead) })) }),
		name: Type.Optional(Type.String({ description: "the app's name, lower-case letters, digits, dashes (its URL path)" })),
		...(canShare && { version: Type.Optional(Type.Number({ description: "share: the version to make public, the current one (from publish or list)" })) }),
		pdf: Type.Optional(
			Type.Boolean({
				description:
					"publish, pdf: whether the user gets Download PDF for it. true for something read from top to bottom that they may keep, print or send: a report, summary, itinerary, invoice, CV, recipe. false for something used on screen: a tracker, calculator, game, dashboard, or anything whose content is behind tabs or kept in the page. Choose it on the first publish; left out later, the last choice stays.",
			}),
		),
		files: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description: "publish: every text file of the app by relative path, e.g. {\"index.html\": \"…\", \"app.js\": \"…\"}; text only. A worker.js (an ES module exporting fetch) answers requests no file matches.",
			}),
		),
		assets: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description:
					"publish: raster images, audio, video, fonts, PDF, or plain data to bundle from shared files (id or link from generate_image, share_file, or shared_files) by relative path, e.g. {\"hero.jpg\": \"https://…/files/<id>/…\"} (put SVG in files). Reference them by that relative path in HTML/CSS.",
			}),
		),
	});

/** `machine`: the tool's environment. */
export type PublishDemo = (machine: unknown, name: string, folder: string, context: Context) => Promise<{ version: number; files: readonly string[]; bytes: number }>;

function text(value: string, isError = false) {
	return { output: [{ type: "text" as const, text: value }], ...(isError && { isError: true }) };
}

/**
 * `canShare`: only when outward actions wait for the user's approval, since a public link is open to anyone.
 * `canLook`: the browser tool is there, so a preview can be opened and screenshotted.
 * `isJob`: whether a conversation is a scheduled job's run, which may use the tool but never share or unshare.
 * `published`: told of each app or demo published, and the chat it was published in (src/published.ts: the app's strip
 * of what a chat put online). `demo`: hosts a built site's folder from the run's machine (src/apps/demo.ts), served at
 * `demo.url`, the demos host, an origin apart from the apps'. `shares`: the file uploads `publish` reads a folder of the
 * run's machine through (src/apps/folder.ts).
 */
export function appsExtension(
	bucket: R2Bucket,
	appsUrl: string,
	canShare = false,
	canLook = false,
	chatOf: ChatOf = mainChatOnly,
	isJob: (conversationId: ConversationId) => boolean = () => false,
	published: (conversationId: ConversationId, name: string) => void = () => {},
	demo?: { readonly url: string; readonly publish: PublishDemo },
	sharedOrigins: readonly string[] = [],
	shares?: Pick<FileShares, "store">,
) {
	const base = appsUrl.replace(/\/$/, "");
	const demosBase = demo?.url.replace(/\/$/, "") ?? base;
	const baseOf = (app: { readonly demo?: true } | undefined) => (app?.demo ? demosBase : base);
	const minutes = PREVIEW_MS / 60_000;
	const look = canLook
		? ` To see what you built, preview it and open the link with the browser tool, then screenshot it; fix what looks wrong and publish again (each version needs a new preview). Do this before telling the user an app is done.`
		: ` preview gives a ${minutes}-minute link to the current version that works without sign-in.`;
	const demoText = demo
		? ` demo shows the user a site you built in a repo: run its static build on the machine, then demo with name and folder (the output folder, with index.html). Use it, not a local server, tunnel or Cloudflare branch preview, which you can't take down. It is at ${demosBase}/<name>/, theirs only; delete takes it down. Not in a scheduled job.`
		: "";
	const folderText = shares
		? ` For a built app (a minified bundle, images) or anything too large to type, don't send \`files\`: build into a folder on the machine and publish with name and \`folder\`. Its HTML, CSS, JS, JSON, SVG and worker.js count as \`files\`, everything else (media, fonts, PDF, plain data) as \`assets\`, under the same limits; other types (a source map, .wasm) are refused, and dotfiles, node_modules, symlinks and precompressed .br/.gz copies are left out. \`folder\` is the whole app: it can't be combined with \`files\` or \`assets\`. Build with relative asset paths. Not in a scheduled job.`
		: "";
	const app = defineTool({
		name: "app",
		description: `Build small web apps for the user and host them at ${base}/<name>/ (private, behind their sign-in): a tracker, a calculator, a dashboard for something you made. ${
			canShare
				? `When the user wants an app public, use share with its current version: they approve or deny it in the app, then it's also served without sign-in at ${base}/${PUBLIC_PREFIX}/<name>/. Never share unasked; a public link is open to anyone who has it. The public link keeps serving the version they approved, so a new publish stays private until you share it again (with their OK). unshare takes the public link down.`
				: `Only the user can make an app public, with the button under its link in the chat; a public link (${base}/${PUBLIC_PREFIX}/<name>/) keeps serving the version they approved, so a new publish stays private until they update it there. You can't make an app public.`
		} Send every file each time you publish; the new version replaces the old.${folderText} Static files (HTML, CSS, JS, JSON, SVG) at most ${MAX_APP_FILES} files and ${MAX_APP_BYTES / 1024 / 1024} MB, plus optional bundled media/binary assets via \`assets\` (up to ${MAX_APP_ASSET_BYTES / 1024 / 1024} MB, from generate_image or share_file: raster images, audio, video, fonts, PDF — put SVG in \`files\`, not \`assets\`). Pass \`{"hero.jpg": fileLinkOrId}\` in \`assets\` and use relative \`hero.jpg\` in HTML/CSS; own-origin \`/files/\` or \`/s/\` links left in \`files\` are also bundled and rewritten automatically (so don't pass the same file both ways), ensuring images load under the app's strict CSP and work in previews and public links. An optional worker.js (an ES module with a default fetch handler) answers requests no file matches, e.g. api/…; it runs with no network and no storage. Pages can only talk to their own origin. Use relative paths inside an app (style.css, hero.jpg, api/sum, never /style.css or cross-origin URLs): the same files are served at /<name>/, at its public link, and in previews. For lasting data, keep it in the page (localStorage).${look}${demoText}`,
		parameters: parameters(canShare, demo !== undefined, shares !== undefined),
		async execute(args, api, context) {
			const action = args.action as string;
			const job = isJob(api.conversationId);
			if (chatOf(api.conversationId) === undefined && !job) return text("Apps are only available in the user's chats and scheduled jobs.", true);
			if (job && (action === "share" || action === "unshare")) return text("A scheduled job can't change who can see an app: only the user can make one public or private.", true);
			try {
				if (action === "list") {
					const apps = await listApps(bucket);
					const shared = await Promise.all(apps.map((a) => publicApp(bucket, a.name)));
					const line = (a: (typeof apps)[number], i: number) => {
						const pub = shared[i] === undefined ? "private" : `public v${shared[i]!.version} at ${baseOf(a)}/${PUBLIC_PREFIX}/${a.name}/`;
						return `${a.name}: ${a.demo ? "demo, " : ""}v${a.version}, ${a.files.length} files${a.hasWorker ? " + worker" : ""}${offersPdf(a) ? ", PDF download" : ""} — ${baseOf(a)}/${a.name}/ (${pub})`;
					};
					return text(apps.length ? apps.map(line).join("\n") : "No apps yet.");
				}
				if (!args.name) return text(`${action} needs name`, true);
				if (action === "delete") return text((await deleteApp(bucket, args.name)) ? `Deleted ${args.name}.` : `There is no app ${args.name}.`);
				if (canShare && action === "unshare") {
					const current = await currentApp(bucket, args.name);
					await makeAppPrivate(bucket, args.name);
					return text(`${args.name} is private again; ${baseOf(current)}/${PUBLIC_PREFIX}/${args.name}/ no longer works.`);
				}
				if (canShare && action === "share") {
					// The approvals hook (src/approvals/) already asked the user about this name and version before this runs.
					const version = (args as { version?: number }).version;
					if (version === undefined) return text("share needs version: the current one, from list", true);
					const shared = await makeAppPublic(bucket, args.name, version);
					if (shared === undefined) return text(`There is no app ${args.name}.`, true);
					return text(`${args.name} v${shared.version} is public: ${baseOf(shared)}/${PUBLIC_PREFIX}/${args.name}/ — anyone with this link can open it without signing in. Give the user this link.`);
				}
				if (action === "pdf") {
					if (args.pdf === undefined) return text("pdf needs pdf: true to offer Download PDF, false to stop", true);
					if ((await setAppPdf(bucket, args.name, args.pdf)) === undefined) return text(`There is no app ${args.name}.`, true);
					return text(args.pdf ? `${args.name} now has Download PDF, in its menu on the Artifacts page.` : `${args.name} no longer has Download PDF.`);
				}
				if (action === "preview") {
					const preview = await createPreview(bucket, args.name);
					if (preview === undefined) return text(`There is no app ${args.name}.`, true);
					const until = new Date(preview.expiresAt).toISOString().slice(11, 16);
					return text(
						`Preview of ${args.name} v${preview.app.version} until ${until} UTC: ${baseOf(preview.app)}/${PREVIEW_PREFIX}/${args.name}/${preview.token}/ — for looking at it yourself (it opens without sign-in until then), not for sharing; give the user ${baseOf(preview.app)}/${args.name}/.`,
					);
				}
				const folder = (args as { folder?: string }).folder;
				if (demo !== undefined && action === "demo") {
					// A job runs on the machine its schedule names, or none: reading a folder could reach a machine it wasn't given.
					if (job) return text("A scheduled job can't publish a demo: ask in a chat.", true);
					if (!folder) return text("demo needs folder: the build's output folder on the machine", true);
					if (api.env === undefined) return text("No machine is available to read the folder from.", true);
					const made = await demo.publish(api.env, args.name, folder, context);
					published(api.conversationId, args.name);
					const size = made.bytes >= 1024 * 1024 ? `${(made.bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(made.bytes / 1024))} KB`;
					return text(`Published demo ${args.name} v${made.version} (${made.files.length} files, ${size}): ${demosBase}/${args.name}/ — only the user can open it (behind their sign-in). Give the user this link; delete takes it down.`);
				}
				if (action !== "publish") return text(`unknown action ${action}`, true);
				if (folder) {
					if (Object.keys(args.files ?? {}).length > 0 || Object.keys(args.assets ?? {}).length > 0) return text("publish takes folder, or files and assets, not both: the folder is the whole app, so put those files in it", true);
					if (job) return text("A scheduled job can't publish from a folder: send files, or ask in a chat.", true);
					if (shares === undefined) return text("Publishing from a folder isn't set up here: send files.", true);
					if (api.env === undefined) return text("No machine is available to read the folder from.", true);
					const made = await publishAppFolder(bucket, shares, api.env as unknown as DemoMachine, args.name, folder, context, { sharedOrigins, pdf: args.pdf });
					published(api.conversationId, made.name);
					const left = made.leftOut.length > 0 ? ` Left out, as always from a folder: ${listed(made.leftOut)}.` : "";
					const broken =
						made.rootLinks.length > 0
							? ` Warning: these links start at the host's root, so they won't load under /${made.name}/: ${listed(made.rootLinks, 5)}. Rebuild with relative paths (Vite: base "./") and publish again before giving the user the link.`
							: "";
					return text(`Published ${made.name} v${made.version} from ${folder} (${made.files.length} files): ${base}/${made.name}/ — give the user this link.${left}${broken}`);
				}
				const manifest = await publishApp(bucket, args.name, args.files ?? {}, { assets: args.assets, sharedOrigins, pdf: args.pdf });
				published(api.conversationId, manifest.name);
				return text(`Published ${manifest.name} v${manifest.version}: ${base}/${manifest.name}/ — give the user this link.`);
			} catch (error) {
				return text(error instanceof Error ? error.message : String(error), true);
			}
		},
	});
	return defineExtension({ name: "apps", tools: [app] });
}
