import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, beforeEach, expect, it } from "vitest";
import { encode } from "../src/runner/protocol.ts";
import type { AccessControl } from "./access.ts";
import { ConfinedFiles } from "./confined-files.ts";

// The channel between the runner and its helper, not the confinement: the helper here runs unconfined, so these run
// where there is no sandbox too (runner/access.test.ts covers the confinement).

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "pi-term-helper-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** Confinement that runs the real helper, or with `script` a stand-in for one, one per start in turn. */
function helpers(...scripts: string[]): ConfinedFiles {
	const access = {
		generation: 1,
		policy: () => undefined,
		nodeConfinement: () => {
			const script = scripts.shift();
			// `node -e` takes the helper's path as an argument, and runs the script instead.
			return { command: process.execPath, args: script === undefined ? [] : ["-e", script] };
		},
	};
	return new ConfinedFiles(access as unknown as AccessControl);
}

const run = (files: ConfinedFiles, method: "writeFile" | "readTextFile", ...args: unknown[]) => files.helper().call(method, dir, encode(args) as unknown[], BACKGROUND_CONTEXT);

it("does large and concurrent writes, which queue on the channel, and says each was done", async () => {
	const files = helpers();
	// Past what the channel sends at once (about 128 KB), `send` answers false: queued, not refused.
	const large = "x".repeat(2_000_000);
	const results = await Promise.all([run(files, "writeFile", "a.txt", large), run(files, "writeFile", "b.txt", "small, behind the large one")]);
	expect(results[0]).toMatchObject({ ok: true });
	expect(results[1]).toMatchObject({ ok: true });
	expect(await readFile(join(dir, "a.txt"), "utf8")).toBe(large);
	expect(await readFile(join(dir, "b.txt"), "utf8")).toBe("small, behind the large one");
	expect(await run(files, "readTextFile", "a.txt")).toMatchObject({ ok: true, value: large });
});

/** A helper that dies on its first call, as one killed mid-write does. */
const DIES = "process.on('message', () => process.kill(process.pid, 'SIGKILL'))";

it("says a write's outcome is unknown when the helper dies during it, and starts another", async () => {
	const files = helpers(DIES);
	const result = await run(files, "writeFile", "a.txt", "text");
	expect(result).toMatchObject({ thrown: "the file helper stopped (SIGKILL) during this writeFile, so whether it was done is unknown: check the file before trying again" });
	expect(await run(files, "writeFile", "a.txt", "text")).toMatchObject({ ok: true });
});

it("says only that the helper stopped when it dies during a read", async () => {
	const files = helpers(DIES);
	expect(await run(files, "readTextFile", "a.txt")).toMatchObject({ thrown: "the file helper stopped (SIGKILL); it starts again on the next call" });
});

it("starts another helper once one's channel has closed, before its process has exited", async () => {
	const files = helpers("process.disconnect(); setTimeout(() => {}, 3000)");
	const first = files.helper();
	await expect.poll(() => first.alive).toBe(false);
	expect(first.exited).toBe(false);
	expect(await run(files, "writeFile", "a.txt", "text")).toMatchObject({ ok: true });
});
