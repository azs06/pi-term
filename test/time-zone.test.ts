import { env, runInDurableObject } from "cloudflare:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createAgentDeps, setAgentDepsFactory } from "../src/agent-do.ts";
import worker, { type Env } from "../src/index.ts";
import { localDay, nextRun, rezonedNext, zonedTime } from "../src/jobs/schedule.ts";
import { defaultTimeZone, knownTimeZone, listedTimeZone, timeZoneOf } from "../src/time-zone.ts";

// The install's time zone, set in Settings (src/time-zone.ts).

const productionDeps = createAgentDeps;
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}
/** The first answer of the object that started after the one that ended; the call that meets the ended one is made twice. */
const restarted = async (name: string, path = "/time-zone") => {
	await new Promise((done) => setTimeout(done, 400));
	return call(agent(name), path).catch(() => call(agent(name), path));
};
/** The Worker's own zone, which an install that set none uses. */
const fromEnv = defaultTimeZone((env as unknown as Env).TIMEZONE);
/** A zone that isn't the Worker's, and is hours from it. */
const other = fromEnv === "Pacific/Auckland" ? "America/Lima" : "Pacific/Auckland";

beforeEach(() => {
	setAgentDepsFactory(() => {
		const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
		const models = createModels();
		models.setProvider(faux.provider as never);
		return { models, model: { provider: "faux", modelId: "chat" }, approvals: false };
	});
});
afterEach(() => setAgentDepsFactory(productionDeps));

it("is the Worker's until one is set, and the agent's next start works in the one set", async () => {
	const name = "time-zone-set";
	expect((await call(agent(name), "/time-zone")).body).toEqual({ timeZone: fromEnv, inUse: fromEnv, pending: false });
	expect((await call(agent(name), "/reminders")).body.timeZone).toBe(fromEnv);

	// A daily job, whose next run is 09:00 in the Worker's zone.
	const job = (await call(agent(name), "/jobs", "POST", { title: "Morning", prompt: "Say good morning.", schedule: { daily: "09:00" }, machine: "none" })).body;
	const nineIn = (zone: string, at: number) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
	expect(nineIn(fromEnv, job.nextAt)).toBe("09:00");

	// One that came due while its machine slept: its next run was moved on already, in the old zone, and it waits.
	const waiting = (await call(agent(name), "/jobs", "POST", { title: "Evening", prompt: "Say good evening.", schedule: { daily: "09:00" }, machine: "none" })).body;
	const since = Date.now();
	await inside(agent(name), (_instance, state) => state.storage.kv.put(`job:${waiting.id}`, { ...state.storage.kv.get<object>(`job:${waiting.id}`), machine: "asleep", waitingSince: since }));

	const saved = await call(agent(name), "/time-zone", "PUT", { timeZone: other.toLowerCase() });
	expect(saved.body).toEqual({ timeZone: other, inUse: fromEnv, pending: true });
	// Whoever looks before the agent has started again is told the change waits.
	expect((await call(agent(name), "/time-zone")).body).toEqual({ timeZone: other, inUse: fromEnv, pending: true });

	const after = await restarted(name);
	expect(after.body).toEqual({ timeZone: other, inUse: other, pending: false });
	// Reminders, Today and the usage page say it, and a time typed there is read in it.
	expect((await call(agent(name), "/reminders")).body.timeZone).toBe(other);
	const day = localDay(Date.now() + 2 * 86_400_000, other);
	const [year, month, date] = day.split("-").map(Number) as [number, number, number];
	const reminder = await call(agent(name), "/reminders", "POST", { text: "Call the bank", at: `${day} 17:00` });
	expect(reminder.body.at, JSON.stringify(reminder.body)).toBe(zonedTime(year, month, date, 17, 0, other));
	// Memory's dates, which the model reads, are in it too.
	expect(await inside(agent(name), (instance) => instance.memory.timeZone)).toBe(other);
	// The daily job is at 09:00 in the new zone, not the old.
	const moved = (await call(agent(name), "/jobs")).body.jobs.find((each: any) => each.id === job.id);
	expect(nineIn(other, moved.nextAt)).toBe("09:00");
	expect(moved.nextAt).not.toBe(job.nextAt);

	// The waiting one too, and it still waits. Its occurrence of today came up already: none within 12 h of it.
	const held = (await call(agent(name), "/jobs")).body.jobs.find((each: any) => each.id === waiting.id);
	expect(nineIn(other, held.nextAt)).toBe("09:00");
	expect(held.waitingSince).toBe(since);
	expect(held.nextAt - since).toBeGreaterThanOrEqual(12 * 3_600_000);

	// The same one again changes nothing, and asks for no restart.
	expect((await call(agent(name), "/time-zone", "PUT", { timeZone: other })).body).toEqual({ timeZone: other, inUse: other, pending: false });
});

