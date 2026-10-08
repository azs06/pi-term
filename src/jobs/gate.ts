import type { GitHubApp } from "../github/app.ts";
import { httpUrl, readCapped } from "../web/extension.ts";

/**
 * A job's gate: a check in the Worker, free of any model, that decides whether the job runs at all. It reads a page or
 * a GitHub API path and hashes it; the model is asked only when the hash differs from the last run's. Most scheduled
 * checks then cost nothing.
 */

/** Watch a web page (plain fetch, no browser) or a GitHub API path (GET, through the GitHub App). */
export type Gate = { readonly url: string } | { readonly github: string };

/** What the gate saw: a hash to compare, and the start of the text for the model. */
export type GateReading = { readonly hash: string; readonly excerpt: string };

/** Bytes of a watched page or API response read; the rest is ignored. */
const GATE_BYTES = 1024 * 1024;

/** Characters of what the gate saw that the model is shown, before and after. */
export const EXCERPT_CHARS = 6_000;

const GATE_TIMEOUT_MS = 15_000;

export type GateDeps = {
	readonly fetch: typeof fetch;
	readonly github: () => GitHubApp | undefined;
};

/** Why a gate is refused, or undefined when it is fine. */
export function gateProblem(gate: Gate, github: GitHubApp | undefined): string | undefined {
	if ("url" in gate) return httpUrl(gate.url) === undefined ? "watch_url must be an http(s) URL" : undefined;
	if (github === undefined) return "GitHub access is not set up, so watch_github can't be used";
	if (!gate.github.startsWith("/") || gate.github.startsWith("//")) return "watch_github must be an api.github.com path starting with a single /";
	return undefined;
}

/** Page text without markup, so a changed script or ad id doesn't count as a change. */
export function pageText(html: string): string {
	return html
		.replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1\s*>/gi, " ")
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/\s+/g, " ")
		.trim();
}

async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Read the gate. Throws when the page or path can't be read; the caller counts that as a failed run. */
export async function readGate(gate: Gate, deps: GateDeps): Promise<GateReading> {
	const signal = AbortSignal.timeout(GATE_TIMEOUT_MS);
	let text: string;
	if ("url" in gate) {
		const response = await deps.fetch(gate.url, { headers: { accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5", "user-agent": "pi-term-scheduler" }, signal, redirect: "follow" });
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(`${gate.url} answered HTTP ${response.status}`);
		}
		const { bytes } = await readCapped(response, GATE_BYTES);
		const body = new TextDecoder().decode(bytes);
		text = /html/i.test(response.headers.get("content-type") ?? "") || /^\s*</.test(body) ? pageText(body) : body.trim();
	} else {
		const app = deps.github();
		if (app === undefined) throw new Error("GitHub access is not set up");
		const response = await app.api(gate.github, { signal });
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(`GitHub ${gate.github} answered HTTP ${response.status}`);
		}
		const { bytes } = await readCapped(response, GATE_BYTES);
		text = new TextDecoder().decode(bytes).trim();
	}
	return { hash: await sha256(text), excerpt: text.slice(0, EXCERPT_CHARS) };
}

export function describeGate(gate: Gate | undefined): string {
	if (gate === undefined) return "runs every time";
	return "url" in gate ? `when ${gate.url} changes` : `when GitHub ${gate.github} changes`;
}
