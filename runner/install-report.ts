/**
 * For install.sh: what kind of machine this is, as `installReport` (platform.ts) puts it, one `key=value` per line.
 *
 *   node runner/install-report.ts <repo> <access.jsonc>
 *
 * The access file's folders are read loosely, for the warning about Windows drives: a broken file is the runner's to
 * report.
 */
import { readFileSync } from "node:fs";
import { canonical, expandHome, parseJsonc } from "./access.ts";
import { hostPlatform, installReport } from "./platform.ts";

const [repo = process.cwd(), accessFile] = process.argv.slice(2);
let folders: string[] = [];
try {
	const config = parseJsonc(readFileSync(accessFile ?? "", "utf8")) as { folders?: { path?: unknown }[] };
	folders = (config.folders ?? [])
		.map((folder) => folder?.path)
		.filter((path): path is string => typeof path === "string")
		.map((path) => canonical(expandHome(path)));
} catch {
	// No access file yet, or a broken one.
}
console.log(installReport(hostPlatform(), { repo: canonical(repo), folders, path: process.env.PATH ?? "" }).join("\n"));
