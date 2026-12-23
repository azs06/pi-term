import { MIN_GATED_MINUTES } from "../jobs/schedule.ts";
import { checkHost } from "../ticker/isolate.ts";
import { hn } from "./hn/manifest.ts";
import type { AuthSpec, Plugin, SecretRef } from "./types.ts";
import { x } from "./x/manifest.ts";

/**
 * The plugins this build has: adding one is its folder and a line here. Each is checked as the module loads
 * (`checkPlugin`); one that fails is left out with a log line, and everything else runs as usual. Main gets one the
 * user added while its Used by is Main (src/agents/scouts.ts); a dedicated agent only by naming it; threads, temporary
 * chats and coding sessions never do (src/agent-do.ts).
 *
 * Switched on together with what holds what they read: in Main, the untrusted-run mark (a run that read one asks for
 * everything outward to its end, src/approvals/approvals.ts `untrustedCall`); in an agent, the scout profile
 * (`SCOUT_REFUSES`, src/agents/agents.ts), so a chat with one can't also reach the machine or private data.
 */
const ALL: readonly Plugin[] = [hn, x];

const ID = /^[a-z][a-z0-9]{0,15}$/;

function refsOf(auth: AuthSpec): SecretRef[] {
	switch (auth.kind) {
		case "api-key":
			return Object.values(auth.fields);
		case "oauth1":
			return [auth.consumerKey, auth.consumerSecret, auth.token, auth.tokenSecret];
		case "oauth2":
			return [auth.clientId, ...(auth.clientSecret === undefined ? [] : [auth.clientSecret])];
		default:
			return [];
	}
}

/**
 * Why a plugin can't be loaded, or undefined. `reserved`: names it must not take, the built-in extensions' (its id is
 * its extension's name) and their tools'. A write endpoint mislabelled a read would run unasked, so a read that isn't a
 * GET or HEAD, or whose operation is in the request's content (`shared`), needs the host's `readOnly` check of each
 * request.
 */
