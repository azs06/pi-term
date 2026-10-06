import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { FileShares, Uploader } from "./shares.ts";

const ShareParameters = Type.Object({
	path: Type.String({ description: "The file on the machine: absolute, ~/..., or relative to the working folder", minLength: 1 }),
});

function bytes(size: number): string {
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

/** `share_file`: upload a file from the run's machine to the user's file storage and hand back its link. */
export function filesExtension(shares: () => FileShares | undefined) {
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
				const text = `Uploaded ${shared.name} (${bytes(shared.size)}): ${shared.url}\nPut this link in your reply. Only the user can open it; they can make a public link from the chat.`;
				return { content: [{ type: "text", text }], details: { url: shared.url, size: shared.size } };
			} catch (error) {
				return { content: [{ type: "text", text: `Could not share ${args.path}: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
			}
		},
	});
	return defineExtension({ name: "files", tools: [shareFile] });
}
