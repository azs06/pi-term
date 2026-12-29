/**
 * The two keys that sign pt's releases (docs/releases.md): `node scripts/release-keys.ts`, which the owner runs once. It
 * makes the main key and a spare, each encrypted with its own passphrase, in ~/.config/pi-term (or PI_TERM_HOME), where
 * the agent can't read them, and writes their public halves into cli/release-keys.json, which is part of every pt.
 *
 * It makes only a key that cli/release-keys.json lacks, and never overwrites one: to replace a key, take it out of there.
 */
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, scryptSync } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReadStream, WriteStream } from "node:tty";
import { stateDirOf } from "../cli/auth.ts";
import type { ReleaseKey } from "../cli/releases.ts";
import { checkoutProblem, keepPathSafe } from "./release-checkout.ts";

export const KEY_FILES = { main: "release-key.json", spare: "release-key-spare.json" } as const;
export const PUBLIC_KEYS = "cli/release-keys.json";

/** scrypt's work for one try of a passphrase: 1 GB of memory, and seconds on a fast machine. */
const COST = 2 ** 20;
const SHORTEST = 12;

/** A private key as its file holds it: PKCS #8, under AES-256-GCM with the passphrase's scrypt. Everything is base64url. */
type SealedKey = { readonly name: string; readonly publicKey: string; readonly scrypt: { readonly N: number; readonly r: 8; readonly p: 1; readonly salt: string }; readonly iv: string; readonly tag: string; readonly data: string };

const text = (data: Buffer) => data.toString("base64url");
const bytes = (data: string) => Buffer.from(data, "base64url");
const publicHalf = (key: KeyObject) => createPublicKey(key).export({ format: "jwk" }).x!;
/** The same passphrase from another keyboard may come in other code points. */
const derive = (passphrase: string, N: number, salt: Buffer) => scryptSync(passphrase.normalize("NFC"), salt, 32, { N, r: 8, p: 1, maxmem: 256 * N * 8 });
/** What isn't secret in the file, but must be what was written. */
const label = (name: string, publicKey: string) => Buffer.from(`${name}\n${publicKey}`);

export function sealKey(name: string, key: KeyObject, passphrase: string, N = COST): SealedKey {
	const [salt, iv, publicKey] = [randomBytes(16), randomBytes(12), publicHalf(key)];
	const cipher = createCipheriv("aes-256-gcm", derive(passphrase, N, salt), iv).setAAD(label(name, publicKey));
	const data = Buffer.concat([cipher.update(key.export({ type: "pkcs8", format: "der" })), cipher.final()]);
	return { name, publicKey, scrypt: { N, r: 8, p: 1, salt: text(salt) }, iv: text(iv), tag: text(cipher.getAuthTag()), data: text(data) };
}

export function readKey(path: string): SealedKey {
	const content = readFileSync(path, "utf8");
	try {
		const { name, publicKey, scrypt, iv, tag, data } = JSON.parse(content) as SealedKey;
		const { N, r, p, salt } = scrypt;
		if (Object.hasOwn(KEY_FILES, name) && [publicKey, salt, iv, tag, data].every((each) => typeof each === "string" && /^[A-Za-z0-9_-]+$/.test(each)) && Number.isSafeInteger(N) && N >= 2 && N <= COST && Number.isInteger(Math.log2(N)) && r === 8 && p === 1) return { name, publicKey, scrypt: { N, r, p, salt }, iv, tag, data };
	} catch {
		// Said below.
	}
	throw new Error(`${path} is not a release key`);
}

/** The private key, or undefined when the passphrase is another. */
export function openKey({ name, publicKey, scrypt, iv, tag, data }: SealedKey, passphrase: string): KeyObject | undefined {
	const decipher = createDecipheriv("aes-256-gcm", derive(passphrase, scrypt.N, bytes(scrypt.salt)), bytes(iv), { authTagLength: 16 }).setAAD(label(name, publicKey)).setAuthTag(bytes(tag));
	let der: Buffer;
	try {
		der = Buffer.concat([decipher.update(bytes(data)), decipher.final()]);
	} catch {
		return undefined;
	}
	const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
	if (publicHalf(key) !== publicKey) throw new Error("the key file's public half is another key's");
	return key;
}

export function readPublicKeys(json: string): readonly ReleaseKey[] {
	const { keys } = JSON.parse(json) as { keys: readonly ReleaseKey[] };
	// They are shown to the owner, who must see all that is there: one main key and one spare, at most.
	const right = Array.isArray(keys) && keys.every(({ name, key }: ReleaseKey) => Object.hasOwn(KEY_FILES, name) && typeof key === "string" && /^[A-Za-z0-9_-]{43}$/.test(key)) && new Set(keys.map(({ name }) => name)).size === keys.length;
	if (!right) throw new Error(`${PUBLIC_KEYS} holds something else than keys`);
	return keys;
}

/** What the commands say and ask; `secret` shows nothing of what is typed. */
export type Terminal = { readonly say: (line: string) => void; readonly ask: (question: string) => Promise<string>; readonly secret: (question: string) => Promise<string> };

