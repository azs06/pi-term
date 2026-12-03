import type { ToolExecutionResult } from "@earendil-works/pi-durable";

/** The harness's own error for a call it never started: no such tool, bad arguments, a `beforeTool` block, a bad wait at a gate. */
const NEVER_RAN = new Set(["tool_unavailable", "blocked", "invalid_arguments", "invalid_park"]);
/** The harness's own error for a call it started and that was cut off: a restart, the restart limit, an abort. */
const CUT_OFF = new Set(["interrupted", "aborted", "restart_limit"]);

/**
 * Whether the harness wrote `result` itself instead of the tool, and which way. Since pi-durable 1.5 `afterTool` runs
 * for these too (before, only for a call that ran to its end), so a hook that means "the call ran" asks here first.
 *
 * - `never-ran`: the call did not start. The harness's result then has no output and its one error diagnostic
 *   (`harnessError`); a tool that vanished while its call ran (`tool_unavailable` built from the slot) keeps the
 *   output it had, and counts as cut off.
 * - `cut-off`: it started, and did not reach its end.
 * - undefined: the tool's own result, an error of its own included.
 */
export function harnessWrote(result: Pick<ToolExecutionResult, "isError" | "output" | "diagnostics">): "never-ran" | "cut-off" | undefined {
	if (result.isError !== true) return undefined;
	const codes = (result.diagnostics ?? []).filter((diagnostic) => diagnostic.severity === "error").map((diagnostic) => diagnostic.code ?? "");
	if (codes.some((code) => CUT_OFF.has(code))) return "cut-off";
	if (!codes.some((code) => NEVER_RAN.has(code))) return undefined;
	return (result.output ?? []).length === 0 ? "never-ran" : "cut-off";
}
