# Moving model work out of AgentDO

The proposed first step is an **opt-in experiment** for direct Sonnet 5.6 generation in Main. Production uses the existing path until the Worker is explicitly configured. No new infrastructure or storage migration is required to run the tests.

## What this moves

```
Web, CLI, Mac
    ↕
Worker and AgentDO                         Trusted Node process
    SQLite, transcript, memory view
    active run and generation hooks
    approvals and tool execution
    model request ── streamed messages ──▶ normalize transcript
                                            build Anthropic payload
                                            call model, parse stream
    pi-durable    ◀── progress and result ──┘
    commit result, decide next action
```

The Worker has one writer for run state. The runtime is stateless across requests and has no tool dispatcher. It can propose a tool call exactly as a model can. Only a terminal reply returns to the harness for classification. The same usage, empty-answer retry, approval and tool hooks still run. The server uses the same Claude adapter, including the settled memory cache breakpoint.

## Memory assessment

PR #455 advances a silent head in Main at boot and after runs. Its idle thresholds are 100 entries or roughly 2 MiB, then it aims to keep a recent user turn within 20 entries and roughly 512 KiB. These are serialized string lengths, not heap measurements. The full transcript remains available to history and memory. Boot preserves the active run, and normal trimming skips a busy run.

Two remaining costs differ.

- A memory rebuild previously collected the entire unread transcript before indexing. The branch reads four entries oldest-first and checkpoints the view and position before the next page. The memory view and summary tree still have their own costs.
- The active turn, including tool outputs and images, is already materialized by pi-durable before a provider request. The experiment moves provider-side prompt conversion, request serialization and response parsing out of the isolate. The Worker still holds the active messages. This cannot prevent a crash that precedes the request. Keep long-run compaction and image storage work independent.

## Before expanding the rollout

1. Measure isolate peak memory, first-token latency, errors and token costs on the same long Main workloads with the switch off and on. Include a cold restart, repeated screenshots and disconnects through the actual TLS proxy. Loopback tests establish correctness only.
2. To remove the active transcript from the isolate, change where pi-durable derives context. Give a generation a fixed transcript cutoff and a bounded reader for authorized entries and image references. Test redaction, revocation and restart before allowing the process to pull history. Never expose an unrestricted database or blob reader.
3. If moving the execution loop, persist a generation identity and lease in the DO before dispatch. Validate the lease and current run on every result. Fence late replies after stop, steer or restart. Keep approval records, tool invocation IDs, decisions and receipts in the DO, and reconcile uncertain outcomes before retrying external effects.
4. Move another provider or conversation class only after comparing normal and failure behavior, including usage accounting, memory isolation and tool permissions. The hosting choice can follow measurements.
