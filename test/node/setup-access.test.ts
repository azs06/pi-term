import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";

/**
 * scripts/setup-access.ts against a made-up Cloudflare: loaded before the script, it takes the place of fetch, so nothing
 * leaves this process, and keeps the account in a file from run to run. HOME and npx (wrangler) are the test's own.
 */
const FAKE = `
import { readFileSync, writeFileSync } from "node:fs";
const path = process.env.FAKE_ACCOUNT;
const account = JSON.parse(readFileSync(path, "utf8"));
const save = () => writeFileSync(path, JSON.stringify(account));
const wait = globalThis.setTimeout;
globalThis.setTimeout = (run) => wait(run, 0);
globalThis.fetch = async (input, init = {}) => {
	const url = new URL(input);
	if (url.href === "https://pi.example.com/whoami") return Response.json({ access: true, identity: { kind: "service" } });
	const kind = /^\\/client\\/v4\\/accounts\\/acc\\/access\\/([a-z_]+)(?:\\/(.+))?$/.exec(url.pathname);
	if (url.host !== "api.cloudflare.com" || kind === null) throw new Error("not faked: " + url.href);
	const [, list, id] = kind;
	const method = init.method ?? "GET";
	const ok = (result) => Response.json({ success: true, result, result_info: { total_pages: 1 }, errors: [] });
	if (list === "organizations") return ok({ auth_domain: "team.cloudflareaccess.com" });
	const items = (account[list] ??= []);
	if (method === "GET") return ok(items);
	const body = init.body ? JSON.parse(init.body) : {};
	account.writes.push(method + " " + list + " " + (body.name ?? id));
	let item = items.find((each) => each.id === id);
	if (item) Object.assign(item, body);
	else items.push((item = { id: list + "-" + (items.length + 1), aud: "aud", client_id: "cid", ...body }));
	save();
	return ok({ ...item, client_secret: "made-up" });
};
`;

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "setup-access-"));
	mkdirSync(join(home, ".config/pi-term"), { recursive: true });
	writeFileSync(join(home, ".config/pi-term/cf-api-token"), "made-up");
	writeFileSync(join(home, "account.json"), JSON.stringify({ writes: [] }));
	writeFileSync(join(home, "fake.mjs"), FAKE);
	writeFileSync(join(home, "npx"), "#!/bin/sh\ncat > /dev/null\n");
	chmodSync(join(home, "npx"), 0o755);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

type App = { id: string; name: string; domain: string; policies: { id: string }[] };
async function setup() {
	const env = { HOME: home, PATH: `${home}:/usr/bin:/bin`, FAKE_ACCOUNT: join(home, "account.json"), CF_ACCOUNT_ID: "acc", PI_TERM_HOST: "pi.example.com", ALLOW_EMAIL: "me@example.com" };
	await promisify(execFile)(process.execPath, ["--import", join(home, "fake.mjs"), "scripts/setup-access.ts"], { env });
	return JSON.parse(readFileSync(join(home, "account.json"), "utf8")) as { apps: App[]; policies: { id: string; name: string; decision: string }[]; writes: string[] };
}

it("opens /cli with the runners' bypass policy, and a second run makes nothing new", async () => {
	const first = await setup();
	const app = (account: typeof first, domain: string) => account.apps.filter((each) => each.domain === domain);
	const [cli] = app(first, "pi.example.com/cli");
	const bypass = first.policies.find((policy) => policy.decision === "bypass")!;
	expect(cli?.policies).toEqual([{ id: bypass.id, precedence: 1 }]);
	expect(app(first, "pi.example.com/runner")[0]?.policies).toEqual(cli?.policies);
	// The hostname's own app keeps the sign-in.
	expect(app(first, "pi.example.com")[0]?.policies.map((policy) => policy.id)).not.toContain(bypass.id);
	expect(first.policies.filter((policy) => policy.decision === "bypass")).toHaveLength(1);

	const second = await setup();
	expect(second.apps.map((each) => [each.id, each.domain])).toEqual(first.apps.map((each) => [each.id, each.domain]));
	expect(second.policies).toEqual(first.policies);
	expect(second.writes.slice(first.writes.length).filter((write) => !write.startsWith("PUT apps"))).toEqual([]);
});
