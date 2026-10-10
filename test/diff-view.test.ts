import { expect, it } from "vitest";
import { MAX_DIFF_BYTES, repoDiff } from "../src/git-status.ts";

function shell(output: string, exitCode = 0) {
	const calls: { command: string; cwd?: string }[] = [];
	const env = {
		exec: async (command: string, options: { cwd?: string; onOutput?: (text: string) => void }) => {
			calls.push({ command, cwd: options.cwd });
			options.onOutput?.(output);
			return { ok: true as const, value: { exitCode } };
		},
	};
	return { env: env as never, calls };
}

it("reads one file's diff against HEAD in the repo's folder, untracked files as all added", async () => {
	const { env, calls } = shell("diff --git a/x b/x\n+new\n");
	expect(await repoDiff(env, "~/code/app", "src/it's.ts", "/Users/me")).toEqual({ diff: "diff --git a/x b/x\n+new\n", cut: false });
	expect(calls[0].cwd).toBe("/Users/me/code/app");
	expect(calls[0].command).toContain("git ls-files --error-unmatch -- 'src/it'\\''s.ts'");
	expect(calls[0].command).toContain("--no-index -- /dev/null 'src/it'\\''s.ts'");
});

it("refuses paths outside the repo and cuts long diffs", async () => {
	for (const bad of ["../secret", "/etc/passwd", ""]) expect(await repoDiff(shell("").env, "~/r", bad, "/h")).toBeUndefined();
	const long = await repoDiff(shell("x".repeat(MAX_DIFF_BYTES + 10)).env, "~/r", "a", "/h");
	expect(long?.cut).toBe(true);
	expect(long?.diff.length).toBe(MAX_DIFF_BYTES);
	expect(await repoDiff(shell("", 128).env, "~/r", "a", "/h")).toBeUndefined();
});
