import { Type } from "typebox";
import type { GitHubApp } from "../github/app.ts";
import { httpUrl, readCapped } from "../web/extension.ts";
import type { Schedule } from "./schedule.ts";

/**
 * A job's gate: a check in the Worker, free of any model, that decides whether the job runs at all. It reads a page or
 * a GitHub API path and hashes it; the model is asked only when the hash differs from the last run's. Most scheduled
 * checks then cost nothing. An integration's watch (src/plugins/) reads only what is newer than the cursor its last good
 * run left, and hashes those items' ids: the model is asked only when something new appeared, and a rate limit used up
 * is nothing new until it resets, never a failure.
 */

/** An integration's watch (`Plugin.watches`), with the parameters the job set. */
export type PluginGate = { readonly plugin: string; readonly watch: string; readonly params?: Readonly<Record<string, unknown>> };

/** Watch a web page (plain fetch, no browser), a GitHub API path (GET, through the GitHub App), or an integration's watch. */
export type Gate = { readonly url: string } | { readonly github: string } | PluginGate;

/**
 * What the gate saw: a hash to compare, and the start of the text for the model. A watch's also says whether it found
 * anything new (`fresh`), and the cursor to keep once the run it starts finishes well; one whose rate limit is used up
 * found nothing, and isn't looked at again before `retryAt`; one of an integration the user hasn't added is `idle`.
 */
export type GateReading = { readonly hash: string; readonly excerpt: string; readonly fresh?: boolean; readonly cursor?: string; readonly retryAt?: number; readonly idle?: true };

/**
 * A watch as the plugin host reads it (src/plugins/host.ts): the new items' ids, framed, and the cursor; or a rate limit;
 * or nothing, for an integration the user hasn't added (removed since the watch was set).
 */
export type WatchReading = { readonly ids: readonly string[]; readonly excerpt: string; readonly cursor?: string } | { readonly limitedUntil: number } | { readonly notAdded: true };

/** What gates need of the plugin host (src/plugins/host.ts). */
export type PluginWatches = {
	watchProblem(gate: PluginGate): string | undefined;
	watchMinutes(gate: PluginGate): number | undefined;
	readWatch(gate: PluginGate, cursor: string | undefined, chars: number): Promise<WatchReading>;
};

/** A watch as the agent's tools take it (the `schedule` tool's and the agents tool's `watch_plugin`). */
export const WatchPlugin = (description: string) =>
	Type.Object(
		{
			plugin: Type.String({ description: 'The integration\'s id, e.g. "hn"' }),
			watch: Type.String({ description: 'The watch\'s name, e.g. "search_new" (a wrong one is refused with the ones there are)' }),
			params: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: 'The watch\'s parameters, e.g. {"query": "pi-term"}' })),
		},
		{ description },
	);

export const isPluginGate = (gate: Gate | undefined): gate is PluginGate => gate !== undefined && "plugin" in gate;

/** Bytes of a watched page or API response read; the rest is ignored. */
const GATE_BYTES = 1024 * 1024;

/** Characters of what the gate saw that the model is shown, before and after. */
export const EXCERPT_CHARS = 6_000;

const GATE_TIMEOUT_MS = 15_000;

export type GateDeps = {
	readonly fetch: typeof fetch;
	readonly github: () => GitHubApp | undefined;
	readonly plugins?: () => PluginWatches | undefined;
};

/**
 * Why a gate is refused, or undefined when it is fine. A watch's: its integration's own checks, a schedule no more
 * often than the watch allows, and, for a dedicated agent's schedule, that the agent has that integration (`agent`: its
 * extensions), since its checks run in its own chat with its own tools.
 */
export function gateProblem(gate: Gate, github: GitHubApp | undefined, watching: { readonly plugins?: PluginWatches; readonly schedule?: Schedule; readonly agent?: readonly string[] } = {}): string | undefined {
	if ("plugin" in gate) {
		if (typeof gate.plugin !== "string" || typeof gate.watch !== "string") return "watch_plugin needs plugin and watch, by name";
		if (gate.params !== undefined && (typeof gate.params !== "object" || gate.params === null || Array.isArray(gate.params))) return "watch_plugin params must be an object";
		const plugins = watching.plugins;
		if (plugins === undefined) return "integrations aren't available here, so watch_plugin can't be used";
		const problem = plugins.watchProblem(gate);
		if (problem !== undefined) return problem;
		const minutes = plugins.watchMinutes(gate) ?? 0;
		if (watching.schedule !== undefined && "every" in watching.schedule && watching.schedule.every < minutes) return `${gate.plugin} ${gate.watch} may be checked every ${minutes} minutes at most`;
		if (watching.agent !== undefined && !watching.agent.includes(gate.plugin)) return `the agent doesn't have ${gate.plugin}: give it that integration to watch it`;
		return undefined;
	}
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

/** Read the gate; `cursor` is a watch's, from its last good run. Throws when it can't be read; the caller counts that as a failed run. */
export async function readGate(gate: Gate, deps: GateDeps, cursor?: string): Promise<GateReading> {
	if ("plugin" in gate) {
		const plugins = deps.plugins?.();
		if (plugins === undefined) throw new Error("integrations aren't available here");
		const read = await plugins.readWatch(gate, cursor, EXCERPT_CHARS);
		if ("limitedUntil" in read) return { hash: "", excerpt: "", fresh: false, ...(cursor === undefined ? {} : { cursor }), retryAt: read.limitedUntil };
		// Its integration isn't added: nothing to look at, and nothing wrong (`idle`).
		if ("notAdded" in read) return { hash: "", excerpt: "", fresh: false, ...(cursor === undefined ? {} : { cursor }), idle: true };
		// The ids alone: a score or a count that moved isn't something new.
		return { hash: await sha256([...read.ids].sort().join("\n")), excerpt: read.excerpt, fresh: read.ids.length > 0, ...(read.cursor === undefined ? {} : { cursor: read.cursor }) };
	}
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
	if ("plugin" in gate) return `when ${gate.plugin}'s ${gate.watch} watch${gate.params === undefined || Object.keys(gate.params).length === 0 ? "" : ` (${JSON.stringify(gate.params)})`} finds something new`;
	return "url" in gate ? `when ${gate.url} changes` : `when GitHub ${gate.github} changes`;
}
