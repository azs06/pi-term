/**
 * For install.sh: prints `sandboxReport` (runner/sandbox-report.ts), the bubblewrap and pasta the runner will use here.
 *
 *   node runner/sandbox-probe.ts <state folder>
 */
import { sandboxReport } from "./sandbox-report.ts";

const [stateDir] = process.argv.slice(2);
if (!stateDir) {
	console.error("usage: node runner/sandbox-probe.ts <state folder>");
	process.exit(2);
}
console.log(sandboxReport(stateDir).join("\n"));
