import { GrantRefused } from "./broker.ts";
import { type GrantRecord, MAX_SECRET_CHARS, PluginGrants } from "./grants.ts";
import type { IntegrationUse } from "../agents/scouts.ts";
import type { PluginHost } from "./host.ts";
import type { Plugin, PluginStatus, SecretRef, SettingField, ToolSetting } from "./types.ts";

/**
 * Settings → Connectors' built-in integrations, for the app only (the agent has no way to change any of it):
 * `GET /plugins` lists the plugins with their sign-in, settings and tools, and for one that signs in with the user's own
 * app what its setup checklist needs (where the sign-in comes back to, whether its keys are set and where from); `PUT /plugins/<id>/settings {values}` sets settings (a secret one is
 * sealed and never shown again; null clears one); `PUT /plugins/<id>/tools/<tool> {setting}` sets how a tool may run,
 * only tighter than its default; `PUT /plugins/<id>/use {use: "main" | "shared" | "own"}` sets who uses it: Main
 * itself, or the scout Main's requests for it go to (src/agents/scouts.ts); `POST /plugins/<id>/connect {values?}` checks an API key and connects it, or answers
 * the page to sign in at (`{signIn}`); `POST /plugins/<id>/check` asks the plugin again whether its access works;
 * `POST /plugins/<id>/sign-out` forgets its credentials. `POST /plugins/<id>/add` adds it, and `POST /plugins/<id>/remove`
 * takes it away again: signed out, off every agent, its settings and keys kept for adding it again (none is added until
 * the user adds it, `PluginHost.added`). The browser comes back from signing in at
 * `GET /plugins/<id>/oauth/callback` (`pluginCallback`), which the Worker lets through without the app's token: the
 * one-time state is its credential. An app's keys may be pasted as secret settings (`{env, setting}` refs): a Worker
 * secret set wins, and neither is ever sent back.
 */

export type PluginRoutesDeps = {
	readonly host: PluginHost;
	readonly grants: PluginGrants;
	readonly kv: SyncKvStorage;
	/** Whether approvals are on: write tools are offered only then, and a read set to ask first runs only then. */
	readonly approvals: boolean;
	/** This deployment's public URL (or the origin the app was opened at), with no trailing slash. */
	readonly base: string;
	/**
	 * The PUBLIC_URL secret, when it is set, with no trailing slash: a sign-in comes back there wherever the app was
	 * opened, so Settings says to open it there first.
	 */
	readonly publicUrl?: string;
	/**
	 * Who uses an integration (src/agents/scouts.ts): Main, the shared Scout or its own agent, with pi-term's agent for it
	 * if there is one now (none for Main); and setting it (an `AgentInputError` says why not).
	 */
	readonly usedBy?: {
		get(plugin: string): { readonly use: IntegrationUse; readonly agent: { readonly id: string; readonly name: string } | null };
		set(plugin: string, use: IntegrationUse): Promise<void>;
	};
	/** An integration added or removed (src/agent-do.ts): taken off every agent that has it when removed. */
	readonly addedChanged?: (plugin: Plugin, added: boolean) => Promise<void>;
};

/** The callback's path, matched before the app's token is asked for (src/index.ts). */
export const PLUGIN_CALLBACK = /^\/plugins\/([a-z][a-z0-9]{0,15})\/oauth\/callback$/;

const LIST_ITEMS = 50;
const TEXT_CHARS = 500;

class RouteError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

const fail = (why: string, status = 400): never => {
	throw new RouteError(why, status);
};

/** The settings keys the plugin's sign-in reads (its client id and secret, its API key). */
function authKeys(plugin: Plugin): Set<string> {
	const auth = plugin.auth;
	const refs = auth.kind === "api-key" ? Object.values(auth.fields) : auth.kind === "oauth2" ? [auth.clientId, ...(auth.clientSecret === undefined ? [] : [auth.clientSecret])] : [];
	return new Set(refs.flatMap((ref) => ("setting" in ref ? [ref.setting] : [])));
}

/** What its sign-in reads: its client's id and secret, or its API key. */
function authRefs(plugin: Plugin): SecretRef[] {
	const auth = plugin.auth;
	return auth.kind === "api-key" ? Object.values(auth.fields) : auth.kind === "oauth2" ? [auth.clientId, ...(auth.clientSecret === undefined ? [] : [auth.clientSecret])] : [];
}

