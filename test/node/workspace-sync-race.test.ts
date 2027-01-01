// The read and the write of a synced file, against a folder swapped for a link at the one moment that matters: after
// every check of the path, as the file is opened or made. (The loop in workspace-sync.test.ts swaps at random and rarely hits it.)
import { createHash } from "node:crypto";
import { existsSync, utimesSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const hook = vi.hoisted(() => ({ beforeOpen: undefined as ((path: string) => void) | undefined, afterOpen: undefined as (() => void) | undefined, beforeLstat: undefined as ((path: string) => void) | undefined }));
vi.mock("node:fs", async (original) => {
	const real = await original<typeof import("node:fs")>();
	const openSync = ((path: string, ...rest: unknown[]) => {
		hook.beforeOpen?.(String(path));
		try {
			return (real.openSync as (...args: unknown[]) => number)(path, ...rest);
		} finally {
			const after = hook.afterOpen;
			hook.afterOpen = undefined;
			after?.();
		}
	}) as typeof real.openSync;
	const lstatSync = ((path: string, ...rest: unknown[]) => {
		hook.beforeLstat?.(String(path));
		return (real.lstatSync as unknown as (...args: unknown[]) => unknown)(path, ...rest);
	}) as typeof real.lstatSync;
	return { ...real, openSync, lstatSync, default: { ...real, openSync, lstatSync } };
});

const { WorkspaceFolderSync } = await import("../../runner/workspace-sync.ts");

let dir: string;
beforeEach(() => void (dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-term-wsync-race-")))));
afterEach(() => {
	hook.beforeOpen = hook.afterOpen = hook.beforeLstat = undefined;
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

it("reads the file in the folder it checked, though a link to elsewhere takes that folder's place as it is opened", () => {
	const [folder, outside] = [join(dir, "workspace"), join(dir, "outside")];
	mkdirSync(join(folder, "d"), { recursive: true });
	mkdirSync(outside);
	writeFileSync(join(folder, "d/config.md"), "the workspace's");
	writeFileSync(join(outside, "config.md"), "a secret outside the workspace");
	const sync = new WorkspaceFolderSync(folder, undefined, { check: () => undefined });
	const read = () => (sync as unknown as { read(path: string): { bytes?: Uint8Array; error?: string } }).read("d/config.md");
	const cwd = process.cwd();
	// A link at the open, the real folder again for a check of where the folder is, the link again for a look at the
	// file by its whole path: the three looks the swap won by.
	const link = () => {
		renameSync(join(folder, "d"), join(folder, "aside"));
		symlinkSync(outside, join(folder, "d"));
	};
	hook.beforeLstat = (path) => {
		if (path === join(folder, "d/config.md") && !existsSync(join(folder, "aside"))) link();
	};
	let opens = 0;
	hook.beforeOpen = (path) => {
		if (!path.endsWith("config.md") || opens++ > 0) return;
		link();
		hook.afterOpen = () => {
			rmSync(join(folder, "d"));
			renameSync(join(folder, "aside"), join(folder, "d"));
		};
	};
	const got = read();
	expect(opens).toBe(1);
	expect(new TextDecoder().decode(got.bytes ?? new Uint8Array())).not.toContain("secret");
	expect(new TextDecoder().decode(got.bytes)).toBe("the workspace's");
	expect(process.cwd()).toBe(cwd);
	// And with the link left in place of the folder: nothing is read.
	hook.beforeOpen = hook.beforeLstat = undefined;
	if (!existsSync(join(folder, "aside"))) link();
	expect(read()).toMatchObject({ error: expect.stringContaining("behind a link") });
});

it("leaves a file whose way fails as no rule foresaw, and throws nothing", () => {
	const folder = join(dir, "workspace");
	mkdirSync(join(folder, "bad"), { recursive: true });
	const sync = new WorkspaceFolderSync(folder, undefined, { check: () => undefined });
	const write = (path: string, text: string) => (sync as unknown as { write(path: string, hash: string, bytes: Uint8Array): string | undefined }).write(path, createHash("sha256").update(text).digest("hex"), new TextEncoder().encode(text));
	hook.beforeLstat = (path) => {
		if (path === join(folder, "bad")) throw Object.assign(new Error("a disk error"), { code: "EIO" });
	};
	expect(write("bad/x.md", "x")).toContain("could not be written (EIO)");
	expect(write("good.md", "x")).toBeUndefined();
});

it("clears a leftover `.part` file only in the folder itself, never through a link put in the folder's place", () => {
	const [folder, outside] = [join(dir, "workspace"), join(dir, "outside")];
	mkdirSync(join(folder, "real"), { recursive: true });
	mkdirSync(outside);
	const part = "note.md.0123456789abcdef.part";
	const long = new Date(Date.now() - 3_600_000);
	for (const file of [join(outside, part), join(folder, "real", part)]) {
		writeFileSync(file, "left");
		utimesSync(file, long, long);
	}
	symlinkSync(outside, join(folder, "d"));
	const sync = new WorkspaceFolderSync(folder, undefined, { check: () => undefined });
	const cwd = process.cwd();
	(sync as unknown as { sweep(parts: string[]): void }).sweep([`d/${part}`, `real/${part}`, "gone/x.md.0123456789abcdef.part"]);
	expect(readdirSync(outside)).toEqual([part]);
	expect(readdirSync(join(folder, "real"))).toEqual([]);
	expect(process.cwd()).toBe(cwd);
});
