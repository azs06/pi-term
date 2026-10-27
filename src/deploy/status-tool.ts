import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { type DeployStatus, statusText } from "./status.ts";

/**
 * deploy_status: where pi-term's own deploys stand (src/deploy/status.ts), read-only, for every chat with Main. The
 * status comes from the agent's cache (`status`), shared with Settings' Deployment section (GET /deploys).
 */

const Parameters = Type.Object({
	fresh: Type.Optional(Type.Boolean({ description: "true to ask GitHub again now rather than use a status up to 30 s old" })),
});

export function deployStatusExtension(status: (fresh: boolean) => Promise<DeployStatus>) {
	const tool = defineTool({
		name: "deploy_status",
		description:
			"See where pi-term's own deploys stand: which commit of main is live (with its PR and Cloudflare version), whether the newest commit's Workers Build is queued, deploying, deployed or failed, and the last few builds with links to them. Read-only. Use it when the user asks whether something is deployed, or after a PR of pi-term's merges.",
		parameters: Parameters,
		replay: "safe",
		async execute(args) {
			try {
				return { content: [{ type: "text" as const, text: statusText(await status(args.fresh === true)) }] };
			} catch (error) {
				return { content: [{ type: "text" as const, text: `Couldn't read the deploys: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
			}
		},
	});
	return defineExtension({ name: "deploy-status", tools: [tool] });
}
