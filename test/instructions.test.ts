import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { instructionsHash, MAX_INSTRUCTIONS_CHARS } from "../src/runner/protocol.ts";
import { fakeRunner, mintRunnerToken } from "./helpers.ts";

// The standing instructions on the server (src/instructions.ts), as Settings and the machines reach them. The sync's
// rules are tested with the runner's real code in test/node/instructions-sync.test.ts.

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}
/** The `instructions-set` frames a fake machine was sent. */
function sets(runner: { socket: WebSocket }) {
	const got: { text: string; hash: string }[] = [];
	runner.socket.addEventListener("message", (event) => {
		const frame = JSON.parse(event.data as string);
		if (frame.type === "instructions-set") got.push({ text: frame.text, hash: frame.hash });
	});
	return got;
}

it("are set in Settings with no machine at all, and reach the prompt", async () => {
	const stub = agent("instructions-app");
	expect((await call(stub, "/instructions")).body).toMatchObject({ text: "", by: null, conflicts: [], max: MAX_INSTRUCTIONS_CHARS });
	const saved = await call(stub, "/instructions", "PUT", { text: "- Answer briefly.", base: instructionsHash("") });
	expect(saved.body).toMatchObject({ text: "- Answer briefly.", by: "app", hash: instructionsHash("- Answer briefly.") });
	// An editor that began from an older version is told so, and nothing is replaced.
	expect((await call(stub, "/instructions", "PUT", { text: "late", base: instructionsHash("") })).status).toBe(409);
	expect((await call(stub, "/instructions", "PUT", { text: "x".repeat(MAX_INSTRUCTIONS_CHARS + 1) })).status).toBe(400);
	expect((await call(stub, "/instructions")).body.text).toBe("- Answer briefly.");
	expect(await inside(stub, (_instance, state) => state.storage.kv.get<{ text: string }>("instructions")?.text)).toBe("- Answer briefly.");
});

it("go to a connected machine when they change, and a machine's edit goes to the others", async () => {
	const stub = agent("instructions-machines");
	const mac = await fakeRunner(stub, { hello: { instructionsSync: true } });
	const pi = await fakeRunner(stub, { runnerId: "pi", token: await mintRunnerToken(stub, "pi"), hello: { instructionsSync: true } });
	const old = await fakeRunner(stub, { runnerId: "old", token: await mintRunnerToken(stub, "old") });
	const [toMac, toPi, toOld] = [sets(mac), sets(pi), sets(old)];

	await call(stub, "/instructions", "PUT", { text: "one" });
	await sleep(50);
	expect(toMac).toEqual([{ text: "one", hash: instructionsHash("one") }]);
	expect(toPi).toEqual(toMac);
	// A runner from before takes no such frame.
	expect(toOld).toEqual([]);

	// The Mac's file, edited from that version: taken, sent on to the Pi, and the Mac told which version it now has.
	mac.send({ type: "instructions", text: "one, two", mtime: Date.now(), base: instructionsHash("one") });
	await sleep(50);
	expect((await call(stub, "/instructions")).body).toMatchObject({ text: "one, two", conflicts: [] });
	expect(toPi.at(-1)).toEqual({ text: "one, two", hash: instructionsHash("one, two") });
	expect(toMac.at(-1)).toEqual({ text: "one, two", hash: instructionsHash("one, two") });

	// The Pi's, edited from the version before: neither is overwritten, and Settings shows the Pi's.
	const before = toPi.length;
	pi.send({ type: "instructions", text: "one, as the pi has it", mtime: Date.now(), base: instructionsHash("one") });
	await sleep(50);
	const view = (await call(stub, "/instructions")).body;
	expect(view.text).toBe("one, two");
	expect(view.conflicts).toMatchObject([{ machine: "pi", text: "one, as the pi has it" }]);
	expect(toPi.length).toBe(before);

	// `pt instructions push` on the Pi.
	await call(stub, "/instructions", "PUT", { text: "one, as the pi has it", machine: "pi" });
	await sleep(50);
	expect((await call(stub, "/instructions")).body).toMatchObject({ text: "one, as the pi has it", conflicts: [] });
	expect(toMac.at(-1)?.text).toBe("one, as the pi has it");
	expect((await call(stub, "/instructions")).body.replaced.map((each: { text: string }) => each.text)).toEqual(["one, two", "one"]);
});

it("drops a machine's differing version when the user dismisses it", async () => {
	const stub = agent("instructions-dismiss");
	const mac = await fakeRunner(stub, { hello: { instructionsSync: true } });
	await call(stub, "/instructions", "PUT", { text: "server" });
	mac.send({ type: "instructions", text: "machine", mtime: Date.now(), base: instructionsHash("older") });
	await sleep(50);
	expect((await call(stub, "/instructions")).body.conflicts).toHaveLength(1);
	expect((await call(stub, "/instructions?machine=mac", "DELETE")).body.conflicts).toEqual([]);
	expect((await call(stub, "/instructions")).body.text).toBe("server");
});
