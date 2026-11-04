import { describe, expect, it } from "vitest";
import { checkPlugin, loadable, PLUGINS } from "../../src/plugins/registry.ts";
import type { Endpoint, Plugin, PluginTool } from "../../src/plugins/types.ts";
import { fakePlugin } from "./fake.ts";

const fake = fakePlugin();
const tool = (name: string) => fake.tools.find((each) => each.name === name)!;
const endpoint = (more: Partial<Endpoint>): Endpoint => ({ host: "api.fake.example", method: "GET", path: "/v1/x", effect: "read", ...more });

describe("the registry", () => {
	it("passes every plugin of this build, and the test plugin", () => {
		// Hacker News, the first, X, and Reddit (their own tests: hn.test.ts, x.test.ts, reddit.test.ts).
		expect(PLUGINS.map((plugin) => plugin.id)).toEqual(["hn", "x", "reddit", "gmail"]);
		for (const plugin of PLUGINS) expect(checkPlugin(plugin)).toBeUndefined();
		expect(checkPlugin(fake)).toBeUndefined();
	});

	it("refuses a plugin that breaks a rule, saying which", () => {
		const refused = (change: Partial<Plugin>, why: RegExp, reserved?: Parameters<typeof checkPlugin>[1]) => expect(checkPlugin({ ...fake, ...change }, reserved)).toMatch(why);
		refused({ id: "Fake" }, /id "Fake" must be/);
		refused({ id: "f1-" }, /id "f1-" must be/);
		refused({ id: "a23456789abcdefgh" }, /must be 1-16/);
		refused({}, /built-in extension's name/, { extensions: ["fake"] });
		refused({}, /tool fake_fetch is a built-in tool's name/, { tools: ["fake_fetch"] });
		refused({ tools: [{ ...tool("fake_fetch"), name: "other_fetch" }] }, /must be named fake_<something>/);
		refused({ tools: [{ ...tool("fake_fetch"), name: "fake_" }] }, /must be named fake_<something>/);
		refused({ tools: [tool("fake_fetch"), tool("fake_fetch")] }, /declared twice/);
		refused({ tools: [{ ...tool("fake_fetch"), effect: undefined } as unknown as PluginTool] }, /must say whether it reads or writes/);
		refused({ tools: [{ ...tool("fake_post"), approval: undefined }] }, /needs its approval card/);
		refused({ tools: [{ ...tool("fake_post"), writes: 0 }] }, /writes must be a whole number/);
		refused({ endpoints: [endpoint({ effect: undefined } as unknown as Endpoint)] }, /must say whether it reads or writes/);
		refused({ endpoints: [endpoint({ host: "api.fake.example:8443" })] }, /no port/);
		refused({ endpoints: [endpoint({ host: "API.fake.example" })] }, /lowercase host name/);
		refused({ endpoints: [endpoint({ host: "10.0.0.1" })] }, /local or private/);
		refused({ endpoints: [endpoint({ path: "v1/x" })] }, /must start with \//);
		// A write mislabelled a read would run unasked: a read whose operation isn't fixed by GET/HEAD and the path needs the host's check.
		refused({ endpoints: [endpoint({ method: "POST" })] }, /declared a read, but its operation isn't fixed/);
		refused({ endpoints: [endpoint({ path: "/graphql", shared: true })] }, /declared a read, but its operation isn't fixed/);
		expect(checkPlugin({ ...fake, endpoints: [endpoint({ path: "/graphql", shared: true, readOnly: () => true })] })).toBeUndefined();
		expect(checkPlugin({ ...fake, endpoints: [endpoint({ method: "POST", effect: "write" })] })).toBeUndefined();
		// A Worker secret only by the plugin's own prefix: no plugin can send another's key, or pi-term's own.
		refused({ auth: { kind: "api-key", fields: { key: { env: "CONNECTORS_KEY" } }, apply: () => {} } }, /secret CONNECTORS_KEY must be named FAKE_<something>/);
		// A sealed setting only by a secret field of its own.
		refused({ auth: { kind: "api-key", fields: { key: { setting: "key" } }, apply: () => {} } }, /secret setting key must be one of its settings/);
		refused({ auth: { kind: "api-key", fields: { key: { setting: "key" } }, apply: () => {} }, settings: { key: { type: "string", label: "Key" } } }, /of type secret/);
		expect(checkPlugin({ ...fake, auth: { kind: "api-key", fields: { key: { setting: "key" } }, apply: () => {} }, settings: { key: { type: "secret", label: "Key" } } })).toBeUndefined();
		refused({ settings: { "a-b": { type: "string", label: "A" } } }, /letters and digits/);
		refused({ settings: { pick: { type: "enum", label: "Pick" } } }, /enum with no options/);
		refused({ settings: { writes: { type: "string", label: "Writes" } } }, /writes must be a boolean/);
		refused({ limits: { dailyUsd: 0 } }, /dailyUsd must be a number of dollars above 0/);
		refused({ limits: { dailyUsd: Number.NaN } }, /dailyUsd must be/);
		// The sign-in's URLs carry codes and tokens: HTTPS on the default port, never a local address.
		const oauth = { kind: "oauth2", pkce: true, authorizeUrl: "https://auth.fake.example/authorize", tokenUrl: "https://auth.fake.example/token", clientId: { env: "FAKE_CLIENT_ID" }, clientAuth: "body", scopes: { read: [], write: [] }, rotatingRefresh: false } as const;
		expect(checkPlugin({ ...fake, auth: oauth })).toBeUndefined();
		refused({ auth: { ...oauth, tokenUrl: "http://auth.fake.example/token" } }, /tokenUrl must be an https URL/);
		refused({ auth: { ...oauth, authorizeUrl: "https://auth.fake.example:8443/authorize" } }, /authorizeUrl must be an https URL/);
		refused({ auth: { ...oauth, revokeUrl: "https://user:pw@auth.fake.example/revoke" } }, /revokeUrl must be an https URL/);
		refused({ auth: { ...oauth, tokenUrl: "https://127.0.0.1/token" } }, /local or private/);
	});

	it("loads the plugins that pass, leaving out the rest", () => {
		const broken = { ...fake, id: "broken", tools: [{ ...tool("fake_post"), name: "broken_post", approval: undefined }] };
		expect(loadable([fake, broken, fakePlugin()]).map((plugin) => plugin.id)).toEqual(["fake"]);
		expect(loadable([fake], { extensions: ["fake"] })).toEqual([]);
	});
});
