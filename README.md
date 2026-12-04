<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
    <img src=".github/assets/logo-light.svg" alt="PiTerm" width="300">
  </picture>
</p>

<p align="center"><strong>Your always-on personal agent, on your own Cloudflare account.</strong></p>

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> ·
  <a href="#how-it-fits-together">Architecture</a> ·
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

## What is PiTerm

PiTerm is a personal assistant that never sleeps. Its brain lives in a Cloudflare Durable Object with SQLite, keeps one endless conversation, and answers from your phone, the web or a terminal, using cloud models and a cloud sandbox out of the box.

Pair your Mac, Linux or WSL machine and the agent works there too, in the folders you grant, while that machine is awake. When it sleeps, the work carries on in the cloud.

Built on [`@earendil-works/pi-durable`](https://earendil.com/posts/pi-durable/).

## Highlights

- **Always on.** Runs resume after a crash or eviction, and nothing depends on a laptop staying open. [Architecture](docs/architecture.md)
- **One endless memory.** The main chat never resets: an [OptChat](docs/memory.md) summary tree keeps the whole history in view, and you can make it forget or correct a line.
- **Phone first.** An installable web app with streaming answers, steer, queue and stop, voice notes, photos and Web Push. [Clients](docs/clients.md)
- **A cloud machine by default.** Tools run in the agent's own container, which keeps its files between starts. [Cloud machine](docs/cloud-machine.md)
- **Your machines, when you want them.** Paired machines run tools inside a sandbox, limited to the folders you list. [Runner](docs/runner.md)
- **Asks before acting outward.** Deploys, publishing, posts, risky pushes and mail to other people wait on an approval card. [Approvals](docs/approvals.md)
- **Agents, threads and schedules.** Dedicated agents, side chats, scheduled jobs, reminders and live tickers. [Chats and agents](docs/chats-and-agents.md) · [Automation](docs/automation.md)
- **Projects and pull requests.** It works in your repos through a GitHub App and tracks the PRs it opens. [Files and projects](docs/files-and-projects.md)
- **Builds and hosts small apps.** Trackers, dashboards and pages, private by default, public when you say so. [Apps](docs/apps.md)
- **Connects to your tools.** Remote MCP servers, built-in integrations, Telegram and email. [Integrations](docs/integrations.md)

## Screenshots

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset=".github/assets/shot-projects-dark.png">
        <img src=".github/assets/shot-projects-light.png" alt="A project with its branch, changes and pull requests" width="100%">
      </picture>
      <br><b>Projects and pull requests.</b> Each repo's branch, changes and the PRs the agent opened.
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset=".github/assets/shot-today-dark.png">
        <img src=".github/assets/shot-today-light.png" alt="The Today view with reminders and scheduled jobs" width="100%">
      </picture>
      <br><b>Today and scheduled jobs.</b> What's next, your reminders and what the jobs reported.
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset=".github/assets/shot-artifacts-dark.png">
        <img src=".github/assets/shot-artifacts-light.png" alt="The Artifacts view with hosted apps and shared files" width="100%">
      </picture>
      <br><b>Artifacts and hosted apps.</b> Everything the agent built or shared, in one grid.
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset=".github/assets/shot-usage-dark.png">
        <img src=".github/assets/shot-usage-light.png" alt="The Usage view with cost per day and per model" width="100%">
      </picture>
      <br><b>Usage and cost.</b> What every model cost, per day and per call.
    </td>
  </tr>
</table>

## How it fits together

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/architecture-dark.png">
    <img src=".github/assets/architecture-light.png" alt="Clients on the left, the Worker and Durable Object in the middle, machines on the right" width="100%">
  </picture>
</p>

- **Brain.** A Cloudflare Worker routes to one Durable Object. It holds the transcript, memory, jobs and usage in SQLite, and uses alarms to keep runs alive.
- **Models.** The Worker calls models with its own keys, so the agent answers with no machine awake. [Models](docs/models.md)
- **Machines.** Tools run on a cloud container or a paired machine. Each one connects outbound over a WebSocket, so it needs no open ports. [Machines](docs/machines.md)
- **Clients.** The web app and the `pt` CLI speak one protocol. Telegram, email and Web Push reach you elsewhere.
- **Storage.** Shared files, hosted apps and the cloud machine's saved files live in R2. [Architecture](docs/architecture.md)

## Quick start

> [!NOTE]
> PiTerm is self-hosted and has no installer. `wrangler.jsonc` describes the author's own deployment, so you adapt it before the first deploy. These steps have not been tested on a fresh Cloudflare account.

**You need:** a Cloudflare account with Workers, Durable Objects, Containers, R2 and Zero Trust (Access) · your own domain on Cloudflare · Node 24 · Docker, for the cloud machine's image · a DeepSeek API key.

**1. Clone and install**

```bash
git clone https://github.com/azs06/pi-term.git
cd pi-term && npm ci
```

**2. Make `wrangler.jsonc` yours**

| Setting | Change it to |
|---|---|
| `routes` and `PUBLIC_URL` | Your own domain |
| `r2_buckets` | An R2 bucket you created |
| Container `image` | Your own: `npm run image -- --force` builds it, pushes it and writes its digest |
| `send_email` and `EMAIL_FROM` | Your sender address, or remove them |
| `APPS_URL` and `DEMOS_URL` | Remove them until you set up [hosted apps](docs/apps.md) |
| `TIMEZONE` | Your time zone |

**3. Deploy and add secrets**

```bash
npm run image -- --force                    # first time: push the image to your own account
npx wrangler deploy
npx wrangler secret put DEEPSEEK_API_KEY    # chat fallback and memory summaries
npx wrangler secret put ANTHROPIC_API_KEY   # optional: Claude models
npx wrangler secret put PI_TERM_TOKEN       # the bearer token, until Access is set up
```

**4. Put Cloudflare Access in front**

```bash
CF_ACCOUNT_ID=<account id> PI_TERM_HOST=<your domain> ALLOW_EMAIL=you@example.com node scripts/setup-access.ts
```

The script reads a Cloudflare API token from `~/.config/pi-term/cf-api-token`. Its header comment lists the permissions the token needs. More in [docs/auth.md](docs/auth.md).

**5. Open your domain.** Sign in with your email. On a phone, choose **Add to Home Screen**.

<details>
<summary><b>Optional: pair your own machine</b></summary>

Run this on the Mac, Linux or WSL machine you want the agent to use:

```bash
PI_TERM_URL=https://<your domain> ./runner/install.sh --pair
```

It prints a code. Approve it in **Settings → Machines → Add machine**, name the machine, and choose Personal or Restricted. The runner then starts at login (launchd on macOS, a systemd user unit on Linux and WSL).

The agent can use only the folders listed in `~/.config/pi-term/access.jsonc` on that machine.

Guides: [Runner](docs/runner.md) · [Linux and WSL](docs/runner-linux-wsl.md) · [Several machines](docs/machines.md)

</details>

Secrets, the two app-hosting Workers and day-to-day deploys are in [docs/deployment.md](docs/deployment.md).

## Clients

| Client | What it is |
|---|---|
| **Web app** | Open your domain on any device. On a phone it installs to the Home Screen and gets push alerts. |
| **`pt` CLI** | Attach to any chat from a terminal, or send one message and stream the run. |
| **Telegram and email** | Message the agent through your own Telegram bot. It can email you its reports. |

```bash
npm link                              # once, for a global `pt`
export PI_TERM_URL=https://<your domain>
pt                                    # attach to the main chat
pt send "what's on today?"            # one message, then exit
pt --chat Writer "draft the intro"    # talk to a dedicated agent
```

`pt` and the runner default to the author's Worker, so set `PI_TERM_URL`. More in [docs/clients.md](docs/clients.md).

## Security

- **Access in front.** Cloudflare Access guards the hostname, and the Worker verifies the Access token itself. [Auth](docs/auth.md)
- **A credential per machine.** Each paired machine has its own revocable credential and is Personal or Restricted.
- **Folders you grant.** A machine's `access.jsonc` lists what the agent may read and write. The cloud can't change that file.
- **Sandboxed commands.** `sandbox-exec` on macOS. `bubblewrap` with `pasta` on Linux and WSL, with a network namespace per command.
- **Approval before outward actions.** Deploys, publishing, posts, force pushes, pushes outside GitHub and mail to other people wait for your OK. [Approvals](docs/approvals.md)
- **Subscription sign-ins stay home.** ChatGPT-subscription models are relayed through your machine's own `pi` login, so those tokens never leave it.
- **Hosted apps are kept apart.** Apps and demos are served by separate Workers on their own hostnames.

> [!IMPORTANT]
> Approvals read command lines, so they are a checkpoint and not a wall. Read the [runner guide](docs/runner.md) before you grant broad folders such as `~`.

## Documentation

| Guide | Covers |
|---|---|
| [Models](docs/models.md) | Which model answers, fallbacks and subscription relay |
| [Memory](docs/memory.md) | OptChat, forget and correct, standing instructions, skills |
| [Runner](docs/runner.md) · [Linux and WSL](docs/runner-linux-wsl.md) | Installing a runner, folder access, the sandbox, Claude Code delegation |
| [Cloud machine](docs/cloud-machine.md) · [Machines](docs/machines.md) | The cloud sandbox, and how chats move between machines |
| [Chats and agents](docs/chats-and-agents.md) · [Automation](docs/automation.md) | Threads, helpers, the advisor, jobs, reminders, tickers |
| [Integrations](docs/integrations.md) · [Tools](docs/tools.md) | MCP connectors, plugins, Telegram, email, web search, browser, images |
| [Files and projects](docs/files-and-projects.md) · [Apps](docs/apps.md) | Shared files, projects, hosted apps and demos |
| [Usage](docs/usage.md) · [HTTP API](docs/http-api.md) | The cost ledger and the routes |

Design notes: [threads](docs/threads.md) · [multi-device](docs/multi-device.md) · [cloud sandbox](docs/cloud-sandbox.md) · [coding sessions](docs/coding-sessions.md) · [GitHub App](docs/github-app.md) · [agent evals](docs/agent-eval.md) · [compactor eval](docs/compactor-eval.md)

**[All docs →](docs/README.md)**

## Development

```bash
npm test             # Worker tests in workerd, then the runner's Node tests
npm run typecheck
npm run dev          # local Worker at http://localhost:8787, bearer token `dev`
npm run eval         # the real agent on real models, through scenarios from daily use
```

`npm run dev` runs the Worker locally with containers disabled. Model calls still go to the providers whose keys are in `.dev.vars`, so they cost money.

Every pull request runs the typecheck and tests in GitHub Actions. More in [docs/development.md](docs/development.md) and [docs/deployment.md](docs/deployment.md).

## Credits

PiTerm stands on [pi-durable](https://earendil.com/posts/pi-durable/) and the pi agent packages from Earendil. Its memory follows the [OptChat](https://gist.github.com/VictorTaelin/91837951a5ce5b38f341ec1ba1df6449) design.

This repository has no `LICENSE` file yet.
