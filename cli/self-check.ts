/**
 * What `pt update` runs of a new version before it is used: `<its folder>/pt update --self-check <state folder> <scratch>`.
 * Prints what doesn't work here, one line each. It changes nothing in the state folder, which the runner that is up uses:
 * its own files go into `scratch`.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AccessControl } from "../runner/access.ts";
import { confinedFiles } from "../runner/confined-files.ts";
import { sandboxReport } from "../runner/sandbox-report.ts";
import { toolsChoice } from "../runner/sandbox-tools.ts";
import { granted } from "./runtime.ts";
import { addTools, readReport } from "./sandbox-tools.ts";
import { type Host, thisHost } from "./service.ts";

/** What each line starts with. Versions compare theirs, so these stay. */
export type Part = "access" | "sandbox" | "network" | "files";

export async function selfCheck(host: Host, stateDir: string, scratch: string): Promise<string[]> {
	const found: string[] = [];
	const wrong = (part: Part, why: string) => found.push(`${part}: ${why.replaceAll(/[\r\n]+/g, " ")}`);
	const { error } = granted(stateDir);
	if (error !== undefined) wrong("access", error);
	if (host.platform.os !== "darwin") {
		await addTools(host, stateDir).catch((failed: Error) => wrong("sandbox", failed.message));
		const report = readReport(sandboxReport(stateDir, { readOnly: true }));
		if (report.bwrap === undefined) wrong("sandbox", report.bwrap_error ?? "bubblewrap doesn't work");
		else if (report.pasta === undefined) wrong("network", report.pasta_error ?? "pasta doesn't work");
	}
	// The file helper, started as the runner does, but for a machine that grants nothing.
	mkdirSync(scratch, { mode: 0o700 });
	writeFileSync(join(scratch, "access.jsonc"), `{ "folders": [] }\n`);
	if (existsSync(join(stateDir, "sandbox-tools"))) writeFileSync(join(scratch, "sandbox-tools"), toolsChoice(stateDir));
	const access = new AccessControl(join(scratch, "access.jsonc"), scratch);
	const result = await confinedFiles(access).helper().call("exists", "/", ["/"], BACKGROUND_CONTEXT);
	if ("thrown" in result) wrong("files", result.thrown);
	else if (!result.ok) wrong("files", result.error.message);
	return found;
}

export async function run([stateDir, scratch]: readonly string[]): Promise<void> {
	const said = await selfCheck(thisHost(() => {}), stateDir!, scratch!);
	process.stdout.write(said.map((line) => `${line}\n`).join(""), () => process.exit(0));
}
