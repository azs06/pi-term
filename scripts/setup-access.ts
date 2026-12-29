#!/usr/bin/env node
/**
 * Puts Cloudflare Access in front of the pi-term Worker. Idempotent: re-running finds what exists and reuses it.
 *
 *   1. reads the Zero Trust organization (team domain); Zero Trust must already be enabled on the account
 *   2. makes sure email one-time PIN login exists
 *   3. creates the Access app for the Worker's hostname: only ALLOW_EMAIL may sign in; the `pt` service token may too
 *   4. creates a bypass app for /runner (runners authenticate with their own per-runner credential)
 *   5. creates a bypass app for /s (public links to files the user chose to share; anyone with the link)
 *   6. creates a bypass app for /cli (`pt login`: each login has its own token, checked by the Worker)
 *   7. stores ACCESS_TEAM_DOMAIN and ACCESS_AUD as Worker secrets, which switches the Worker to Access mode
 *
 * Needs an API token with Account permissions: Access: Apps and Policies (Edit), Access: Service Tokens (Edit),
 * Access: Organizations, Identity Providers, and Groups (Edit). Read from ~/.config/pi-term/cf-api-token.
 *
 *   PI_TERM_HOST=pi.example.com ALLOW_EMAIL=you@example.com node scripts/setup-access.ts
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const stateDir = join(homedir(), ".config/pi-term");
const apiToken = readFileSync(join(stateDir, "cf-api-token"), "utf8").trim();
const accountId = process.env.CF_ACCOUNT_ID ?? "7eb1725719fe2a0929ed794b456cb480";
const hostname = process.env.PI_TERM_HOST ?? "";
if (hostname === "") throw new Error("set PI_TERM_HOST to your PiTerm's hostname, such as pi.example.com");
const allowEmail = process.env.ALLOW_EMAIL;
if (!allowEmail) throw new Error("set ALLOW_EMAIL to the address allowed to sign in");

const APP_NAME = "pi-term";
const BYPASS_NAME = "pi-term runners";
const SHARED_NAME = "pi-term shared files";
const CLI_NAME = "pi-term CLI logins";
const SERVICE_TOKEN_NAME = "pi-term cli";
const serviceTokenPath = join(stateDir, "access-service-token.json");

async function cf<T>(method: string, path: string, body?: unknown): Promise<T> {
	return (await cfPage<T>(method, path, body)).result;
}

async function cfPage<T>(method: string, path: string, body?: unknown): Promise<{ result: T; result_info?: { total_pages?: number } }> {
	const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}${path}`, {
		method,
		headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await response.text();
	let json: { success: boolean; result: T; result_info?: { total_pages?: number }; errors: { code: number; message: string }[] };
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error(`${method} ${path}: HTTP ${response.status}, not JSON: ${text.slice(0, 200)}`);
	}
	if (!json.success) throw new Error(`${method} ${path}: ${json.errors.map((e) => `${e.code} ${e.message}`).join("; ")}`);
	return json;
}

/** Every item of a paginated list; finding something by name must not miss it on a later page. */
async function cfList<T>(path: string): Promise<T[]> {
	const items: T[] = [];
	for (let page = 1; ; page++) {
		const { result, result_info } = await cfPage<T[]>("GET", `${path}?page=${page}&per_page=100`);
		items.push(...result);
		if (result.length === 0 || page >= (result_info?.total_pages ?? 1)) return items;
	}
}

type App = { id: string; aud: string; name: string; domain: string };
type Rule = Record<string, unknown>;
type Policy = { id: string; name: string; decision: string; include: Rule[]; exclude?: Rule[]; require?: Rule[] };

async function ensureApp(name: string, domain: string, extra: Record<string, unknown>): Promise<App> {
	const apps = await cfList<App>("/access/apps");
	const existing = apps.find((app) => app.name === name);
	const body = { name, domain, type: "self_hosted", app_launcher_visible: false, ...extra };
	if (existing) return cf<App>("PUT", `/access/apps/${existing.id}`, body);
	return cf<App>("POST", "/access/apps", body);
}

