import { type ConversationId, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { type FileShares, sharedFileId, type Uploader } from "./shares.ts";

const ShareParameters = Type.Object({
	path: Type.String({ description: "The file on the machine: absolute, ~/..., or relative to the working folder", minLength: 1 }),
});

const SharedFilesParameters = Type.Object({
	action: Type.Union([Type.Literal("list"), Type.Literal("delete")], { description: "list the shared files, or delete one" }),
	file: Type.Optional(Type.String({ description: "delete: the file's id or its link" })),
});

/** A size as people read it: 512 B, 1.5 KB, 12 MB. */
export function bytes(size: number): string {
	if (size < 1024) return `${size} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let value = size / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

/**
 * `share_file`: upload a file from the run's machine to the user's file storage and hand back its link; `shared_files` lists and deletes them.
 * `published`: told of each file shared (its id) and the chat it was shared in (src/published.ts).
 */
export function filesExtension(shares: () => FileShares | undefined, published: (conversationId: ConversationId, id: string) => void = () => {}) {
	const shareFile = defineTool({
		name: "share_file",
		description:
			"Send the user a file from the machine: uploads it to their file storage (Cloudflare R2), kept until they delete it, and returns a link. Put the link in your reply. Only the user can open it; they can make a public link to share it with others from the chat (you cannot). For an image they only need to see, embedding its path is enough.",
		parameters: ShareParameters,
		async execute(args, api, context) {
			const files = shares();
			if (files === undefined) return { content: [{ type: "text", text: "File sharing is not configured on this deployment." }], isError: true };
			if (api.env === undefined) return { content: [{ type: "text", text: "No machine is available to read the file from." }], isError: true };
			try {
				const shared = await files.share(api.env as unknown as Uploader, args.path, context);
				const id = sharedFileId(shared.url);
				if (id !== undefined) published(api.conversationId, id);
				const text = `Uploaded ${shared.name} (${bytes(shared.size)}): ${shared.url}\nPut this link in your reply. Only the user can open it; they can make a public link from the chat.`;
				return { content: [{ type: "text", text }], details: { url: shared.url, size: shared.size } };
			} catch (error) {
				return { content: [{ type: "text", text: `Could not share ${args.path}: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
			}
		},
	});
	const sharedFilesTool = defineTool({
		name: "shared_files",
		description:
			"The files shared with the user (share_file's uploads, in their file storage): list them, or delete one for good (its link and any public link stop working). Delete only when the user asks, or a file you shared by mistake.",
		parameters: SharedFilesParameters,
		async execute(args) {
			const files = shares();
			if (files === undefined) return { content: [{ type: "text", text: "File sharing is not configured on this deployment." }], isError: true };
			if (args.action === "list") {
				const list = await files.list();
				const lines = list.flatMap((file) => (file.kind === "file" ? [`- ${file.name} (${bytes(file.size)}, shared ${new Date(file.updatedAt).toISOString().slice(0, 10)}${file.publicUrl ? ", public" : ""}) id ${file.id}`] : []));
				return { content: [{ type: "text", text: lines.length > 0 ? lines.join("\n") : "No shared files." }] };
			}
			const id = sharedFileId(args.file ?? "");
			if (id === undefined) return { content: [{ type: "text", text: "Give the file's id or link (from list)." }], isError: true };
			return (await files.remove(id))
				? { content: [{ type: "text", text: `Deleted ${id}; its links no longer work.` }] }
				: { content: [{ type: "text", text: `There is no shared file ${id}.` }], isError: true };
		},
	});
	return defineExtension({ name: "files", tools: [shareFile, sharedFilesTool] });
}