export function checkPlugin(plugin: Plugin, reserved: { readonly extensions?: Iterable<string>; readonly tools?: Iterable<string> } = {}): string | undefined {
	if (!ID.test(plugin.id)) return `id ${JSON.stringify(plugin.id)} must be 1-16 lowercase letters and digits, starting with a letter`;
	if (new Set(reserved.extensions).has(plugin.id)) return `id ${plugin.id} is a built-in extension's name`;
	const builtIn = new Set(reserved.tools);
	const names = new Set<string>();
	for (const tool of plugin.tools) {
		if (!tool.name.startsWith(`${plugin.id}_`) || tool.name.length === plugin.id.length + 1) return `tool ${tool.name} must be named ${plugin.id}_<something>`;
		if (names.has(tool.name)) return `tool ${tool.name} is declared twice`;
		if (builtIn.has(tool.name)) return `tool ${tool.name} is a built-in tool's name`;
		names.add(tool.name);
		// A scope signing in never asks for would leave the tool refused for good.
		if (tool.needs !== undefined && !(plugin.auth.kind === "oauth2" && tool.needs.scopes.every((scope) => plugin.auth.kind === "oauth2" && plugin.auth.scopes.read.includes(scope)))) return `tool ${tool.name} needs a scope that signing in doesn't ask for (auth.scopes.read)`;
		if (tool.effect !== "read" && tool.effect !== "write") return `tool ${tool.name} must say whether it reads or writes (effect)`;
		if (tool.effect === "write" && tool.approval === undefined) return `write tool ${tool.name} needs its approval card (approval)`;
		if (tool.writes !== undefined && !(Number.isInteger(tool.writes) && tool.writes >= 1)) return `tool ${tool.name}: writes must be a whole number of at least 1`;
	}
	const watches = new Set<string>();
	for (const watch of plugin.watches ?? []) {
		if (!/^[a-z][a-z0-9_]{0,31}$/.test(watch.name)) return `watch ${JSON.stringify(watch.name)} must be 1-32 lowercase letters, digits and _, starting with a letter`;
		if (watches.has(watch.name)) return `watch ${watch.name} is declared twice`;
		watches.add(watch.name);
		if (!(Number.isInteger(watch.minEveryMinutes) && watch.minEveryMinutes >= MIN_GATED_MINUTES)) return `watch ${watch.name}: minEveryMinutes must be a whole number of at least ${MIN_GATED_MINUTES}`;
	}
	for (const endpoint of plugin.endpoints) {
		const where = `${endpoint.method} ${endpoint.host}${endpoint.path}`;
		if (endpoint.effect !== "read" && endpoint.effect !== "write") return `endpoint ${where} must say whether it reads or writes (effect)`;
		const parsed = URL.parse(`https://${endpoint.host}/`);
		if (parsed === null || parsed.host !== endpoint.host || parsed.port !== "") return `endpoint ${where}: host must be a lowercase host name with no port`;
		try {
			checkHost(endpoint.host);
		} catch {
			return `endpoint ${where}: ${endpoint.host} is a local or private address`;
		}
		if (!endpoint.path.startsWith("/")) return `endpoint ${where}: path must start with /`;
		const plainRead = (endpoint.method === "GET" || endpoint.method === "HEAD") && endpoint.shared !== true;
		if (endpoint.effect === "read" && !plainRead && endpoint.readOnly === undefined) return `endpoint ${where} is declared a read, but its operation isn't fixed by a GET or HEAD and its path: declare it a write, or give readOnly`;
	}
	const daily = plugin.limits?.dailyUsd;
	if (daily !== undefined && !(Number.isFinite(daily) && daily > 0)) return "limits.dailyUsd must be a number of dollars above 0";
	const prefix = `${plugin.id.toUpperCase()}_`;
	for (const ref of refsOf(plugin.auth)) {
		if ("env" in ref && !ref.env.startsWith(prefix)) return `secret ${ref.env} must be named ${prefix}<something>`;
		if ("setting" in ref && plugin.settings?.[ref.setting]?.type !== "secret") return `secret setting ${ref.setting} must be one of its settings, of type secret`;
	}
	for (const [key, field] of Object.entries(plugin.settings ?? {})) {
		if (!/^[a-zA-Z][a-zA-Z0-9]{0,31}$/.test(key)) return `setting ${JSON.stringify(key)} must be 1-32 letters and digits, starting with a letter`;
		if (field.type === "enum" && !(field.options !== undefined && field.options.length > 0)) return `setting ${key} is an enum with no options`;
		if (field.ask !== undefined && field.type !== "boolean") return `setting ${key} asks a question, so it must be a boolean`;
	}
	// Settings links to these from the checklist: never anything but the provider's own pages over HTTPS.
	for (const [what, link] of [
		["console", plugin.setup?.console],
		["spendLimit", plugin.setup?.spendLimit],
	] as const) {
		if (link !== undefined && URL.parse(link)?.protocol !== "https:") return `setup.${what} must be an https link`;
	}
	if (plugin.settings?.writes !== undefined && plugin.settings.writes.type !== "boolean") return "setting writes must be a boolean (whether signing in asks to write)";
	// The sign-in's own URLs carry the code, verifier and refresh token: HTTPS on the default port, like any credential.
	if (plugin.auth.kind === "oauth2") {
		for (const [what, address] of [
			["authorizeUrl", plugin.auth.authorizeUrl],
			["tokenUrl", plugin.auth.tokenUrl],
			["revokeUrl", plugin.auth.revokeUrl],
		] as const) {
			if (address === undefined) continue;
			const url = URL.parse(address);
			if (url === null || url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return `${what} must be an https URL on the default port, with no credentials in it`;
			try {
				checkHost(url.hostname);
			} catch {
				return `${what}: ${url.hostname} is a local or private address`;
			}
		}
	}
	return undefined;
}

export function loadable(list: readonly Plugin[], reserved?: Parameters<typeof checkPlugin>[1]): Plugin[] {
	const seen = new Set<string>();
	return list.filter((plugin) => {
		const why = seen.has(plugin.id) ? `id ${plugin.id} is taken by another plugin` : checkPlugin(plugin, reserved);
		if (why !== undefined) console.error(`plugin ${plugin.id} not loaded: ${why}`);
		seen.add(plugin.id);
		return why === undefined;
	});
}

/** This build's plugins that pass their own checks; the Durable Object checks them again against its built-in names. */
export const PLUGINS: readonly Plugin[] = loadable(ALL);
