import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { askSecret, makeKeys, openKey, readKey, readPublicKeys } from "../../scripts/release-keys.ts";

const COST = 2 ** 12;
let dir: string;
let root: string;
let stateDir: string;
beforeEach(() => {
	// Not in the temp folder, where the agent may write.
	dir = mkdtempSync(join(homedir(), ".pi-term-keys-"));
	[root, stateDir] = [join(dir, "repo"), join(dir, "state")];
	mkdirSync(join(root, "cli"), { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: root });
	writeFileSync(join(root, "cli/release-keys.json"), `{ "keys": [] }`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A terminal where these are typed. */
function typing(...answers: string[]) {
	const shown: string[] = [];
	return { shown, say: (line: string) => void shown.push(line), secret: async (question: string) => (shown.push(question), answers.shift()!) };
}
const known = () => readPublicKeys(readFileSync(join(root, "cli/release-keys.json"), "utf8"));
const [mainFile, spareFile] = ["release-key.json", "release-key-spare.json"];

describe("scripts/release-keys.ts", () => {
	it("makes both keys, each opened by its own passphrase alone, and publishes only their public halves", async () => {
		// Too short, then two that differ, then right.
		const terminal = typing("short", "the main passphrase", "the main passphrasE", "the main passphrase", "the main passphrase", "the spare passphrase", "the spare passphrase");
		await makeKeys({ root, stateDir, terminal, cost: COST });
		expect(terminal.shown.join("\n")).not.toContain("passphrasE");
		expect(terminal.shown.join("\n")).toContain("Move the spare off this machine");
		expect(known().map(({ name }) => name)).toEqual(["main", "spare"]);
		for (const [file, passphrase, other, at] of [[mainFile, "the main passphrase", "the spare passphrase", 0], [spareFile, "the spare passphrase", "the main passphrase", 1]] as const) {
			const path = join(stateDir, file);
			expect(statSync(path).mode & 0o777).toBe(0o600);
			const sealed = readKey(path);
			expect(openKey(sealed, other)).toBeUndefined();
			const key = openKey(sealed, passphrase)!;
			expect(known()[at]!.key).toBe(sealed.publicKey);
			expect(terminal.shown).toContain(`Made ${path}, public key ${sealed.publicKey}`);
			expect(readFileSync(path, "utf8")).not.toContain(key.export({ format: "jwk" }).d!);
			// Its name and public half can't be changed either.
			expect(openKey({ ...sealed, name: "other" }, passphrase)).toBeUndefined();
			expect(openKey({ ...sealed, publicKey: known()[1 - at]!.key }, passphrase)).toBeUndefined();
		}
		expect(statSync(stateDir).mode & 0o777).toBe(0o700);
	});

	it("makes none where the agent could swap its public half", async () => {
		mkdirSync(stateDir);
		writeFileSync(join(stateDir, "access.jsonc"), JSON.stringify({ folders: [{ path: root, access: "read-write" }] }));
		const terminal = typing();
		await expect(makeKeys({ root, stateDir, terminal, cost: COST })).rejects.toThrow("the agent may write in");
		expect([terminal.shown, known()]).toEqual([[], []]);
	});

	it("never overwrites a key, and asks for nothing first", async () => {
		await makeKeys({ root, stateDir, terminal: typing(...Array(4).fill("a long passphrase")), cost: COST });
		const before = readFileSync(join(stateDir, mainFile), "utf8");
		const terminal = typing();
		await expect(makeKeys({ root, stateDir, terminal, cost: COST })).rejects.toThrow("already has both keys");
		// A main key to be replaced: out of the repo, with its file still there.
		writeFileSync(join(root, "cli/release-keys.json"), JSON.stringify({ keys: known().filter(({ name }) => name === "spare") }));
		await expect(makeKeys({ root, stateDir, terminal, cost: COST })).rejects.toThrow("never overwritten");
		expect(terminal.shown).toEqual([]);
		expect(readFileSync(join(stateDir, mainFile), "utf8")).toBe(before);

		renameSync(join(stateDir, mainFile), join(dir, "old"));
		const [spare] = known();
		await makeKeys({ root, stateDir, terminal: typing("a new passphrase", "a new passphrase"), cost: COST });
		expect(known()).toEqual([spare, { name: "main", key: readKey(join(stateDir, mainFile)).publicKey }]);
	});

	it("reads nothing else as a key, or as the keys pt trusts", async () => {
		await makeKeys({ root, stateDir, terminal: typing(...Array(4).fill("a long passphrase")), cost: COST });
		const path = join(stateDir, mainFile);
		const sealed = readKey(path);
		for (const broken of ["", "null", "{}", JSON.stringify({ ...sealed, name: "other" }), JSON.stringify({ ...sealed, data: undefined }), ...[0, 3, 2 ** 21].map((N) => JSON.stringify({ ...sealed, scrypt: { ...sealed.scrypt, N } }))]) {
			writeFileSync(path, broken);
			expect(() => readKey(path), broken).toThrow(`${path} is not a release key`);
		}
		const [main, spare] = known();
		// A third could go unseen.
		for (const keys of [{}, [main, spare, { ...main!, name: "third" }], [{ ...main!, name: "toString" }], [{ ...main!, key: [main!.key] }], [main, { ...spare!, name: "main" }], [{ ...main!, key: "x" }]]) expect(() => readPublicKeys(JSON.stringify({ keys }))).toThrow("something else than keys");
	});

	it.skipIf(process.getuid?.() === 0)("leaves no key that no pt would know when it can't write the public halves", async () => {
		chmodSync(join(root, "cli/release-keys.json"), 0o400);
		await expect(makeKeys({ root, stateDir, terminal: typing(...Array(4).fill("a long passphrase")), cost: COST })).rejects.toThrow();
		for (const file of [mainFile, spareFile]) expect(existsSync(join(stateDir, file))).toBe(false);
	});
});

describe("a passphrase", () => {
	function terminal(isTTY = true) {
		const raw: boolean[] = [];
		const input = Object.assign(new EventEmitter(), { isTTY, setRawMode: (on: boolean) => raw.push(on), resume() {}, pause() {} });
		let shown = "";
		const answer = askSecret("Passphrase: ", input as never, { write: (text: string) => ((shown += `${raw.at(-1) ? "" : "(shown) "}${text}`), true) } as never);
		return { answer, type: (text: string) => input.emit("data", Buffer.from(text)), shown: () => shown, raw };
	}

	it("is read without a trace of it on the screen", async () => {
		const { answer, type, shown, raw } = terminal();
		for (const text of ["wrong\u0015", "héllo", "x\u007f", "\u001b[A", " there\r"]) type(text);
		expect(await answer).toBe("héllo there");
		// Asked only once the terminal shows nothing of what is typed.
		expect(shown()).toBe("Passphrase: (shown) \n");
		expect(raw).toEqual([true, false]);
	});

	it("is not taken after Ctrl-C, or from anything but a terminal", async () => {
		const { answer, type, raw } = terminal();
		type("half\u0003");
		await expect(answer).rejects.toThrow("stopped");
		expect(raw).toEqual([true, false]);
		await expect(terminal(false).answer).rejects.toThrow("isn't one");
	});
});
