/**
 * pi-term from the pi coding agent: a pi extension (tracker rank 15) that links a local pi session with the always-on
 * agent. Install by linking it into pi's extensions folder:
 *
 *   ln -s "$(git rev-parse --show-toplevel)/extensions/pi/pi-term.ts" ~/.pi/agent/extensions/pi-term.ts
 *
 * Set PI_TERM_URL to your Worker's address (e.g. https://pi.example.com) in the shell pi runs in: there is no default,
 * and every command stops with a message until it is set.
 *
 *   /pt send <message>   ask the always-on agent something (its answer arrives in the app, on push, or Telegram)
 *   /pt note <text>      save a quick note to workspace/inbox.md (no model call)
 *   /pt handoff [goal]   summarize this session (you edit it first) and hand it to the always-on agent to carry on,
 *                        e.g. from your phone; it lands in pi-term's memory either way
 *   /pt pull [n]         bring the always-on agent's recent memory (its last n summary lines) into this session
 *
 * Auth is the pt CLI's (cli/auth.ts) but for its CLI login, which these routes don't take; kept self-contained here because pi loads this file on its own: an Access service
 * token (env, or ~/.config/pi-term/access-service-token.json), a cloudflared session, or the bearer token file.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";

/** The Worker PI_TERM_URL names, read at each use. No default: a fresh install must not talk to someone else's Worker. */
function workerUrl(): string | undefined {
	return process.env.PI_TERM_URL?.trim().replace(/\/$/, "") || undefined;
}

export const MISSING_URL = "PI_TERM_URL is not set: point it at your PiTerm Worker, e.g. https://pi.example.com";
const stateDir = process.env.PI_TERM_HOME ?? join(homedir(), ".config/pi-term");

export function authHeaders(): Record<string, string> {
	const { CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } = process.env;
	if (id && secret) return { "cf-access-client-id": id, "cf-access-client-secret": secret };
	try {
		const saved = JSON.parse(readFileSync(join(stateDir, "access-service-token.json"), "utf8"));
		if (saved.clientId && saved.clientSecret) return { "cf-access-client-id": saved.clientId, "cf-access-client-secret": saved.clientSecret };
	} catch {
		// No saved service token.
	}
	const baseUrl = workerUrl();
	if (baseUrl !== undefined) {
		try {
			const token = execFileSync("cloudflared", ["access", "token", `-app=${baseUrl}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
			if (token.startsWith("ey")) return { "cf-access-token": token };
		} catch {
			// No cloudflared session.
		}
	}
	try {
		return { authorization: `Bearer ${readFileSync(join(stateDir, "token"), "utf8").trim()}` };
	} catch {
		return {};
	}
}

async function call(path: string, body?: unknown): Promise<any> {
	const baseUrl = workerUrl();
	if (baseUrl === undefined) throw new Error(MISSING_URL);
	const response = await fetch(`${baseUrl}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { ...authHeaders(), "user-agent": "pi-term-pi-extension", ...(body === undefined ? {} : { "content-type": "application/json" }) },
		body: body === undefined ? undefined : JSON.stringify(body),
		redirect: "manual",
	});
	if (response.status >= 300 && response.status < 400) throw new Error("not signed in to PiTerm (run `cloudflared access login` or set up the service token)");
	const result = (await response.json().catch(() => ({}))) as { error?: string };
	if (!response.ok) throw new Error(result.error ?? `PiTerm answered ${response.status}`);
	return result;
}

/** The last `n` lines of pi-term's memory view, oldest first. */
export function lastMemoryLines(view: string, n: number): string[] {
	return view
		.split("\n")
		.filter((line) => /^\d+\+\d+\|/.test(line))
		.slice(-n);
}

const HANDOFF_PROMPT = `You write a handoff note from a coding session to the user's always-on assistant, which will carry on (often from the user's phone) and remember it. From the conversation, state: what was being worked on and where (repo, branch, folder), what was decided and done, what is left, and anything the assistant must know to continue. Name files and commands exactly. Be brief: at most 25 lines. No preamble.`;

async function handoffText(goal: string, ctx: ExtensionCommandContext): Promise<string | undefined> {
	const branch = ctx.sessionManager.getBranch();
	const messages = branch.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
	if (messages.length === 0 || ctx.model === undefined) return undefined;
	const conversation = serializeConversation(convertToLlm(messages)).slice(-60_000);
	const ask: Message = {
		role: "user",
		content: [{ type: "text", text: `## Conversation\n\n${conversation}\n\n## What the user wants next\n\n${goal || "Carry on from where this left off."}` }],
		timestamp: Date.now(),
	};
	const reply = await ctx.modelRegistry.complete(ctx.model, { systemPrompt: HANDOFF_PROMPT, messages: [ask] }, { cacheRetention: "none" });
	return reply.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n").trim() || undefined;
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("pt", {
		description: "PiTerm: /pt send <message> | note <text> | handoff [goal] | pull [n]",
		handler: async (args, ctx) => {
			const [sub = "", ...rest] = args.trim().split(/\s+/);
			const text = args.trim().slice(sub.length).trim();
			try {
				// Before any model call or editor (handoff), so a missing address is said at once.
				if (["send", "note", "handoff", "pull"].includes(sub) && workerUrl() === undefined) return ctx.ui.notify(`PiTerm: ${MISSING_URL}`, "error");
				if (sub === "send" && text) {
					await call("/submit", { text: `[From pi on ${hostname()}, in ${ctx.cwd}] ${text}` });
					return ctx.ui.notify("Sent to PiTerm; its answer comes to the app.", "info");
				}
				if (sub === "note" && text) {
					const saved = await call("/capture", { text });
					return ctx.ui.notify(saved.written ? "Saved to workspace/inbox.md." : "Noted; it goes into workspace/inbox.md when the Mac syncs.", "info");
				}
				if (sub === "handoff") {
					ctx.ui.notify("Writing the handoff note…", "info");
					const draft = await handoffText(text, ctx);
					if (draft === undefined) return ctx.ui.notify("Nothing to hand off yet (or no model selected).", "error");
					const edited = ctx.hasUI ? await ctx.ui.editor("Handoff to PiTerm (edit, then save)", draft) : draft;
					if (edited === undefined || edited.trim() === "") return ctx.ui.notify("Cancelled.", "info");
					await call("/submit", { text: `[Handoff from pi on ${hostname()}, in ${ctx.cwd}. Take this over; tell me briefly what you'll do next.]\n\n${edited.trim()}` });
					return ctx.ui.notify("Handed off to PiTerm.", "info");
				}
				if (sub === "pull") {
					const n = Math.min(Math.max(Number(rest[0]) || 25, 1), 200);
					const memory = await call("/memory?view");
					const lines = lastMemoryLines(String(memory.view ?? ""), n);
					if (lines.length === 0) return ctx.ui.notify("PiTerm's memory is empty.", "info");
					pi.sendMessage({
						customType: "pi-term-memory",
						content: `Recent memory from PiTerm, the user's always-on assistant (oldest first; "id+n|kind: text", summaries of earlier conversation):\n${lines.join("\n")}`,
						display: true,
					});
					return ctx.ui.notify(`Added PiTerm's last ${lines.length} memory lines to this session.`, "info");
				}
				ctx.ui.notify("Usage: /pt send <message> | /pt note <text> | /pt handoff [goal] | /pt pull [n]", "error");
			} catch (error) {
				ctx.ui.notify(`PiTerm: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
