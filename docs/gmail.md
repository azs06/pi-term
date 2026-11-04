# Gmail

pi-term's Gmail integration (`src/plugins/gmail/`) reads your mailbox through the Gmail API as your own Google account.
It works for personal @gmail.com accounts and Workspace accounts alike. Google's remote MCP servers serve Workspace accounts only.

## Set up (once)

1. **Google Cloud project.** At <https://console.cloud.google.com>, create a project (or pick one) and enable the
   **Gmail API** (APIs & Services → Library).
2. **Audience.** Google Auth Platform → Audience: set the app to **In production**. In *Testing*, Google ends the
   sign-in after 7 days and Gmail shows **Sign in** again. Alternatively, stay in Testing and add your address as a test user.
   An app in production that Google hasn't verified shows an "unverified app" screen at sign-in. For your own account
   you go on through *Advanced*. `gmail.readonly` is one of Google's restricted scopes; whether a personal account can
   pass that screen for it hasn't been checked live yet (Testing with yourself as a test user works either way).
3. **Client.** Google Auth Platform → Clients → Create client → **Web application**. Add the redirect URI that Gmail's
   page in Settings shows (`<your pi-term URL>/plugins/gmail/oauth/callback`), and its website as an authorized
   JavaScript origin.
4. **Keys.** Paste the client ID and secret on Gmail's page in Settings → Connectors, or set the Worker secrets
   `GMAIL_CLIENT_ID` and `GMAIL_CLIENT_SECRET` (they win). They are kept sealed under `CONNECTORS_KEY`.
5. **Sign in** from the same page.

## What it can do

| Tool | Does | Asks first |
| --- | --- | --- |
| `gmail_search` | Gmail search syntax; sender, subject, date, labels, snippet per message | No (it marks the run untrusted) |
| `gmail_read` | A message, or its whole conversation (newest 20), as text; attachment names | No |
| `gmail_labels` | Your labels and Gmail's | No |
| `gmail_draft` | Saves a draft, or a reply in its conversation; off until **Allow drafts** | Yes, every time |
| watch `inbox` | Wakes a scheduled check on new inbox mail (every 15 minutes at most) | — |

- **Never sends.** The only write endpoint declared is `POST …/drafts`. `gmail.compose`, asked for only once drafts
  are allowed, would let a token send, but the host refuses any request the plugin didn't declare.
- **Main only.** Your mail is private, so no scout or dedicated agent can be given Gmail: a scout's searches and page
  fetches go out unasked. In Main, a run that has read mail asks before anything outward. A scheduled job gated on the
  `inbox` watch is untrusted from the start of each run, and can't ask, so nothing outward runs there.
- **Scopes:** `gmail.readonly`, plus `gmail.compose` once drafts are allowed (sign in again after turning it on).
- **Sign out** forgets the tokens, then asks Google to revoke them. That removes pi-term's access in your Google account.
