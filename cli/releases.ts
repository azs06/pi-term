/**
 * Whether a release is one of ours, and one to update to (docs/pt-cli/phase-1.md, section 4). A release is code that
 * runs on every machine, outside the sandbox: only what the owner signed is taken, whatever GitHub or the Worker say.
 *
 * What is signed is manifest.json, byte for byte as `manifestText` writes it, and it names each archive with its sha256.
 * The public keys are in release-keys.json, written by scripts/release-keys.ts and part of every pt; with none, no
 * release is taken.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import published from "./release-keys.json" with { type: "json" };
import { compareVersions, parseVersion } from "./semver.ts";

export const MANIFEST = "manifest.json";
export const SIGNATURE = "manifest.json.sig";

/** An archive of a release. */
export type ReleaseFile = { readonly platform: string; readonly name: string; readonly size: number; readonly sha256: string };
export type Manifest = { readonly version: string; readonly protocol: number; readonly commit: string; readonly files: readonly ReleaseFile[] };

/** A public key: 32 bytes as base64url. */
export type ReleaseKey = { readonly name: string; readonly key: string };

/** This pt's own. */
export const RELEASE_KEYS: readonly ReleaseKey[] = published.keys;

export const archiveName = (version: string, platform: string) => `pt-${version}-${platform}.tar.gz`;
export const releaseTag = (version: string) => `pt-v${version}`;
/** Always the version's own page: "latest" is another kind of release's (docs/releases.md). */
export const releaseUrl = (repo: string, version: string) => `https://github.com/${repo}/releases/download/${releaseTag(version)}`;

/** The one way to write a manifest. */
export function manifestText({ version, protocol, commit, files }: Manifest): string {
	const listed = files.map(({ platform, name, size, sha256 }) => ({ platform, name, size, sha256 }));
	return `${JSON.stringify({ version, protocol, commit, files: listed }, null, "\t")}\n`;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The manifest in these bytes; throws unless they are exactly how it is written, so nothing in them goes unread. */
export function parseManifest(bytes: Uint8Array): Manifest {
	const bad = (what: string) => new Error(`the release's manifest is not valid: ${what}`);
	if (bytes.length > 65_536) throw bad("too long");
	const text = Buffer.from(bytes).toString("utf8");
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw bad("not JSON");
	}
	if (!isObject(value)) throw bad("not an object");
	const { version, protocol, commit, files } = value;
	if (typeof version !== "string" || parseVersion(version) === undefined) throw bad("version");
	if (!Number.isSafeInteger(protocol) || (protocol as number) < 0) throw bad("protocol");
	if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) throw bad("commit");
	if (!Array.isArray(files) || files.length === 0) throw bad("files");
	for (const [at, file] of files.entries()) {
		// Platforms this pt has never heard of are fine: a later release may have more.
		if (!isObject(file) || typeof file.platform !== "string" || !/^[a-z0-9]+-[a-z0-9]+$/.test(file.platform)) throw bad("platform");
		if (at > 0 && files[at - 1].platform >= file.platform) throw bad("platforms out of order or twice");
		if (file.name !== archiveName(version, file.platform)) throw bad("file name");
		if (!Number.isSafeInteger(file.size) || (file.size as number) <= 0) throw bad("size");
		if (typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(file.sha256)) throw bad("sha256");
	}
	const manifest = value as unknown as Manifest;
	// Another field, one given twice, one in another place or any other spelling.
	if (!Buffer.from(manifestText(manifest)).equals(bytes)) throw bad("not written as pt writes it");
	return manifest;
}

/** The manifest, and the name of the key that signed it. Throws unless one of `keys` signed exactly these bytes. */
export function verifyManifest(bytes: Uint8Array, signature: Uint8Array, keys: readonly ReleaseKey[] = RELEASE_KEYS): { readonly manifest: Manifest; readonly signedBy: string } {
	if (keys.length === 0) throw new Error("this pt has no release keys, so it can't check a release");
	const [, encoded] = /^([A-Za-z0-9+/]{86}==)\n$/.exec(Buffer.from(signature).toString("latin1")) ?? [];
	if (encoded === undefined) throw new Error("the release's signature is missing or broken");
	const signer = keys.find(({ key }) => verify(null, bytes, createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key }, format: "jwk" }), Buffer.from(encoded, "base64")));
	if (signer === undefined) throw new Error("the release is not signed by a key this pt knows");
	return { manifest: parseManifest(bytes), signedBy: signer.name };
}

export type Offer = {
	readonly manifest: Uint8Array;
	readonly signature: Uint8Array;
	/** The version of the pt that asks. */
	readonly installed: string;
	readonly platform: string;
	readonly keys?: readonly ReleaseKey[];
};

/** The archive to update to, or an error that says why there is none. Check it with `checkArchive` once it is here. */
export function acceptRelease({ manifest: bytes, signature, installed, platform, keys }: Offer): { readonly manifest: Manifest; readonly file: ReleaseFile; readonly signedBy: string } {
	const { manifest, signedBy } = verifyManifest(bytes, signature, keys);
	const [offered, mine] = [parseVersion(manifest.version)!, parseVersion(installed)];
	if (mine === undefined) throw new Error(`the installed version is not one: ${installed}`);
	const order = compareVersions(offered, mine);
	// An old release is signed too: taking one would bring its bugs back.
	if (order < 0) throw new Error(`${manifest.version} is older than the ${installed} installed`);
	if (order === 0) throw new Error(`${manifest.version} is already installed`);
	const file = manifest.files.find((each) => each.platform === platform);
	if (file === undefined) throw new Error(`${manifest.version} has nothing for ${platform}`);
	return { manifest, file, signedBy };
}

/** Throws unless the file at `path` is the archive the manifest names. */
export async function checkArchive(path: string, { name, size, sha256 }: ReleaseFile): Promise<void> {
	const actual = statSync(path).size;
	if (actual !== size) throw new Error(`${name} has ${actual} bytes, expected ${size}`);
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	const sum = hash.digest("hex");
	if (sum !== sha256) throw new Error(`${name} has sha256 ${sum}, expected ${sha256}`);
}
