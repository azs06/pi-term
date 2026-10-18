import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { entryToMessages } from "../src/memory/log.ts";
import type { PushMessage } from "../src/push/webpush.ts";
import { allowedUrl, type ExtractResult, FETCH_BYTES, fetchAllowed, hostsOf, ownHosts, runExtract } from "../src/ticker/isolate.ts";
import { freshEvents, HEADLINE_CHARS, LINE_CHARS, MAX_EVENTS, MAX_LINES, validateState } from "../src/ticker/state.ts";
import { KEEP_ENDED_MS, LINE_TRIES, MAX_ACTIVE, MAX_RUN_MS, retryAt, TICKER_KIND, type Ticker, Tickers } from "../src/ticker/tickers.ts";

const loader = (env as unknown as { LOADER: WorkerLoader }).LOADER;

/** The parts of the Durable Object's KV the tickers use, in memory. */
function memoryKv() {
	const map = new Map<string, unknown>();
	return {
		get: <T>(key: string) => map.get(key) as T | undefined,
		put: (key: string, value: unknown) => void map.set(key, structuredClone(value)),
		delete: (key: string) => map.delete(key),
	} as unknown as SyncKvStorage;
}

describe("ticker state", () => {
	it("keeps a scoreboard: up to four named sides, cut to size, numbers as text", () => {
		const teams = [{ name: "PAK", score: 73, detail: "14.0 ov", active: true }, { name: "x".repeat(99), winner: true, junk: 1 }, { name: "C" }, { name: "D" }, { name: "E" }];
		const state = validateState({ status: "live", headline: "x", teams });
		expect(state.teams).toHaveLength(4);
		expect(state.teams![0]).toEqual({ name: "PAK", score: "73", detail: "14.0 ov", active: true });
		expect(state.teams![1]).toEqual({ name: "x".repeat(29) + "…", winner: true });
		expect(validateState({ status: "live", headline: "x" }).teams).toBeUndefined();
		expect(() => validateState({ status: "live", headline: "x", teams: "PAK" })).toThrow(/teams/);
		expect(() => validateState({ status: "live", headline: "x", teams: [{ score: "1" }] })).toThrow(/name/);
	});

	it("accepts a card's state, trimming and cutting what is too long", () => {
		const state = validateState({
			status: "live",
			headline: `  BAN 182/4   (31.2) v IND ${"x".repeat(200)}`,
			lines: ["a", "", 3, "b", "c", "d", "e", "y".repeat(100)],
			events: [{ key: 7, text: "Wicket!", big: true }, { key: "7", text: "again" }, { key: "w2", text: "Four", big: "yes" }],
			note: "Rain\nlater",
			extra: "dropped",
		});
		expect(state.headline.length).toBe(HEADLINE_CHARS);
		expect(state.headline.startsWith("BAN 182/4 (31.2) v IND")).toBe(true);
		expect(state.lines).toEqual(["a", "b", "c", "d"]);
		expect(state.lines!.length).toBe(MAX_LINES);
		// Keys are text, one event per key, and only `true` is big.
		expect(state.events).toEqual([{ key: "7", text: "Wicket!", big: true }, { key: "w2", text: "Four" }]);
		expect(state.note).toBe("Rain later");
		expect(Object.keys(state)).not.toContain("extra");
		expect(validateState({ status: "pre", headline: "x", lines: ["z".repeat(LINE_CHARS + 10)] }).lines![0].length).toBe(LINE_CHARS);
		const many = Array.from({ length: 50 }, (_, i) => ({ key: `e${i}`, text: "t" }));
		expect(validateState({ status: "live", headline: "x", events: many }).events!.length).toBe(MAX_EVENTS);
	});

	it("says what is wrong with a state it can't take", () => {
		expect(() => validateState(null)).toThrow(/must return an object/);
		expect(() => validateState([1])).toThrow(/must return an object/);
		expect(() => validateState({ status: "playing", headline: "x" })).toThrow(/status must be one of/);
		expect(() => validateState({ status: "live", headline: "  " })).toThrow(/headline/);
		expect(() => validateState({ status: "live", headline: "x", lines: "a" })).toThrow(/lines/);
		expect(() => validateState({ status: "live", headline: "x", events: [{ text: "no key" }] })).toThrow(/key/);
	});

	it("tells each big event once, oldest first, and remembers every key seen", () => {
		const state = validateState({ status: "live", headline: "x", events: [{ key: "c", text: "C", big: true }, { key: "b", text: "B" }, { key: "a", text: "A", big: true }] });
		const first = freshEvents(state, []);
		expect(first.big.map((e) => e.key)).toEqual(["a", "c"]);
		expect(first.seen).toEqual(["a", "b", "c"]);
		const again = freshEvents(validateState({ status: "live", headline: "x", events: [{ key: "d", text: "D", big: true }, ...state.events!] }), first.seen);
		expect(again.big.map((e) => e.key)).toEqual(["d"]);
		expect(again.seen).toEqual(["a", "b", "c", "d"]);
	});

	it("is remembered as pi-term's words", () => {
		const entry = { kind: TICKER_KIND, data: { tickerId: "t1", title: "BAN v IND", text: "BAN v IND ticker ended, final: BAN won by 4 wickets", at: 0 } } as never;
		expect(entryToMessages(entry)).toEqual([{ kind: "talk", text: "(live ticker, posted on its own; scores and names come from its web source) BAN v IND ticker ended, final: BAN won by 4 wickets" }]);
	});
});

