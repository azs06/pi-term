/**
 * `pt doctor` (cli/doctor.ts) on made-up machines: launchd and systemd are fixtures/service-manager.ts's, and PiTerm is
 * a `fetch` that notes what it was sent.
 */
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostPlatform } from "../../runner/platform.ts";

/** runner/access.ts and cli/auth.ts read the home folder themselves. Not in a temp folder, which every command may use. */
const home = await vi.hoisted(async () => {
	const { mkdtempSync } = await import("node:fs");
	const { userInfo } = await import("node:os");
	const at = mkdtempSync(`${userInfo().homedir}/.pi-term-on-`);
	process.env.HOME = at;
	delete process.env.PI_TERM_HOME;
	return at;
});
const { clean, doctor } = await import("../../cli/doctor.ts");
const { saveLogin } = await import("../../cli/auth.ts");
const { install } = await import("../../cli/runtime.ts");
const { serviceFile } = await import("../../cli/service.ts");
const { VERSION } = await import("../../runner/version.ts");
const { Fake, data, endHome, LINUX, MAC, newHome, release, state, URL: PITERM, WSL } = await import("./fixtures/service-manager.ts");

const TOKEN_ID = "a".repeat(16);
const LOGIN = `ptc_${TOKEN_ID}.${"b".repeat(64)}`;
const RUNNER = `ptr_${"c".repeat(64)}`;
const DAY = 86_400_000;
const WORKS = ["bwrap=/usr/bin/bwrap", "pasta=/usr/bin/pasta"];

/** What PiTerm answers at each address; anything else can't be reached. */
let answers: Record<string, () => Response | Promise<Response>>;
let asked: { url: string; headers: Record<string, string> }[];
const json = (body: unknown, status = 200) => Response.json(body, { status });
const upgrade = () => new Response("expected a WebSocket upgrade", { status: 426 });

beforeEach(() => {
	newHome(home);
	release(VERSION);
	mkdirSync(join(home, ".local/bin"), { recursive: true });
	writeFileSync(join(home, ".local/bin/pt"), `#!/bin/sh\nexec '${data("current/pt")}' "$@"\n`, { mode: 0o755 });
	asked = [];
	answers = {
		[`${PITERM}/cli/whoami`]: () => json({ expiresAt: Date.now() + 300 * DAY }),
		[`${PITERM}/cli/runners`]: () => json([{ runnerId: "studio", online: true }]),
		[`${PITERM}/runner`]: upgrade,
	};
	vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
		asked.push({ url, headers: { ...(init.headers as Record<string, string>) } });
		const answer = answers[url];
		if (answer === undefined) throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND") });
		return answer();
	});
});
afterEach(async () => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	await endHome();
});

const env = (more: Record<string, string> = {}) => ({ PATH: `${join(home, ".local/bin")}:/usr/bin:/bin`, SHELL: "/bin/zsh", ...more });

type On = { platform?: HostPlatform; env?: Record<string, string>; sandbox?: readonly string[] | (() => Promise<readonly string[]>); fake?: InstanceType<typeof Fake>; foreign?: string; checkout?: string; host?: Partial<InstanceType<typeof Fake>["host"]> };
async function run({ platform = LINUX, env: more, sandbox = WORKS, fake = new Fake(platform), foreign, checkout, host: over }: On = {}) {
	fake.said.length = 0;
	const host = { ...fake.host, env: { ...env(), ...more } as Record<string, string>, ...(foreign !== undefined && { foreign }), ...over };
	const calls = fake.calls.length;
	const healthy = await doctor(host, { sandbox: typeof sandbox === "function" ? sandbox : async () => sandbox, checkout });
	expect(fake.calls.slice(calls).filter((call) => !/show-environment$|^loginctl show-user/.test(call)), "nothing started or stopped").toEqual([]);
	const text = fake.said.join("\n");
	for (const secret of [LOGIN, RUNNER, "b".repeat(20), "c".repeat(20), "cf-secret"]) expect(text).not.toContain(secret);
	return { healthy, text, bad: fake.said.filter((line) => /^(problem|warning)/.test(line)) };
}

