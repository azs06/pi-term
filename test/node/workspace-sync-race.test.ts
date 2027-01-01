// The write of a synced file, against a folder swapped for a link at the one moment that matters: after every check
// of the path, before the file is made. (The loop in workspace-sync.test.ts swaps at random and rarely hits it.)
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const hook = vi.hoisted(() => ({ beforeOpen: undefined as ((path: string) => void) | undefined }));
vi.mock("node:fs", async (original) => {
	const real = await original<typeof import("node:fs")>();
	const openSync = ((path: string, ...rest: unknown[]) => {
		hook.beforeOpen?.(String(path));
		return (real.openSync as (...args: unknown[]) => number)(path, ...rest);
	}) as typeof real.openSync;
	return { ...real, openSync, default: { ...real, openSync } };
});

const { WorkspaceFolderSync } = await import("../../runner/workspace-sync.ts");

let dir: string;
beforeEach(() => void (dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-term-wsync-race-")))));
afterEach(() => {
	hook.beforeOpen = undefined;
	rmSync(dir, { recursive: true, force: true });
});

it("makes the file in the folder it checked, though a link to elsewhere takes that folder's place before it is made", () => {
	const [folder, outside] = [join(dir, "workspace"), join(dir, "outside")];
	mkdirSync(join(folder, "d/e"), { recursive: true });
	mkdirSync(outside);
	const sync = new WorkspaceFolderSync(folder, undefined, { check: () => undefined });
	const write = (path: string, text: string) => (sync as unknown as { write(path: string, hash: string, bytes: Uint8Array): string | undefined }).write(path, createHash("sha256").update(text).digest("hex"), new TextEncoder().encode(text));
	const cwd = process.cwd();
	for (const [n, swapped] of ["d", "d/e"].entries()) {
		let swaps = 0;
		hook.beforeOpen = (path) => {
			if (!path.endsWith(".part") || swaps++ > 0) return;
			renameSync(join(folder, "d"), join(folder, `aside${n}`));
			symlinkSync(swapped === "d" ? outside : join(outside, ".."), join(folder, "d"));
		};
		write("d/e/note.md", "from the cloud");
		expect(swaps).toBe(1);
		expect(readdirSync(outside)).toEqual([]);
		expect(readdirSync(dir).sort()).toEqual(["outside", "workspace"]);
		// It went where the folder went, which is still in the workspace.
		expect(readdirSync(join(folder, `aside${n}/e`))).toEqual(["note.md"]);
		expect(process.cwd()).toBe(cwd);
		rmSync(join(folder, "d"));
		renameSync(join(folder, `aside${n}`), join(folder, "d"));
		rmSync(join(folder, "d/e/note.md"));
	}
});
