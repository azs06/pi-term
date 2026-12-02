/**
 * For install.sh: what kind of machine this is, as `installReport` (platform.ts) puts it, one `key=value` per line,
 * and `userns=restricted` where AppArmor restricts unprivileged user namespaces.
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
// Whether AppArmor restricts unprivileged user namespaces (Ubuntu 23.10 and later), read where the runner reads it
// (access.ts): sysctl is often not on a user's PATH (/usr/sbin), or not installed.
let userns: string | undefined;
try {
	userns = readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() === "1" ? "restricted" : undefined;
} catch {
	// No such restriction in this kernel.
}
const lines = installReport(hostPlatform(), { repo: canonical(repo), folders, path: process.env.PATH ?? "" });
console.log([...lines, ...(userns !== undefined ? [`userns=${userns}`] : [])].join("\n"));
