/** scripts/install.sh as a release has it, for one archive that stands for every platform's. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { archiveName } from "../../../cli/releases.ts";
import { INSTALL_TEMPLATE, stampInstall } from "../../../scripts/install-template.ts";

const PLATFORMS = ["darwin-arm64", "linux-arm64", "linux-x64"];
export const TEMPLATE = readFileSync(join(import.meta.dirname, "../../..", INSTALL_TEMPLATE), "utf8");

export function installScript(version: string, archive: Buffer, url: string): { readonly script: string; readonly names: readonly string[] } {
	const files = PLATFORMS.map((platform) => ({ platform, name: archiveName(version, platform), size: archive.length, sha256: createHash("sha256").update(archive).digest("hex") }));
	return { script: stampInstall(TEMPLATE, { version, protocol: 1, commit: "a".repeat(40), files }, url), names: files.map(({ name }) => name) };
}