function login() {
	mkdirSync(state(), { recursive: true, mode: 0o700 });
	saveLogin(state(), PITERM, { tokenId: TOKEN_ID, token: LOGIN, label: "me", createdAt: 0, expiresAt: 1 });
}
function pair(more: object = {}) {
	mkdirSync(state(), { recursive: true, mode: 0o700 });
	writeFileSync(state("runner-token"), `${RUNNER}\n`, { mode: 0o600 });
	writeFileSync(state("runner.json"), JSON.stringify({ id: "studio", url: PITERM, name: "Studio", ...more }), { mode: 0o600 });
	mkdirSync(join(home, "workspace"), { recursive: true });
	writeFileSync(state("access.jsonc"), `{ "folders": [{ "path": "~/workspace", "access": "read-write" }] }`, { mode: 0o600 });
}
/** A machine where all is well, with its runner up. */
async function whole(platform: HostPlatform = LINUX) {
	login();
	pair();
	const fake = new Fake(platform);
	await install(fake.host);
	fake.answers[`loginctl show-user ${fake.host.user} --property=Linger --value`] = { code: 0, out: "yes\n" };
	return fake;
}
const tree = () => readdirSync(home, { recursive: true, encoding: "utf8" }).sort().map((name) => {
	const { mtimeMs, mode, size } = statSync(join(home, name));
	return [name, mtimeMs, mode, size];
});

describe("a machine where all is well", () => {
	it("with a runner and a login", async () => {
		const fake = await whole();
		const before = tree();
		const { healthy, text, bad } = await run({ fake });
		expect(bad).toEqual([]);
		expect(healthy).toBe(true);
		for (const line of [`ok       pt ${VERSION} is installed`, "ok       It is the pt on your PATH", `ok       Logged in to ${PITERM}`, "ok       Runner: running, connected", "ok       The agent may use ~/workspace", "ok       The sandbox works, with a network"]) expect(text).toContain(line);
		expect(tree()).toEqual(before);
	});

	it("with only a login, with only a runner, and with neither", async () => {
		expect(await run()).toMatchObject({ healthy: true, bad: [], text: expect.stringMatching(/Not logged in\. To chat from here: pt login <address>\nnote +No runner here/) });
		expect(asked).toEqual([]);
		login();
		expect(await run()).toMatchObject({ healthy: true, bad: [], text: expect.stringMatching(/Logged in to [^]*No runner here/) });
		const fake = await whole();
		rmSync(state("cli-token"));
		expect(await run({ fake })).toMatchObject({ healthy: true, bad: [], text: expect.stringContaining("Not logged in") });
	});

	it("restricted: it isn't told to log in", async () => {
		const fake = await whole();
		rmSync(state("cli-token"));
		pair({ restricted: true });
		const { text, healthy } = await run({ fake });
		expect(healthy).toBe(true);
		expect(text).not.toContain("pt login");
	});

	it("says what the running runner can offer", async () => {
		const fake = await whole();
		await fake.end();
		await fake.listen({ ...fake.current(), signIns: { anthropic: { state: "ok" }, "openai-codex": { state: "failing", reason: "refresh refused" } }, claudeCode: "signed-out" }, 101);
		const { text } = await run({ fake });
		expect(text).toContain("PiTerm can use your models here of anthropic");
		expect(text).toContain("The sign-in to openai-codex fails (refresh refused). Sign in again");
		expect(text).toContain("claude auth login");
	});
});

