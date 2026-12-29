/**
 * A release's install.sh, from the template scripts/install.sh. It is the one thing a first install trusts, so it names
 * its own version, where that is, and each archive's sha256.
 *
 * The template holds each of these exactly once, and nothing else written like them:
 *   @VERSION@                the version, such as 0.2.0
 *   @URL@                    the folder that holds the archives, as <url>/pt-<version>-<platform>.tar.gz
 *   @SHA256_DARWIN_ARM64@    an archive's sha256, one for each platform
 *   @SHA256_LINUX_ARM64@
 *   @SHA256_LINUX_X64@
 * An archive unpacks to pt/, with no version in it: the script gives the folder its name.
 */
import type { Manifest } from "../cli/releases.ts";

export const INSTALL_TEMPLATE = "scripts/install.sh";

export function stampInstall(template: string, { version, files }: Manifest, url: string): string {
	const values = new Map([["VERSION", version], ["URL", url], ...files.map(({ platform, sha256 }) => [`SHA256_${platform.toUpperCase().replace("-", "_")}`, sha256] as const)]);
	const found = [...template.matchAll(/@([A-Z0-9_]+)@/g)].map(([, name]) => name);
	const unknown = found.filter((name) => !values.has(name));
	if (unknown.length > 0) throw new Error(`${INSTALL_TEMPLATE} has a placeholder nothing fills: ${unknown.join(", ")}`);
	for (const name of values.keys()) {
		const times = found.filter((each) => each === name).length;
		if (times !== 1) throw new Error(`${INSTALL_TEMPLATE} has @${name}@ ${times} times, not once`);
	}
	return template.replace(/@([A-Z0-9_]+)@/g, (_, name: string) => values.get(name)!);
}
