import { defineExtension, defineTool, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { GitHubApp } from "../github/app.ts";

/**
 * Gated self-deploy (tracker rank 13): the agent can ask to deploy pi-term, but only a commit already on main (merged by
 * the user), only after the user approves the request (src/approvals/), and the deploy itself runs in GitHub Actions
 * (.github/workflows/deploy.yml), which checks the commit is on main and runs typecheck and tests first. The agent's
 * own changes still reach main only through pull requests the user merges.
 */

export const DEPLOY_WORKFLOW = "deploy.yml";

const Parameters = Type.Object({
	action: Type.Union([Type.Literal("status"), Type.Literal("request")], { description: "status: main's head and recent deploys; request: deploy a commit on main" }),
	sha: Type.Optional(Type.String({ description: "request: the full sha of the commit on main to deploy (from status)", pattern: "^[0-9a-f]{40}$" })),
});

type Run = { status: string; conclusion: string | null; html_url: string; created_at: string; display_title?: string; head_sha: string };

function text(value: string, isError = false) {
	return { content: [{ type: "text" as const, text: value }], ...(isError && { isError: true }) };
}

async function json<T>(response: Response, what: string): Promise<T> {
	if (!response.ok) throw new Error(`${what}: GitHub answered ${response.status} ${(await response.text()).slice(0, 200)}`);
	return (await response.json()) as T;
}

export function deployExtension(github: () => GitHubApp | undefined, repo: string) {
	const deploy = defineTool({
		name: "deploy",
		description: `Deploy pi-term (yourself) from ${repo}: only a commit already on main, which the user merged. status shows main's head and recent deploys; request asks to deploy a commit, which waits for the user's approval and then runs in GitHub Actions (typecheck, tests, wrangler deploy). Never use it for code that isn't merged; propose a PR instead.`,
		parameters: Parameters,
		async execute(args, api) {
			if (api.conversationId !== ROOT_CONVERSATION_ID) return text("Deploys are only available in the main chat.", true);
			const app = github();
			if (app === undefined) return text("GitHub access is not set up.", true);
			try {
				const head = await json<{ sha: string; commit: { message: string } }>(await app.api(`/repos/${repo}/commits/main`), "reading main");
				if (args.action === "status") {
					const runs = await json<{ workflow_runs: Run[] }>(await app.api(`/repos/${repo}/actions/workflows/${DEPLOY_WORKFLOW}/runs?per_page=5`), "reading deploys");
					const lines = runs.workflow_runs.map((r) => `- ${r.created_at.slice(0, 16).replace("T", " ")} UTC ${r.head_sha.slice(0, 7)} ${r.status}${r.conclusion ? `/${r.conclusion}` : ""} ${r.html_url}`);
					return text(`main is at ${head.sha} (${head.commit.message.split("\n")[0]}).\nRecent deploys:\n${lines.join("\n") || "- none"}`);
				}
				if (!args.sha) return text("request needs sha (from status)", true);
				// The workflow checks this again; asking here gives a clear answer before anything starts.
				const compare = await json<{ status: string }>(await app.api(`/repos/${repo}/compare/${args.sha}...main`), "checking the commit");
				if (compare.status !== "identical" && compare.status !== "behind") return text(`${args.sha} is not on main (${compare.status}); only merged commits can be deployed.`, true);
				const dispatched = await app.api(`/repos/${repo}/actions/workflows/${DEPLOY_WORKFLOW}/dispatches`, { method: "POST", body: { ref: "main", inputs: { sha: args.sha } } });
				if (dispatched.status !== 204) await json(dispatched, "starting the deploy");
				return text(`Deploy of ${args.sha.slice(0, 7)} started in GitHub Actions (typecheck, tests, then wrangler deploy). Check it with status in a few minutes.`);
			} catch (error) {
				return text(error instanceof Error ? error.message : String(error), true);
			}
		},
	});
	return defineExtension({ name: "deploy", tools: [deploy] });
}
