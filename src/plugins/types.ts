import type { Static, TSchema } from "typebox";

/**
 * Integrations as plugins: a plugin is a typed module in this repo (src/plugins/<id>/) that says which requests it may
 * make, which tools it offers, and which of them change something. Plugin code calls its API through `ToolCtx.http` and
 * maps what comes back to `Item`s; everything else (credentials, enforcing the endpoints, framing, approvals, which
 * chats get it, codemode, metering) is the host's (host.ts), so the rules hold whatever a plugin's code does.
 */

/** What a request or a tool does: reads, or changes something (a post, a reply), which always asks the user first. */
export type Effect = "read" | "write";

/**
 * A Worker secret by name (it must start with the plugin's id in capitals and "_": `X_CLIENT_ID`), or a sealed Settings
 * field, or both: the Worker secret when it is set, else the field (an app's keys pasted in Settings).
 */
export type SecretRef = { readonly env: string } | { readonly setting: string } | { readonly env: string; readonly setting: string };

/** Every outbound request a plugin may make. The host refuses anything not listed. */
export type Endpoint = {
	/** The host, exactly (no subdomains, no port): requests go to it over HTTPS on its default port only. */
	readonly host: string;
	readonly method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
	/**
	 * The path, as a pattern: `*` is one segment (or the rest of a segment, ending the pattern: `/search*` matches
	 * `/search` and `/search_by_date`), `**` any number of segments, `{me}` the signed-in account's own id only. Query
	 * strings are not matched.
	 */
	readonly path: string;
	readonly effect: Effect;
	/**
	 * One URL for many operations (GraphQL, JSON-RPC): which one runs is in the request's content, not its method and
	 * path, so the same checks would pass a change. Such an endpoint is a read only with `readOnly`.
	 */
	readonly shared?: boolean;
	/**
	 * For a read endpoint that is shared, or isn't GET or HEAD: whether this request only reads. The host asks before
	 * attaching credentials and refuses a request it doesn't pass; without it the registry refuses the plugin.
	 */
	readOnly?(url: URL, body: string | undefined): boolean;
	/**
	 * Estimated USD for the requests to it that brought `items` items, under the plugin's `settings` (a price can depend
	 * on one): an estimate for the meter, never billing.
	 */
	cost?(res: { readonly items: number; readonly settings: Readonly<Record<string, unknown>> }): number;
};

/** One field of a plugin's settings: `options` are an enum's choices; a list is of strings. */
export type SettingField = {
	readonly type: "string" | "number" | "boolean" | "enum" | "secret" | "list";
	readonly label: string;
	readonly help?: string;
	readonly default?: unknown;
	readonly options?: readonly string[];
	/**
	 * For a boolean the user answers once, right after signing in, rather than a switch: the question, where `{handle}`
	 * is the account signed in ("Did you create this X app with {handle}?"). Settings asks it until it is answered.
	 */
	readonly ask?: string;
};

/** How the host signs a plugin's requests. Plugins never run auth code: each kind is the host's. */
export type AuthSpec =
	| { readonly kind: "none" }
	| { readonly kind: "api-key"; readonly fields: Readonly<Record<string, SecretRef>>; apply(headers: Headers, secrets: Readonly<Record<string, string>>): void }
	| { readonly kind: "oauth1"; readonly consumerKey: SecretRef; readonly consumerSecret: SecretRef; readonly token: SecretRef; readonly tokenSecret: SecretRef }
	| {
			readonly kind: "oauth2";
			readonly pkce: boolean;
			readonly authorizeUrl: string;
			readonly tokenUrl: string;
			readonly revokeUrl?: string;
			readonly clientId: SecretRef;
			readonly clientSecret?: SecretRef;
			readonly clientAuth: "basic" | "body";
			/** Write scopes are asked for only once the user turns writes on. */
			readonly scopes: { readonly read: readonly string[]; readonly write: readonly string[] };
			/** Extra authorize parameters (Reddit's `duration: "permanent"`). */
			readonly extraAuthorize?: Readonly<Record<string, string>>;
			/** Refresh tokens are single-use (X's): the previous access token is kept until it expires. */
			readonly rotatingRefresh: boolean;
	  }
	| { readonly kind: "custom"; readonly id: "github-app" | "atproto-dpop" };