describe("ticker hosts", () => {
	it("reads the hosts of the declared URLs, http(s) only", () => {
		expect(hostsOf(["https://Site.API.espn.com/apis/x", "https://site.api.espn.com/y", "http://example.org"])).toEqual(["site.api.espn.com", "example.org"]);
		expect(() => hostsOf(["ftp://x.org/a"])).toThrow(/http/);
		expect(() => hostsOf(["not a url"])).toThrow(/not a URL/);
	});

	it("fetches only from those hosts, exactly", () => {
		const hosts = ["site.api.espn.com"];
		expect(allowedUrl("https://site.api.espn.com/apis/a?b=1", hosts).href).toBe("https://site.api.espn.com/apis/a?b=1");
		expect(() => allowedUrl("https://evil.example/apis", hosts)).toThrow(/not one of this ticker's hosts/);
		expect(() => allowedUrl("https://x.site.api.espn.com/", hosts)).toThrow(/not one of/);
		expect(() => allowedUrl("https://site.api.espn.com.evil.example/", hosts)).toThrow(/not one of/);
		expect(() => allowedUrl("file:///etc/passwd", hosts)).toThrow(/can't be fetched/);
		expect(() => allowedUrl("https://user:pw@site.api.espn.com/", hosts)).toThrow(/credentials/);
	});

	it("follows a redirect only to a declared host, and caps the size", async () => {
		const seen: string[] = [];
		const fetcher = (async (url: string) => {
			seen.push(url);
			if (url.endsWith("/hop")) return new Response(null, { status: 302, headers: { location: "/data" } });
			if (url.endsWith("/away")) return new Response(null, { status: 302, headers: { location: "https://evil.example/data" } });
			if (url.endsWith("/big")) return new Response("x".repeat(FETCH_BYTES + 1));
			if (url.endsWith("/gone")) return new Response("no", { status: 404 });
			return new Response('{"ok":1}');
		}) as unknown as typeof fetch;
		const hosts = ["a.example"];
		expect(await fetchAllowed(fetcher, "https://a.example/hop", hosts)).toBe('{"ok":1}');
		expect(seen).toEqual(["https://a.example/hop", "https://a.example/data"]);
		await expect(fetchAllowed(fetcher, "https://a.example/away", hosts)).rejects.toThrow(/evil.example is not one of/);
		expect(seen).not.toContain("https://evil.example/data");
		await expect(fetchAllowed(fetcher, "https://a.example/big", hosts)).rejects.toThrow(/larger than 2 MB/);
		await expect(fetchAllowed(fetcher, "https://a.example/gone", hosts)).rejects.toThrow(/HTTP 404/);
	});

	it("refuses local, private and link-local hosts however they are spelled, and pi-term's own host", () => {
		const local = [
			"http://localhost/x",
			"http://LocalHost./x",
			"http://api.localhost:8787/x",
			"http://127.0.0.1/",
			"http://127.1/",
			"http://0x7f.0.0.1/",
			"http://0x7f000001/",
			"http://2130706433/",
			"http://0177.0.0.1/",
			"http://0.0.0.0/",
			"http://0/",
			"http://10.1.2.3/",
			"http://172.16.0.1/",
			"http://172.31.255.255/",
			"http://192.168.1.1/",
			"http://169.254.169.254/latest/meta-data",
			"http://100.64.0.1/",
			"http://100.127.255.255/",
			"http://[::1]/",
			"http://[::]/",
			"http://[0:0:0:0:0:0:0:1]/",
			"http://[::ffff:127.0.0.1]/",
			"http://[::ffff:7f00:1]/",
			"http://[::ffff:a9fe:a9fe]/",
			"http://[64:ff9b::10.0.0.1]/",
			"http://[2002:c0a8:101::1]/",
			"http://[fc00::1]/",
			"http://[fd12:3456::1]/",
			"http://[fe80::1]/",
			"http://[ff02::1]/",
		];
		for (const url of local) expect(() => hostsOf([url]), url).toThrow(/local or private address/);
		// Public addresses stay allowed, explicit ports too.
		expect(hostsOf(["https://site.api.espn.com:8443/x", "http://8.8.8.8/", "http://[2606:4700::1111]/", "http://100.128.0.1/", "http://172.32.0.1/", "http://localhost.example/"])).toEqual([
			"site.api.espn.com",
			"8.8.8.8",
			"[2606:4700::1111]",
			"100.128.0.1",
			"172.32.0.1",
			"localhost.example",
		]);
		const own = ownHosts("https://Pi-Term.example.workers.dev/");
		expect(own).toEqual(["pi-term.example.workers.dev"]);
		expect(ownHosts(undefined)).toEqual([]);
		expect(() => hostsOf(["https://pi-term.example.workers.dev/api"], own)).toThrow(/pi-term itself/);
		// A host declared before the check (stored), or reached later, is refused at fetch time too.
		expect(() => allowedUrl("http://127.0.0.1/x", ["127.0.0.1"])).toThrow(/local or private/);
		expect(() => allowedUrl("https://pi-term.example.workers.dev/x", ["pi-term.example.workers.dev"], own)).toThrow(/pi-term itself/);
	});

	it("refuses a redirect to a local address or to pi-term, even on a declared host", async () => {
		const seen: string[] = [];
		const fetcher = (async (url: string) => {
			seen.push(url);
			if (url.endsWith("/to-local")) return new Response(null, { status: 302, headers: { location: "http://0x7f.1/admin" } });
			if (url.endsWith("/to-self")) return new Response(null, { status: 302, headers: { location: "https://pi-term.example.workers.dev/api" } });
			return new Response("ok");
		}) as unknown as typeof fetch;
		const own = ownHosts("https://pi-term.example.workers.dev");
		const hosts = ["a.example", "127.0.0.1", "pi-term.example.workers.dev"];
		await expect(fetchAllowed(fetcher, "https://a.example/to-local", hosts, undefined, own)).rejects.toThrow(/local or private/);
		await expect(fetchAllowed(fetcher, "https://a.example/to-self", hosts, undefined, own)).rejects.toThrow(/pi-term itself/);
		expect(seen).toEqual(["https://a.example/to-local", "https://a.example/to-self"]);
	});
});

describe("ticker extracts in a Dynamic Worker", () => {
	const fetcher = (async (url: string) =>
		url.includes("score")
			? Response.json({ home: { name: "BAN", runs: 182, wkts: 4 }, overs: "31.2", away: "IND", plays: [{ id: 41, text: "Out!", wicket: true }, { id: 40, text: "Four" }] })
			: new Response("nope", { status: 500 })) as unknown as typeof fetch;

	it("runs the agent's script, with fetchJson over the bridge, and checks what it returns", async () => {
		const code = `const s = await fetchJson("https://api.example/score");
console.log("overs", s.overs);
return { status: "live", headline: s.home.name + " " + s.home.runs + "/" + s.home.wkts + " (" + s.overs + ") v " + s.away, events: s.plays.map((p) => ({ key: String(p.id), text: p.text, big: p.wicket === true })) };`;
		const result = await runExtract(loader, code, ["api.example"], fetcher);
		expect(result).toEqual({
			ok: true,
			state: { status: "live", headline: "BAN 182/4 (31.2) v IND", events: [{ key: "41", text: "Out!", big: true }, { key: "40", text: "Four" }] },
			logs: ["overs 31.2"],
		});
	});

	it("fails on another host, a bad state, a thrown error at the script's line, or no network of its own", async () => {
		const offHost = await runExtract(loader, `return await fetchText("https://other.example/score")`, ["api.example"], fetcher);
		expect(offHost.ok === false && offHost.error).toMatch(/other.example is not one of this ticker's hosts/);
		const bad = await runExtract(loader, `return { status: "playing", headline: "x" }`, ["api.example"], fetcher);
		expect(bad.ok === false && bad.error).toMatch(/status must be one of/);
		const thrown = await runExtract(loader, `const a = 1;\nthrow new Error("no match today")`, ["api.example"], fetcher);
		expect(thrown.ok === false && thrown.error).toMatch(/no match today[\s\S]*line 2\b/);
		const net = await runExtract(loader, `try { await fetch("https://api.example/score"); return { status: "live", headline: "reached" } } catch { return { status: "live", headline: "blocked" } }`, ["api.example"], fetcher);
		expect(net.ok && net.state.headline).toBe("blocked");
		const http = await runExtract(loader, `return await fetchJson("https://api.example/x")`, ["api.example"], fetcher);
		expect(http.ok === false && http.error).toMatch(/HTTP 500/);
	});

	it("gives every run a fresh isolate: an identical script shares no globals across polls or tickers", async () => {
		const code = `globalThis.runs = (globalThis.runs ?? 0) + 1; return { status: "live", headline: "run " + globalThis.runs };`;
		const runs = [
			await runExtract(loader, code, ["api.example"], fetcher, { tickerId: "t1" }),
			await runExtract(loader, code, ["api.example"], fetcher, { tickerId: "t1" }),
			await runExtract(loader, code, ["api.example"], fetcher, { tickerId: "t2" }),
		];
		expect(runs.map((r) => r.ok && r.state.headline)).toEqual(["run 1", "run 1", "run 1"]);
	});
});

describe("tickers", () => {
	const live = (headline: string, events: { key: string; text: string; big?: boolean }[] = [], status: "live" | "done" = "live"): ExtractResult => ({ ok: true, state: { status, headline, ...(events.length ? { events } : {}) }, logs: [] });
	const failed = (error = "HTTP 503"): ExtractResult => ({ ok: false, error, logs: [] });

	function setup(options: { notify?: (message: PushMessage) => Promise<void> } = {}) {
		let now = Date.UTC(2026, 9, 18, 12);
		const next: (ExtractResult | Promise<ExtractResult>)[] = [];
		const pushes: PushMessage[] = [];
		const lines: string[] = [];
		const alarms: number[] = [];
		/** Every write's request id, failed ones too; `failWrites` makes the next ones throw. */
		const writes: string[] = [];
		const io = { failWrites: 0 };
		let changes = 0;
		const root = {
			submit: async (input: { entry: { data: { text: string } }; requestId: string }) => {
				writes.push(input.requestId);
				if (io.failWrites > 0) {
					io.failWrites--;
					throw new Error("storage hiccup");
				}
				lines.push(input.entry.data.text);
			},
		} as unknown as Conversation;
		const tickers = new Tickers({
			kv: memoryKv(),
			root: () => root,
			extract: async () => await (next.shift() ?? failed("no result queued")),
			alarmBy: async (at) => void alarms.push(at),
			changed: () => void changes++,
			notify: options.notify ?? (async (message) => void pushes.push(message)),
			now: () => now,
		});
		const start = (extra: Partial<Parameters<Tickers["start"]>[0]> = {}) =>
			tickers.start({ title: "BAN v IND", urls: ["https://api.example/score"], hosts: ["api.example"], extract: "return {}", ...extra });
		return { tickers, next, pushes, lines, alarms, writes, io, start, changes: () => changes, advance: (ms: number) => (now += ms), now: () => now };
	}

	/** A result the test hands over when it likes, for a run still in flight. */
	function deferred() {
		let release!: (result: ExtractResult) => void;
		const promise = new Promise<ExtractResult>((resolve) => (release = resolve));
		return { promise, release };
	}

	it("starts only when the first run works, and puts its first poll in nextDue", async () => {
		const t = setup();
		t.next.push(failed("SyntaxError: Unexpected token"));
		expect(await t.start()).toMatchObject({ error: "SyntaxError: Unexpected token" });
		expect(t.tickers.list()).toEqual([]);
		t.next.push(live("BAN 0/0 v IND"));
		const { ticker } = await t.start({ intervalSec: 90 });
		expect(ticker?.state?.headline).toBe("BAN 0/0 v IND");
		expect(t.tickers.nextDue()).toBe(t.now() + 90_000);
		expect(t.alarms.at(-1)).toBe(t.now() + 90_000);
		expect(t.tickers.cards()).toMatchObject([{ title: "BAN v IND", status: "live", headline: "BAN 0/0 v IND", failures: 0 }]);
		expect(t.changes()).toBe(1);
	});

	it("runs at most five at once", async () => {
		const t = setup();
		for (let i = 0; i < MAX_ACTIVE; i++) {
			t.next.push(live(`${i}`));
			await t.start();
		}
		t.next.push(live("6"));
		await expect(t.start()).rejects.toThrow(/at most 5/);
	});

	it("polls when due, pushes each big event once (only with notify), not those there at the start", async () => {
		const t = setup();
		t.next.push(live("BAN 10/1", [{ key: "w1", text: "Wicket 1", big: true }]));
		await t.start({ notify: true });
		// Not due yet: nothing runs.
		await t.tickers.pollDue();
		expect(t.next.length).toBe(0);
		t.advance(60_000);
		t.next.push(live("BAN 20/2", [{ key: "w2", text: "Wicket 2", big: true }, { key: "f", text: "Four" }, { key: "w1", text: "Wicket 1", big: true }]));
		await t.tickers.pollDue();
		t.advance(60_000);
		t.next.push(live("BAN 24/2", [{ key: "f2", text: "Four" }, { key: "w2", text: "Wicket 2", big: true }, { key: "f", text: "Four" }]));
		await t.tickers.pollDue();
		expect(t.pushes.map((p) => p.body)).toEqual(["Wicket 2"]);
		expect(t.tickers.cards()[0].headline).toBe("BAN 24/2");

		const quiet = setup();
		quiet.next.push(live("x"));
		await quiet.start();
		quiet.advance(60_000);
		quiet.next.push(live("y", [{ key: "w", text: "Wicket", big: true }]));
		await quiet.tickers.pollDue();
		expect(quiet.pushes).toEqual([]);
	});

	it("ends on done: Final for three hours, a push and one memory line, then unpinned", async () => {
		const t = setup();
		t.next.push(live("BAN 200/6"));
		await t.start({ notify: true });
		t.advance(60_000);
		t.next.push(live("BAN won by 4 wickets", [], "done"));
		await t.tickers.pollDue();
		expect(t.tickers.cards()[0]).toMatchObject({ status: "done", ended: { reason: "done" } });
		expect(t.pushes).toEqual([{ title: "BAN v IND: final", body: "BAN won by 4 wickets", tag: expect.stringMatching(/-end$/), url: "/" }]);
		expect(t.lines).toEqual(["BAN v IND ticker ended, final: BAN won by 4 wickets"]);
		// No more polls; the alarm wakes once more to unpin it.
		expect(t.tickers.active()).toEqual([]);
		expect(t.tickers.nextDue()).toBe(t.now() + KEEP_ENDED_MS);
		t.advance(KEEP_ENDED_MS);
		await t.tickers.pollDue();
		expect(t.tickers.list()).toEqual([]);
		expect(t.tickers.nextDue()).toBeUndefined();
	});

	it("ends at its until, and after twelve hours whatever", async () => {
		const t = setup();
		t.next.push(live("Count: 10%"));
		await t.start({ until: t.now() + 30_000, intervalSec: 60 });
		expect(t.tickers.nextDue()).toBe(t.now() + 30_000);
		t.advance(30_000);
		await t.tickers.pollDue();
		expect(t.tickers.cards()[0].ended?.reason).toBe("until");
		expect(t.lines).toEqual(["BAN v IND ticker ended (its end time came), last: Count: 10%"]);

		const long = setup();
		long.next.push(live("x"));
		await long.start({ intervalSec: 300 });
		for (let polls = 0; polls < (MAX_RUN_MS / 300_000) - 1; polls++) {
			long.advance(300_000);
			long.next.push(live("x"));
			await long.tickers.pollDue();
		}
		expect(long.tickers.active().length).toBe(1);
		expect(long.tickers.nextDue()).toBe((long.tickers.list()[0] as Ticker).startedAt + MAX_RUN_MS);
		long.advance(300_000);
		await long.tickers.pollDue();
		expect(long.tickers.cards()[0].ended?.reason).toBe("expired");
		expect(long.lines[0]).toMatch(/12 hours passed/);
	});

	it("backs off 1×, 2×, 4×, 8× on failures, then stops at the fifth with a line and a push", async () => {
		expect([1, 2, 3, 4].map((f) => retryAt(0, 60, f))).toEqual([60_000, 120_000, 240_000, 480_000]);
		const t = setup();
		t.next.push(live("BAN 50/1"));
		await t.start({ notify: true, intervalSec: 60 });
		const gaps: number[] = [];
		t.advance(60_000);
		for (let i = 1; i <= 4; i++) {
			t.next.push(failed(`HTTP 503 (${i})`));
			await t.tickers.pollDue();
			const due = t.tickers.nextDue()!;
			gaps.push(due - t.now());
			expect(t.tickers.cards()[0]).toMatchObject({ failures: i, error: `HTTP 503 (${i})`, headline: "BAN 50/1" });
			t.advance(due - t.now());
		}
		expect(gaps).toEqual([60_000, 120_000, 240_000, 480_000]);
		expect(t.pushes).toEqual([]);
		t.next.push(failed("HTTP 503 (5)"));
		await t.tickers.pollDue();
		expect(t.tickers.cards()[0]).toMatchObject({ failures: 5, ended: { reason: "failed" }, headline: "BAN 50/1", error: "HTTP 503 (5)" });
		expect(t.tickers.active()).toEqual([]);
		expect(t.lines).toEqual(["BAN v IND ticker stopped: HTTP 503 (5) (last: BAN 50/1)"]);
		expect(t.pushes.map((p) => p.title)).toEqual(["BAN v IND: stopped"]);
		expect(t.tickers.nextDue()).toBe(t.now() + KEEP_ENDED_MS);

		// update restarts it: its script runs once, the failures reset, and it polls again.
		const id = t.tickers.list()[0].id;
		t.next.push(failed("still broken"));
		expect(await t.tickers.update(id, { extract: "return 1" })).toMatchObject({ error: "still broken" });
		expect(t.tickers.active()).toEqual([]);
		t.next.push(live("BAN 80/2"));
		const { ticker } = await t.tickers.update(id, { extract: "return 2" });
		expect(ticker).toMatchObject({ failures: 0, startedAt: t.now(), state: { headline: "BAN 80/2" } });
		expect(ticker?.ended).toBeUndefined();
		expect(t.tickers.nextDue()).toBe(t.now() + 60_000);
	});

	it("a success between failures resets the count", async () => {
		const t = setup();
		t.next.push(live("a"));
		await t.start();
		for (const result of [failed(), failed(), live("b"), failed()]) {
			t.advance(t.tickers.nextDue()! - t.now());
			t.next.push(result);
			await t.tickers.pollDue();
		}
		expect(t.tickers.cards()[0]).toMatchObject({ failures: 1, headline: "b" });
	});

	it("drops a poll that ran an old version, and stops from the app with a line", async () => {
		const t = setup();
		t.next.push(live("a"));
		const { ticker } = await t.start();
		t.advance(60_000);
		// The poll's script is slow; meanwhile the agent renames the ticker (a new version).
		let release!: (result: ExtractResult) => void;
		t.next.push(new Promise<ExtractResult>((resolve) => (release = resolve)));
		const polling = t.tickers.pollDue();
		await t.tickers.update(ticker!.id, { title: "Renamed" });
		release(live("from before the update"));
		await polling;
		expect(t.tickers.cards()[0]).toMatchObject({ title: "Renamed", headline: "a" });
		expect(await t.tickers.stop(ticker!.id, true)).toBeDefined();
		expect(t.tickers.list()).toEqual([]);
		expect(t.lines).toEqual(["Renamed ticker stopped by the user, last: a"]);
	});

	it("an update whose script ran while a final poll landed keeps the ticker ended, and pushes nothing twice", async () => {
		const t = setup();
		t.next.push(live("BAN 200/6"));
		const { ticker } = await t.start({ notify: true });
		t.advance(60_000);
		// The update's new script is slow; meanwhile a poll lands the result, with a wicket.
		const slow = deferred();
		t.next.push(slow.promise, live("BAN won", [{ key: "w9", text: "Last wicket", big: true }], "done"));
		const updating = t.tickers.update(ticker!.id, { extract: "return 2", title: "Final match" });
		await t.tickers.pollDue();
		slow.release(live("BAN 201/6", [{ key: "w9", text: "Last wicket", big: true }]));
		const { ticker: after } = await updating;
		expect(after).toMatchObject({ title: "Final match", extract: "return 2", state: { headline: "BAN won" }, ended: { reason: "done" } });
		expect(t.tickers.active()).toEqual([]);
		expect(t.pushes.map((p) => p.body)).toEqual(["Last wicket", "BAN won"]);
		expect(t.lines).toEqual(["BAN v IND ticker ended, final: BAN won"]);
	});

	it("an update whose script ran while a poll landed builds on that poll's seen events", async () => {
		const t = setup();
		t.next.push(live("BAN 10/0"));
		const { ticker } = await t.start({ notify: true });
		t.advance(60_000);
		const slow = deferred();
		t.next.push(slow.promise, live("BAN 10/1", [{ key: "w1", text: "Wicket 1", big: true }]));
		const updating = t.tickers.update(ticker!.id, { extract: "return 2" });
		await t.tickers.pollDue();
		slow.release(live("BAN 11/1", [{ key: "w1", text: "Wicket 1", big: true }]));
		const { ticker: after } = await updating;
		expect(after).toMatchObject({ extract: "return 2", state: { headline: "BAN 11/1" } });
		expect(after?.ended).toBeUndefined();
		expect(t.pushes.map((p) => p.body)).toEqual(["Wicket 1"]);
	});

	it("an update refuses to land on a version another update changed meanwhile", async () => {
		const t = setup();
		t.next.push(live("a"));
		const { ticker } = await t.start();
		const slow = deferred();
		t.next.push(slow.promise);
		const updating = t.tickers.update(ticker!.id, { extract: "return 2" });
		await t.tickers.update(ticker!.id, { title: "Renamed" });
		slow.release(live("b"));
		await expect(updating).rejects.toThrow(/changed meanwhile/);
		expect(t.tickers.list()[0]).toMatchObject({ title: "Renamed", extract: "return {}" });
	});

	it("a stalled push does not hold up the poll or the next one", async () => {
		const sent: PushMessage[] = [];
		const t = setup({ notify: (message) => (sent.push(message), new Promise<void>(() => {})) });
		t.next.push(live("BAN 10/0"));
		await t.start({ notify: true });
		t.advance(60_000);
		t.next.push(live("BAN 10/1", [{ key: "w1", text: "Wicket 1", big: true }]));
		await t.tickers.pollDue();
		expect(sent.map((p) => p.body)).toEqual(["Wicket 1"]);
		t.advance(60_000);
		t.next.push(live("BAN 10/2", [{ key: "w2", text: "Wicket 2", big: true }, { key: "w1", text: "Wicket 1", big: true }]));
		await t.tickers.pollDue();
		expect(sent.map((p) => p.body)).toEqual(["Wicket 1", "Wicket 2"]);
		expect(t.tickers.cards()[0].headline).toBe("BAN 10/2");
	});

	it("keeps an end's memory line that failed to write, and writes it on a later alarm with the same request id", async () => {
		const t = setup();
		t.next.push(live("BAN 200/6"));
		await t.start();
		t.advance(60_000);
		t.io.failWrites = 1;
		t.next.push(live("BAN won", [], "done"));
		await t.tickers.pollDue();
		expect(t.lines).toEqual([]);
		// The alarm wakes for the retry, well before the card goes.
		expect(t.tickers.nextDue()).toBe(t.now() + 60_000);
		expect(t.alarms.at(-1)).toBe(t.now() + 60_000);
		t.advance(60_000);
		await t.tickers.pollDue();
		expect(t.lines).toEqual(["BAN v IND ticker ended, final: BAN won"]);
		expect(t.writes.length).toBe(2);
		expect(t.writes[0]).toBe(t.writes[1]);
		expect(t.tickers.nextDue()).toBe(t.now() - 60_000 + KEEP_ENDED_MS);

		// A line that never writes is given up on after LINE_TRIES, and then nothing wakes for it.
		const stuck = setup();
		stuck.next.push(live("x"));
		const { ticker } = await stuck.start();
		stuck.io.failWrites = Number.POSITIVE_INFINITY;
		await stuck.tickers.stop(ticker!.id, true);
		for (let i = 1; i < LINE_TRIES; i++) {
			stuck.advance(stuck.tickers.nextDue()! - stuck.now());
			await stuck.tickers.pollDue();
		}
		expect(stuck.writes.length).toBe(LINE_TRIES);
		expect(new Set(stuck.writes).size).toBe(1);
		expect(stuck.tickers.nextDue()).toBeUndefined();
	});

	it("rechecks the five-ticker limit after the run, for a restart and for a start", async () => {
		const t = setup();
		for (let i = 0; i < MAX_ACTIVE - 1; i++) {
			t.next.push(live(`${i}`));
			await t.start();
		}
		t.next.push(live("over", [], "done"));
		const { ticker: ended } = await t.start();
		expect(t.tickers.active().length).toBe(MAX_ACTIVE - 1);
		const restartRun = deferred();
		const startRun = deferred();
		t.next.push(restartRun.promise, startRun.promise);
		const restarting = t.tickers.update(ended!.id, { extract: "return 2" });
		const starting = t.start();
		startRun.release(live("new"));
		await starting;
		restartRun.release(live("again"));
		await expect(restarting).rejects.toThrow(/at most 5/);
		expect(t.tickers.active().length).toBe(MAX_ACTIVE);

		// The other way round: the restart lands first, and the start is refused.
		const u = setup();
		for (let i = 0; i < MAX_ACTIVE - 1; i++) {
			u.next.push(live(`${i}`));
			await u.start();
		}
		u.next.push(live("over", [], "done"));
		const { ticker: done } = await u.start();
		const first = deferred();
		const second = deferred();
		u.next.push(first.promise, second.promise);
		const restart = u.tickers.update(done!.id, { extract: "return 2" });
		const start = u.start();
		first.release(live("again"));
		await restart;
		second.release(live("new"));
		await expect(start).rejects.toThrow(/at most 5/);
		expect(u.tickers.active().length).toBe(MAX_ACTIVE);
	});

	it("pushes the end when its until comes or twelve hours pass, with notify on", async () => {
		const t = setup();
		t.next.push(live("Count: 10%"));
		await t.start({ until: t.now() + 30_000, notify: true });
		t.advance(30_000);
		await t.tickers.pollDue();
		expect(t.pushes).toEqual([{ title: "BAN v IND: ended", body: "Ended (its end time came), last: Count: 10%", tag: expect.stringMatching(/-end$/), url: "/" }]);

		const long = setup();
		long.next.push(live("x"));
		await long.start({ notify: true });
		// Straight to the cap: time running out comes before a poll that is also due.
		long.advance(MAX_RUN_MS);
		await long.tickers.pollDue();
		expect(long.pushes.map((p) => p.body)).toEqual(["Ended (12 hours passed), last: x"]);

		const quiet = setup();
		quiet.next.push(live("x"));
		await quiet.start({ until: quiet.now() + 30_000 });
		quiet.advance(30_000);
		await quiet.tickers.pollDue();
		expect(quiet.pushes).toEqual([]);
	});
});

describe("tickers in the agent", () => {
	const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
	let headline = "BAN 10/0 (2.0) v IND";

	beforeEach(() => {
		main.setResponses([]);
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(main.provider);
			return {
				models,
				model: { provider: "faux", modelId: "tools" },
				tickerFetch: (async () => Response.json({ headline })) as unknown as typeof fetch,
			};
		});
	});

	const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
	const run = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any) => Promise<T>) => Promise<T>;

	it("starts a ticker from the main chat, and the alarm keeps it current with no model call", async () => {
		const stub = agent("ticker-tool");
		const extract = `const s = await fetchJson("https://api.example/live"); return { status: "live", headline: s.headline };`;
		main.setResponses([
			fauxAssistantMessage([fauxToolCall("ticker", { action: "start", title: "BAN v IND", urls: ["https://api.example/live"], extract, interval_sec: 30 })], { stopReason: "toolUse" }),
			fauxAssistantMessage("It's pinned."),
		]);
		const response = await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "follow BAN vs IND" }) });
		const { submissionId } = (await response.json()) as { submissionId: number };
		await stub.fetch(`https://agent/wait?submission=${submissionId}`);
		const cards = await run(stub, async (instance) => instance.tickers.cards());
		expect(cards).toMatchObject([{ title: "BAN v IND", status: "live", headline: "BAN 10/0 (2.0) v IND" }]);
		// Its poll is what the alarm waits for.
		const due = await run(stub, async (instance) => instance.nextDue());
		expect(due).toBe(cards[0].updatedAt + 30_000);

		headline = "BAN 24/1 (4.0) v IND";
		await run(stub, async (instance) => {
			const list = instance.ctx.storage.kv.get("tickers");
			instance.ctx.storage.kv.put("tickers", list.map((t: Ticker) => ({ ...t, nextAt: Date.now() - 1 })));
		});
		await runDurableObjectAlarm(stub);
		expect((await run(stub, async (instance) => instance.tickers.cards()))[0].headline).toBe("BAN 24/1 (4.0) v IND");
		// No model ran for the update: the chat has only the one turn's replies.
		const replies = await run(stub, async (instance) => (await instance.root.entries({}, 500, undefined, BACKGROUND_CONTEXT)).items.filter((e: any) => e.kind === "pi.assistant").length);
		expect(replies).toBe(2);
	});
});
