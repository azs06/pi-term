<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
    <img src=".github/assets/logo-light.svg" alt="PiTerm" width="300">
  </picture>
</p>

<p align="center"><strong>A self-hosted personal agent running on your Cloudflare account.</strong></p>

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#security">Security</a> ·
  <a href="docs/README.md">Docs</a>
</p>

<p align="center">
  <a href="https://github.com/azs06/pi-term/actions/workflows/checks.yml"><img src="https://github.com/azs06/pi-term/actions/workflows/checks.yml/badge.svg" alt="Checks"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-dark.png">
    <img src=".github/assets/hero-light.png" alt="PiTerm's main chat on a desktop, with an approval card on a phone" width="100%">
  </picture>
</p>

PiTerm is a self-hosted personal agent built on [`@earendil-works/pi-durable`](https://earendil.com/posts/pi-durable/). It runs in a Cloudflare Durable Object backed by SQLite, keeps one continuous conversation across your phone, browser, and terminal, and runs tools in a Cloudflare Container out of the box.

If you want it to work on local files, pair a Mac, Linux, or WSL machine. While that machine is online, the agent can run tools in the folders you allow; when it goes offline, work continues in the cloud container.

## What it does

- **Continuous memory**: The main chat doesn't reset. An [OptChat](docs/memory.md) summary tree keeps older history accessible, and you can edit or delete memories directly.
- **Durable execution**: Runs resume after crashes or Durable Object evictions, so nothing depends on a laptop staying open ([architecture](docs/architecture.md)).
- **Sandbox and machines**: Tools run in the cloud by default, with a persistent [sandbox](docs/cloud-machine.md) for steps that need one, or on your own [machines](docs/runner.md), inside the folders you allow.
- **Agents, threads, and schedules**: Create dedicated agents and side threads, or set up scheduled jobs, reminders, and live tickers ([chats and agents](docs/chats-and-agents.md), [automation](docs/automation.md)).
- **GitHub projects and small apps**: Works in your repos through a GitHub App and tracks the PRs it opens ([files and projects](docs/files-and-projects.md)). Can also build and host private or public pages, trackers, and dashboards ([apps](docs/apps.md)).
- **Integrations**: Connects to remote MCP servers, built-in plugins, Telegram, and email ([integrations](docs/integrations.md)).

## Screenshots

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset=".github/assets/shot-projects-dark.png">
        <img src=".github/assets/shot-projects-light.png" alt="A project with its branch, changes and pull requests" width="100%">
      </picture>
      <br><b>Projects and pull requests</b> — Repo branches, diffs, and PRs opened by the agent.
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset=".github/assets/shot-today-dark.png">
        <img src=".github/assets/shot-today-light.png" alt="The Today view with reminders and scheduled jobs" width="100%">
      </picture>
      <br><b>Today</b> — Upcoming reminders and scheduled job reports.
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset=".github/assets/shot-artifacts-dark.png">
        <img src=".github/assets/shot-artifacts-light.png" alt="The Artifacts view with hosted apps and shared files" width="100%">
      </picture>
      <br><b>Artifacts</b> — Hosted apps and shared files in one place.
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset=".github/assets/shot-usage-dark.png">
        <img src=".github/assets/shot-usage-light.png" alt="The Usage view with cost per day and per model" width="100%">
      </picture>
      <br><b>Usage</b> — Daily and per-call model costs.
    </td>
  </tr>
</table>

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/architecture-dark.png">
    <img src=".github/assets/architecture-light.png" alt="Clients on the left, the Worker and Durable Object in the middle, machines on the right" width="100%">
  </picture>
</p>

A Cloudflare Worker routes requests to a single Durable Object, which stores the transcript, memory, jobs, and usage in SQLite and uses alarms to keep long runs going. The Worker calls [model providers](docs/models.md) directly with its own API keys, so the agent can reply even when none of your machines are online.

Tools run either in a Cloudflare Container or on a paired [machine](docs/machines.md). Machines connect outbound over WebSocket, so you don't need to open any inbound ports. Shared files, hosted apps, and persistent container files live in R2. The web app and `pt` CLI speak the same protocol, with Telegram, email, and Web Push for notifications. See [docs/architecture.md](docs/architecture.md) for details.

## Quick start

> [!NOTE]
> PiTerm is self-hosted and has no installer. `wrangler.jsonc` is configured for the author's deployment, so you'll need to edit it before deploying. These steps haven't been tested on a fresh Cloudflare account.

**Prerequisites:**
- A Cloudflare account with Workers, Durable Objects, Containers, R2, and Zero Trust (Access)
- A domain on Cloudflare
- Node 24, and Docker to build the cloud container image (`npm run image`)
- A DeepSeek API key

**1. Clone and install**

```bash
git clone https://github.com/azs06/pi-term.git
cd pi-term && npm ci
```

**2. Update `wrangler.jsonc`**

| Setting | Change it to |
|---|---|
| `routes` and `PUBLIC_URL` | Your own domain |
| `r2_buckets` | An R2 bucket you created |
| Container `image` | Your own: `npm run image -- --force` builds it, pushes it, and writes its digest |
| `send_email` and `EMAIL_FROM` | Your sender address, or remove them |
| `APPS_URL` and `DEMOS_URL` | Remove them until you set up [hosted apps](docs/apps.md) |
| `TIMEZONE` | Your time zone (the default; Settings → General → Time zone changes it later, with no deploy) |

**3. Deploy and add secrets**

```bash
npm run image -- --force                    # first time: push the image to your own account
npx wrangler deploy
npx wrangler secret put PI_TERM_TOKEN       # bearer token, until Access is set up
openssl rand -base64 32 | npx wrangler secret put CONNECTORS_KEY   # encrypts the keys you set in Settings
```

Set the other keys in the app, with no deploy:

- **Settings → Models → API keys**: Anthropic, OpenAI, Google Gemini, DeepSeek (chat fallback and memory summaries), Mistral, OpenCode Go.
- **Settings → Connectors → Keys**: the Telegram bot (token, chat ID, webhook secret), Brave Search, and the image models' keys (OpenAI, Gemini, OpenRouter).

They are stored encrypted under `CONNECTORS_KEY`, never shown again, and left out of backups. A change takes effect once the agent is idle. Each can be a Worker secret of the same name instead (`npx wrangler secret put DEEPSEEK_API_KEY`); one set in Settings is used in place of it.

**4. Set up Cloudflare Access**

```bash
CF_ACCOUNT_ID=<account id> PI_TERM_HOST=<your domain> ALLOW_EMAIL=you@example.com node scripts/setup-access.ts
```

This script reads a Cloudflare API token from `~/.config/pi-term/cf-api-token` (see the script's header comment for required permissions). More in [docs/auth.md](docs/auth.md).

**5. Open your domain**

Sign in with your email. On mobile, use **Add to Home Screen** to install it as a web app.

<details>
<summary><b>Optional: pair a machine</b></summary>

Run this on the Mac, Linux, or WSL machine you want the agent to use:

```bash
PI_TERM_URL=https://<your domain> ./runner/install.sh --pair
```

This needs a checkout of this repo there. Once `pt` has a release, **Add machine** shows two commands that need none.

It prints a pairing code. Approve it in **Settings → Machines → Add machine**, give it a name, and choose Personal or Restricted. The runner starts automatically at login (`launchd` on macOS, a `systemd` user unit on Linux/WSL).

The agent can only access folders listed in `~/.config/pi-term/access.jsonc` on that machine.

Guides: [Runner](docs/runner.md) · [Linux and WSL](docs/runner-linux-wsl.md) · [Several machines](docs/machines.md)

</details>

Secrets, the two app-hosting Workers, and day-to-day deploys are covered in [docs/deployment.md](docs/deployment.md).

## Clients

| Client | Details |
|---|---|
| **Web app** | Open your domain on any device. Installable as a PWA on mobile, with streaming, voice notes, photos, steer/queue/stop controls, and Web Push. |
| **`pt` CLI** | Attach to any chat from a terminal, or send a one-off prompt and stream the response. |
| **Telegram and email** | Message the agent through your own Telegram bot, or have it email you reports. |

```bash
npm link                              # once, for a global `pt`
pt login https://<your domain>        # once: approve the code in Settings → Devices
pt                                    # attach to the main chat
pt send "what's on today?"            # one message, then exit
pt --chat Writer "draft the intro"    # talk to a dedicated agent
```

Neither `pt` nor the runner has a default Worker: `pt` goes to the one you logged in to, or `PI_TERM_URL`, and the runner to the one its machine is paired with. More in [docs/clients.md](docs/clients.md).

## Security

- **Authentication**: Cloudflare Access protects the hostname, and the Worker verifies the Access JWT itself ([docs/auth.md](docs/auth.md)).
- **Machine credentials and folder limits**: Each paired machine has its own revocable token and is marked Personal or Restricted. Allowed read/write paths live in `~/.config/pi-term/access.jsonc` on the machine itself, which the cloud side cannot edit.
- **Command sandboxing**: Local commands run under `sandbox-exec` on macOS, and `bubblewrap` with `pasta` (using a per-command network namespace) on Linux and WSL.
- **Approval prompts**: External or risky actions—deploys, publishing, posts, force pushes, pushes outside GitHub, and emails to other people—pause for your confirmation ([docs/approvals.md](docs/approvals.md)).
- **Local subscription relay**: ChatGPT subscription models are proxied through your machine's own `pi` login so those tokens never leave it.
- **Isolated app hosting**: Hosted apps and demos are served by separate Workers on their own hostnames.

> [!IMPORTANT]
> Approvals inspect command lines, so they're a safeguard rather than a hard security boundary. Read the [runner guide](docs/runner.md) before granting access to broad directories like `~`.

## Documentation

| Guide | Covers |
|---|---|
| [Models](docs/models.md) | Which model answers, fallbacks, and subscription relay |
| [Memory](docs/memory.md) | OptChat, forget and correct, standing instructions, skills |
| [Runner](docs/runner.md) · [Linux and WSL](docs/runner-linux-wsl.md) | Installing a runner, folder access, the sandbox, Claude Code delegation |
| [Sandbox](docs/cloud-machine.md) · [Machines](docs/machines.md) | The cloud sandbox and how chats move between places |
| [Chats and agents](docs/chats-and-agents.md) · [Automation](docs/automation.md) | Threads, helpers, the advisor, jobs, reminders, tickers |
| [Integrations](docs/integrations.md) · [Tools](docs/tools.md) | MCP connectors, plugins, Telegram, email, web search, browser, images |
| [Files and projects](docs/files-and-projects.md) · [Apps](docs/apps.md) | Shared files, projects, hosted apps, and demos |
| [Usage](docs/usage.md) · [HTTP API](docs/http-api.md) | The cost ledger and HTTP routes |

Design notes: [threads](docs/threads.md) · [multi-device](docs/multi-device.md) · [cloud sandbox](docs/cloud-sandbox.md) · [coding sessions](docs/coding-sessions.md) · [GitHub App](docs/github-app.md) · [agent evals](docs/agent-eval.md) · [compactor eval](docs/compactor-eval.md)

**[All docs →](docs/README.md)**

## Development

```bash
npm test             # Worker tests in workerd, then runner Node tests
npm run typecheck
npm run dev          # local Worker at http://localhost:8787 (bearer token: `dev`)
npm run eval         # run end-to-end eval scenarios against real models
```

`npm run dev` runs the Worker locally with containers disabled. Model calls still go to the providers whose keys are in `.dev.vars`, so they cost money.

Every pull request runs `typecheck` and tests in GitHub Actions. More in [docs/development.md](docs/development.md) and [docs/deployment.md](docs/deployment.md).

## Credits

Built on [pi-durable](https://earendil.com/posts/pi-durable/) and the `pi` agent packages from Earendil. Memory compaction follows the [OptChat](https://gist.github.com/VictorTaelin/91837951a5ce5b38f341ec1ba1df6449) design.

## License

MIT. See [LICENSE](LICENSE).