/** One thing a plugin read (a post, a comment, a story): the host renders and frames these. */
export type Item = {
	readonly id: string;
	readonly url?: string;
	readonly author?: string;
	/** When it was written, ms since the epoch. */
	readonly at?: number;
	readonly title?: string;
	readonly text: string;
	readonly meta?: Readonly<Record<string, string | number>>;
};

/** What a plugin's code gets for one tool call: its only way out. */
export interface ToolCtx {
	/** fetch, enforced: declared endpoints only, of the tool's effect; credentials and the User-Agent added by the host. */
	http(url: string, init?: RequestInit): Promise<Response>;
	readonly settings: Readonly<Record<string, unknown>>;
	/** Kept at most a day (`ttlMs`, default an hour), then dropped. */
	readonly cache: { get<T>(key: string): T | undefined; put(key: string, value: unknown, ttlMs?: number): void };
	readonly conversationId: string;
	/** The dedicated agent the call works for, if any. */
	readonly agentId?: string;
	/** The signed-in account's own id, which `{me}` in an endpoint's path matches; unset while unknown (and in `status`). */
	readonly me?: string;
}

/** What a tool's code gives back: items or text (framed by the host as other people's words), or why it refused. */
export type ToolOutput = { readonly items?: readonly Item[]; readonly text?: string; readonly refused?: string };

export interface PluginTool<A extends TSchema = TSchema> {
	/** Starts with "<plugin id>_". */
	readonly name: string;
	readonly description: string;
	readonly parameters: A;
	readonly effect: Effect;
	/**
	 * For a read: it sends the model's own words out (a search's query), so in a run already marked untrusted by what an
	 * integration returned it asks first (src/approvals/approvals.ts `untrustedCall`): text read there can't have Main
	 * put something private into a query unseen.
	 */
	readonly sendsText?: boolean;
	/** Requests to write endpoints one approved call may make (default 1). */
	readonly writes?: number;
	/**
	 * A write's card: a short label, and a note; the host adds the account it acts as and every argument in full (the
	 * card's Exact request). Required for a write. `lead`: what the card leads with instead, given what `precheck`
	 * quoted (the host adds the quote and the precheck's notes).
	 */
	readonly approval?: {
		what(args: Static<A>): string;
		note?(args: Static<A>): string | undefined;
		lead?(args: Static<A>, quote: Quote | undefined): Omit<CardLead, "quote" | "notes">;
		/** Whether a dedicated agent may be always allowed this tool (default false: every call asks). */
		readonly grantable?: boolean;
	};
	/**
	 * For a write: what is looked up before its card is shown, through read endpoints only, once per call (its spend
	 * counted, also if the user then denies it). `refused`: why the provider would refuse it, so no card is shown and the
	 * tool's handoff link is given instead; else what the card quotes of what it answers, and notes for under its cost.
	 * What it read may be kept in `ctx.cache` for `execute` to check again without a second read.
	 */
	precheck?(args: Static<A>, ctx: ToolCtx): Promise<Precheck>;
	/**
	 * Overrides the endpoints' estimate when the price depends on the arguments: `items`, the items it gave back;
	 * `writes`, the changes that went out (none when it refused before sending one); `reads`, the read endpoints it
	 * reached (a precheck's request, or a call's that found nothing kept).
	 */
	cost?(args: Static<A>, res: { readonly items: number; readonly writes: number; readonly reads: number }): number;
	/**
	 * A link to do it by hand on the provider's own site. A write's (its compose page) is given when it can't be done here:
	 * posting off, the sign-in without the write scope, or the plugin's own refusal. A read's (the thread a draft answers)
	 * is given with its result, after the frame. Shown only when it is HTTPS to one of `links`.
	 */
	handoff?(args: Static<A>): string | undefined;
	execute(args: Static<A>, ctx: ToolCtx): Promise<ToolOutput>;
}