/**
 * Asks for a passphrase without showing it, nor how long it is. It rejects on Ctrl-C, Ctrl-D and a closed terminal.
 * Only a terminal is asked: a passphrase that a script could pass on would be kept somewhere.
 */
export function askSecret(question: string, input: Pick<ReadStream, "isTTY" | "setRawMode" | "on" | "off" | "resume" | "pause"> = process.stdin, output: Pick<WriteStream, "write"> = process.stderr): Promise<string> {
	if (!input.isTTY) return Promise.reject(new Error("a passphrase is typed at a terminal, and this isn't one"));
	return new Promise((resolve, reject) => {
		let typed = "";
		const finish = (error?: Error) => {
			input.off("data", onData);
			input.off("end", closed);
			input.setRawMode(false);
			input.pause();
			output.write("\n");
			if (error) reject(error);
			else resolve(typed);
		};
		const closed = () => finish(new Error("stopped"));
		const onData = (chunk: Buffer) => {
			// An arrow key or another that sends a sequence.
			if (chunk[0] === 0x1b) return;
			for (const char of chunk.toString("utf8")) {
				if (char === "\r" || char === "\n") return finish();
				if (char === "\u0003" || char === "\u0004") return closed();
				if (char === "\u007f" || char === "\b") typed = [...typed].slice(0, -1).join("");
				else if (char === "\u0015") typed = "";
				else if (char >= " ") typed += char;
			}
		};
		// First: until then the terminal itself shows what is typed.
		input.setRawMode(true);
		input.on("data", onData);
		input.on("end", closed);
		input.resume();
		output.write(question);
	});
}

async function newPassphrase(name: string, { say, secret }: Pick<Terminal, "say" | "secret">): Promise<string> {
	for (;;) {
		const typed = await secret(`Passphrase for the ${name} key: `);
		if ([...typed].length < SHORTEST) say(`At least ${SHORTEST} characters.`);
		else if ((await secret("Again: ")) === typed) return typed;
		else say("Those two differ.");
	}
}

/** Creates the file, never over another. */
function create(path: string, content: string): void {
	const file = openSync(path, "wx", 0o600);
	try {
		writeFileSync(file, content);
		fsyncSync(file);
	} finally {
		closeSync(file);
	}
}

export async function makeKeys({ root, stateDir, terminal, cost }: { readonly root: string; readonly stateDir: string; readonly terminal: Pick<Terminal, "say" | "secret">; readonly cost?: number }): Promise<void> {
	const problem = checkoutProblem(root, stateDir);
	if (problem !== undefined) throw new Error(problem);
	const publicFile = join(root, PUBLIC_KEYS);
	const known = readPublicKeys(readFileSync(publicFile, "utf8"));
	const missing = (["main", "spare"] as const).filter((name) => !known.some((key) => key.name === name));
	if (missing.length === 0) throw new Error(`${PUBLIC_KEYS} already has both keys. To replace one, see docs/releases.md`);
	const path = (name: "main" | "spare") => join(stateDir, KEY_FILES[name]);
	for (const name of missing) {
		if (lstatSync(path(name), { throwIfNoEntry: false }) !== undefined) throw new Error(`${path(name)} is there, but not in ${PUBLIC_KEYS}. It is never overwritten: move it away first`);
	}
	const passphrases = [];
	for (const name of missing) passphrases.push({ name, passphrase: await newPassphrase(name, terminal) });
	const made = passphrases.map(({ name, passphrase }) => ({ name, sealed: sealKey(name, generateKeyPairSync("ed25519").privateKey, passphrase, cost) }));
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	const written: string[] = [];
	try {
		for (const { name, sealed } of made) {
			create(path(name), `${JSON.stringify(sealed, null, "\t")}\n`);
			written.push(path(name));
		}
		writeFileSync(publicFile, `${JSON.stringify({ keys: [...known, ...made.map(({ name, sealed }) => ({ name, key: sealed.publicKey }))] }, null, "\t")}\n`);
	} catch (error) {
		// Keys no pt will know: gone, so that the next run can make both.
		for (const file of written) rmSync(file, { force: true });
		throw error;
	}
	for (const { name, sealed } of made) terminal.say(`Made ${path(name)}, public key ${sealed.publicKey}`);
	if (missing.includes("spare")) terminal.say("Move the spare off this machine now, such as to a USB stick, and keep both passphrases where you would find them.");
	terminal.say(`Then commit ${PUBLIC_KEYS} and merge it.`);
}

if (import.meta.main) {
	const terminal = { say: (line: string) => console.log(line), secret: (question: string) => askSecret(question) };
	try {
		if (process.argv.length > 2) throw new Error("usage: node scripts/release-keys.ts");
		const stateDir = stateDirOf(process.env);
		keepPathSafe(stateDir);
		await makeKeys({ root: join(import.meta.dirname, ".."), stateDir, terminal });
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
