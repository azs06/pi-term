# Google connectors (Gmail, Calendar, Drive)

pi-term reaches Google through Google's own remote MCP servers, one per product, as ordinary connectors
(`src/mcp/`): there is no Gmail or Calendar API code in pi-term. The servers are in the
[Google Workspace Developer Preview](https://developers.google.com/workspace/preview); the Google account or
organisation may need to be enrolled before they answer.
Reference: <https://developers.google.com/workspace/guides/configure-mcp-servers>.

| Connector | MCP URL | Scopes pi-term asks for |
| --- | --- | --- |
| `gmail` | `https://gmailmcp.googleapis.com/mcp/v1` | `gmail.readonly`, `gmail.compose` |
| `calendar` | `https://calendarmcp.googleapis.com/mcp/v1` | `calendar.calendarlist.readonly`, `calendar.events.freebusy`, `calendar.events.readonly` |
| `drive` | `https://drivemcp.googleapis.com/mcp/v1` | `drive.readonly`, `drive.file` |
| `docs`, `sheets`, `people` (off by default) | `docsmcp`, `sheetsmcp`, `people` `.googleapis.com/mcp/v1` | read-only: `drive.readonly` + `documents.readonly` / `spreadsheets.readonly`; `contacts.readonly`, `directory.readonly`, `userinfo.profile` |

The scope table is `src/mcp/google.ts`. Google's protected-resource metadata lists every scope a server knows, full
mailbox access (`https://mail.google.com/`) among them, so pi-term never asks for "what the server advertises" at a
Google server; one not in the table is refused unless a scope is given.

## Setup (once)

1. **Google Cloud project.** Create or pick one. Enable the product APIs (Gmail, Calendar, Drive) and their MCP APIs:

   ```sh
   gcloud services enable gmail.googleapis.com calendar-json.googleapis.com drive.googleapis.com \
     gmailmcp.googleapis.com calendarmcp.googleapis.com drivemcp.googleapis.com --project=PROJECT_ID
   ```

2. **Consent screen** (Google Auth Platform → Branding / Audience / Data Access). Choose Internal if you have a
   Workspace organisation, else External. Add the scopes above under Data Access.
   **Audience → Publish app → "In production".** An External app left in *Testing* has its refresh tokens expire after
   7 days, and pi-term would ask you to sign in again every week. (Personal use of your own account needs no Google
   verification review; you'll see an "unverified app" warning once, under Advanced.)
3. **OAuth client** (Google Auth Platform → Clients → Create client). Type **Web application**. Add the redirect URI
   shown in Settings → Connectors → Add Google (it is `<your pi-term URL>/connector-callback`, `PUBLIC_URL` when set).
   Tick **Use this client for an AI-powered agent**; Google rejects the MCP servers' requests from clients without it.
   Copy the client ID and secret.
4. **pi-term.** The Worker needs the `CONNECTORS_KEY` secret (it seals the tokens and the client secret). In Settings →
   Connectors → **Add Google**, tick the servers, paste the ID and secret, and press Connect Google. Google's sign-in
   page opens for each server in turn; pi-term saves each connector as it comes back.

The same works for any other server without dynamic client registration: Add a connector → *OAuth client* (advanced).

## How it differs from other connectors

- The client is the user's own (`ManualClient` in `src/mcp/store.ts`), sealed with the connector under `client:<name>`.
- Authorization URL: `access_type=offline` and `prompt=consent` (a refresh token only comes with those), no `resource`
  parameter (RFC 8707; also left out of the code exchange and refresh requests). These apply only to
  `accounts.google.com` / `oauth2.googleapis.com` (`isGoogleEndpoint`); every other server is unchanged.
- The servers answer `initialize` and `tools/list` without a token, so there is no 401 to start a sign-in from: the form
  asks for the sign-in directly.
- A refresh token Google no longer accepts (`invalid_grant`: revoked, a Testing-mode app after 7 days, a changed
  password with Gmail scopes) shows **Sign in** on the connector again.

## Read-oriented by default

Reading runs unasked (`search_threads`, `get_thread`, `list_events`, `search_files`, … carry `readOnlyHint`). Of the
tools that change something, only those the scopes cover remain, and they ask first like any connector tool: Gmail's
`create_draft`, Drive's `create_file` and `copy_file` (`writes` in `src/mcp/google.ts`). The rest (labels, trash and
spam, `create_event` / `update_event` / `delete_event` / `respond_to_event`, Docs' and Sheets' updates) would only
fail at Google, so they are refused before any approval card, also when Settings say to run them unasked; Settings →
Connectors shows them as unavailable. `gmail.compose` is the scope Google documents for drafts; it would also let a
token send mail, but the Gmail server has no send tool, and one it adds later is refused until it is listed in
`writes`. A request can't choose other scopes for a Google server.

Mail, events and files are other people's text. The agent treats them as data, and a run that has read a connector
tool's result is untrusted from then on, as one that read an integration is: everything outward asks, also what Main
does unasked, such as fetching a page with a query string.

Signing out of one Google connector forgets its tokens but doesn't revoke them at Google while another connector is
signed in with the same OAuth client: Google's revocation ends the whole grant to that client, so the others would stop
too. To end them all, remove pi-term's access at <https://myaccount.google.com/permissions>.

## Not verified live

Tested against mocks of Google's endpoints, plus a real discovery and authorization-URL run (Google's metadata and
authorize page accept the parameters). Not run: a real consent, token exchange, refresh, or tool call with a Google
account. See the pull request for the list.
