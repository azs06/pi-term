/**
 * For install.sh: the bubblewrap and pasta the runner will use on this machine, chosen and probed by the runner's own
 * code (access.ts `probeForPolicy`) for the policy it would load, one `key=value` per line:
 *
 *   bwrap=<path>, bwrap_from=system|bundled   or   bwrap_error=<why there is no sandbox>
 *   pasta=<path>, pasta_from=system|bundled   or   pasta_error=<why commands have no network>
 *
 *   node runner/sandbox-probe.ts <state folder>
 *
 * install.sh runs it as the unit runs the runner: in the repo (the unit's working directory) and with the unit's PATH.
 * So install.sh never looks a program up, or runs one, by rules of its own: pi-term's copies run only as the checked
 * copies in the state folder (`bundledTool`), and the machine's only when the runner would take them (`findProgram`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ProbeRunners, policyFrom, probeForPolicy } from "./access.ts";
import { detectPlatform } from "./platform.ts";

/** The report's lines for the runner's state folder `stateDir`; `extra` is for tests (probe runners, owners). */
export function sandboxReport(stateDir: string, extra: { readonly run?: ProbeRunners; readonly owners?: readonly number[] } = {}): string[] {
	const file = join(stateDir, "access.jsonc");
	let text: string | undefined;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		text = undefined;
	}
	const probe = probeForPolicy(policyFrom(text, file, stateDir, detectPlatform()), stateDir, extra);
	// One line each, whatever a reason holds.
	const line = (key: string, value: string) => `${key}=${value.replaceAll(/[\r\n]+/g, " ")}`;
	if (!probe.ok) return [line("bwrap_error", probe.reason)];
	const lines = [line("bwrap", probe.tool.path), line("bwrap_from", probe.tool.origin)];
	if (probe.network.ok && probe.pastaTool !== undefined) lines.push(line("pasta", probe.pastaTool.path), line("pasta_from", probe.pastaTool.origin));
	else if (!probe.network.ok) lines.push(line("pasta_error", probe.network.reason));
	return lines;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [stateDir] = process.argv.slice(2);
	if (!stateDir) {
		console.error("usage: node runner/sandbox-probe.ts <state folder>");
		process.exit(2);
	}
	console.log(sandboxReport(stateDir).join("\n"));
}
