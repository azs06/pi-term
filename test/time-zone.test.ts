import { env, runInDurableObject } from "cloudflare:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createAgentDeps, setAgentDepsFactory } from "../src/agent-do.ts";
import worker, { type Env } from "../src/index.ts";
import { localDay, zonedTime } from "../src/jobs/schedule.ts";
import { defaultTimeZone, knownTimeZone, timeZoneOf } from "../src/time-zone.ts";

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
	expect((await call(agent(name), "/time-zone")).body).toEqual({ timeZone: fromEnv, inUse: fromEnv, restarting: false });
	expect((await call(agent(name), "/reminders")).body.timeZone).toBe(fromEnv);

	// A daily job, whose next run is 09:00 in the Worker's zone.
	const job = (await call(agent(name), "/jobs", "POST", { title: "Morning", prompt: "Say good morning.", schedule: { daily: "09:00" }, machine: "none" })).body;
	const nineIn = (zone: string, at: number) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
	expect(nineIn(fromEnv, job.nextAt)).toBe("09:00");

	const saved = await call(agent(name), "/time-zone", "PUT", { timeZone: other.toLowerCase() });
	expect(saved.body).toEqual({ timeZone: other, inUse: fromEnv, restarting: true });

	const after = await restarted(name);
	expect(after.body).toEqual({ timeZone: other, inUse: other, restarting: false });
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

	// The same one again changes nothing, and asks for no restart.
	expect((await call(agent(name), "/time-zone", "PUT", { timeZone: other })).body).toEqual({ timeZone: other, inUse: other, restarting: false });
});

it("refuses what isn't a time zone", async () => {
	const stub = agent("time-zone-refuse");
	for (const body of [{ timeZone: "Mars/Olympus_Mons" }, { timeZone: "" }, { timeZone: 6 }, {}, { timeZone: "x".repeat(65) }]) {
		const refused = await call(stub, "/time-zone", "PUT", body);
		expect(refused.status, JSON.stringify(body)).toBe(400);
	}
	expect((await stub.fetch("https://agent/time-zone", { method: "PUT", body: "Asia/Tokyo" })).status).toBe(400);
	expect((await call(stub, "/time-zone", "DELETE")).status).toBe(405);
	expect((await call(stub, "/time-zone")).body).toEqual({ timeZone: fromEnv, inUse: fromEnv, restarting: false });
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
	expect(timeZoneOf(kv("Europe/Paris"), "Asia/Dhaka")).toBe("Europe/Paris");
	expect(timeZoneOf(kv(), "Asia/Dhaka")).toBe("Asia/Dhaka");
	expect(timeZoneOf(kv("Nowhere/Nothing"), "Asia/Dhaka")).toBe("Asia/Dhaka");
	expect(timeZoneOf(kv(), undefined)).toBe("UTC");
});
