import { runScript, ToolBridge } from "../codemode/isolate.ts";
import { readCapped } from "../web/extension.ts";
import { parseState, type TickerState } from "./state.ts";

/**
 * A ticker's extract run: the agent's script in a Dynamic Worker, as codemode runs its scripts (src/codemode/isolate.ts),
 * with no bindings and no network. Its only way out is the bridge, which offers two calls, `fetchText(url)` and
 * `fetchJson(url)`: GETs the Durable Object makes itself, only to the hosts the ticker declared.
 */

/** Largest response a fetch reads; more fails the poll (a scoreboard is a few hundred KB at most). */
export const FETCH_BYTES = 2 * 1024 * 1024;
/** How long one fetch waits, redirects included. */
export const FETCH_MS = 10_000;
/** Fetches one run makes at most. */
export const MAX_FETCHES = 8;
/** Redirects a fetch follows, each to a declared host. */
const MAX_REDIRECTS = 3;
/** Longest a run takes, its fetches included. */
export const EXTRACT_MS = 25_000;

export type ExtractResult = { readonly ok: true; readonly state: TickerState; readonly logs: string[] } | { readonly ok: false; readonly error: string; readonly logs: string[] };

/** The Worker's own hosts, from its PUBLIC_URL (and any other addresses of it): a ticker must not call back into it. */
export function ownHosts(...urls: readonly (string | undefined)[]): string[] {
	return urls.flatMap((each) => (each ?? "").split(",")).flatMap((text) => URL.parse(text.trim())?.hostname.toLowerCase() ?? []);
}

/** An IPv4 address (as URL parsing spells it: dotted decimal, whatever the input was) that isn't on the public internet. */
function privateV4([a, b, c]: readonly number[]): boolean {
	return (
		a === 0 || // "this network", 0.0.0.0 among it
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b < 128) || // CGNAT
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b < 32) ||
		(a === 192 && b === 168) ||
		(a === 192 && b === 0 && c === 0) ||
		(a === 198 && (b === 18 || b === 19)) ||
		a >= 224 // multicast, reserved, broadcast
	);
}

/** An IPv6 address's eight 16-bit words; `text` is URL parsing's form (compressed, all hex: "::ffff:7f00:1"), unbracketed. */
function v6Words(text: string): number[] {
	const words = (part: string) => (part === "" ? [] : part.split(":").map((group) => Number.parseInt(group, 16)));
	const [head = "", tail] = text.split("::");
	const start = words(head);
	if (tail === undefined) return start;
	const end = words(tail);
	return [...start, ...new Array<number>(8 - start.length - end.length).fill(0), ...end];
}

function privateV6(w: readonly number[]): boolean {
	const v4 = (high: number, low: number) => privateV4([high >> 8, high & 255, low >> 8, low & 255]);
	if (w.slice(0, 6).every((n) => n === 0)) return v4(w[6], w[7]); // ::, ::1 and the old IPv4-compatible form
	if (w.slice(0, 5).every((n) => n === 0) && w[5] === 0xffff) return v4(w[6], w[7]); // IPv4-mapped
	if (w.slice(0, 4).every((n) => n === 0) && w[4] === 0xffff && w[5] === 0) return v4(w[6], w[7]); // IPv4-translated
	if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every((n) => n === 0)) return v4(w[6], w[7]); // NAT64
	if (w[0] === 0x2002) return v4(w[1], w[2]); // 6to4
	return (w[0] & 0xfe00) === 0xfc00 || (w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xffc0) === 0xfec0 || (w[0] & 0xff00) === 0xff00; // unique-local, link-local, site-local, multicast
}

/** Throws for a host a ticker may not reach: localhost, a private or local IP literal, or the Worker itself. */
export function checkHost(hostname: string, own: readonly string[] = []): void {
	const host = hostname.toLowerCase().replace(/\.+$/, "");
	const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
	const local =
		host === "localhost" ||
		host.endsWith(".localhost") ||
		(v4 !== null && privateV4(v4.slice(1).map(Number))) ||
		(host.startsWith("[") && privateV6(v6Words(host.slice(1, -1))));
	if (local) throw new Error(`${hostname} is a local or private address: a ticker reads public sites only`);
	if (own.includes(host)) throw new Error(`${hostname} is pi-term itself: a ticker reads other sites only`);
}

