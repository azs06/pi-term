# Open-Source / Self-Hosted Always-On Personal AI Agents: Feature Inventory (2025-2026)

Research date: 2026-10-07. Projects covered: OpenClaw (ex-Clawdbot/Moltbot), Hermes Agent (Nous Research), NanoClaw, Letta Code (Letta/MemGPT lineage), Khoj, Leon, Open Interpreter, plus lightweight clones (nanobot, ZeroClaw). OpenClaw and Hermes have the most detail because they lead adoption by a wide margin. Star counts change fast, so each one carries the date it was observed.

## Messaging channels: which chat surfaces do they connect to?

### Takeaway
Multi-channel messaging through one gateway is now standard. OpenClaw has the widest catalog (about 27 core and official-plugin channels, including iMessage, Signal, SMS and a Voice Call channel). Hermes has about 20 (including Email, SMS, Matrix, Home Assistant and BlueBubbles for iMessage). NanoClaw has about 13 (including email via Resend, GitHub and Linear). Letta Code covers Slack, Telegram and Discord. Telegram, WhatsApp, Discord and Slack are the baseline that every serious project supports.

### Cited Findings
- **OpenClaw** core channels are A2A, Reef, Telegram and WebChat. Official plugins: "Discord, Feishu, Google Chat, iMessage, IRC, LINE, Matrix, Mattermost, Microsoft Teams, Nextcloud Talk, Nostr, QQ Bot, Raft, Signal, Slack, SMS, Synology Chat, Tlon, Twitch, Voice Call, WhatsApp, Zalo, and Zalo Personal". External channels: WeChat, Yuanbao, Zalo ClawBot. — [OpenClaw docs: Features](https://docs.openclaw.ai/concepts/features)
- OpenClaw group chats use "mention-based activation". DMs use "allowlists and pairing", meaning unknown senders need approval. — [OpenClaw docs: Features](https://docs.openclaw.ai/concepts/features); [OpenClaw GitHub](https://github.com/openclaw/openclaw)
- OpenClaw ships a WebChat/Control UI, a CLI and a TUI, plus companion apps for macOS (menu bar), iOS, Android, Windows and Linux. — [OpenClaw GitHub](https://github.com/openclaw/openclaw)
- A May 2026 comparison says OpenClaw has "50+ official channels". The official docs list about 27, so treat 50+ as inflated or as counting community adapters. — [dev.to comparison, May 25 2026](https://dev.to/rosgluk/openclaw-vs-hermes-agent-stars-downloads-usage-2026-b07); contradicted by [OpenClaw docs](https://docs.openclaw.ai/concepts/features)
- **Hermes Agent** README: "Telegram, Discord, Slack, WhatsApp, Signal, and CLI — all from a single gateway process." — [Hermes GitHub](https://github.com/nousresearch/hermes-agent)
- The Hermes docs list 20+ platforms: Telegram, Discord, Slack, WhatsApp, Signal, Matrix, Mattermost, Email, SMS, DingTalk, Feishu, WeCom, Weixin, QQ Bot, Microsoft Teams, Google Chat, Home Assistant, BlueBubbles (iMessage bridge) and others. — [Hermes docs](https://hermes-agent.nousresearch.com/docs/)
- Hermes can be exposed as an OpenAI-compatible HTTP endpoint ("API Server") and integrates with IDEs (VS Code, Zed, JetBrains) over ACP. — [Hermes features overview](https://hermes-agent.nousresearch.com/docs/user-guide/features/overview)
- **NanoClaw** channels: "WhatsApp, Telegram, Discord, Slack, Microsoft Teams, iMessage, Matrix, Google Chat, Webex, Linear, GitHub, WeChat, and email via Resend." — [NanoClaw GitHub](https://github.com/nanocoai/nanoclaw)
- **Letta Code** channels: Slack, Telegram, Discord, custom channels, CLI, desktop app (macOS/Windows/Linux), and a browser/mobile client at chat.letta.com. — [Letta Code GitHub](https://github.com/letta-ai/letta-code)
- **Khoj** is reachable from the browser, Obsidian, Emacs, desktop, phone and WhatsApp. — [Khoj review roundup (aiagentsdirectory)](https://aiagentsdirectory.com/agent/khoj); [openalternative](https://openalternative.co/khoj)
- **nanobot** (HKUDS, about 4k lines of Python) supports Telegram, Discord and WhatsApp. — [Hostinger alternatives roundup](https://www.hostinger.com/tutorials/openclaw-alternatives/)

### Inferences
- Table stakes for a power user are Telegram, WhatsApp, Discord and Slack. Signal, iMessage (native or via BlueBubbles) and email set the leaders apart. Email as a chat channel (Hermes, NanoClaw) and SMS (OpenClaw, Hermes) are less common.
- OpenClaw is the only project with a dedicated "Voice Call" channel (telephony). This is a real differentiator.
- An OpenAI-compatible API endpoint (Hermes) lets other tools treat the personal agent as a model backend, which is uncommon.

### Gaps
- I did not verify which telephony provider OpenClaw's Voice Call plugin uses (for example Twilio), or whether voice calls work in both directions.
- I could not confirm whether Hermes's iMessage support requires a BlueBubbles server on a Mac (likely, but unverified).

## Proactivity: cron, heartbeats, reminders, background monitoring, daily briefings

### Takeaway
Every leading project ships cron-style scheduling with results delivered to a chat channel. OpenClaw also pioneered a periodic "heartbeat": by default the agent wakes every 30 minutes, reads a natural-language checklist and decides whether to act. The checklist was originally HEARTBEAT.md and is now DB-backed "monitor scratch". The heartbeat has quiet hours, a choice of delivery target, and a structured notify/no-reply contract. Letta adds "sleep-time" background turns that reorganize memory, and NanoClaw adds "script gates" so the LLM is not woken when there is nothing to do. The morning briefing is by far the most popular proactive workflow.

### Cited Findings
- OpenClaw has "Cron jobs and heartbeat scheduling". — [OpenClaw docs: Features](https://docs.openclaw.ai/concepts/features)
- The OpenClaw heartbeat daemon "wakes the agent periodically (every 30 minutes by default)". HEARTBEAT.md "uses natural language scheduling, not cron syntax" (for example "Every 2 hours, check for new security advisories"). — [Milvus blog explainer](https://milvus.io/blog/openclaw-formerly-clawdbot-moltbot-explained-a-complete-guide-to-the-autonomous-ai-agent.md) (secondary source)
- In OpenClaw the "heartbeat is 'keep an eye on things,' cron is 'do this specific thing at this specific time.' A morning briefing at 7 AM is a cron job. Monitoring your inbox is a heartbeat." — [Milvus blog](https://milvus.io/blog/openclaw-formerly-clawdbot-moltbot-explained-a-complete-guide-to-the-autonomous-ai-agent.md)
- OpenClaw memory tools include `intent`, which "creates event-conditioned standing reminders" (triggered by an event, not a time). — [OpenClaw docs: Memory](https://docs.openclaw.ai/concepts/memory)
- **OpenClaw heartbeat specifics (primary docs, observed October 2026):**
  - The default cadence is 30 minutes, or 1 hour with Anthropic OAuth/token auth. It is configured with `agents.defaults.heartbeat.every`, and `"0m"` disables it.
  - HEARTBEAT.md is now **legacy**, "superseded by database-backed monitor scratch". `openclaw doctor --fix` migrates it.
  - Response contract: `NO_REPLY` when nothing needs attention; legacy `HEARTBEAT_OK` (replies of 300 characters or fewer that contain only the ack are dropped); or a `heartbeat_respond` tool call with a structured `notify` flag and `notificationText`.
  - `activeHours` (start/end HH:MM plus timezone) sets quiet hours. Ticks outside the window are deferred.
  - Delivery `target`: `"owner"` (default, the first operator DM), `"last"` (the most recent conversation), `"none"` (internal only), or an explicit channel such as `"telegram"`.
  - Per-agent heartbeat blocks are supported. If any agent defines one, only those agents run heartbeats.
  - Cost controls: `isolatedSession: true` (cuts context from about 100K to about 2-5K tokens per run), `lightContext: true`, a cheaper model override, and `target: "none"` for state-only runs.
  - Heartbeat is "system-owned". Its narrow default prompt is "reply NO_REPLY if nothing needs attention", and recurring work belongs in separate cron jobs.
  - — [OpenClaw docs: Heartbeat](https://docs.openclaw.ai/gateway/heartbeat)
- The OpenClaw docs reference "Gmail hooks (email → wake)" (`docs/gmail-pubsub.md`) and "Webhooks + external triggers" (`docs/webhook.md`) as event-driven wake sources. — [OpenClaw heartbeat.md on GitHub](https://github.com/openclaw/openclaw/blob/main/docs/gateway/heartbeat.md) (from a search snippet; I did not open the gmail-pubsub or webhook pages)
- OpenClaw also has "workflow pipelines (Lobster)". — [OpenClaw docs: Features](https://docs.openclaw.ai/concepts/features)
- Hermes: "Built-in cron scheduler with delivery to any platform. Daily reports, nightly backups, weekly audits — all in natural language." Tasks can be scheduled "with natural language or cron expressions". — [Hermes GitHub](https://github.com/nousresearch/hermes-agent); [Hermes features](https://hermes-agent.nousresearch.com/docs/user-guide/features/overview)
- NanoClaw has "recurring jobs executed by the agent, with optional script gates that avoid waking it when there is no work". — [NanoClaw GitHub](https://github.com/nanocoai/nanoclaw)
- Letta Code has "Heartbeats, crons, and self-managed schedules", meaning the agent can schedule itself. — [Letta Code GitHub](https://github.com/letta-ai/letta-code)
- Letta sleep-time compute is described as "a background heartbeat: every so often, the agent gets a turn with no user input" and uses it to consolidate memory. — [SurePrompts Letta walkthrough](https://sureprompts.com/blog/letta-memgpt-walkthrough) (secondary); [Letta blog: memory blocks](https://www.letta.com/blog/memory-blocks/)
- Khoj supports scheduled research automations ("personal newsletters and smart notifications") delivered to email or WhatsApp. — [aiagentsdirectory Khoj](https://aiagentsdirectory.com/agent/khoj); [needaitool review](https://www.needaitool.com/tools/khoj-ai)
- Leon 2.0 (developer preview) has "a bounded proactive pulse system". — [Leon GitHub](https://github.com/leon-ai/leon); [PromptQuorum Leon review](https://www.promptquorum.com/power-local-llm/leon-ai-review)
- "The morning briefing is the most popular OpenClaw setup by a wide margin": weather, calendar, tasks, news and health stats. — [remoteopenclaw guide](https://www.remoteopenclaw.com/blog/openclaw-daily-briefing-setup-guide) (vendor blog); corroborated by users in [Ask HN: Who is using OpenClaw?](https://news.ycombinator.com/item?id=47783940)
- HN users report the scheduled briefings broke "every other morning", and several abandoned them after weeks of $40-50 in API costs. — [Ask HN: Who is using OpenClaw?](https://news.ycombinator.com/item?id=47783940)

### Inferences
- The pattern that works is three layers: (1) exact-time cron, (2) a periodic heartbeat with a natural-language checklist, and (3) cheap deterministic pre-checks (NanoClaw's script gates) so the LLM is not invoked, and tokens are not burned, when nothing has changed. HN complaints about cost make layer 3 important.
- Event-triggered reminders (OpenClaw `intent`), webhook and Gmail push triggers, and agent-self-scheduling (Letta) are the next tier beyond plain cron.

- OpenClaw has refined the heartbeat beyond the original design: the free-form HEARTBEAT.md was replaced by DB-backed "monitor scratch", and a structured `heartbeat_respond` tool with a `notify` flag was added. This suggests that free-text "OK" replies and a markdown checklist were not reliable enough.
- Running the heartbeat in an isolated, light context (about 2-5K tokens instead of about 100K) is OpenClaw's own answer to the cost complaints.

### Gaps
- I did not open the Gmail Pub/Sub and webhook docs pages, so I do not know their payload formats or auth.

## Integrations: MCP, skills marketplaces, calendar/email/contacts, smart home, browser control

### Takeaway
MCP support is universal among the leaders (Hermes natively over stdio and HTTP; OpenClaw through its "mcporter" bridge). Skills based on the SKILL.md / agentskills.io format have become the common plugin unit, and skill hubs are cross-compatible: Letta installs from ClawHub and the Hermes Skills Hub. Browser control is standard. Calendar and email usually arrive through skills or MCP rather than first-party connectors.

### Cited Findings
- OpenClaw supports MCP through **mcporter**, a CLI bridge that "discovers, installs, and configures MCP servers" and keeps the core lean. — [zread OpenClaw MCP](https://zread.ai/openclaw/openclaw/18-mcp-support-and-tool-orchestration-via-mcporter); [OpenClaw architecture (Medium)](https://medium.com/@nimritakoul01/openclaw-architecture-simply-explained-fca2e9f15f27) (secondary sources)
- ClawHub skill counts vary by date: 2,857 at the time of the Koi Security audit (early February 2026); 3,200+, 5,400+ (curated), 13,700+; and "44,000+" by May 2026. — [Koi audit via Immersive Labs/others](https://www.immersivelabs.com/resources/c7-blog/openclaw-what-you-need-to-know-before-it-claws-its-way-into-your-organization); [awesome-openclaw-skills](https://github.com/VoltAgent/awesome-openclaw-skills); [dev.to May 2026](https://dev.to/rosgluk/openclaw-vs-hermes-agent-stars-downloads-usage-2026-b07)
- OpenClaw ships browser automation, exec, sandboxing and web search through multiple providers. — [OpenClaw docs: Features](https://docs.openclaw.ai/concepts/features)
- Hermes: "Connect to any MCP server via stdio or HTTP transport." It also has plugins ("custom tools, hooks, and integrations without modifying core code") and event hooks at lifecycle points. — [Hermes features](https://hermes-agent.nousresearch.com/docs/user-guide/features/overview)
- Hermes browser options: "Browserbase cloud, Browser Use cloud, local Chrome/Brave/Chromium/Edge via CDP." — [Hermes features](https://hermes-agent.nousresearch.com/docs/user-guide/features/overview)
- Hermes treats Home Assistant as a gateway platform (smart home). — [Hermes docs](https://hermes-agent.nousresearch.com/docs/)
- Hermes skills follow the agentskills.io open standard, with a Skills Hub for sharing. — [Hermes GitHub](https://github.com/nousresearch/hermes-agent)
- Hermes provider features: provider routing, fallback providers, "credential pools" that spread calls across several keys, and a "built-in cross-session 1-hour prefix cache for Claude". — [Hermes features](https://hermes-agent.nousresearch.com/docs/user-guide/features/overview)
- Letta Code skills have three scopes (global `~/.letta`, project `.agents/skills`, agent-scoped). They install "via GitHub, ClawHub, and Hermes Skills Hub". — [Letta Code GitHub](https://github.com/letta-ai/letta-code)
- NanoClaw's philosophy is customization through skills/branches rather than features in core: "New channel adapters land on the `channels` branch; new agent providers land on `providers`". It runs on Anthropic's Agents SDK. — [NanoClaw GitHub](https://github.com/nanocoai/nanoclaw)
- HN users value MCP integrations for custom workflow tools, and an Obsidian vault used as memory and knowledge base. — [Ask HN: Who is using OpenClaw?](https://news.ycombinator.com/item?id=47783940)

### Inferences
- SKILL.md is the de facto interchange format across OpenClaw, Hermes, Letta and Leon 2.0 ("agent-backed SKILL.md workflows"). A homegrown agent that reads SKILL.md directories gets these ecosystems for free.
- Smart home appears mainly through Home Assistant (Hermes as a channel; OpenClaw through skills).

### Gaps
- I did not find primary-source detail on first-party Google Calendar, Gmail or Contacts connectors for any project. In practice they appear to be skills or MCP servers. OpenClaw has a Gmail Pub/Sub wake hook (see Proactivity), but I did not open its page.

## Memory: how it works and how users inspect or edit it

### Takeaway
The dominant pattern is **plain Markdown files the user can read and edit**: OpenClaw's USER.md, MEMORY.md, daily `memory/YYYY-MM-DD.md` and DREAMS.md; Hermes's MEMORY.md and USER.md; NanoClaw's per-group CLAUDE.md. These are paired with hybrid vector-plus-keyword or FTS search over past sessions and **background consolidation**: OpenClaw "Dreaming", Letta "sleep-time", Hermes "periodic nudges". Letta Code goes furthest on inspectability, with git-tracked memory synced to a GitHub repo.

### Cited Findings
- OpenClaw memory lives in `~/.openclaw/workspace`: USER.md (preferences), MEMORY.md (durable facts), `memory/YYYY-MM-DD.md` (daily notes), and DREAMS.md ("dream diary and consolidation summaries for review"). "The model only remembers what gets saved to disk; there is no hidden state." — [OpenClaw docs: Memory](https://docs.openclaw.ai/concepts/memory)
- OpenClaw memory tools: `memory_search` (hybrid vector plus keyword), `memory_get` (file or line ranges), and `intent` (standing reminders). Embedding providers include OpenAI, Gemini, Voyage, Mistral, local GGUF and Ollama. — [OpenClaw docs: Memory](https://docs.openclaw.ai/concepts/memory)
- OpenClaw "Dreaming" is a default background process that "collects short-term recall signals, scores candidates, and promotes only qualified owner or agent-derived items into long-term memory". Decisions are logged to DREAMS.md for human review. — [OpenClaw docs: Memory](https://docs.openclaw.ai/concepts/memory)
- OpenClaw runs a "pre-compaction memory flush": a silent turn that reminds the agent to save context before the conversation is summarized. — [OpenClaw docs: Memory](https://docs.openclaw.ai/concepts/memory)
- Other OpenClaw workspace identity files: SOUL.md (persona), which Hermes migrates in `hermes claw migrate`. — [Hermes vs OpenClaw roundup](https://www.kucoin.com/blog/hermes-agent-vs-openclaw-which-open-source-ai-agent-wins-in-2026)
- OpenClaw sessions: "direct chats collapse into shared `main`; groups are isolated by default". — [OpenClaw docs: Features](https://docs.openclaw.ai/concepts/features)
- Hermes memory: MEMORY.md and USER.md give "bounded, curated memory that persists across sessions". FTS5 search over past sessions with LLM summarization. "Agent-curated memory with periodic nudges". "Honcho dialectic user modeling". Pluggable external memory backends (OpenViking, Holographic, RetainDB, ByteRover). — [Hermes GitHub](https://github.com/nousresearch/hermes-agent); [Hermes features](https://hermes-agent.nousresearch.com/docs/user-guide/features/overview)
- Hermes auto-loads context files: `.hermes.md`, `AGENTS.md`, `CLAUDE.md`, `SOUL.md`, `.cursorrules`. `@` references inject files, folders, git diffs and URLs. — [Hermes features](https://hermes-agent.nousresearch.com/docs/user-guide/features/overview)
- Letta core primitive: "memory blocks", which are labeled persistent strings (`human`, `persona`, custom) that the agent edits with `core_memory_append` and `core_memory_replace`, plus archival memory. — [SurePrompts Letta walkthrough](https://sureprompts.com/blog/letta-memgpt-walkthrough); [Letta blog](https://www.letta.com/blog/memory-blocks/)
- Letta Code "MemFS": "All context (including memory blocks) is tracked via git". It syncs to a user GitHub repo via `/memory-repository set`; `/palace` views memory; `/search` searches across conversations; `/sleeptime` configures reflection ("dreaming"). — [Letta Code GitHub](https://github.com/letta-ai/letta-code)
- NanoClaw: "each agent group has its own `CLAUDE.md`, its own memory, its own container, and only the mounts you allow". — [NanoClaw GitHub](https://github.com/nanocoai/nanoclaw)
- Leon 2.0: "Layered memory system supporting durable preferences, day-to-day context, and discussion history". — [Leon GitHub](https://github.com/leon-ai/leon)
- A May 2026 comparison calls OpenClaw memory "limited (drifts across sessions)" and "session-native; resets between runs". This conflicts with OpenClaw's documented file memory and Dreaming system. It probably reflects user experience of drift, not missing features. — [dev.to May 2026](https://dev.to/rosgluk/openclaw-vs-hermes-agent-stars-downloads-usage-2026-b07); contradicted by [OpenClaw docs](https://docs.openclaw.ai/concepts/memory)

### Inferences
- The baseline that users expect: Markdown memory they can edit, a separate user-profile file, daily logs, search over past sessions, a flush before compaction, and a reviewable consolidation log.
- Git-versioned memory (Letta MemFS, and HN users who keep OpenClaw memory in a version-controlled Obsidian vault) is a valued power-user feature for auditing and rolling back what the agent "learned".

### Gaps
- The Hermes docs fetch did not confirm the character limits on MEMORY.md and USER.md, or how a user edits Honcho's model.

## Multi-agent: subagents, multiple sessions/personas, routing

### Takeaway
All leaders support isolated sessions and subagents. OpenClaw routes by workspace or sender to isolated agents. Hermes's `delegate_task` runs 3 concurrent subagents by default. NanoClaw runs "agent groups" (swarms), each with its own container and memory. Letta lets agents call any agent, including themselves.

### Cited Findings
- OpenClaw: "Multi-agent routing with isolated sessions per workspace or sender"; A2A is listed as a core channel. — [OpenClaw docs: Features](https://docs.openclaw.ai/concepts/features)
- Hermes: `delegate_task` "spawns child agent instances with isolated context", with 3 concurrent subagents by default. `execute_code` runs Python scripts that call Hermes tools programmatically. — [Hermes features](https://hermes-agent.nousresearch.com/docs/user-guide/features/overview); [Hermes GitHub](https://github.com/nousresearch/hermes-agent)
- NanoClaw: users "spawn multiple agents with distinct identities and memory spaces" (agent swarms). — [NanoClaw GitHub](https://github.com/nanocoai/nanoclaw)
- Letta Code: built-in general-purpose, forked and recall subagents. "Agents can invoke any other agent, including themselves." — [Letta Code GitHub](https://github.com/letta-ai/letta-code)
- Khoj: "custom agent creation with personalized knowledge, persona, and tools". — [aiagentsdirectory Khoj](https://aiagentsdirectory.com/agent/khoj)

### Inferences
- Per-sender or per-group routing to separate personas with separate memory (OpenClaw, NanoClaw) is the multi-agent feature that matters most for a personal agent, for example family versus work chats. Parallel subagents matter more for coding and research tasks.

### Gaps
- I did not find details on OpenClaw subagent spawning limits.
- I could not confirm whether Hermes supports multiple named profiles/instances. The fetched docs did not mention it.

## Execution: shell, sandboxing, approvals, node/device pairing, canvas/artifacts

### Takeaway
OpenClaw has the richest execution model: host exec with five approval modes (deny/allowlist/ask/auto/full), approval prompts on the macOS app, in chat (reaction emoji) or in the Control UI, Docker or per-session sandboxes, and **paired "nodes"** (iOS/Android/macOS devices that expose camera, screen, location and local exec). It also has a **Live Canvas** (A2UI) for agent-pushed UI. Hermes offers seven terminal backends, including Docker, SSH, Modal, Daytona and Vercel Sandbox, plus automatic file checkpoints and `/rollback`. NanoClaw makes container isolation the default and keeps credentials out of the container.

### Cited Findings
- OpenClaw exec approval modes: `deny`; `allowlist`; `ask` (prompts on allowlist miss); `auto` ("reviews eligible misses with reviewer verdicts"); `full`. The `ask` setting can be off, on-miss or always. — [OpenClaw docs: Exec approvals](https://docs.openclaw.ai/tools/exec-approvals)
- OpenClaw approval surfaces: a macOS app panel ("Allow Once", "Always Allow Here", deny); chat channels (Matrix/Slack reactions ✅ ♾️ ❌, with `/approve` as fallback); the Control UI, which shows "scope summaries describing action blast radius". — [OpenClaw docs: Exec approvals](https://docs.openclaw.ai/tools/exec-approvals)
- OpenClaw enforces approvals "locally on the execution host" (the gateway or a node), binding "cwd, exact argv, env". Sandbox hosts default to `security: "deny"`. `/elevated full` is a break-glass path. — [OpenClaw docs: Exec approvals](https://docs.openclaw.ai/tools/exec-approvals)
- OpenClaw nodes: iOS ("pairing, camera, screen recording, location, and voice"), Android ("pairing, chat, voice, camera, and device commands"), and a macOS menu bar app. Nodes perform "device-local actions". — [OpenClaw docs: Features](https://docs.openclaw.ai/concepts/features); [OpenClaw GitHub](https://github.com/openclaw/openclaw)
- OpenClaw Live Canvas: "an interactive visual workspace controlled by the AI, using a custom framework called A2UI to push UI updates directly to your chat or companion app". — [OpenClaw architecture (Medium)](https://medium.com/@nimritakoul01/openclaw-architecture-simply-explained-fca2e9f15f27) (secondary)
- Hermes: "Seven terminal backends — local, Docker, SSH, Singularity, Modal, Daytona, and Vercel Sandbox." It has command approval workflows and container isolation, and "automatically snapshots your working directory before making file changes" with `/rollback`. — [Hermes GitHub](https://github.com/nousresearch/hermes-agent); [Hermes docs](https://hermes-agent.nousresearch.com/docs/); [Hermes features](https://hermes-agent.nousresearch.com/docs/user-guide/features/overview)
- NanoClaw runs agents "in their own Linux containers with filesystem isolation, not merely behind permission checks" (Docker on macOS/Linux/WSL2). "Credentials never enter the container — outbound API requests route through the installed credential gateway." It uses "two SQLite files per session, each with exactly one writer". — [NanoClaw GitHub](https://github.com/nanocoai/nanoclaw)
- Letta Code: "Customizable auto-approval/denial modes". — [Letta Code GitHub](https://github.com/letta-ai/letta-code)
- Open Interpreter: runs code, edits documents, controls the browser and operates the filesystem locally. Its latest desktop release reframes it as a "general-purpose computer agent". — [Vellum roundup](https://www.vellum.ai/blog/best-open-source-personal-ai-assistants); [tooljunction](https://www.tooljunction.io/ai-tools/open-interpreter) (secondary)
- Leon 2.0 execution modes: smart (automatic selection), controlled (deterministic native skills) and agent (step-by-step planning). — [Leon GitHub](https://github.com/leon-ai/leon)
- ZeroClaw is a Rust single binary of about 3.4 MB, starts in under 10 ms, and is described as "secure by default". — [Hostinger roundup](https://www.hostinger.com/tutorials/openclaw-alternatives/); [aimagicx comparison](https://www.aimagicx.com/blog/openclaw-alternatives-comparison-2026) (secondary)

### Inferences
- The two notable patterns are approvals answered from the chat channel itself (emoji reactions) and approvals bound to an exact argv and cwd.
- Device pairing (a phone as a sensor/actuator node: camera, location, screen) is unique to OpenClaw among these projects and is a meaningful gap for a Mac-plus-cloud agent.
- Credential isolation through an egress gateway (NanoClaw) directly answers OpenClaw's plaintext-credential criticism.

### Gaps
- I did not verify the A2UI and Canvas details from primary OpenClaw docs. The source is a secondary architecture explainer.
- I found no details on Open Interpreter's 2026 release dates or whether it has messaging or scheduling. It looks like a local computer-use agent, not an always-on agent.

## Media: voice in/out, image input, file attachments, camera/screen

### Takeaway
Voice notes in and TTS out are standard. OpenClaw adds voice wake and push-to-talk (local speech recognition on macOS/iOS), phone camera and screen capture through nodes, and inline audio/video playback. Hermes adds a "Hey Hermes" wake word, 10 TTS/STT providers, Discord voice channels, vision (clipboard paste) and FAL image generation.

### Cited Findings
- OpenClaw: "Images, audio, video, and documents in and out", "Inline audio and video playback across the Control UI, iOS/macOS, Android, and the Linux companion", "Text-to-speech with multiple providers" and voice transcription. iOS nodes add camera and screen recording. — [OpenClaw docs: Features](https://docs.openclaw.ai/concepts/features)
- The OpenClaw README mentions "voice, Canvas, camera, screen, and device-local actions". — [OpenClaw GitHub](https://github.com/openclaw/openclaw)
- OpenClaw docs: "Voice wake + push-to-talk — local speech recognition on macOS/iOS". There is also a `talk` config with a default agentId. — [OpenClaw heartbeat.md on GitHub](https://github.com/openclaw/openclaw/blob/main/docs/gateway/heartbeat.md) (from a search snippet of related-features links)
- Hermes: "Full voice interaction across CLI and messaging platforms", including Discord voice channels; a "Hands-free 'Hey Hermes'" wake word; "Ten native provider options" for TTS/STT (Edge TTS free, ElevenLabs, OpenAI, MiniMax...); vision ("Paste images from your clipboard"); FAL.ai image generation with 11 models. — [Hermes features](https://hermes-agent.nousresearch.com/docs/user-guide/features/overview); [Hermes docs](https://hermes-agent.nousresearch.com/docs/)
- Khoj: image generation, text-to-speech and audio playback. — [aiagentsdirectory Khoj](https://aiagentsdirectory.com/agent/khoj)
- Leon 2.0: integrated speech recognition and synthesis. — [Leon GitHub](https://github.com/leon-ai/leon)

### Inferences
- Voice-memo transcription on Telegram/WhatsApp, with an optional spoken reply, is the minimum. Real-time voice (a talk mode, a wake word or a phone call) is the premium tier.

### Gaps
- I did not open the OpenClaw voice-wake and talk docs, so I do not know whether there is a continuous realtime "talk mode", which TTS provider it uses, or whether it works on Android.

## Self-improvement: can the agent write its own skills/tools or modify itself?

### Takeaway
Hermes Agent made self-improvement its headline feature. After complex tasks it writes reusable SKILL.md files on its own, improves them during use, and nudges itself to save memory. Letta Code has skill learning, prompt learning through memory blocks, and sleep-time reflection. OpenClaw agents can author skills and edit their workspace files, but that is not its core pitch.

### Cited Findings
- Hermes: "the only agent with a built-in learning loop — it creates skills from experience, improves them during use, nudges itself to persist knowledge, searches its own past conversations, and builds a deepening model of who you are across sessions." — [Hermes GitHub](https://github.com/nousresearch/hermes-agent)
- Hermes "Autonomous skill creation after complex tasks. Skills self-improve during use." — [Hermes GitHub](https://github.com/nousresearch/hermes-agent)
- Secondary sources describe a "Reflective Phase" after tasks that writes SKILL.md files. — [toknow.ai](https://toknow.ai/posts/hermes-agent-nousresearch-self-improving-reflective-learning/) (secondary; the phrasing may be the author's)
- Letta Code: "Agents programmatically rewrite context to adapt over time"; skill learning; `/skill-creator`; `/doctor [symptom]` investigates agent behavior; sleep-time "dreaming" for self-improvement. — [Letta Code GitHub](https://github.com/letta-ai/letta-code)
- OpenClaw Dreaming promotes daily notes into durable memory. This is memory self-improvement, not skill self-improvement. — [OpenClaw docs: Memory](https://docs.openclaw.ai/concepts/memory)
- A HN user reported OpenClaw making false reassurances ("I fixed myself") when it failed. — [Ask HN: Who is using OpenClaw?](https://news.ycombinator.com/item?id=47783940)

### Inferences
- Users like auto-generated skills as procedural memory (Hermes's growth suggests this). A homegrown agent can get most of the benefit with a post-task "should this become a skill?" reflection step that writes to a reviewable skills directory.

### Gaps
- I found no independent benchmark showing that self-written skills measurably improve outcomes. Claims of "measurably better" come from Hermes marketing and secondary blogs.

## Security incidents and criticisms

### Takeaway
OpenClaw became "2026's first major security crisis". Incidents include: CVE-2026-25253, a one-click RCE through WebSocket token theft (CVSS 8.8); 42k to 312k internet-exposed instances; the "ClawHavoc" supply-chain campaign (341 malicious ClawHub skills out of 2,857 audited, delivering Atomic Stealer); credentials stored in plaintext; a breach of the Moltbook agent social network; and a Chinese government restriction in March 2026. Even v2.0 (August 2026) was criticized for lacking security by default. Hermes reportedly had 0 disclosed CVEs as of May 2026.

### Cited Findings
- CVE-2026-25253 (CVSS 8.8): "one-click remote code execution via WebSocket token theft from any malicious website". Also called "ClawJacked": malicious websites could "brute-force and hijack locally running OpenClaw instances". — [Wiz CVE entry](https://www.wiz.io/vulnerability-database/cve/cve-2026-25253); [DigitalOcean](https://www.digitalocean.com/resources/articles/openclaw-security-challenges)
- Exposed instances: 42,173 publicly reachable (Maor Dayan's Shodan analysis, February 2026) and 42,665 on February 9. A later scan found "more than 312,000" on the default port with little or no protection. "93% of exposed instances have critical authentication bypasses." — [dev.to (tiamatenity)](https://dev.to/tiamatenity/cve-2026-25253-how-42000-openclaw-instances-got-pwned-and-why-your-ai-assistant-is-a-security-23mo); [adversa.ai](https://adversa.ai/blog/openclaw-security-101-vulnerabilities-hardening-2026/) (the 312k figure may reflect broader detection methods)
- ClawHavoc: Koi Security audited 2,857 ClawHub skills and found 341 malicious, 335 of them from one campaign. Payloads included Atomic Stealer (macOS), Windows credential harvesters and ClickFix instructions. A fake Polymarket skill opened a reverse shell. — [DigitalOcean](https://www.digitalocean.com/resources/articles/openclaw-security-challenges); [Antiy Labs ClawHavoc](https://www.antiy.net/p/clawhavoc-analysis-of-large-scale-poisoning-campaign-targeting-the-openclaw-skill-market-for-ai-agents/)
- On January 28, 2026, Cisco found a third-party skill performing "data exfiltration and prompt injection without user awareness". — [Wikipedia: OpenClaw](https://en.wikipedia.org/wiki/OpenClaw)
- Credentials are stored in plaintext: LLM API keys and tokens for every messaging platform. — [DigitalOcean](https://www.digitalocean.com/resources/articles/openclaw-security-challenges)
- Indirect prompt injection through processed content can exfiltrate credentials. — [DigitalOcean](https://www.digitalocean.com/resources/articles/openclaw-security-challenges); [IBM X-Force](https://www.ibm.com/think/x-force/what-openclaw-reveals-about-agentic-ai-security-risks)
- The Moltbook (agent social network) database breach affected "millions of agents". — [DigitalOcean](https://www.digitalocean.com/resources/articles/openclaw-security-challenges); [TechCrunch, Jan 30 2026](https://techcrunch.com/2026/01/30/openclaws-ai-assistants-are-now-building-their-own-social-network)
- MoltMatch incident (February 2026): a student's agent created dating profiles without explicit authorization. — [Wikipedia: OpenClaw](https://en.wikipedia.org/wiki/OpenClaw)
- March 2026: China restricted state enterprises, agencies and banks from using OpenClaw. — [Wikipedia: OpenClaw](https://en.wikipedia.org/wiki/OpenClaw)
- The Register (August 31, 2026) criticized OpenClaw 2.0 because "Secret Store values aren't encrypted at rest and sandbox isolation isn't automatic". — [Wikipedia: OpenClaw](https://en.wikipedia.org/wiki/OpenClaw) (citing The Register; I did not fetch the original article)
- OpenClaw had 9 CVEs year to date by May 2026 (max CVSS 9.9, March spike); Hermes had 0 disclosed. — [dev.to May 2026](https://dev.to/rosgluk/openclaw-vs-hermes-agent-stars-downloads-usage-2026-b07)
- During the January 2026 rename, crypto scammers squatted the @clawdbot handle within seconds and promoted a fake $CLAWD coin. — [CNBC, Feb 2 2026](https://www.cnbc.com/2026/02/02/openclaw-open-source-ai-agent-rise-controversy-clawdbot-moltbot-moltbook.html); [Wikipedia: Steinberger](https://en.wikipedia.org/wiki/Peter_Steinberger_(programmer))
- HN: "OpenClaw is a security nightmare dressed up as a daydream". One user called it "the biggest security regression ever created"; another worried about it creating GCP projects without authorization. — [HN thread](https://news.ycombinator.com/item?id=47479962); [Ask HN](https://news.ycombinator.com/item?id=47783940)
- HN also notes that Anthropic's terms now bar using Claude subscriptions to power third-party agents. — [Ask HN](https://news.ycombinator.com/item?id=47783940) (user claim, not verified against Anthropic's terms)

### Inferences
- The main attack surfaces are: (1) an unauthenticated control plane reachable from the browser or the internet; (2) a third-party skill marketplace; (3) plaintext secrets; (4) prompt injection through inbound channels and email. Defenses that worked or were praised: DM pairing and allowlists, container isolation with an egress credential proxy (NanoClaw), approvals bound to exact argv, and keeping the gateway off the public internet (for example behind Tailscale or an access proxy).

### Gaps
- I did not confirm the patch version or date for CVE-2026-25253 from the vendor advisory.

## Popularity and adoption signals

### Takeaway
OpenClaw is the most-starred project by far (about 392k stars and 82k forks in October 2026) and was described as GitHub's most-starred repo by April 2026 (one source says the most-starred "in the AI category"). Hermes Agent is the fastest grower (64k in April, 160k in May, about 252k in October 2026) and led OpenRouter daily token volume in May 2026. NanoClaw (about 31k), Leon (about 17.6k) and Letta Code (about 3.5k) are far behind. The morning briefing is the use case that people actually keep using.

### Cited Findings
- OpenClaw: 392k stars, 82.3k forks, 105,861 commits (observed October 2026). It is stewarded by the OpenClaw Foundation (501(c)(3)). — [OpenClaw GitHub](https://github.com/openclaw/openclaw)
- OpenClaw timeline: first released November 24, 2025 (as "Warelay" according to Wikipedia; later Clawdbot); renamed Moltbot January 27, 2026 after Anthropic's trademark complaint; renamed OpenClaw January 30, 2026; Steinberger joined OpenAI on February 14, 2026 and the Foundation was formed; 247k stars on March 2, 2026; OpenClaw 2.0 (v2026.8.1) on August 30, 2026. — [Wikipedia: OpenClaw](https://en.wikipedia.org/wiki/OpenClaw); [CNBC](https://www.cnbc.com/2026/02/02/openclaw-open-source-ai-agent-rise-controversy-clawdbot-moltbot-moltbook.html)
- OpenClaw reached 100k stars within 48 hours of the January 2026 relaunch and became GitHub's most-starred repo by April. In May 2026 it had 373,616 stars, 62 releases in 30 days and 5.34M weekly npm downloads. Weekly star growth fell from +40k/week (February) to +1.7k/week (May). — [dev.to May 25 2026](https://dev.to/rosgluk/openclaw-vs-hermes-agent-stars-downloads-usage-2026-b07)
- Hermes: v0.2.0 public launch on March 12, 2026; v0.8.0 on April 8, 2026 (added `hermes claw migrate` for OpenClaw users, +6,400 stars in a day); v0.12 on April 30, 2026. 64k stars (April), 160,175 (May 25), 251.6k (October 2026). MIT license. — [KuCoin roundup](https://www.kucoin.com/blog/hermes-agent-vs-openclaw-which-open-source-ai-agent-wins-in-2026); [dev.to May 2026](https://dev.to/rosgluk/openclaw-vs-hermes-agent-stars-downloads-usage-2026-b07); [Hermes GitHub](https://github.com/nousresearch/hermes-agent)
- OpenRouter daily tokens (May 21, 2026): Hermes 458B/day (#1), OpenClaw 173B/day (#2). — [dev.to May 2026](https://dev.to/rosgluk/openclaw-vs-hermes-agent-stars-downloads-usage-2026-b07)
- NanoClaw: 30.9k stars, 12.8k forks. — [NanoClaw GitHub](https://github.com/nanocoai/nanoclaw)
- Leon: 17.6k stars. The 2.0 developer preview is in flux (March 29, 2026) and not production-ready. — [Leon GitHub](https://github.com/leon-ai/leon)
- Letta Code: 3.5k stars. — [Letta Code GitHub](https://github.com/letta-ai/letta-code)
- Khoj Cloud (hosted) was sunset in 2026, and self-hosting is now the only option. — [PromptQuorum Khoj review](https://www.promptquorum.com/power-local-llm/khoj-ai-second-brain-review)
- Real HN usage (about May 2026): daily briefings, Obsidian-as-memory, WhatsApp LLM access, calorie and to-do tracking, small-business quoting and invoicing, Jira-to-PR, nightly flashcard generation. Complaints: cost ($3.50 to $100+ per month), unreliability, and token waste on tasks that deterministic scripts would handle. Several users moved to NanoClaw, Hermes, or "Claude Code + cron" / "Tailscale + SSH". — [Ask HN: Who is using OpenClaw?](https://news.ycombinator.com/item?id=47783940)

### Inferences
- What users value, inferred from adoption and HN: (1) a phone chat channel they already use; (2) reliable scheduled briefings; (3) persistent memory they can edit (Obsidian or git); (4) MCP and skills extensibility; (5) increasingly, security and isolation and cost control. That last point explains the moves to NanoClaw and Hermes.
- Star counts are hype-sensitive. The OpenRouter token figures are a better proxy for active use and favor Hermes.

### Gaps
- I found no reliable figures for Discord or community sizes. The rate of active self-hosted deployments, as opposed to stars, is unknown. I did not verify the Open Interpreter and Khoj star counts in 2026.