/** Worker secrets its sign-in names, with no setting to paste instead, that aren't set: Settings says to set them. */
function missingSecrets(plugin: Plugin, env: (name: string) => string | undefined): string[] {
	return authRefs(plugin).flatMap((ref) => ("env" in ref && !("setting" in ref) && !env(ref.env) ? [ref.env] : []));
}

/**
 * Where its sign-in's keys are set: all as Worker secrets ("env"), all set one way or the other ("set"), or not all
 * (null). Never what they are.
 */
function keysSet(plugin: Plugin, grants: PluginGrants, secretsSet: ReadonlySet<string>): "env" | "set" | null {
	const refs = authRefs(plugin);
	if (refs.every((ref) => grants.fromEnv(ref))) return "env";
	return refs.every((ref) => grants.fromEnv(ref) || ("setting" in ref && secretsSet.has(ref.setting))) ? "set" : null;
}

/**
 * The settings answered as questions (`ask`), each with whom it was answered for (`answerer`): an answer is about that
 * account and that app, so another account's sign-in, or other keys, asks again.
 */
const askedKey = (plugin: Plugin) => `plugin:${plugin.id}:asked`;

/**
 * Whom a question is answered for: the account signed in (if it is known), with the app it signs in with (a hash of its
 * client id, never the id).
 */