/** Other people's words a write answers, for its card: who wrote them ("@alice"), the words as plain text, and a link. */
export type Quote = { readonly author: string; readonly text: string; readonly url?: string };

/** What a write's `precheck` found: why it can't go out, or what its card quotes and notes. */
export type Precheck = { readonly refused?: string; readonly quote?: Quote; readonly notes?: readonly string[] };

/**
 * What a write's card leads with, before its Exact request (every argument in full): the words that go out, whole;
 * what they answer, quoted; what it costs (`warn` when far more than usual, a post with a link); notes under that; and
 * what Change it puts in the composer of the chat that asked, once it has denied the card. `short` is what a
 * notification says the agent wants to do ("reply to @alice").
 */
export type CardLead = {
	readonly text: string;
	readonly short: string;
	readonly quote?: Quote;
	readonly cost?: string;
	readonly warn?: boolean;
	readonly notes?: readonly string[];
	readonly change?: string;
};

/** Types a tool: its arguments from `parameters`, as pi-durable's `defineTool` does. */
export function pluginTool<A extends TSchema>(tool: PluginTool<A>): PluginTool {
	return tool as unknown as PluginTool;
}

/**
 * Something a scheduled check watches for free (src/jobs/gate.ts): no model is asked until it finds new items. `read`
 * gets the parameters the job set (checked against `params` first) and the cursor its last good check left, and gives
 * back what is newer than it with the cursor to keep; the host hashes the items' ids, so a score or a count that moved
 * wakes nothing. It reads through a read-only `ctx`, like a read tool.
 */
export interface Watch<P extends TSchema = TSchema> {
	/** `^[a-z][a-z0-9_]{0,31}$`, unique in its plugin. */
	readonly name: string;
	readonly description: string;
	readonly params: P;
	/** How often it may be checked at most, in minutes: at least the jobs' floor for a watch (15). */
	readonly minEveryMinutes: number;
	read(params: Static<P>, cursor: string | undefined, ctx: ToolCtx): Promise<{ readonly items: readonly Item[]; readonly cursor?: string }>;
}

/** Types a watch: its parameters from `params`. */
export function pluginWatch<P extends TSchema>(watch: Watch<P>): Watch {
	return watch as unknown as Watch;
}

export interface Plugin {
	/** `^[a-z][a-z0-9]{0,15}$` (X's is `x`); also its extension's name, which agents pick it by. */
	readonly id: string;
	readonly displayName: string;
	/** What it gives, for the model: Main's and its agent's prompts. */
	readonly summary: string;
	/** What it gives, for people: its row in Settings, one sentence. */
	readonly tagline?: string;
	/**
	 * What it reads is the user's own (their mail), not what strangers post. Main only, where reading it marks the run
	 * untrusted: never the shared Scout, its own agent, or a dedicated agent, since a scout's profile keeps private data
	 * out of reach of what it reads, and its searches and page fetches go out unasked.
	 */
	readonly private?: boolean;
	readonly endpoints: readonly Endpoint[];
	/** Hosts whose links may be shown on cards. */
	readonly links: readonly string[];
	userAgent?(settings: Readonly<Record<string, unknown>>): string;
	readonly auth: AuthSpec;
	/**
	 * What the user sets in Settings → Connectors, by key: a `secret` is sealed and never shown again (an auth field's
	 * `{setting}` names one); a boolean `writes`, when declared, says whether its writes may run at all (while it is off
	 * they are refused before any card) and whether signing in asks for the write scopes too.
	 */
	readonly settings?: Readonly<Record<string, SettingField>>;
	readonly tools: readonly PluginTool[];
	/** What a scheduled check can watch through it (src/jobs/gate.ts). */
	readonly watches?: readonly Watch[];
	/**
	 * Across its tools and watches: requests a minute at most, the provider's own count from its response headers, and
	 * a daily spend stop in USD: once the day's estimated spend (its endpoints' and tools' `cost`, UTC days) reaches it,
	 * every request is refused until the next day. A safety cut-off on an estimate, not accounting.
	 */
	readonly limits?: { readonly perMinute?: number; readonly dailyUsd?: number; fromHeaders?(headers: Headers): { readonly remaining: number; readonly resetAt: number } | undefined };
	/**
	 * For one that signs in with the user's own app (OAuth 2): Settings' checklist for making it. `console`, the
	 * provider's developer console (HTTPS); `create`, what to make there; `signIn`, how to turn on sign-in for it, before
	 * the callback and website to paste; `spendLimit`, where to set a hard spending limit, linked under its spend.
	 */
	readonly setup?: { readonly console: string; readonly create: string; readonly signIn: string; readonly spendLimit?: string };
	/**
	 * Whether its credentials work, asked through a read-only `ctx` once the user signs in or connects (and again from
	 * Settings): `me` is the signed-in account's own id, which `{me}` in an endpoint's path then matches, and `handle`
	 * what Settings and cards call it ("@pi_term"). `sunset`: when the provider ends this access, for a banner. A plugin
	 * that needs no sign-in is asked each time Settings lists it, and what it says (a sunset, or with `ok: false` why it
	 * can't do more) is shown as it is: whether it is offered doesn't depend on it.
	 */
	status?(ctx: ToolCtx): Promise<PluginStatus>;
}

