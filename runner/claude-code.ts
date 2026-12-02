import { execFile } from "node:child_process";
import type { ClaudeCodeState } from "../src/runner/protocol.ts";
import { scrubbedEnv } from "./access.ts";
import { type WslInfo, withoutWindowsPath } from "./platform.ts";

/** `claude auth status` is local (its config and the keychain); one that takes longer than this is asked again later. */
export const CLAUDE_STATUS_TIMEOUT_MS = 10_000;

/** What `claude auth status` printed and how it ended: the output, or the error's code (`ENOENT`: not installed). */
export type StatusRun = (env: NodeJS.ProcessEnv) => Promise<{ readonly stdout: string } | { readonly code: string }>;

const runStatus: StatusRun = (env) =>
	new Promise((resolve) => {
		execFile("claude", ["auth", "status"], { env, timeout: CLAUDE_STATUS_TIMEOUT_MS, encoding: "utf8" }, (error, stdout) => {
			// It exits non-zero when signed out, and still prints its JSON then.
			if (error && !stdout) resolve({ code: String((error as NodeJS.ErrnoException).code ?? (error.killed ? "ETIMEDOUT" : "failed")) });
			else resolve({ stdout });
		});
	});

/**
 * Whether Claude Code can run here on the user's subscription, for the hello (src/claude-code/ reads it to choose a
 * machine). It asks `claude auth status` with the environment commands get (the runner's, with its secrets taken
 * out, plus access.jsonc's `shellEnv`, as the shell's), so a `claude` the agent's commands can't find reads as missing
 * here too, and one found only through `shellEnv` (its PATH, CLAUDE_CONFIG_DIR) reads as it would run. Undefined when
 * it can't tell (a timeout, an answer it can't read): the Worker keeps what it was last told.
 */
export async function claudeCodeStatus(
	run: StatusRun = runStatus,
	shellEnv: Readonly<Record<string, string>> = {},
	wsl?: Pick<WslInfo, "drives" | "automountRoot">,
): Promise<ClaudeCodeState | undefined> {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of Object.keys(scrubbedEnv(process.env))) delete env[key];
	Object.assign(env, shellEnv);
	// On WSL, commands get no Windows folders on their PATH (runner/access.ts), so a Windows `claude` they can't run
	// mustn't read as signed in here either.
	if (wsl !== undefined && env.PATH !== undefined) env.PATH = withoutWindowsPath(env.PATH, wsl);
	for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) delete env[key];
	const ran = await run(env);
	if ("code" in ran) return ran.code === "ENOENT" ? "missing" : undefined;
	let status: { loggedIn?: unknown; authMethod?: unknown };
	try {
		status = JSON.parse(ran.stdout) as typeof status;
	} catch {
		return undefined;
	}
	if (status.loggedIn !== true) return "signed-out";
	return status.authMethod === "claude.ai" ? "ok" : "other";
}