/** The hosts of a ticker's declared URLs, lowercased; throws for one that isn't http(s) or is local, private or this Worker. */
export function hostsOf(urls: readonly string[], own: readonly string[] = []): string[] {
	return [
		...new Set(
			urls.map((text) => {
				let url: URL;
				try {
					url = new URL(text);
				} catch {
					throw new Error(`${JSON.stringify(text)} is not a URL`);
				}
				if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${text} is not an http(s) URL`);
				checkHost(url.hostname, own);
				return url.hostname.toLowerCase();
			}),
		),
	];
}

/** The URL, if the script may fetch it: http(s), on one of the declared hosts (exactly, not a subdomain), and not local. */
export function allowedUrl(text: string, hosts: readonly string[], own: readonly string[] = []): URL {
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw new Error(`${JSON.stringify(String(text).slice(0, 200))} is not a URL`);
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${url.protocol} URLs can't be fetched`);
	if (url.username || url.password) throw new Error("URLs with credentials can't be fetched");
	// Checked again here, not only when declared: a redirect, or a ticker stored before this check, may point anywhere.
	checkHost(url.hostname, own);
	if (!hosts.includes(url.hostname.toLowerCase())) throw new Error(`${url.hostname} is not one of this ticker's hosts (${hosts.join(", ")}): add a URL on it with update`);
	return url;
}

/** GET `url` as text: declared hosts only (redirects too, each checked), at most FETCH_BYTES, within FETCH_MS. */
export async function fetchAllowed(fetcher: typeof fetch, text: string, hosts: readonly string[], signal?: AbortSignal, own: readonly string[] = []): Promise<string> {
	let url = allowedUrl(text, hosts, own);
	return withTimeout(FETCH_MS, `${url.href} took over ${FETCH_MS / 1000} s`, async (timeout) => {
		const both = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
		for (let hop = 0; ; hop++) {
			const response = await fetcher(url.href, { headers: { accept: "application/json,text/plain;q=0.9,*/*;q=0.5" }, redirect: "manual", signal: both });
			const location = response.headers.get("location");
			if (response.status >= 300 && response.status < 400 && location !== null) {
				await response.body?.cancel().catch(() => {});
				if (hop >= MAX_REDIRECTS) throw new Error(`${url.href}: too many redirects`);
				url = allowedUrl(new URL(location, url).href, hosts, own);
				continue;
			}
			if (!response.ok) {
				await response.body?.cancel().catch(() => {});
				throw new Error(`${url.href}: HTTP ${response.status}`);
			}
			const { bytes, cut } = await readCapped(response, FETCH_BYTES);
			if (cut) throw new Error(`${url.href} is larger than ${FETCH_BYTES / 1024 / 1024} MB`);
			return new TextDecoder().decode(bytes);
		}
	});
}

/**
 * Run `work` with a signal that aborts after `ms`. A timer cleared when it ends, not AbortSignal.timeout: a pending
 * timer would keep the Durable Object from hibernating between polls.
 */
async function withTimeout<T>(ms: number, why: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error(why)), ms);
	try {
		return await work(controller.signal);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The script's helpers, on the first line with no line break: an error's "line N" is still the agent's own line N.
 * fetchJson parses inside the isolate, so a big response costs the script's CPU, not the Durable Object's.
 */
const PRELUDE = `const fetchText = async (url) => tools.fetchText({ url: String(url) }); const fetchJson = async (url) => JSON.parse(await fetchText(url)); `;

/**
 * Run a ticker's extract once and check what it returned. Never throws: a failure is the result. Each run gets a fresh
 * isolate (its own loader id), so nothing a script leaves in its globals reaches another poll or another ticker.
 */
export async function runExtract(loader: WorkerLoader, code: string, hosts: readonly string[], fetcher: typeof fetch, options: { readonly tickerId?: string; readonly own?: readonly string[] } = {}): Promise<ExtractResult> {
	let fetches = 0;
	return withTimeout(EXTRACT_MS, `it ran past ${EXTRACT_MS / 1000} s and was stopped`, async (deadline) => {
		const bridge = new ToolBridge(async (name, argsJson) => {
			if (name !== "fetchText") throw new Error("only fetchText(url) and fetchJson(url) are available");
			if (++fetches > MAX_FETCHES) throw new Error(`an extract fetches at most ${MAX_FETCHES} times per poll`);
			const { url } = JSON.parse(argsJson) as { url?: unknown };
			return fetchAllowed(fetcher, String(url), hosts, deadline, options.own);
		});
		try {
			const result = await runScript(loader, PRELUDE + code, bridge, deadline, `ticker-${options.tickerId ?? "run"}-${crypto.randomUUID()}`);
			if (!result.ok) return { ok: false, error: result.error, logs: result.logs };
			return { ok: true, state: parseState(result.value), logs: result.logs };
		} catch (error) {
			const why = deadline.aborted ? `it ran past ${EXTRACT_MS / 1000} s and was stopped` : error instanceof Error ? error.message : String(error);
			return { ok: false, error: why, logs: [] };
		}
	});
}
