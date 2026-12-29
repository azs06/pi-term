import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acceptRelease, checkArchive, type Manifest, manifestText, parseManifest, RELEASE_KEYS, verifyManifest } from "../../cli/releases.ts";
import { compareVersions, parseVersion } from "../../cli/semver.ts";
import { fetchRelease } from "../../scripts/last-pt.ts";

describe("versions", () => {
	it("are ordered as semver.org has them", () => {
		const ordered = ["0.0.0-dev", "0.9.0", "0.10.0", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "2.0.0", "90071992547409930.0.0", "90071992547409931.0.0"];
		for (const [i, a] of ordered.entries()) {
			for (const [j, b] of ordered.entries()) expect(Math.sign(compareVersions(parseVersion(a)!, parseVersion(b)!)), `${a} and ${b}`).toBe(Math.sign(i - j));
		}
		expect(compareVersions(parseVersion("1.0.0+a")!, parseVersion("1.0.0+b")!)).toBe(0);
	});

	it("are nothing else", () => {
		for (const text of ["", "1.0", "v1.0.0", "01.0.0", "1.0.0-", "1.0.0-01", "1.0.0-a..b", "1.0.0 ", "1.0.0\n", "1.0.0+", "1.0.0/../.."]) expect(parseVersion(text), JSON.stringify(text)).toBeUndefined();
	});
});

const pair = (name: string) => {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	return { privateKey, public: { name, key: publicKey.export({ format: "jwk" }).x! } };
};
const [main, spare, stranger] = [pair("main"), pair("spare"), pair("stranger")];
const keys = [main.public, spare.public];
const sum = (text: string) => createHash("sha256").update(text).digest("hex");
const manifest: Manifest = {
	version: "0.3.0",
	protocol: 1,
	commit: "a".repeat(40),
	files: ["darwin-arm64", "linux-x64"].map((platform) => ({ platform, name: `pt-0.3.0-${platform}.tar.gz`, size: 11, sha256: sum("the archive") })),
};
const bytes = (value: Manifest = manifest) => Buffer.from(manifestText(value));
const signed = (data: Uint8Array, key: KeyObject = main.privateKey) => Buffer.from(`${sign(null, data, key).toString("base64")}\n`);
const offer = (more: object = {}) => acceptRelease({ manifest: bytes(), signature: signed(bytes()), installed: "0.2.0", platform: "linux-x64", keys, ...more });