/** Key order does not matter to Access, so compare rules with sorted keys. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
		return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

/** What differs between an existing policy and the one wanted, or nothing when they grant the same access. */
function policyDrift(existing: Policy, wanted: { decision: string; include: Rule[] }): string[] {
	const drift: string[] = [];
	if (existing.decision !== wanted.decision) drift.push(`decision is "${existing.decision}", not "${wanted.decision}"`);
	if (canonical(existing.include) !== canonical(wanted.include)) drift.push("its include rules differ");
	if ((existing.exclude ?? []).length > 0) drift.push("it has exclude rules");
	if ((existing.require ?? []).length > 0) drift.push("it has require rules");
	return drift;
}

/**
 * A reusable (account-level) policy, found by name or created. A policy found by name grants whatever it contains, so
 * its contents are checked: one that matches is used as is (a policy made by hand in the dashboard works even with a
 * token that cannot write policies), and one that differs is rewritten, or the setup stops.
 */
async function ensurePolicy(name: string, wanted: { decision: string; include: Rule[] }): Promise<string> {
	const policies = await cfList<Policy>("/access/policies");
	const existing = policies.find((policy) => policy.name === name);
	const hint = `Give the API token "Access: Apps and Policies" Edit, or fix the policy by hand in Zero Trust → Access → Policies.`;
	if (existing) {
		const drift = policyDrift(existing, wanted);
		if (drift.length === 0) return existing.id;
		try {
			await cf<Policy>("PUT", `/access/policies/${existing.id}`, { name, ...wanted, exclude: [], require: [] });
		} catch (error) {
			throw new Error(
				`the Access policy "${name}" is not what PiTerm needs (${drift.join("; ")}) and could not be updated ` +
					`(${error instanceof Error ? error.message : error}). ${hint}`,
				{ cause: error },
			);
		}
		console.log(`policy "${name}": updated (${drift.join("; ")})`);
		return existing.id;
	}
	try {
		return (await cf<Policy>("POST", "/access/policies", { name, ...wanted })).id;
	} catch (error) {
		throw new Error(`could not create the Access policy "${name}" (${error instanceof Error ? error.message : error}). ${hint}`, { cause: error });
	}
}

