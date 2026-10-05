/**
 * POSIX path math matching Node's `path.posix.join`/`resolve`, so the AgentDO answers a runner's pure path calls
 * without a round trip. Runners are macOS or Linux, so POSIX semantics are the runner's semantics.
 */

export function normalize(path: string): string {
	if (path === "") return ".";
	const absolute = path.startsWith("/");
	const trailing = path.endsWith("/");
	const segments: string[] = [];
	for (const segment of path.split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			if (segments.length > 0 && segments.at(-1) !== "..") segments.pop();
			else if (!absolute) segments.push("..");
			continue;
		}
		segments.push(segment);
	}
	let result = segments.join("/");
	if (result === "" && !absolute) result = ".";
	if (result !== "" && trailing) result += "/";
	return (absolute ? "/" : "") + result;
}

export function join(...parts: string[]): string {
	const joined = parts.filter((part) => part.length > 0).join("/");
	return joined === "" ? "." : normalize(joined);
}

/** `path.posix.resolve(cwd, path)` for an absolute `cwd`. */
export function resolve(cwd: string, path: string): string {
	const normalized = normalize(path.startsWith("/") ? path : `${cwd}/${path}`);
	return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}