async function answerer(plugin: Plugin, account: string | undefined, grants: PluginGrants): Promise<string> {
	const clientId = plugin.auth.kind === "oauth2" ? await grants.secret(plugin, plugin.auth.clientId).catch(() => undefined) : undefined;
	if (clientId === undefined) return `${account ?? ""}:`;
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(clientId)));
	return `${account ?? ""}:${[...digest.subarray(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** A setting's value as given, checked against its field; undefined (back to its default) for null. */
function settingValue(key: string, field: SettingField, value: unknown): unknown {
	if (value === null) return undefined;
	switch (field.type) {
		case "string":
			if (typeof value !== "string" || value.length > TEXT_CHARS) fail(`${key} must be text of at most ${TEXT_CHARS} characters`);
			return value;
		case "number":
			if (typeof value !== "number" || !Number.isFinite(value)) fail(`${key} must be a number`);
			return value;
		case "boolean":
			if (typeof value !== "boolean") fail(`${key} must be true or false`);
			return value;
		case "enum":
			if (typeof value !== "string" || !field.options?.includes(value)) fail(`${key} must be one of ${field.options?.join(", ")}`);
			return value;
		case "list":
			if (!Array.isArray(value) || value.length > LIST_ITEMS || value.some((each) => typeof each !== "string" || each.length > TEXT_CHARS)) fail(`${key} must be a list of at most ${LIST_ITEMS} texts`);
			return value;
		case "secret":
			if (typeof value !== "string" || value.trim().length === 0 || value.length > MAX_SECRET_CHARS) return fail(`${key} must be text of 1-${MAX_SECRET_CHARS} characters`);
			return value.trim();
	}
}

/** Settings as given, checked: the plain ones, and the secret ones (null clears one). */
type SettingChanges = { readonly plain: Record<string, unknown>; readonly secrets: Record<string, string | null> };

/**
 * Check settings against the plugin's fields, keeping nothing. A secret the sign-in reads can't change while it is
 * connected (sign out first): the account would change under the grant.
 */
function checkSettings(plugin: Plugin, values: unknown, deps: PluginRoutesDeps): SettingChanges {
	if (typeof values !== "object" || values === null || Array.isArray(values)) fail("values must be an object of settings");
	const fields = plugin.settings ?? {};
	const auth = authKeys(plugin);
	const plain: Record<string, unknown> = {};
	const secrets: Record<string, string | null> = {};
	for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
		const field = Object.hasOwn(fields, key) ? fields[key]! : fail(`${plugin.displayName} has no setting ${key}`);
		const checked = settingValue(key, field, value);
		if (field.type === "secret") {
			if (auth.has(key) && deps.grants.record(plugin).connected) fail(`${field.label}: sign out of ${plugin.displayName} first`, 409);
			secrets[key] = (checked as string | undefined) ?? null;
		} else plain[key] = checked;
	}
	if (Object.keys(secrets).length > 0 && !deps.grants.canSeal) fail("secret settings need the CONNECTORS_KEY secret", 409);
	return { plain, secrets };
}

/** Save settings: the plain ones in the open, the secret ones sealed. */
async function saveSettings(plugin: Plugin, values: unknown, deps: PluginRoutesDeps): Promise<void> {
	const { plain, secrets } = checkSettings(plugin, values, deps);
	const auth = authKeys(plugin);
	const signIn = Object.fromEntries(Object.entries(secrets).filter(([key]) => auth.has(key)));
	// Sealed first, then the plain ones written with no wait between. An app's keys move the grant on (grants.ts).
	await deps.grants.setSecrets(plugin, Object.fromEntries(Object.entries(secrets).filter(([key]) => !auth.has(key))));
	if (Object.keys(signIn).length > 0) await deps.grants.setSignInSecrets(plugin, signIn).catch((error: unknown) => fail(error instanceof Error ? error.message : String(error), 409));
	const asks = Object.keys(plain).some((name) => plugin.settings?.[name]?.ask !== undefined);
	savePlain(plugin, plain, deps, asks ? await answerer(plugin, deps.grants.me(plugin), deps.grants) : undefined);
}

/**
 * Keep plain settings (undefined: back to its default); one answered as a question, with whom it was answered for
 * (`answerer`).
 */
function savePlain(plugin: Plugin, plain: Readonly<Record<string, unknown>>, deps: PluginRoutesDeps, by?: string): void {
	if (Object.keys(plain).length === 0) return;
	const key = `plugin:${plugin.id}:settings`;
	const stored = { ...deps.kv.get<Record<string, unknown>>(key) };
	const asked = { ...deps.kv.get<Record<string, string>>(askedKey(plugin)) };
	for (const [name, value] of Object.entries(plain)) {
		if (value === undefined) delete stored[name];
		else stored[name] = value;
		if (plugin.settings?.[name]?.ask === undefined) continue;
		if (value === undefined) delete asked[name];
		else asked[name] = by ?? "";
	}
	if (Object.keys(stored).length === 0) deps.kv.delete(key);
	else deps.kv.put(key, stored);
	if (Object.keys(asked).length === 0) deps.kv.delete(askedKey(plugin));
	else deps.kv.put(askedKey(plugin), asked);
}

/**
 * Signed in as `account`: an answer given for another account or app (or none) goes back to its default, to be asked
 * again. X's "did you make this app?" prices mentions lower only for the account that made the app it signs in with.
 */
async function forgetOthersAnswers(plugin: Plugin, account: string | undefined, deps: PluginRoutesDeps): Promise<void> {
	const asked = deps.kv.get<Record<string, string>>(askedKey(plugin)) ?? {};
	const now = await answerer(plugin, account, deps.grants);
	const stale = Object.keys(asked).filter((name) => account === undefined || asked[name] !== now);
	if (stale.length > 0) savePlain(plugin, Object.fromEntries(stale.map((name) => [name, undefined])), deps);
}

/** Whether signing in asks for the write scopes too: when the plugin has a `writes` setting, and it is on. */
function wantsWrites(plugin: Plugin, host: PluginHost): boolean {
	return plugin.settings?.writes !== undefined && host.settingsOf(plugin).writes === true;
}

/** What `status` said, as the grant keeps it. */
function accountOf(status: PluginStatus): GrantRecord["account"] | undefined {
	return status.me === undefined && status.handle === undefined ? undefined : { ...(status.me && { id: status.me }), ...(status.handle && { handle: status.handle }) };
}

function problemOf(status: PluginStatus): GrantRecord["problem"] | undefined {
	return status.ok && status.sunset === undefined ? undefined : { ...(!status.ok && { reason: status.reason ?? "it refused" }), ...(status.sunset && { sunset: status.sunset }) };
}

/**
 * What a plugin that needs no sign-in says of its access, asked as Settings lists it (one that signs in is asked when it
 * does, and on Check, and what it said is kept with the grant); undefined for one that signs in or has no `status`.
 */
async function openStatus(plugin: Plugin, host: PluginHost): Promise<PluginStatus | undefined> {
	return plugin.auth.kind === "none" && plugin.status !== undefined ? await host.status(plugin) : undefined;
}

/**
 * What Settings shows of a plugin: never a credential, only whether each is set. `open`: what a plugin that needs no
 * sign-in said of its access just now (`openStatus`); `by`, whom a question would be answered for now (`answerer`).
 */
export function pluginView(plugin: Plugin, deps: PluginRoutesDeps, env: (name: string) => string | undefined, open?: PluginStatus, by?: string) {
	const { host, grants } = deps;
	const record = grants.record(plugin);
	const settings = host.settingsOf(plugin);
	const stored = deps.kv.get<Record<string, unknown>>(`plugin:${plugin.id}:settings`) ?? {};
	const asked = deps.kv.get<Record<string, string>>(askedKey(plugin)) ?? {};
	const secretsSet = new Set(grants.secretsSet(plugin));
	const auth = authKeys(plugin);
	const supported = PluginGrants.supported(plugin.auth);
	const fromEnv = new Set(authRefs(plugin).flatMap((ref) => ("setting" in ref && grants.fromEnv(ref) ? [ref.setting] : [])));
	return {
		id: plugin.id,
		label: plugin.displayName,
		summary: plugin.summary,
		tagline: plugin.tagline ?? null,
		// Declares no request to make: it only drafts, for the user to post by hand.
		draftOnly: plugin.endpoints.length === 0,
		auth: plugin.auth.kind,
		supported,
		added: host.added(plugin.id),
		ready: host.ready(plugin.id),
		// Main only for one that reads your own data (its mail): nothing to choose.
		usedBy: plugin.private === true ? null : (deps.usedBy?.get(plugin.id) ?? null),
		mainOnly: plugin.private === true,
		connected: record.connected,
		signInNeeded: record.connected && record.signInNeeded === true,
		account: record.connected ? (record.account ?? null) : null,
		// Whether this sign-in asked for the write scopes too ("can read and post").
		writes: record.connected && record.writes === true,
		problem: record.connected ? (record.problem ?? null) : open === undefined ? null : (problemOf(open) ?? null),
		// Writing turned on since signing in without it: the write scopes come with the next sign-in.
		writesNeedSignIn: plugin.auth.kind === "oauth2" && record.connected && wantsWrites(plugin, host) && record.writes !== true,
		missing: supported ? missingSecrets(plugin, env) : [],
		// The checklist for making the app it signs in with: where the sign-in comes back to, and whether its keys are set.
		setup:
			plugin.auth.kind === "oauth2"
				? {
						callback: `${deps.base}/plugins/${plugin.id}/oauth/callback`,
						website: deps.base,
						keys: keysSet(plugin, grants, secretsSet),
						...(plugin.setup && { console: plugin.setup.console, create: plugin.setup.create, signIn: plugin.setup.signIn, ...(plugin.setup.spendLimit && { spendLimit: plugin.setup.spendLimit }) }),
					}
				: null,
		// Today's estimated spend (UTC), against its daily stop when it has one: an estimate, not the provider's bill.
		spend: { today: host.spentToday(plugin), limit: plugin.limits?.dailyUsd ?? null },
		settings: Object.entries(plugin.settings ?? {}).map(([key, field]) => ({
			key,
			type: field.type,
			label: field.label,
			...(field.help !== undefined && { help: field.help }),
			...(field.options !== undefined && { options: field.options }),
			...(field.type === "secret"
				? { set: secretsSet.has(key) || fromEnv.has(key), ...(auth.has(key) && { signIn: true }), ...(fromEnv.has(key) && { fromEnv: true }) }
				: { value: settings[key] ?? null, chosen: Object.hasOwn(stored, key) }),
			// A question is answered for the account signed in now and its app: another account's sign-in, or other keys, asks it again.
			...(field.ask !== undefined && { ask: field.ask, answered: record.connected && Object.hasOwn(asked, key) && asked[key] === by }),
		})),
		tools: plugin.tools.map((tool) => ({
			name: tool.name,
			description: tool.description,
			effect: tool.effect,
			setting: host.setting(tool.name),
			// Tighten only: a write never runs unasked.
			choices: (tool.effect === "read" ? ["auto", "ask", "off"] : ["ask", "off"]) satisfies ToolSetting[],
			offered: tool.effect === "read" || deps.approvals,
		})),
	};
}

export async function pluginsRoute(request: Request, url: URL, deps: PluginRoutesDeps, env: (name: string) => string | undefined): Promise<Response> {
	const { host, grants } = deps;
	const [, , rawId, part, rawTool, extra] = url.pathname.split("/");
	const viewOf = async (plugin: Plugin) => pluginView(plugin, deps, env, await openStatus(plugin, host), await answerer(plugin, grants.me(plugin), grants));
	const list = async () => ({ approvals: deps.approvals, canStoreSecrets: grants.canSeal, publicUrl: deps.publicUrl ?? null, plugins: await Promise.all(host.ids().map((id) => viewOf(host.plugin(id)!))) });
	try {
		if (rawId === undefined || rawId === "") {
			if (request.method !== "GET") fail("not found", 404);
			return Response.json(await list());
		}
		const plugin = host.plugin(decodeURIComponent(rawId)) ?? fail(`no integration ${decodeURIComponent(rawId)}`, 404);
		const body = request.method === "PUT" || request.method === "POST" ? (((await request.json().catch(() => ({}))) ?? {}) as Record<string, unknown>) : {};
		const answer = async (more: Record<string, unknown> = {}) => Response.json({ plugin: await viewOf(plugin), ...more });
		if (part === "settings" && rawTool === undefined && request.method === "PUT") {
			await saveSettings(plugin, body.values, deps);
			return await answer();
		}
		if (part === "use" && rawTool === undefined && request.method === "PUT") {
			if (deps.usedBy === undefined) fail("not found", 404);
			const use = body.use === "main" || body.use === "shared" || body.use === "own" ? body.use : fail('use must be "main", "shared" or "own"');
			if (plugin.private === true && use !== "main") fail(`${plugin.displayName} reads your own data, so only Main uses it: a scout's searches could send it out`, 409);
			try {
				await deps.usedBy!.set(plugin.id, use);
			} catch (error) {
				fail(error instanceof Error ? error.message : String(error), 409);
			}
			return await answer();
		}
		if (part === "tools" && rawTool !== undefined && extra === undefined && request.method === "PUT") {
			const name = decodeURIComponent(rawTool);
			if (!plugin.tools.some((tool) => tool.name === name)) fail(`${plugin.displayName} has no tool ${name}`, 404);
			const setting = body.setting === "auto" || body.setting === "ask" || body.setting === "off" ? body.setting : fail('setting must be "auto", "ask" or "off"');
			try {
				host.setSetting(name, setting);
			} catch (error) {
				fail(error instanceof Error ? error.message : String(error));
			}
			return await answer();
		}
		if (part === "connect" && rawTool === undefined && request.method === "POST") {
			const auth = plugin.auth;
			if (auth.kind === "none") fail(`${plugin.displayName} needs no sign-in`, 409);
			if (!PluginGrants.supported(auth)) fail(`${plugin.displayName} signs in with ${auth.kind}, which isn't supported yet`, 409);
			if (!grants.canSeal) fail("connecting needs the CONNECTORS_KEY secret, to keep its credentials encrypted", 409);
			if (auth.kind === "oauth2") {
				// Its client's id and secret, kept as any settings are: not changed while signed in (sign out first).
				if (body.values !== undefined) await saveSettings(plugin, body.values, deps);
				try {
					return Response.json({ signIn: await grants.startSignIn(plugin, `${deps.base}/plugins/${plugin.id}/oauth/callback`, wantsWrites(plugin, host)) });
				} catch (error) {
					fail(`could not start signing in: ${error instanceof Error ? error.message : String(error)}`, 409);
				}
			}
			if (auth.kind === "api-key") {
				if (grants.record(plugin).connected) fail(`${plugin.displayName} is connected already: disconnect it first`, 409);
				const { plain, secrets } = body.values === undefined ? { plain: {}, secrets: {} } : checkSettings(plugin, body.values, deps);
				savePlain(plugin, plain, deps);
				// The key given is checked before it is kept: one refused never replaces what was set.
				const given = (ref: SecretRef) => ("setting" in ref && Object.hasOwn(secrets, ref.setting) ? Promise.resolve(secrets[ref.setting] ?? undefined) : grants.secret(plugin, ref));
				for (const [name, ref] of Object.entries(auth.fields)) if ((await given(ref)) === undefined) fail(`${plugin.displayName}'s ${"setting" in ref ? (plugin.settings?.[ref.setting]?.label ?? name) : `${ref.env} secret`} isn't set`);
				const generation = grants.record(plugin).generation;
				const status = await host.status(plugin, { secrets: Object.fromEntries(Object.entries(secrets).flatMap(([key, value]) => (value === null ? [] : [[key, value]]))) });
				if (!status.ok) fail(`${plugin.displayName} refused it: ${status.reason ?? "no reason given"}`, 502);
				try {
					await grants.connect(plugin, generation, secrets, accountOf(status), problemOf(status));
				} catch (error) {
					fail(error instanceof Error ? error.message : String(error), 409);
				}
				return await answer();
			}
		}
		if (part === "check" && rawTool === undefined && request.method === "POST") {
			if (plugin.auth.kind === "none" || !grants.record(plugin).connected) fail(`${plugin.displayName} isn't connected`, 409);
			const generation = grants.record(plugin).generation;
			const status = await host.status(plugin);
			const checked = grants.checked(plugin, generation, accountOf(status), problemOf(status));
			// Another account found signed in: what was answered for the one before is asked again.
			if (checked.generation !== generation && checked.connected) await forgetOthersAnswers(plugin, checked.account?.id, deps);
			return await answer();
		}
		if (part === "sign-out" && rawTool === undefined && request.method === "POST") {
			if (plugin.auth.kind === "none") fail(`${plugin.displayName} needs no sign-in`, 409);
			const revoked = await grants.signOut(plugin);
			return await answer(revoked === undefined ? {} : { revoked });
		}
		if (part === "add" && rawTool === undefined && request.method === "POST") {
			host.setAdded(plugin.id, true);
			await deps.addedChanged?.(plugin, true);
			return answer();
		}
		if (part === "remove" && rawTool === undefined && request.method === "POST") {
			// Signed out as Sign out does (a sign-in under way then finds its grant gone), then off every agent.
			host.setAdded(plugin.id, false);
			const revoked = plugin.auth.kind === "none" ? undefined : await grants.signOut(plugin);
			await deps.addedChanged?.(plugin, false);
			return answer(revoked === undefined ? {} : { revoked });
		}
		fail("not found", 404);
	} catch (error) {
		if (error instanceof RouteError) return Response.json({ error: error.message }, { status: error.status });
		throw error;
	}
	return Response.json({ error: "not found" }, { status: 404 });
}