describe("a release", () => {
	it("is taken when either key signed it, and says which", () => {
		expect(offer()).toEqual({ manifest, file: manifest.files[1], signedBy: "main" });
		expect(offer({ signature: signed(bytes(), spare.privateKey) }).signedBy).toBe("spare");
		expect(offer({ installed: "0.3.0-rc.1" }).signedBy).toBe("main");
		expect(offer({ installed: "0.0.0-dev+0123456789ab" }).signedBy).toBe("main");
	});

	it("is refused without a signature of a known key over exactly its bytes", () => {
		for (const signature of ["", "\n", signed(bytes()).toString().trim(), `${signed(bytes()).toString()}\n`]) expect(() => offer({ signature: Buffer.from(signature) })).toThrow("missing or broken");
		expect(() => offer({ signature: signed(bytes(), stranger.privateKey) })).toThrow("not signed by a key");
		expect(() => offer({ manifest: Buffer.from(manifestText(manifest).replace("0.3.0", "0.4.0")) })).toThrow("not signed by a key");
		expect(() => offer({ manifest: Buffer.concat([bytes(), Buffer.from("\n")]) })).toThrow("not signed by a key");
		expect(() => offer({ keys: [] })).toThrow("no release keys");
	});

	it("is refused when it is no newer, or not for this machine, though it is signed", () => {
		expect(() => offer({ installed: "0.3.1-rc.1" })).toThrow("older than the 0.3.1-rc.1 installed");
		expect(() => offer({ installed: "0.3.0" })).toThrow("already installed");
		expect(() => offer({ installed: "mine" })).toThrow("not one");
		expect(() => offer({ platform: "darwin-x64" })).toThrow("nothing for darwin-x64");
	});

	it("is refused, though signed, when its manifest is written in any other way", () => {
		const text = manifestText(manifest);
		const file = manifest.files[0]!;
		const others: Record<string, string> = {
			"not JSON": "pt",
			"another field": text.replace('"protocol"', '"channel": "beta",\n\t"protocol"'),
			"a field twice": text.replace('"protocol": 1', '"protocol": 1,\n\t"protocol": 1'),
			"another order": `${JSON.stringify(Object.fromEntries(Object.entries(manifest).reverse()), null, "\t")}\n`,
			"no indentation": JSON.stringify(manifest),
			"no protocol": text.replace('\t"protocol": 1,\n', ""),
			"no files": manifestText({ ...manifest, files: [] }),
			"a short commit": manifestText({ ...manifest, commit: "abc" }),
			"no version": manifestText({ ...manifest, version: "latest" }),
			"a platform twice": manifestText({ ...manifest, files: [file, file] }),
			"another name": manifestText({ ...manifest, files: [{ ...file, name: "../../pt" }] }),
			"another version's name": manifestText({ ...manifest, files: [{ ...file, name: "pt-0.1.0-darwin-arm64.tar.gz" }] }),
			"an odd platform": manifestText({ ...manifest, files: [{ ...file, platform: "../x", name: "pt-0.3.0-../x.tar.gz" }] }),
			"no size": manifestText({ ...manifest, files: [{ ...file, size: 0 }] }),
			"a sha256 in capitals": manifestText({ ...manifest, files: [{ ...file, sha256: file.sha256.toUpperCase() }] }),
			"another field of a file": text.replace('"size": 11', '"size": 11,\n\t\t\t"url": "https://example.com"'),
		};
		for (const [what, written] of Object.entries(others)) {
			const data = Buffer.from(written);
			expect(() => offer({ manifest: data, signature: signed(data) }), what).toThrow("manifest is not valid");
		}
		expect(parseManifest(bytes())).toEqual(manifest);
	});

	it("is checked with this pt's own keys unless told of others", () => {
		if (RELEASE_KEYS.length === 0) expect(() => verifyManifest(bytes(), signed(bytes()))).toThrow("no release keys");
		else expect(() => verifyManifest(bytes(), signed(bytes()))).toThrow("not signed by a key");
	});
});

describe("an archive", () => {
	let dir: string;
	beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "pi-term-archive-"))));
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("must have the manifest's size and sha256", async () => {
		const path = join(dir, "archive");
		const file = manifest.files[0]!;
		writeFileSync(path, "the archive");
		await checkArchive(path, file);
		writeFileSync(path, "the archivE");
		await expect(checkArchive(path, file)).rejects.toThrow("has sha256");
		writeFileSync(path, "the archive, and more");
		await expect(checkArchive(path, file)).rejects.toThrow("has 21 bytes, expected 11");
	});

	it("is downloaded for CI's check of the last release only when that is signed and whole", async () => {
		const files: Record<string, string | Buffer> = { "/manifest.json": bytes(), "/manifest.json.sig": signed(bytes()), "/pt-0.3.0-linux-x64.tar.gz": "the archive" };
		const server = createServer((request, response) => void (files[request.url!] === undefined ? response.writeHead(404).end() : response.end(files[request.url!])));
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		const get = (version = "0.3.0") => fetchRelease(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, version, "linux-x64", dir, keys);
		try {
			await get();
			await expect(get("0.2.0")).rejects.toThrow("holds 0.3.0");
			files["/pt-0.3.0-linux-x64.tar.gz"] = "the archivE";
			await expect(get()).rejects.toThrow("has sha256");
			files["/manifest.json.sig"] = signed(bytes(), stranger.privateKey);
			await expect(get()).rejects.toThrow("not signed by a key");
			delete files["/manifest.json.sig"];
			await expect(get()).rejects.toThrow("HTTP 404");
		} finally {
			server.close();
			server.closeAllConnections();
		}
	});
});
