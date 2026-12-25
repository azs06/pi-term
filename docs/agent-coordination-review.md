# PiTerm agent coordination and reliability review

Reviewed on 21 December 2026 against PiTerm commit `63fa4b4b` and the live Factory setup. This is a snapshot and a proposal. The changes below have not been implemented as part of this review.

## Recommendation

Start with reliable handoffs, connector removal and accurate run-limit explanations. These address failures we observed while coordinating Main, Factory Manager and Factory Growth. Then add event triggers, agent health reporting and memory maintenance.

| Priority | Change | Estimated effort |
| --- | --- | --- |
| P1 | Preserve blocked handoffs and show what happened | Medium |
| P1 | Identify affected agents before removing a connector | Small |
| P1 | Explain which requests consume autonomous runs | Small |
| P2 | Trigger work from verified events | Medium |
| P2 | Show agent health and useful outcomes | Medium |
| P2 | Keep decisions and working notes current | Medium |

## P1 · Reliable handoffs

Main tried to send Growth the result of a request after Growth had used its one autonomous run for the day. Raising the spending cap left the run cap unchanged. Growth never received that message.

[sendMessage](../src/agent-do.ts#L3586-L3645) can reject a message before admission when the recipient is paused or over its limit. In that case the recipient has no record of the request. [AgentCaps.deliver](../src/agents/caps.ts#L241-L306) can also refuse work after admission and leave a note in the recipient's chat. The sender needs to know which outcome occurred.

Give each handoff a stable ID, sender, recipient, original request, deadline, status and result. Show pending, accepted, working, completed, failed, cancelled and expired states on the existing message cards. Distinguish delivery from completion. Let the sender opt into deferral for temporary limits. Keep manual pauses in force and require an explicit resume. Preserve the original source and approval requirements when retrying.

**Verify** that retries and restarts deliver once, respect the recipient's current limits and never redirect a request to a different agent with the same name. Expired or cancelled work must never start. A declined request must show the reason and whether it reached the recipient.

## P1 · Connector dependencies

After the redundant Factory connections were deleted, Manager and Growth still referenced `factory-read`. Both assignments were repaired during setup. The underlying behavior is reproducible from the code paths.

[Connector removal](../src/agent-do.ts#L8059) deletes the connector and cached tool information. [Agent settings](../public/app/ui/agents/AgentFields.tsx#L851-L878) combine available connectors with saved names, so a missing connection can still appear checked. [Runtime selection](../src/agent-do.ts#L7837-L7849) only returns configured servers.

Show affected agents before removal. Offer to detach them or explicitly choose a replacement. Show changes in tool access and approval requirements before applying them. Mark stale assignments as unavailable and flag references in briefs for review.

**Verify** that deleting a connector cannot leave a healthy-looking assignment, silently grant broader access or automatically reconnect an agent when a new server reuses the old name.

## P1 · Run-limit explanations

PR #405 improved how PiTerm distinguishes budget and run limits. The [settings hint](../public/app/ui/agents/AgentFields.tsx#L818) still says only scheduled runs count. [The agent tool](../src/agents/extension.ts#L183-L184) and [admission checks](../src/agents/caps.ts#L209-L215) show why a message from Main can also consume the recipient's allowance.

Suggested copy for the daily run field:

> Scheduled checks and requests from Main or other agents count toward this limit. Your direct messages do not.

Show the daily breakdown by source, remaining runs, spend, reset time and time zone. For example, one scheduled check, one request from Main and one from Ricky use all three runs even if money remains.

**Verify** the display after a limit edit, a direct user message, a retry and a day boundary. Explain the actual reason for refusal without suggesting a spending increase when the run count is exhausted.

## P2 · Event-driven activation

Build on existing scheduling and watch support. Use authenticated events, stable event IDs, deduplication, bounded retries and expiry. Recheck current permissions, pauses, limits and product state before starting work.

| Event | Proposed response |
| --- | --- |
| Ricky finds credible buying evidence | Manager reviews the source and checks for duplicates |
| Founder selects an idea | Main prepares a Factory plan for approval |
| Owner approves a specification and a paid build | Start or resume the tracked builder session once |
| PR checks fail | Notify the existing builder with the failing revision |
| Founder approves marketing for a verified release | Growth drafts a campaign once resumed |
| A qualifying customer pays | Manager evaluates the experiment against its criteria |

Events carry evidence. They cannot grant owner approval, resume a paused agent or authorize publication.

## P2 · Agent health and effectiveness

Show seven-day spend, completed runs, blocked dependencies, unresolved handoffs, last useful result and when the agent last checked its sources. Separate successful execution from useful coverage.

Examples from the audit illustrate the distinctions. Ricky reported a stale archive. Jobber reported exhausted Firecrawl credits and incomplete source coverage. Growth was intentionally paused. Vandelay was available on demand. These historical observations should expire as fresh evidence arrives.

## P2 · Memory maintenance

Ricky and Growth were close to their 8,000-character notes limits. Ricky's working notes told it to stop when the archive was stale even though its brief specified a Hacker News fallback. That conflict was corrected during setup.

Separate objectives, dated founder decisions, verified facts, active work, rejected ideas and historical summaries. Identify conflicts with the current brief. Preview compaction, retain source links and preserve a recoverable history of superseded decisions.

## Keep in place

At review time Main, Manager and Growth shared one `factory` connection with ten tools. Five writes required approval. Manager was active and Growth was paused. Keep these controls, the current models and the existing agent roster while measuring the proposed improvements.

Factory owns product decisions, experiments, releases and campaign records. PiTerm owns general coordination, delivery status, agent permissions and run accounting.

## Review limits

This review used source inspection and live configuration reads. It did not trigger paid runs, simulate outages or test retry behavior in production. Effort estimates are relative. Recheck the cited code and live settings before implementation.
