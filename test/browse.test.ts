import { expect, it } from "vitest";
import { browse, BrowseError, MAX_TEXT_BYTES } from "../src/browse.ts";
import type { RunnerHello } from "../src/runner/protocol.ts";

const hello: RunnerHello = {
	type: "hello",
	runnerId: "mac",
	hostname: "mac",
	platform: "darwin",
	home: "/Users/me",
	version: "t",
	access: { folders: [{ path: "/Users/me/code", access: "read" }, { path: "/Users/me/workspace", access: "read-write", note: "your workspace" }] },
};

const files: Record<string, { kind: "file" | "directory"; text?: string; size?: number }> = {
	"/Users/me/workspace": { kind: "directory" },
	"/Users/me/workspace/inbox.md": { kind: "file", text: "- milk" },
	"/Users/me/workspace/.git": { kind: "directory" },
	"/Users/me/workspace/journal": { kind: "directory" },
	"/Users/me/workspace/big.log": { kind: "file", size: MAX_TEXT_BYTES + 1 },
	"/Users/me/workspace/pic.bin": { kind: "file", text: "a\u0000b" },
};
const ok = <T>(value: T) => ({ ok: true as const, value });
const env = {
	listDir: async (path: string) =>
		ok(Object.entries(files).filter(([p]) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes("/")).map(([p, f]) => ({ name: p.split("/").at(-1)!, path: p, kind: f.kind, size: f.size ?? f.text?.length ?? 0, mtimeMs: 0 }))),
	fileInfo: async (path: string) => (files[path] ? ok({ name: "", path, kind: files[path].kind, size: files[path].size ?? files[path].text?.length ?? 0, mtimeMs: 0 }) : { ok: false as const, error: { code: "not_found", message: "no such file" } }),
	readTextFile: async (path: string) => ok(files[path].text ?? ""),
} as never;

it("starts at the agent's folders, the workspace first", async () => {
	expect(await browse(env, hello, "mac", null, false)).toEqual({ machine: "mac", roots: [{ path: "/Users/me/workspace", access: "read-write", note: "your workspace" }, { path: "/Users/me/code", access: "read" }] });
	const tildeHello: RunnerHello = { ...hello, access: { folders: [{ path: "~/code/pi-term", access: "read" }] } };
	expect(await browse(env, tildeHello, "mac", null, false)).toEqual({
		machine: "mac",
		roots: [{ path: "~/code/pi-term", resolvedPath: "/Users/me/code/pi-term", access: "read" }],
	});
	await expect(browse(undefined, undefined, "mac", null, false)).rejects.toBeInstanceOf(BrowseError);
});

it("lists folders first and hides dotfiles; reads text files only, within the size limit", async () => {
	const listed = (await browse(env, hello, "mac", "~/workspace", false)) as unknown as { entries: { name: string }[] };
	expect(listed.entries.map((e) => e.name)).toEqual(["journal", "big.log", "inbox.md", "pic.bin"]);
	expect(await browse(env, hello, "mac", "~/workspace/inbox.md", true)).toEqual({ path: "/Users/me/workspace/inbox.md", text: "- milk", size: 6 });
	await expect(browse(env, hello, "mac", "~/workspace/big.log", true)).rejects.toMatchObject({ status: 413 });
	await expect(browse(env, hello, "mac", "~/workspace/pic.bin", true)).rejects.toMatchObject({ status: 415 });
	await expect(browse(env, hello, "mac", "~/workspace/missing.md", true)).rejects.toMatchObject({ status: 404 });
	await expect(browse(env, hello, "mac", "relative/path", false)).rejects.toMatchObject({ status: 400 });
});
