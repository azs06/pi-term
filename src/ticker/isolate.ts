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

/** The hosts of a ticker's declared URLs, lowercased; throws for one that isn't http(s). */
export function hostsOf(urls: readonly string[]): string[] {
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
				return url.hostname.toLowerCase();
			}),
		),
	];
}

/** The URL, if the script may fetch it: http(s), and on one of the declared hosts (exactly, not a subdomain). */
export function allowedUrl(text: string, hosts: readonly string[]): URL {
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw new Error(`${JSON.stringify(String(text).slice(0, 200))} is not a URL`);
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${url.protocol} URLs can't be fetched`);
	if (url.username || url.password) throw new Error("URLs with credentials can't be fetched");
	if (!hosts.includes(url.hostname.toLowerCase())) throw new Error(`${url.hostname} is not one of this ticker's hosts (${hosts.join(", ")}): add a URL on it with update`);
	return url;
}

/** GET `url` as text: declared hosts only (redirects too), at most FETCH_BYTES, within FETCH_MS. */
export async function fetchAllowed(fetcher: typeof fetch, text: string, hosts: readonly string[], signal?: AbortSignal): Promise<string> {
	let url = allowedUrl(text, hosts);
	return withTimeout(FETCH_MS, `${url.href} took over ${FETCH_MS / 1000} s`, async (timeout) => {
		const both = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
		for (let hop = 0; ; hop++) {
			const response = await fetcher(url.href, { headers: { accept: "application/json,text/plain;q=0.9,*/*;q=0.5" }, redirect: "manual", signal: both });
			const location = response.headers.get("location");
			if (response.status >= 300 && response.status < 400 && location !== null) {
				await response.body?.cancel().catch(() => {});
				if (hop >= MAX_REDIRECTS) throw new Error(`${url.href}: too many redirects`);
				url = allowedUrl(new URL(location, url).href, hosts);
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

/** Run a ticker's extract once and check what it returned. Never throws: a failure is the result. */
export async function runExtract(loader: WorkerLoader, code: string, hosts: readonly string[], fetcher: typeof fetch): Promise<ExtractResult> {
	let fetches = 0;
	return withTimeout(EXTRACT_MS, `it ran past ${EXTRACT_MS / 1000} s and was stopped`, async (deadline) => {
		const bridge = new ToolBridge(async (name, argsJson) => {
			if (name !== "fetchText") throw new Error("only fetchText(url) and fetchJson(url) are available");
			if (++fetches > MAX_FETCHES) throw new Error(`an extract fetches at most ${MAX_FETCHES} times per poll`);
			const { url } = JSON.parse(argsJson) as { url?: unknown };
			return fetchAllowed(fetcher, String(url), hosts, deadline);
		});
		try {
			const result = await runScript(loader, PRELUDE + code, bridge, deadline);
			if (!result.ok) return { ok: false, error: result.error, logs: result.logs };
			return { ok: true, state: parseState(result.value), logs: result.logs };
		} catch (error) {
			const why = deadline.aborted ? `it ran past ${EXTRACT_MS / 1000} s and was stopped` : error instanceof Error ? error.message : String(error);
			return { ok: false, error: why, logs: [] };
		}
	});
}