async function main(): Promise<void> {
	const org = await cf<{ auth_domain?: string; name?: string }>("GET", "/access/organizations").catch((error) => {
		throw new Error(`Zero Trust is not set up on this account (${error.message}). Enable it at https://one.dash.cloudflare.com first.`);
	});
	const teamDomain = org.auth_domain;
	if (!teamDomain) throw new Error("the Zero Trust organization has no team domain yet; finish onboarding at https://one.dash.cloudflare.com");
	console.log(`team domain: ${teamDomain}`);

	const idps = await cf<{ id: string; type: string }[]>("GET", "/access/identity_providers");
	let otp = idps.find((idp) => idp.type === "onetimepin");
	if (!otp) otp = await cf<{ id: string; type: string }>("POST", "/access/identity_providers", { name: "One-time PIN", type: "onetimepin", config: {} });
	console.log("login: email one-time PIN");

	// A service token's secret is only returned at creation, so keep it.
	const tokens = await cfList<{ id: string; name: string; client_id: string }>("/access/service_tokens");
	let service = tokens.find((token) => token.name === SERVICE_TOKEN_NAME);
	if (!service || !existsSync(serviceTokenPath)) {
		if (service) await cf("DELETE", `/access/service_tokens/${service.id}`);
		const created = await cf<{ id: string; client_id: string; client_secret: string; name: string }>("POST", "/access/service_tokens", {
			name: SERVICE_TOKEN_NAME,
			duration: "8760h",
		});
		writeFileSync(serviceTokenPath, JSON.stringify({ clientId: created.client_id, clientSecret: created.client_secret, url: `https://${hostname}` }, null, 2), { mode: 0o600 });
		service = created;
		console.log(`service token: created, saved to ${serviceTokenPath}`);
	} else console.log("service token: exists");

	const owner = await ensurePolicy("pi-term owner", { decision: "allow", include: [{ email: { email: allowEmail } }] });
	const cli = await ensurePolicy("pi-term service token", { decision: "non_identity", include: [{ service_token: { token_id: service.id } }] });
	const app = await ensureApp(APP_NAME, hostname, {
		policies: [
			{ id: owner, precedence: 1 },
			{ id: cli, precedence: 2 },
		],
		session_duration: "720h",
		allowed_idps: [otp.id],
		auto_redirect_to_identity: true,
		// Let the WebSocket upgrade and fetches from the page carry the Access cookie.
		same_site_cookie_attribute: "lax",
		http_only_cookie_attribute: true,
	});
	console.log(`app: ${app.name} on ${app.domain} (aud ${app.aud})`);

	// Runners connect to /runner with their own credentials. A bypass lets them through without Access; if the
	// account cannot have a path-scoped app on this hostname, runners also present the service token, which works too.
	try {
		const everyone = await ensurePolicy("pi-term runners bypass", { decision: "bypass", include: [{ everyone: {} }] });
		const bypass = await ensureApp(BYPASS_NAME, `${hostname}/runner`, { session_duration: "24h", policies: [{ id: everyone, precedence: 1 }] });
		console.log(`bypass: ${bypass.domain}`);
	} catch (error) {
		console.log(`bypass: not created (${error instanceof Error ? error.message : error}); runners will use the service token`);
	}

	// Public file links (/s/<id>/<name>) open for anyone; the Worker serves one only while the user has made it public.
	try {
		const everyone = await ensurePolicy("pi-term runners bypass", { decision: "bypass", include: [{ everyone: {} }] });
		const shared = await ensureApp(SHARED_NAME, `${hostname}/s`, { session_duration: "24h", policies: [{ id: everyone, precedence: 1 }] });
		console.log(`public file links: ${shared.domain}`);
	} catch (error) {
		console.log(`public file links: bypass not created (${error instanceof Error ? error.message : error}); public links will ask for sign-in`);
	}

	// pt with a CLI login (src/cli-auth.ts). A path covers what is below it, not /client or /cli-logins, which stay behind Access.
	try {
		const everyone = await ensurePolicy("pi-term runners bypass", { decision: "bypass", include: [{ everyone: {} }] });
		const cliLogins = await ensureApp(CLI_NAME, `${hostname}/cli`, { session_duration: "24h", policies: [{ id: everyone, precedence: 1 }] });
		console.log(`CLI logins: ${cliLogins.domain}`);
	} catch (error) {
		console.log(`CLI logins: bypass not created (${error instanceof Error ? error.message : error}); pt login won't work until it is`);
	}

	for (const [name, value] of [
		["ACCESS_TEAM_DOMAIN", teamDomain],
		["ACCESS_AUD", app.aud],
	]) {
		execFileSync("npx", ["wrangler", "secret", "put", name], { input: value, stdio: ["pipe", "inherit", "inherit"] });
	}

	// Prove it works through Access before trusting it; the bearer token is already dead at this point.
	const saved = JSON.parse(readFileSync(serviceTokenPath, "utf8"));
	const headers = { "cf-access-client-id": saved.clientId, "cf-access-client-secret": saved.clientSecret };
	let identity: unknown;
	for (let attempt = 0; attempt < 12 && identity === undefined; attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 5_000)); // secrets and Access config take a moment to apply
		const response = await fetch(`https://${hostname}/whoami`, { headers, redirect: "manual" }).catch(() => undefined);
		if (response?.ok) {
			const body = (await response.json()) as { identity?: { kind?: string }; access?: boolean };
			if (body.access && body.identity?.kind === "service") identity = body.identity;
		}
	}
	if (identity === undefined) {
		console.error("Access check failed: /whoami did not accept the service token. Rolling back to the bearer token.");
		for (const name of ["ACCESS_TEAM_DOMAIN", "ACCESS_AUD"]) execFileSync("npx", ["wrangler", "secret", "delete", name], { input: "y\n", stdio: ["pipe", "inherit", "inherit"] });
		process.exit(1);
	}
	console.log(`verified: /whoami accepts the service token through Access`);
	console.log("Worker now requires Cloudflare Access. To undo: npx wrangler secret delete ACCESS_AUD && npx wrangler secret delete ACCESS_TEAM_DOMAIN");
}

main().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
