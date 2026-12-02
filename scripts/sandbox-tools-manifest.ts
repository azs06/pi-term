/**
 * runner/sandbox-tools.json for the build scripts (scripts/build-sandbox-tools.sh, scripts/build-deb.sh) and the
 * release workflow (.github/workflows/sandbox-tools.yml):
 *
 *   node scripts/sandbox-tools-manifest.ts get <dotted.path>       prints one value (a list one per line)
 *   node scripts/sandbox-tools-manifest.ts check <assets> tools|deb  every built file's sha256 is the manifest's, or exit 1
 *   node scripts/sandbox-tools-manifest.ts update <assets> tools|deb writes the built files' sha256 into the manifest
 *   node scripts/sandbox-tools-manifest.ts files                    prints every release file's name, one per line
 *
 * `<assets>` holds the release's files under their release names (`bwrap-x86_64`, `pi-term-sandbox_1_all.deb`).
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assetName, readManifest, type SandboxToolsManifest } from "../runner/sandbox-tools.ts";

const file = fileURLToPath(new URL("../runner/sandbox-tools.json", import.meta.url));

/** Each file `which` covers: its release name, and where the manifest keeps its sha256. */
function entries(manifest: SandboxToolsManifest, which: string): { name: string; get: () => string; set: (sha256: string) => void }[] {
	if (which === "deb") return [{ name: manifest.deb.file, get: () => manifest.deb.sha256, set: (sha256) => (manifest.deb.sha256 = sha256) }];
	if (which !== "tools") throw new Error(`expected "tools" or "deb", not ${which}`);
	return Object.entries(manifest.tools).flatMap(([tool, entry]) =>
		Object.entries(entry.binaries).map(([arch, binary]) => ({
			name: assetName(tool, arch),
			get: () => binary.sha256,
			set: (sha256: string) => (binary.sha256 = sha256),
		})),
	);
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

const [command, arg, which] = process.argv.slice(2);
const manifest = readManifest(readFileSync(file, "utf8"));
if (command === "get") {
	let value: unknown = manifest;
	for (const key of (arg ?? "").split(".")) value = (value as Record<string, unknown> | undefined)?.[key];
	if (value === undefined || (typeof value === "object" && !Array.isArray(value))) {
		console.error(`no value at ${arg}`);
		process.exit(1);
	}
	console.log(Array.isArray(value) ? value.join("\n") : String(value));
} else if (command === "files") {
	console.log([...entries(manifest, "tools"), ...entries(manifest, "deb")].map((entry) => entry.name).join("\n"));
} else if (command === "check" || command === "update") {
	let failed = false;
	for (const entry of entries(manifest, which)) {
		const actual = sha256(join(arg, entry.name));
		if (command === "update") entry.set(actual);
		else if (actual !== entry.get()) {
			console.error(`MISMATCH ${entry.name}: built ${actual}, manifest ${entry.get() || "(none)"}`);
			failed = true;
		} else console.log(`ok ${entry.name} ${actual}`);
	}
	if (command === "update") {
		writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
		console.log(`updated ${file}`);
	}
	process.exit(failed ? 1 : 0);
} else {
	console.error("usage: sandbox-tools-manifest.ts get <path> | check <assets> tools|deb | update <assets> tools|deb | files");
	process.exit(2);
}
