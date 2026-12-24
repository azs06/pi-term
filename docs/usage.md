# Usage

<picture>
  <source srcset="../.github/assets/shot-usage-dark.png" media="(prefers-color-scheme: dark)">
  <source srcset="../.github/assets/shot-usage-light.png" media="(prefers-color-scheme: light)">
  <img src="../.github/assets/shot-usage-light.png" alt="PiTerm usage dashboard" width="100%">
</picture>

The sidebar's **Usage** view charts what the models cost: a stacked bar per day (Price or Tokens, over 7, 30 or 90 days; tap a day for its models), and per model its price and share, calls, tokens in and out, the average per call and the price per million tokens. Every answer the provider sends, in the chat and in job and helper conversations, is written to a ledger (`src/usage/`, a `usage_calls` table in the AgentDO's SQLite) by a generation hook, and the memory compactor's calls and the summaries of long chats too; a call recorded twice is kept once. pi-durable itself keeps only a running total per model, with no dates, so the chat's earlier answers are read back from its transcript once (their usage and time are stored in each). Answers through the Mac's own login (the relayed `openai/*`, `openai-codex/*` and `zai/*` models) count $0, since a subscription isn't billed per call; pi prices them like API calls, and the view shows that figure apart, as what they'd have cost at API prices. Earlier job, helper and compactor calls can't be recovered, and tool costs aren't counted: web searches, photo descriptions, voice transcription, and generated images.
