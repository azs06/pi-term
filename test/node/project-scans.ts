import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestProject } from "vitest/node";
import { scanScript, unsyncedScript } from "../../src/projects/sync.ts";

/**
 * Folders under a real ~/cloud/projects, listed by the real scripts: what they print (both streams, as the runner sends
 * them) and their exit code. The Node tests read them here; the Workers tests, which have no file system, get them from
 * this file as their global setup.
 */

export type Ran = { readonly text: string; readonly exitCode: number };
export type Listing = { readonly unsynced: Ran; readonly scan: Ran };

/** Permissions mean nothing to root. */
export const isRoot = process.getuid?.() === 0;

/** report.txt is the file R2 holds too; each case adds to it, or breaks it. */
export const REPORT = "the user's report\n";

type Make = { files?: Record<string, string>; modes?: Record<string, number>; md5sum?: string };
const CASES = {
	plain: {},
	unreadable: { modes: { "report.txt": 0o000 } },
	// Found only by going through its folder: one that can't be listed, and one whose files can't be reached.
	"unlisted folder": { files: { "sub/a.txt": "a" }, modes: { sub: 0o300 } },
	"unreached folder": { files: { "sub/a.txt": "a" }, modes: { sub: 0o600 } },
	"closed folder": { modes: { ".": 0o000 } },
	"hash failure": { md5sum: "echo 'md5sum: read error' >&2; exit 1" },
	"hash garbage": { md5sum: "echo nothing" },
	"part folder": { files: { "notes.pi-term-part/summary.txt": "s", "half.txt.pi-term-part": "h" } },
	"carriage return": { files: { "two\rparts.txt": "x", "dir\r/in.txt": "x" } },
	// Printed as it is, the folder's name would end a line that reads as report.txt.
	"line break": { files: { "report.txt\nmore/in.txt": "x" } },
	"line separator": { files: { "a\u2028b.txt": "x" } },
	"plain file node_modules": { files: { node_modules: "x", "sub/__pycache__/m.pyc": "x" } },
} satisfies Record<string, Make>;
export type Case = keyof typeof CASES;

function list(make: Make): Listing {
	const cloud = mkdtempSync(join(tmpdir(), "pi-scan-"));
	const taxes = join(cloud, "projects/taxes");
	const modes = Object.entries(make.modes ?? {});
	try {
		for (const [path, text] of Object.entries({ "report.txt": REPORT, ...make.files })) {
			mkdirSync(dirname(join(taxes, path)), { recursive: true });
			writeFileSync(join(taxes, path), text);
		}
		mkdirSync(join(cloud, "bin"));
		if (make.md5sum !== undefined) writeFileSync(join(cloud, "bin/md5sum"), `#!/bin/sh\n${make.md5sum}\n`, { mode: 0o755 });
		for (const [path, mode] of modes) chmodSync(join(taxes, path), mode);
		const ran = (script: string): Ran => {
			const { stdout, status } = spawnSync("sh", ["-c", `exec 2>&1\n${script}`], { cwd: cloud, encoding: "utf8", env: { ...process.env, PATH: `${join(cloud, "bin")}:${process.env.PATH}` } });
			return { text: stdout, exitCode: status ?? -1 };
		};
		return { unsynced: ran(unsyncedScript()), scan: ran(scanScript("taxes")) };
	} finally {
		for (const [path] of modes) chmodSync(join(taxes, path), 0o700);
		rmSync(cloud, { recursive: true, force: true });
	}
}

export function projectScans(): Record<Case, Listing> {
	return Object.fromEntries(Object.entries(CASES).map(([name, make]) => [name, list(make)])) as Record<Case, Listing>;
}

declare module "vitest" {
	interface ProvidedContext {
		projectScans: Record<Case, Listing>;
		isRoot: boolean;
	}
}

export default function setup(project: TestProject) {
	project.provide("projectScans", projectScans());
	project.provide("isRoot", isRoot);
}