/**
 * The browser back from a provider's sign-in page (`GET /plugins/<id>/oauth/callback?code&state`): the one-time state
 * is its credential. Swaps the code for tokens in this request (X allows 30 s), checks them with the plugin's
 * `status`, keeps them, and returns to the app's Settings with what happened.
 */
export async function pluginCallback(id: string, url: URL, deps: PluginRoutesDeps): Promise<Response> {
	const back = (params: Record<string, string>) => new Response(null, { status: 302, headers: { location: `${deps.base}/?${new URLSearchParams(params)}` } });
	const state = url.searchParams.get("state");
	const pending = state ? await deps.grants.takeSignIn(state) : undefined;
	const plugin = deps.host.plugin(id);
	if (pending === undefined || plugin === undefined || pending.plugin !== id) return back({ "plugin-error": "That sign-in has expired or was already used. Start it again in Settings." });
	const refused = url.searchParams.get("error");
	// Cancelled on the provider's page: said plainly, not as a fault.
	if (refused === "access_denied") return back({ plugin: id, "plugin-result": "cancelled", "plugin-error": "Sign-in was not completed (access_denied)." });
	if (refused !== null) return back({ plugin: id, "plugin-error": `Sign-in was not completed (${(url.searchParams.get("error_description") ?? refused).slice(0, 200)}).` });
	const code = url.searchParams.get("code");
	if (!code) return back({ plugin: id, "plugin-error": `${plugin.displayName} sent no sign-in code.` });
	try {
		const tokens = await deps.grants.exchange(plugin, pending, code);
		const status = await deps.host.status(plugin, { token: tokens.access });
		if (!status.ok) throw new Error(`signed in, but ${plugin.displayName} refused the sign-in: ${status.reason ?? "no reason given"}`);
		await deps.grants.saveSignIn(plugin, pending, tokens, accountOf(status), problemOf(status));
		await forgetOthersAnswers(plugin, status.me, deps);
		return back({ plugin: id });
	} catch (error) {
		// The provider wouldn't take the app's keys: the Client Secret pasted, most likely.
		const client = error instanceof GrantRefused && (error.code === "invalid_client" || error.code === "unauthorized_client");
		return back({ plugin: id, ...(client && { "plugin-result": "invalid-client" }), "plugin-error": (error instanceof Error ? error.message : String(error)).slice(0, 300) });
	}
}
