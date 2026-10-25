import { describe, expect, it } from "vitest";
import { hn } from "../../src/plugins/hn/manifest.ts";
import { checkPlugin, loadable, PLUGINS } from "../../src/plugins/registry.ts";
import type { Endpoint, Plugin, PluginTool } from "../../src/plugins/types.ts";
import { fakePlugin } from "./fake.ts";

const fake = fakePlugin();
const tool = (name: string) => fake.tools.find((each) => each.name === name)!;
const endpoint = (more: Partial<Endpoint>): Endpoint => ({ host: "api.fake.example", method: "GET", path: "/v1/x", effect: "read", ...more });

describe("the registry", () => {
	it("passes every plugin of this build, and the test plugin", () => {
		// None is switched on until the scout profile is in; Hacker News is checked as it will be (its own tests: hn.test.ts).
		expect(PLUGINS).toEqual([]);
		expect(loadable([hn]).map((plugin) => plugin.id)).toEqual(["hn"]);
		for (const plugin of PLUGINS) expect(checkPlugin(plugin)).toBeUndefined();
		expect(checkPlugin(fake)).toBeUndefined();
	});

	it("refuses a plugin that breaks a rule, saying which", () => {
		const refused = (change: Partial<Plugin>, why: RegExp, reserved?: Parameters<typeof checkPlugin>[1]) => expect(checkPlugin({ ...fake, ...change }, reserved)).toMatch(why);
		refused({ id: "Fake" }, /id "Fake" must be/);
		refused({ id: "f" }, /id "f" must be/);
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
		expect(checkPlugin({ ...fake, auth: { kind: "api-key", fields: { key: { setting: "key" } }, apply: () => {} } })).toBeUndefined();
	});

	it("loads the plugins that pass, leaving out the rest", () => {
		const broken = { ...fake, id: "broken", tools: [{ ...tool("fake_post"), name: "broken_post", approval: undefined }] };
		expect(loadable([fake, broken, fakePlugin()]).map((plugin) => plugin.id)).toEqual(["fake"]);
		expect(loadable([fake], { extensions: ["fake"] })).toEqual([]);
	});
});
