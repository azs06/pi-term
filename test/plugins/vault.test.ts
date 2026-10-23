import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Connectors } from "../../src/mcp/store.ts";
import { Vault } from "../../src/plugins/vault.ts";

const KEY = "test connectors key";
// Sealed by the connector store before its sealing moved to the vault (src/mcp/store.ts at 4aabe4e, under KEY: a
// token for "cal", and a sign-in under state "st-1"): they must keep opening, or every connector signed in before the
// move would ask to sign in again.
const OLD_TOKEN = { iv: "2wGHUuf92O8bDier", data: "MzRrkC5DVjEyB/+5ph4GV+beCI4BrHUbQD+33BKfzkA6HtiE9r2Piy1CHqCvD7GTUuvUofo=" };
const OLD_PENDING = { state: "st-1", at: 1_000, sealed: { iv: "nRF5Emr39yylPfOS", data: "3vbbuyYxbCcxWEhUAefgWQcJ1WNKEFNFqG6PtOKAfRZaQzSrohyU0NH31DF75Ts=" } };

describe("the vault", () => {
	it("opens what the connector store sealed before it", async () => {
		const vault = new Vault("pi-term connectors", KEY);
		expect(await vault.open("cal", OLD_TOKEN)).toEqual({ kind: "token", token: "secret-123" });
		expect(await vault.open("sign-in st-1", OLD_PENDING.sealed)).toEqual({ name: "cal", verifier: "v-1" });
		// Bound to its label, its domain and its key.
		expect(await vault.open("mail", OLD_TOKEN)).toBeUndefined();
		expect(await new Vault("pi-term plugins", KEY).open("cal", OLD_TOKEN)).toBeUndefined();
		expect(await new Vault("pi-term connectors", "another key").open("cal", OLD_TOKEN)).toBeUndefined();
		expect(await new Vault("pi-term connectors", undefined).open("cal", OLD_TOKEN)).toBeUndefined();

		const stub = env.AGENT.get(env.AGENT.idFromName("vault-old-seal"));
		await runInDurableObject(stub, async (_instance, state) => {
			state.storage.kv.put("connectors", [{ name: "cal", url: "https://mcp.example/cal", addedAt: 1, revision: 1, secret: OLD_TOKEN, credential: "token" }]);
			state.storage.kv.put("connector-sign-ins", [OLD_PENDING]);
			const store = new Connectors(state.storage.kv, KEY);
			expect(await store.secret("cal")).toEqual({ kind: "token", token: "secret-123" });
			expect(await store.takePending("st-1", 2_000)).toEqual({ name: "cal", verifier: "v-1" });
		});
	});

	it("seals values that open only under their label", async () => {
		const vault = new Vault("pi-term plugins", KEY);
		expect(vault.canSeal).toBe(true);
		const sealed = await vault.seal("plugin:x", { access: "a-1", refresh: "r-1" });
		expect(JSON.stringify(sealed)).not.toContain("a-1");
		expect(await vault.open("plugin:x", sealed)).toEqual({ access: "a-1", refresh: "r-1" });
		expect(await vault.open("plugin:reddit", sealed)).toBeUndefined();
		// Another domain under the same secret is another key: a plugin's value can't be read as a connector's.
		expect(await new Vault("pi-term connectors", KEY).open("plugin:x", sealed)).toBeUndefined();
		// A fresh IV each time.
		expect((await vault.seal("plugin:x", 1)).iv).not.toBe((await vault.seal("plugin:x", 1)).iv);

		const keyless = new Vault("pi-term plugins", undefined);
		expect(keyless.canSeal).toBe(false);
		await expect(keyless.seal("plugin:x", "t")).rejects.toThrow("CONNECTORS_KEY");
	});
});