/** What a plugin's `status` says of its access. */
export type PluginStatus = { readonly ok: boolean; readonly reason?: string; readonly sunset?: string; readonly me?: string; readonly handle?: string };

/** How a plugin tool may run, as the user set it: reads run unasked by default, writes always ask. Settings only tighten. */
export type ToolSetting = "auto" | "ask" | "off";

/** What approvals need of a plugin tool's call (src/approvals/approvals.ts). */
export type PluginCall = {
	/** The plugin's id: a sign-out or a new account drops its cards. */
	readonly plugin: string;
	readonly effect: Effect;
	readonly setting: ToolSetting;
	/** A read that sends the model's own words out (`PluginTool.sendsText`). */
	readonly sendsText?: boolean;
	/**
	 * The card, built by the host: the label and the account it acts as, then every argument in full; for a write whose
	 * tool gives one, what it leads with, with what `precheck` found.
	 */
	card(args: Record<string, unknown>, checked?: Precheck): { readonly what: string; readonly detail: string; readonly lead?: CardLead };
	/** What "Always allow for <agent>" would grant, for a tool that may be always allowed. */
	readonly grant?: { readonly key: string; readonly label: string };
	/**
	 * A write's sign-in now, `<generation>:<account id>`: what its approval covers (hashed with the call), checked again
	 * once approved and before anything is sent. Unset for a plugin that needs no sign-in.
	 */
	readonly binding?: string;
	/** Why this write can't run at all now (posting off, not signed in to write), with its handoff link: no card is shown. */
	refused?(args: Record<string, unknown>): string | undefined;
	/**
	 * For a write, just before its card would be shown: the daily spend stop, then the tool's own `precheck`. `refused`
	 * (with its handoff link): no card is shown. Else what `card` is given. `conversationId`: the chat that asks, whose
	 * run a refusal quoting the API marks untrusted (`PluginHostDeps.readIn`).
	 */
	precheck?(args: Record<string, unknown>, signal?: AbortSignal, conversationId?: string): Promise<Precheck>;
};

/**
 * A notice from an integration in a chat (`pt.plugin-event`): pushed like a GitHub card, folded in the app, and kept from
 * memory but for its title. Its words are other people's; `url` is set only when its host is one of the plugin's `links`.
 */
export const PLUGIN_EVENT_KIND = "pt.plugin-event";
export type PluginEventData = { readonly plugin: string; readonly source: string; readonly title: string; readonly text: string; readonly url?: string; readonly at: number };