describe("the install", () => {
	it("tells what is broken", async () => {
		const launcher = join(home, ".local/bin/pt");
		rmSync(launcher);
		expect(await run()).toMatchObject({ healthy: true, bad: [expect.stringContaining("pt is missing. Run the install script again")] });
		symlinkSync(data("current/pt"), launcher);
		expect((await run()).text).toContain("is no regular file, so the sandbox can't protect it");
		rmSync(launcher);
		writeFileSync(launcher, "#!/bin/sh\necho mine\n", { mode: 0o755 });
		const another = (await run()).text;
		expect(another).toContain("is another program");
		expect(another).not.toContain("your PATH");
		writeFileSync(launcher, `#!/bin/sh\nexec '${data("current/pt")}' "$@"\n`);
		if (process.getuid?.() !== 0) {
			chmodSync(launcher, 0);
			expect((await run({ host: { uid: process.getuid!() } })).text).toContain(`You can't read ${launcher}. Run: chmod u+rwX ${launcher}`);
		}
		chmodSync(launcher, 0o644);
		const { text } = await run();
		expect(text).toContain(`can't be run: chmod 755 ${launcher}`);
		expect(text).not.toContain("your PATH");

		rmSync(data(`versions/${VERSION}`), { recursive: true });
		expect(await run()).toMatchObject({ healthy: false, bad: expect.arrayContaining([expect.stringMatching(/^problem .*Run the install script again/)]) });
		rmSync(data("current"));
		// Nothing was installed. This pt could be anywhere.
		expect((await run()).healthy).toBe(true);
		expect(await run({ checkout: "/src/pi-term" })).toMatchObject({ healthy: true, text: expect.stringContaining("runs from the checkout /src/pi-term") });
	});

	it("says a symlink on the way", async () => {
		renameSync(data(), join(home, "elsewhere"));
		symlinkSync(join(home, "elsewhere"), data());
		expect(await run()).toMatchObject({ healthy: false, text: expect.stringContaining("symlink") });
	});

	it("says which line puts it on the PATH", async () => {
		const other = join(home, "brew");
		mkdirSync(other);
		writeFileSync(join(other, "pt"), "", { mode: 0o755 });
		expect((await run({ env: { PATH: "/usr/bin" } })).bad[0]).toMatch(/is not on your PATH\. Make this the last line of ~\/\.zshrc/);
		const { text, healthy } = await run({ env: { PATH: `${other}:${join(home, ".local/bin")}`, SHELL: "/usr/bin/fish" } });
		expect(text).toContain(`Another pt comes first on your PATH: ${other}/pt. Make this the last line of ~/.config/fish/config.fish`);
		expect(text).toContain("fish_add_path --move ~/.local/bin");
		expect(healthy).toBe(true);
	});

	it("names the file that bash on macOS reads", async () => {
		const on = { platform: MAC, env: { PATH: "/usr/bin", SHELL: "/bin/bash" } };
		expect((await run(on)).text).toContain("last line of ~/.bash_profile");
		// A new ~/.bash_profile would switch it off.
		writeFileSync(join(home, ".profile"), "");
		expect((await run(on)).text).toContain("last line of ~/.profile");
	});
});

describe("the login", () => {
	it("can't be used with a PI_TERM_URL that is no address", async () => {
		login();
		for (const PI_TERM_URL of ["pi.example.com", "localhost:8787"]) expect(await run({ env: { PI_TERM_URL } })).toMatchObject({ healthy: false, bad: [expect.stringContaining("PI_TERM_URL is no address like https://pi.example.com")] });
		expect(asked).toEqual([]);
	});

	it.each([
		["has ended", () => json({ error: "no" }, 401), "problem", "has ended. Run: pt login"],
		["ends soon", () => json({ expiresAt: Date.now() + 3.5 * DAY }), "warning", "ends in 3 days. To renew it: pt login --force"],
		["meets another site", () => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }), "problem", PITERM],
		["meets no network", () => Promise.reject(new TypeError("fetch failed")), "problem", `Could not reach ${PITERM}`],
	])("%s", async (_, answer, level, words) => {
		login();
		answers[`${PITERM}/cli/whoami`] = answer as () => Response;
		expect(await run()).toMatchObject({ healthy: level !== "problem", bad: [expect.stringMatching(new RegExp(`^${level} .*${words}`))] });
	});

	it("can be a file that holds none, or that others may read", async () => {
		mkdirSync(state(), { recursive: true });
		writeFileSync(state("cli-token"), `${LOGIN}\n`);
		chmodSync(state("cli-token"), 0o644);
		const { healthy, text } = await run();
		expect(healthy).toBe(false);
		expect(text).toMatch(/Others on this machine may read .*cli-token: chmod 600[^]*holds no login pt can read\. Run: pt login <address>/);
	});

	it("goes to its own PiTerm only, and a service token to its own", async () => {
		login();
		writeFileSync(state("access-service-token.json"), JSON.stringify({ url: "https://other.example.com", clientId: "id", clientSecret: "cf-secret" }), { mode: 0o600 });
		const { text } = await run({ env: { PI_TERM_URL: "https://third.example.com" } });
		expect(text).toContain(`PI_TERM_URL is https://third.example.com, so pt goes there and not to ${PITERM}`);
		expect(asked).toEqual([]);

		answers["https://third.example.com/whoami"] = () => new Response(null, { status: 302 });
		expect(await run({ env: { PI_TERM_URL: "https://third.example.com", CF_ACCESS_CLIENT_ID: "id", CF_ACCESS_CLIENT_SECRET: "cf-secret" } })).toMatchObject({ healthy: false, text: expect.stringContaining("refused the service token in CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET") });
		expect(asked.map(({ url }) => url)).toEqual(["https://third.example.com/whoami"]);
		expect(JSON.stringify(asked)).not.toContain(LOGIN);
	});
});