it("refuses what isn't a time zone", async () => {
	const stub = agent("time-zone-refuse");
	// A fixed offset, which Intl takes, is no zone to set.
	for (const body of [{ timeZone: "Mars/Olympus_Mons" }, { timeZone: "" }, { timeZone: 6 }, {}, { timeZone: "x".repeat(65) }, { timeZone: "+06:00" }, { timeZone: "-0500" }, { timeZone: "Etc/GMT+6" }]) {
		const refused = await call(stub, "/time-zone", "PUT", body);
		expect(refused.status, JSON.stringify(body)).toBe(400);
	}
	expect((await stub.fetch("https://agent/time-zone", { method: "PUT", body: "Asia/Tokyo" })).status).toBe(400);
	expect((await call(stub, "/time-zone", "DELETE")).status).toBe(405);
	expect((await call(stub, "/time-zone")).body).toEqual({ timeZone: fromEnv, inUse: fromEnv, pending: false });
	expect(await inside(stub, (_instance, state) => state.storage.kv.get("time-zone"))).toBeUndefined();
});

it("can't be changed by a page of another origin, and is in a backup", async () => {
	const testEnv = { ...env, PI_TERM_TOKEN: "t" } as Env;
	const put = (origin?: string) => worker.fetch(new Request("https://pi.test/time-zone?agent=time-zone-origin", { method: "PUT", headers: { authorization: "Bearer t", ...(origin && { origin }) }, body: JSON.stringify({ timeZone: fromEnv }) }), testEnv);
	expect((await put("https://evil.example")).status).toBe(403);
	expect((await put()).status).toBe(200);
	const { kept } = await import("../src/backup/export.ts");
	expect(kept("time-zone", other)).toEqual({ value: other });
});

it("falls back to the Worker's zone, then UTC, when what is kept or set there is no zone", () => {
	const kv = (value?: unknown) => ({ get: <T>() => value as T | undefined, put: () => {} });
	expect(knownTimeZone("asia/dhaka")).toBe("Asia/Dhaka");
	// What may be set: a listed zone under any of its names, or UTC; never an offset.
	expect(listedTimeZone("Asia/Kolkata")).toBe(listedTimeZone("Asia/Calcutta"));
	expect(listedTimeZone("Asia/Kolkata")).toBeDefined();
	expect(listedTimeZone("Etc/UTC")).toBe("UTC");
	expect(listedTimeZone("+06:00")).toBeUndefined();
	expect(timeZoneOf(kv("Europe/Paris"), "Asia/Dhaka")).toBe("Europe/Paris");
	expect(timeZoneOf(kv(), "Asia/Dhaka")).toBe("Asia/Dhaka");
	expect(timeZoneOf(kv("Nowhere/Nothing"), "Asia/Dhaka")).toBe("Asia/Dhaka");
	expect(timeZoneOf(kv(), undefined)).toBe("UTC");
});

