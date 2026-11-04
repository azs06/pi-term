/**
 * Google's own remote MCP servers (Gmail, Calendar, Drive, …; Workspace Developer Preview), which sign in with OAuth
 * like any MCP server but differ in four ways this file and src/mcp/oauth.ts account for:
 *  - no dynamic client registration: the user makes an OAuth client in their own Google Cloud project and gives pi-term
 *    its ID and secret;
 *  - a refresh token comes only with `access_type=offline` (and `prompt=consent` to get a fresh one on every sign-in);
 *  - the RFC 8707 `resource` parameter is left out;
 *  - their protected-resource metadata lists every scope the server knows, full access included, so pi-term asks for
 *    the read-oriented ones named here instead of those.
 * https://developers.google.com/workspace/guides/configure-mcp-servers
 */

export type GoogleServer = {
	/** The connector's default name. */
	readonly name: string;
	readonly label: string;
	readonly url: string;
	/** What the sign-in asks for: reading, plus (Gmail, Drive) what the server's tools that create things need. */
	readonly scopes: readonly string[];
	/** Offered by default in Settings' Google form. */
	readonly default: boolean;
};

const API = "https://www.googleapis.com/auth";

export const GOOGLE_SERVERS: readonly GoogleServer[] = [
	// compose lets the server's create_draft make a draft; it has no tool that sends.
	{ name: "gmail", label: "Gmail (search, read, draft)", url: "https://gmailmcp.googleapis.com/mcp/v1", scopes: [`${API}/gmail.readonly`, `${API}/gmail.compose`], default: true },
	{ name: "calendar", label: "Calendar (read)", url: "https://calendarmcp.googleapis.com/mcp/v1", scopes: [`${API}/calendar.calendarlist.readonly`, `${API}/calendar.events.freebusy`, `${API}/calendar.events.readonly`], default: true },
	{ name: "drive", label: "Drive (search, read)", url: "https://drivemcp.googleapis.com/mcp/v1", scopes: [`${API}/drive.readonly`, `${API}/drive.file`], default: true },
	{ name: "docs", label: "Docs (read)", url: "https://docsmcp.googleapis.com/mcp/v1", scopes: [`${API}/drive.readonly`, `${API}/documents.readonly`], default: false },
	{ name: "sheets", label: "Sheets (read)", url: "https://sheetsmcp.googleapis.com/mcp/v1", scopes: [`${API}/drive.readonly`, `${API}/spreadsheets.readonly`], default: false },
	{ name: "people", label: "People (contacts, directory)", url: "https://people.googleapis.com/mcp/v1", scopes: [`${API}/contacts.readonly`, `${API}/directory.readonly`, `${API}/userinfo.profile`], default: false },
];

/** Whether an authorization or token endpoint is Google's (the issuer check in discovery stops others claiming it). */
export function isGoogleEndpoint(url: string): boolean {
	try {
		const { protocol, hostname } = new URL(url);
		return protocol === "https:" && (hostname === "accounts.google.com" || hostname === "oauth2.googleapis.com");
	} catch {
		return false;
	}
}

/** The scopes (space-separated) pi-term asks for at one of Google's MCP servers, if it knows the server. */
export function googleScope(serverUrl: string): string | undefined {
	return googleServer(serverUrl)?.scopes.join(" ");
}

/** One of Google's MCP servers by its URL, however the trailing slash or fragment was typed. */
export function googleServer(serverUrl: string): GoogleServer | undefined {
	try {
		const url = new URL(serverUrl);
		url.hash = "";
		const wanted = url.href.replace(/\/$/, "");
		return GOOGLE_SERVERS.find((s) => s.url === wanted);
	} catch {
		return undefined;
	}
}