describe("the runner", () => {
	it.each(["busy", "silent"] as const)("is there and %s: a problem when PiTerm doesn't hear it", async (answer) => {
		const fake = await whole();
		await fake.end();
		await fake.listen(answer);
		expect((await run({ fake })).bad).toContainEqual(expect.stringMatching(/^warning +Runner: running/));
		answers[`${PITERM}/cli/runners`] = () => json([{ runnerId: "studio", online: false, state: "asleep" }]);
		expect(await run({ fake })).toMatchObject({ healthy: false, bad: expect.arrayContaining([expect.stringMatching(/^problem +Runner: running.*PiTerm doesn't hear it. If that lasts: pt runtime restart/)]) });
	}, 30_000);

	it("has just started, and is given a moment", async () => {
		const fake = await whole();
		await fake.end();
		await fake.listen({ ...fake.current(), connected: false }, 101);
		expect(await run({ fake })).toMatchObject({ healthy: false, bad: [expect.stringMatching(/not connected .*may still be connecting. If that lasts: pt runtime restart/)] });
		let asks = 0;
		const host = { sleep: async () => {
			if (++asks !== 2) return;
			await fake.end();
			await fake.listen(fake.current(), 101);
		} };
		expect(await run({ fake, host })).toMatchObject({ healthy: true, text: expect.stringContaining("Runner: running, connected") });
	});

	it("isn't connected: says why, and what is in the way", async () => {
		const fake = await whole();
		await fake.end();
		await fake.listen({ ...fake.current(), connected: false, trouble: "disconnected (1006)" }, 101);
		expect(await run({ fake })).toMatchObject({ healthy: false, bad: [expect.stringContaining("not connected: disconnected (1006)")] });
		answers[`${PITERM}/runner`] = () => new Response(null, { status: 302, headers: { location: "https://team.cloudflareaccess.com" } });
		expect((await run({ fake })).text).toContain(`Cloudflare Access answered at ${PITERM}/runner, not PiTerm. Run scripts/setup-access.ts again`);
		delete answers[`${PITERM}/runner`];
		expect((await run({ fake })).text).toContain(`Could not reach ${PITERM}`);
		// The credential is the runner's to send, over its socket.
		expect(JSON.stringify(asked)).not.toContain(RUNNER);
	});

	it("is stopped, has no service, or fails", async () => {
		const fake = await whole();
		await fake.end();
		fake.loaded = false;
		expect(await run({ fake })).toMatchObject({ healthy: false, text: expect.stringMatching(/problem +Runner: .*Run: pt runtime start/) });
		rmSync(serviceFile(fake.host));
		expect(await run({ fake })).toMatchObject({ healthy: false, text: expect.stringMatching(/problem +Runner: .*To start it: pt runtime run, or from login on: pt runtime install/) });
		// Without a session of systemd's there can be no service.
		vi.spyOn(fake, "run").mockRejectedValue(new Error("no session"));
		expect((await run({ fake })).text).toMatch(/Runner: .*To start it: pt runtime run$/m);
	});

	it("stopped as it wasn't paired, which it is now", async () => {
		const fake = await whole();
		await fake.end();
		fake.ended = 78;
		expect(await run({ fake })).toMatchObject({ healthy: false, bad: [expect.stringMatching(/wasn't paired when it last started\. Run: pt runtime start/)] });
		rmSync(state("runner-token"));
		const { text } = await run({ fake });
		expect(text).toMatch(/This machine was paired as "studio" but .*runner-token is missing/);
		expect(text).not.toContain("pt runtime start");
	});

	it("warns of what will stop it, or needs it started again", async () => {
		const fake = await whole();
		fake.enabled = false;
		fake.answers = {};
		writeFileSync(state("pairing.json"), "{}");
		const { healthy, bad } = await run({ fake });
		expect(healthy).toBe(true);
		expect(bad).toEqual([expect.stringContaining("doesn't start at login"), expect.stringContaining("enable-linger"), expect.stringContaining("A new pairing waits")]);
		rmSync(state("pairing.json"));
		const later = new Date(Date.now() + 60_000);
		utimesSync(state("runner-token"), later, later);
		expect((await run({ fake })).text).toContain("started before its tools or its credential last changed: pt runtime restart");
	});

	it("runs from a checkout, which may be gone", async () => {
		const fake = await whole();
		const root = join(home, "src/pi-term");
		mkdirSync(join(root, "runner"), { recursive: true });
		writeFileSync(join(root, "runner/main.ts"), "");
		writeFileSync(serviceFile(fake.host), `[Service]\nExecStart=/usr/bin/node ${root}/runner/main.ts\n`);
		expect((await run({ fake })).text).toContain(`note     Its service runs from the checkout ${root}`);
		rmSync(root, { recursive: true });
		expect(await run({ fake })).toMatchObject({ healthy: false, text: expect.stringContaining(`runs from ${root}, which is gone. Run: pt runtime install`) });
	});

	it("isn't told to use a release's commands where none is installed", async () => {
		const fake = await whole(WSL(2));
		answers[`${PITERM}/cli/runners`] = () => json([]);
		rmSync(data("current"));
		const root = join(home, "src/pi-term");
		mkdirSync(join(root, "runner"), { recursive: true });
		writeFileSync(join(root, "runner/main.ts"), "");
		writeFileSync(serviceFile(fake.host), `[Service]\nExecStart=/usr/bin/node ${root}/runner/main.ts\n`);
		fake.enabled = false;
		const seen = [(await run({ fake, checkout: root })).text];
		expect(seen[0]).toContain(`doesn't start at login. Run: ${root}/runner/install.sh`);
		expect(seen[0]).toContain(`Run: PI_TERM_URL=${PITERM} ${root}/runner/install.sh --pair`);
		await fake.end();
		writeFileSync(serviceFile(fake.host), "[Service]\nExecStart=/usr/bin/true\n");
		seen.push((await run({ fake, checkout: root })).text);
		rmSync(serviceFile(fake.host));
		seen.push((await run({ fake, checkout: root })).text);
		rmSync(state(), { recursive: true });
		seen.push((await run({ fake, checkout: root })).text);
		for (const text of seen) expect(text).not.toMatch(/pt runtime install|pt onboard/);
		// From elsewhere, the release comes first.
		pair();
		expect((await run({ fake })).text).toContain("the install script of a pt release, then: pt runtime install");
	});

	it("is for an address that is none, or that another site answers at", async () => {
		pair();
		answers[`${PITERM}/runner`] = () => new Response("hello", { status: 200 });
		expect((await run()).text).toContain(`${PITERM}/runner answered 200, not PiTerm`);
		pair({ url: "pi.example.com" });
		expect((await run()).text).toContain(`Correct it: "url" in ${state("runner.json")}`);
	});

	it("is another agent's, whose machines a login doesn't see", async () => {
		login();
		pair({ agent: "work" });
		const fake = new Fake(MAC);
		await install(fake.host);
		answers[`${PITERM}/cli/runners`] = () => json([]);
		expect(await run({ fake })).toMatchObject({ healthy: true, bad: [] });
	});

	it("is no longer known to PiTerm, or too old for it", async () => {
		const fake = await whole();
		answers[`${PITERM}/cli/runners`] = () => json([]);
		expect(await run({ fake })).toMatchObject({ healthy: false, bad: [expect.stringContaining("doesn't know this machine. Its credential may have been revoked. Run: pt onboard --re-pair")] });
		answers[`${PITERM}/cli/runners`] = () => json([{ runnerId: "studio", online: false, needsUpdate: true, version: "0.1.0" }]);
		expect(await run({ fake })).toMatchObject({ healthy: false, bad: [expect.stringContaining("no longer works with pt 0.1.0: run pt update")] });
	});

	it("can be updated, where it is pt's own, and gone back from", async () => {
		const fake = await whole();
		answers[`${PITERM}/cli/runners`] = () => json([{ runnerId: "studio", online: true, version: "0.2.0", newVersion: "0.3.0" }]);
		// What a killed update leaves is no trouble.
		mkdirSync(data(".staging.99999999"));
		writeFileSync(state("update.lock"), "");
		expect(await run({ fake })).toMatchObject({ healthy: true, text: expect.stringContaining("note     pt 0.3.0 is out. Run: pt update"), bad: [] });
		writeFileSync(data("versions.json"), JSON.stringify({ before: { [VERSION]: "0.2.0" }, rolledBack: ["0.3.0"] }));
		expect((await run({ fake })).text).toContain("pt 0.3.0 is out, and was rolled back here");
		await fake.end();
		fake.ended = 1;
		expect((await run({ fake })).text).toContain("Why: pt runtime logs. To go back to pt 0.2.0: pt update --rollback");
		writeFileSync(serviceFile(fake.host), "[Service]\nExecStart=/usr/bin/node /src/pi-term/runner/main.ts\n");
		expect((await run({ fake })).text).toMatch(/pt 0\.3\.0 is out$/m);
	});

	it("has a service that is another's, or can't be asked about", async () => {
		const fake = await whole();
		const asks = vi.spyOn(fake, "run").mockRejectedValue(new Error("systemctl did not answer in 4 seconds"));
		expect(await run({ fake })).toMatchObject({ healthy: true, text: expect.stringContaining("Its service can't be asked: systemctl did not answer") });
		asks.mockRestore();
		expect((await run({ fake, foreign: "HOME is not yours" })).text).toContain("Its service can't be asked: HOME is not yours");
		await fake.end();
		writeFileSync(serviceFile(fake.host), "[Service]\nExecStart=/bin/true\n");
		expect(await run({ fake })).toMatchObject({ healthy: false, text: expect.stringContaining("is no service of pt's") });
	});

	it("has a credential file that is broken, without showing it", async () => {
		pair();
		writeFileSync(state("runner.json"), `${RUNNER} {`);
		const { healthy, text } = await run();
		expect(healthy).toBe(false);
		expect(text).toMatch(/problem .*runner\.json/);
		expect(clean(`a ${RUNNER} b ${LOGIN} c ptlc_${"d".repeat(64)} d ptp_${"e".repeat(64)}`)).toBe("a … b … c … d …");
		expect(clean("~/ptolemy_api, /home/pt_user, ~/ptr_tools")).toBe("~/ptolemy_api, /home/pt_user, ~/ptr_tools");
	});

	it("is on WSL 1", async () => {
		pair();
		expect(await run({ platform: WSL(1) })).toMatchObject({ healthy: false, text: expect.stringContaining("WSL 1") });
	});
});

describe("what the agent can use", () => {
	it("folders", async () => {
		const fake = await whole();
		writeFileSync(state("access.jsonc"), `{ "folders": [{ "path": "~/gone", "access": "read" }] }`, { mode: 0o600 });
		expect(await run({ fake })).toMatchObject({ healthy: true, bad: [expect.stringContaining("doesn't grant ~/workspace"), expect.stringContaining("may use ~/gone, which isn't there. To take it off the list: pt grant remove ")] });
		writeFileSync(state("access.jsonc"), `{ "folders": [{ "path": "~/workspace", "access": "read-write" }, { "path": "~/dots", "access": "read-write" }] }`, { mode: 0o600 });
		rmSync(join(home, "workspace"), { recursive: true });
		// A tool of the user's behind a symlink that commands may change.
		mkdirSync(join(home, "dots"));
		mkdirSync(join(home, "real"));
		symlinkSync(join(home, "real"), join(home, "dots/gitconfig"));
		symlinkSync(join(home, "dots/gitconfig"), join(home, ".gitconfig"));
		const { text } = await run({ fake });
		expect(text).toMatch(/may use ~\/workspace, which isn't there\. To make it again: mkdir /);
		expect(text).toContain(`In ${state("access.jsonc")}, `);
		writeFileSync(state("access.jsonc"), `${LOGIN}`, { mode: 0o600 });
		expect(await run({ fake })).toMatchObject({ healthy: false, text: expect.stringMatching(/problem .*access\.jsonc/) });
		rmSync(state("access.jsonc"));
		expect(await run({ fake })).toMatchObject({ healthy: false, text: expect.stringContaining("Run: pt grant ~/workspace") });
	});

	it("the sandbox", async () => {
		const fake = await whole();
		expect(await run({ fake, sandbox: ["bwrap_error=no user namespaces"] })).toMatchObject({ healthy: false, bad: [expect.stringMatching(/no user namespaces\n.*pt runtime sandbox/)] });
		expect(await run({ fake, sandbox: [WORKS[0], "pasta_error=it isn't installed"] })).toMatchObject({ healthy: true, bad: [expect.stringContaining("commands have no network: it isn't installed")] });
		expect(await run({ fake, sandbox: () => Promise.reject(new Error("it took more than 25 seconds")) })).toMatchObject({ healthy: false, bad: ["problem  Could not check the sandbox: it took more than 25 seconds"] });
	});

	it("everything, in a container that is the sandbox", async () => {
		pair();
		writeFileSync(state("access.jsonc"), `{ "shell": "container", "folders": [{ "path": "~/workspace", "access": "read-write" }] }`, { mode: 0o600 });
		expect((await run({ sandbox: ["bwrap_error=none"] })).text).toContain("ok       Commands run in this container, without a sandbox of their own");
	});

	it.runIf(process.platform === "darwin")("macOS's own sandbox, for real", async () => {
		pair();
		const fake = new Fake(MAC);
		const host = { ...fake.host, env: env() };
		await doctor(host, { checkout: undefined });
		expect(fake.said).toContain("ok       The sandbox works");
	});
});

it.runIf(process.getuid?.() !== 0)("goes on when files can't be read", async () => {
	const fake = await whole();
	chmodSync(state("runner.json"), 0);
	chmodSync(state("access.jsonc"), 0);
	chmodSync(state("cli-token"), 0);
	const mine = { uid: process.getuid!() };
	const { healthy, text } = await run({ fake, host: mine });
	expect(healthy).toBe(false);
	for (const file of ["runner.json", "access.jsonc", "cli-token"]) expect(text).toContain(`You can't read ${state(file)}. Run: chmod u+rwX ${state(file)}`);
	expect(text).toContain("Runner: running, connected");
	expect(text).not.toContain("Could not check");
	// It isn't damaged, as far as can be told.
	expect(text).not.toContain("pt login");

	for (const [folder, mode] of [[state(), 0], [state(), 0o600], [join(home, ".config"), 0o600]] as const) {
		chmodSync(folder, mode);
		try {
			const here = folder.replace(/\/$/, "");
			// Nothing of a file it can't see, such as that this machine isn't paired.
			expect(await run({ fake, host: mine })).toMatchObject({ healthy: false, bad: expect.arrayContaining([`problem  You can't read ${here}. Run: chmod u+rwX ${here}`]), text: expect.not.stringMatching(/paired|Not logged in|access\.jsonc|bubblewrap/) });
		} finally {
			chmodSync(folder, 0o700);
		}
	}
	chmodSync(state("runner.json"), 0);
	expect((await run({ fake, host: { uid: -1 } })).text).toContain(`Run: sudo chown someone ${state("runner.json")}`);
});

it("ends in time when nothing answers", async () => {
	const fake = await whole();
	await fake.end();
	await fake.listen({ ...fake.current(), connected: false, trouble: "disconnected (1006)" }, 101);
	// A hundredth of each limit, as pt sets it.
	const [limit, timer] = [AbortSignal.timeout.bind(AbortSignal), setTimeout];
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => limit(ms / 100));
	vi.stubGlobal("setTimeout", (done: () => void, ms: number) => timer(done, ms / 100));
	vi.stubGlobal("fetch", (_: string, { signal }: RequestInit) => new Promise((_done, fail) => signal!.addEventListener("abort", () => fail(signal!.reason))));
	const began = Date.now();
	const { healthy, text } = await run({ fake, sandbox: () => new Promise(() => {}) });
	expect(Date.now() - began).toBeLessThan(3_000);
	expect(healthy).toBe(false);
	expect(text).toContain(`Could not reach ${PITERM}`);
	expect(text).toContain("Could not check the sandbox: nothing after 30 seconds");
});