it("moves a daily job to the new zone without running it twice in a day or dropping a run", () => {
	const at = (iso: string) => Date.parse(iso);
	const daily = { daily: "09:00" };
	// Ran at 09:00 in Dhaka (03:00 UTC) an hour ago; 09:00 in Lima is 14:00 UTC, 11 h after that run: tomorrow's it is.
	const ran = { now: at("2027-01-04T04:00Z"), nextAt: at("2027-01-05T03:00Z"), lastAt: at("2027-01-04T03:00Z") };
	expect(rezonedNext(daily, ran, "America/Lima")).toBe(at("2027-01-05T14:00Z"));
	// One that never ran has no run to repeat.
	expect(rezonedNext(daily, { now: ran.now, nextAt: ran.nextAt }, "America/Lima")).toBe(at("2027-01-04T14:00Z"));
	// A run long enough ago is no repeat either: 09:00 in Auckland is 20:00 UTC, 17 h after it.
	expect(rezonedNext(daily, ran, "Pacific/Auckland")).toBe(at("2027-01-04T20:00Z"));

	// Mondays only, due in 6 h (Monday 09:00 in Dhaka). In Auckland Monday 09:00 has passed: the old run stands, not a week's wait,
	const mondays = { daily: "09:00", days: [1] };
	const due = { now: at("2027-01-03T21:00Z"), nextAt: at("2027-01-04T03:00Z"), lastAt: at("2026-12-28T03:00Z") };
	expect(rezonedNext(mondays, due, "Pacific/Auckland")).toBe(due.nextAt);
	// and the advance after it is Monday 09:00 in Auckland.
	expect(nextRun(mondays, due.nextAt, "Pacific/Auckland")).toBe(at("2027-01-10T20:00Z"));
	// Days away, it simply moves.
	expect(rezonedNext(mondays, { now: at("2027-01-01T00:00Z"), nextAt: at("2027-01-04T03:00Z"), lastAt: at("2026-12-28T03:00Z") }, "Pacific/Auckland")).toBe(at("2027-01-03T20:00Z"));
	// Every N minutes has no zone.
	expect(rezonedNext({ every: 30 }, { now: 1_000, nextAt: 5_000 }, "Pacific/Auckland")).toBe(5_000);
});

it("keeps the zone a backup's install worked in when that install never set one", async () => {
	const testEnv = { ...env, PI_TERM_TOKEN: "t" } as Env;
	const ask = (name: string, path: string, init: RequestInit = {}) => worker.fetch(new Request(`https://pi.test${path}${path.includes("?") ? "&" : "?"}agent=${name}`, { ...init, headers: { authorization: "Bearer t" } }), testEnv);
	// The backup: of an install on the Worker's zone, with none set, so no key of it is in the backup; its first line names the zone.
	const backup = await ask("time-zone-backup", "/backup");
	const lines = (await new Response(backup.body!.pipeThrough(new DecompressionStream("gzip"))).text()).trimEnd().split("\n");
	expect(JSON.parse(lines[0]!).zone).toBe(fromEnv);
	expect(lines.some((line) => JSON.parse(line).key === "time-zone")).toBe(false);

	// Into an install that works in another zone.
	const restore = async (to: string, sent: string[]) => {
		await call(agent(to), "/time-zone", "PUT", { timeZone: other });
		expect((await restarted(to)).body).toEqual({ timeZone: other, inUse: other, pending: false });
		expect((await ask(to, "/restore?step=begin", { method: "POST" })).status).toBe(200);
		for (let n = 0, from = 0; from < sent.length; n++, from += 50) expect((await ask(to, `/restore?step=lines&n=${n}`, { method: "POST", body: sent.slice(from, from + 50).join("\n") })).status).toBe(200);
		expect((await ask(to, "/restore?step=finish", { method: "POST" })).status).toBe(200);
		return (await restarted(to)).body;
	};
	expect(await restore("time-zone-restored", lines)).toEqual({ timeZone: fromEnv, inUse: fromEnv, pending: false });
	// A first line naming no zone the runtime knows changes nothing.
	const unnamed = [JSON.stringify({ ...JSON.parse(lines[0]!), zone: "Nowhere/Nothing" }), ...lines.slice(1)];
	expect(await restore("time-zone-restored-unnamed", unnamed)).toEqual({ timeZone: other, inUse: other, pending: false });
});
