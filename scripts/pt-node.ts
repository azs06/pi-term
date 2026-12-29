/** The Node a release holds. Apart from build-pt.ts, so that what signs a release (release-sign.ts) loads no npm package. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Its version, and the sha256 of nodejs.org's archive for each platform. To change it, copy the `.tar.gz` lines of
 * https://nodejs.org/dist/v<version>/SHASUMS256.txt.
 */
export const NODE = {
	version: "24.24.0",
	sha256: {
		"darwin-arm64": "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14",
		"linux-arm64": "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
		"linux-x64": "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
	},
};

export type Platform = keyof typeof NODE.sha256;
export const PLATFORMS = Object.keys(NODE.sha256) as Platform[];

export const nodeName = (platform: Platform) => `node-v${NODE.version}-${platform}`;

export const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

/** The file at `path` if it has that sha256, else downloaded from `url` to there; never kept with another. */
export async function pinned(path: string, url: string, expected: string): Promise<string> {
	if (existsSync(path) && sha256(readFileSync(path)) === expected) return path;
	const response = await fetch(url);
	if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
	const data = new Uint8Array(await response.arrayBuffer());
	const actual = sha256(data);
	if (actual !== expected) throw new Error(`${url} has sha256 ${actual}, expected ${expected}`);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(`${path}.${process.pid}`, data);
	renameSync(`${path}.${process.pid}`, path);
	return path;
}

/** nodejs.org's archive for that platform, kept in `folder`. */
export const nodeArchive = (folder: string, platform: Platform) =>
	pinned(join(folder, `${nodeName(platform)}.tar.gz`), `https://nodejs.org/dist/v${NODE.version}/${nodeName(platform)}.tar.gz`, NODE.sha256[platform]);
