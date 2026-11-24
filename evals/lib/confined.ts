/**
 * Running code the agent wrote, for a check: under macOS's sandbox, built by the runner's own profile writer
 * (runner/access.ts) from a policy stricter than any run machine's. It may read the folders a check names and the
 * system and node's own folders, write only a fresh temp folder, reach no network and start no other process, with a
 * minimal environment (no keys) and a time limit. Elsewhere it refuses: agent-written code never runs unconfined.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { canonical, policyFrom, seatbeltProfile } from "../../runner/access.ts";

export type Confined = { readonly ok: boolean; readonly stdout: string; readonly stderr: string; readonly error?: string };

/** The sandbox profile: reads of `reads` (canonical), writes only in `scratch`, no network, no process but the first. */
export function confinedProfile(reads: readonly string[], scratch: string): string {
	const config = { folders: reads.map((path) => ({ path, access: "read" })) };
	const stateDir = join(scratch, ".state");
	const policy = policyFrom(JSON.stringify(config), "eval check", stateDir);
	if (policy.summary.error !== undefined) throw new Error(policy.summary.error);
	// Not /tmp: a run machine's scratch is shared, this one's is its own. No tool paths (~/.gitconfig, ~/.nvm…): node's
	// own folder is read as the file helper's is.
	const strict = { ...policy, scratch: [canonical(scratch)], toolPaths: [], toolWritePaths: [], keychain: undefined, shellEnv: {} };
	const node = dirname(dirname(process.execPath));
	return `${seatbeltProfile(strict, [node, canonical(node)])}(deny network*)\n(deny process-fork)\n`;
}

/** Run `node` with `args` confined (see the top), in `cwd`, reading `reads` too. */
export function runNodeConfined(args: readonly string[], options: { cwd: string; reads: readonly string[]; timeoutMs?: number }): Confined {
	if (process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")) return { ok: false, stdout: "", stderr: "", error: "agent-written code runs only under macOS's sandbox (sandbox-exec), which this computer lacks" };
	const scratch = mkdtempSync(join(tmpdir(), "pte-check-"));
	try {
		const profile = confinedProfile(options.reads, scratch);
		const result = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, process.execPath, ...args], {
			cwd: options.cwd,
			env: { PATH: "/usr/bin:/bin", HOME: scratch, TMPDIR: scratch, LANG: "en_US.UTF-8" },
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: options.timeoutMs ?? 15_000,
			killSignal: "SIGKILL",
			maxBuffer: 1024 * 1024,
		});
		const timedOut = result.error !== undefined && /ETIMEDOUT/.test(String((result.error as NodeJS.ErrnoException).code ?? result.error.message));
		return {
			ok: result.status === 0,
			stdout: result.stdout ?? "",
			stderr: result.stderr ?? "",
			...(result.error !== undefined && { error: timedOut ? `timed out after ${(options.timeoutMs ?? 15_000) / 1000} s` : result.error.message }),
		};
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
