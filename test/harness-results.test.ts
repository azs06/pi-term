import { expect, it } from "vitest";
import { harnessWrote } from "../src/harness-results.ts";

const error = (code: string, output: unknown[] = []) => ({ output, isError: true, diagnostics: [{ severity: "error" as const, code, message: code }] }) as never;

it("tells a result the harness wrote for a call that never ran, or was cut off, from the tool's own", () => {
	for (const code of ["tool_unavailable", "blocked", "invalid_arguments", "invalid_park"]) expect(harnessWrote(error(code)), code).toBe("never-ran");
	for (const code of ["interrupted", "aborted", "restart_limit"]) expect(harnessWrote(error(code)), code).toBe("cut-off");
	// A tool that vanished while its call ran keeps the output it had: the call reached the machine.
	expect(harnessWrote(error("tool_unavailable", [{ type: "text", text: "half" }]))).toBe("cut-off");
	// A later hook's diagnostics don't hide the harness's.
	expect(harnessWrote({ output: [], isError: true, diagnostics: [{ severity: "error", code: "blocked", message: "" }, { severity: "info", code: "machine", message: "" }] } as never)).toBe("never-ran");
	// The tool's own results: a success, an error of its own, a throw.
	expect(harnessWrote({ output: [{ type: "text", text: "ok" }] } as never)).toBeUndefined();
	expect(harnessWrote({ output: [], isError: true } as never)).toBeUndefined();
	expect(harnessWrote(error("tool_error"))).toBeUndefined();
	// Not an error: the code alone decides nothing.
	expect(harnessWrote({ output: [], diagnostics: [{ severity: "error", code: "blocked", message: "" }] } as never)).toBeUndefined();
});
