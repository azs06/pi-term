/**
 * Where things are in the cloud workspace. The same names as on a machine, so `~/workspace/USER.md` means the same file
 * wherever an agent works.
 */
export const HOME = "/home/pi";
export const ROOT = `${HOME}/workspace`;
/** Scratch space: kept a day, no earlier versions. */
export const TMP = "/tmp";

/** `path` seen from `cwd`, without `.`, `..` or doubled slashes; `~` is the home folder. */
export function absolute(path: string, cwd: string): string {
	if (path === "~" || path.startsWith("~/")) path = HOME + path.slice(1);
	const parts: string[] = [];
	for (const part of (path.startsWith("/") ? path : `${cwd}/${path}`).split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
	}
	return `/${parts.join("/")}`;
}

export const parentOf = (path: string): string => path.slice(0, path.lastIndexOf("/")) || "/";
export const nameOf = (path: string): string => (path === "/" ? "/" : path.slice(path.lastIndexOf("/") + 1));
export const isInside = (path: string, folder: string): boolean => path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);

/** The cloud workspace where a machine's runner id goes: with a dot, which no runner's id can have (src/runner/tokens.ts). */
export const WORKSPACE = "cloud.workspace";
