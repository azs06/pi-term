import { posix } from "node:path";
import { expect, it } from "vitest";
import { join, normalize, resolve } from "../src/runner/posix-path.ts";

const PATHS = ["", ".", "./", "..", "../", "/", "//", "a", "a/", "/a/b/../c", "a/./b//c/", "../../x", "/../x", "a/../..", "~", "x/..", "/a/b/", "./a/../../b"];

it("normalize matches node", () => {
	for (const path of PATHS) expect(normalize(path), JSON.stringify(path)).toBe(posix.normalize(path));
});

it("join matches node", () => {
	const cases: string[][] = [[], [""], ["a", "b"], ["a/", "b/"], ["/a", "../b"], ["", "a", ""], ["/", "x"], ["a", "/b"], [".", "."], ["..", "a"]];
	for (const parts of cases) expect(join(...parts), JSON.stringify(parts)).toBe(posix.join(...parts));
});

it("resolve matches node for absolute cwds", () => {
	for (const cwd of ["/", "/Users/me", "/Users/me/"]) {
		for (const path of PATHS) expect(resolve(cwd, path), JSON.stringify([cwd, path])).toBe(posix.resolve(cwd, path));
	}
});
