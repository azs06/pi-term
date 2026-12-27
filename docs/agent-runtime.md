# Moving model work out of AgentDO

This branch has an **opt-in experiment** for direct Sonnet 5.6 generation in Main. Production uses the existing path until the Worker is explicitly configured. No new infrastructure or storage migration is required to run the tests.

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

The Worker selects the runtime by provider, model and a provider session known to belong to Main. The same rule covers a Main run’s blocking Sonnet compaction when enabled. Unknown sessions, relayed providers, advisor calls, threads, side tasks and OptChat’s separate memory summarizer keep their current paths. A standalone system prompt or separate tool list bypasses the experiment. The current harness passes both in system messages. Payload callbacks cannot cross this boundary. Revisit routing before adding any Main `beforeProviderRequest` hook.

## Memory assessment

PR #455 advances a silent head in Main at boot and after runs. Its idle thresholds are 100 entries or roughly 2 MiB, then it aims to keep a recent user turn within 20 entries and roughly 512 KiB. These are serialized string lengths, not heap measurements. The full transcript remains available to history and memory. Boot preserves the active run, and normal trimming skips a busy run.

Two remaining costs differ.

- A memory rebuild previously collected the entire unread transcript before indexing. The branch reads four entries oldest-first and checkpoints the view and position before the next page. The memory view and summary tree still have their own costs.
- The active turn, including tool outputs and images, is already materialized by pi-durable before a provider request. The experiment moves provider-side prompt conversion, request serialization and response parsing out of the isolate. The Worker still holds the active messages. This cannot prevent a crash that precedes the request. Keep long-run compaction and image storage work independent.

## Running locally

Use the repository's Node 24 and locked dependencies. The following tests use a fake model and a captured Anthropic request, with no live credentials.

```sh
npx vitest run test/agent-runtime.test.ts test/memory.test.ts test/empty-reply.test.ts
npx vitest run -c vitest.node.config.ts test/node/agent-runtime.test.ts
```

For a trusted test environment, provision an independent high-entropy bearer secret (at least 32 characters) as `AGENT_RUNTIME_TOKEN` on both ends. Set `ANTHROPIC_API_KEY` on the Node process. The Worker keeps its existing provider configuration for model registration and other requests. Start the server with `node scripts/agent-runtime.ts`. It binds to loopback on `PORT` (default 8789). Put it behind a trusted TLS endpoint with request buffering, caching, body logging and automatic POST retries disabled. Set `AGENT_RUNTIME_ORIGIN` on the test Worker to the bare HTTPS origin without a trailing slash. Remove that variable to revert on subsequent requests. No stored data needs conversion.

**Trust boundary.** The endpoint receives real conversation content, tool results, images and system instructions. Use dedicated infrastructure that the user controls. Keep it isolated from sandboxes where generated code runs. Never place the token or provider secret in those sandboxes. The client rejects redirects. The server authenticates before reading messages, fixes the provider and model locally, and only accepts selected generation options.

## Protocol and failure behavior

- One HTTP POST per attempt, to `/v1/main/sonnet`. UTF-8 newline-delimited JSON carries a count and options, then messages in order. A user or tool message with images or more than 65,536 text code units can have a block descriptor followed by string chunks. Numeric image data or text fields declare exact UTF-16 lengths. Node fills them in order, 65,536 code units per chunk except at each field’s end. References cannot name a file or URL. Upgrade the server first. Both sides cap uploads at 32 MiB, 4 MiB per line, 4096 messages. Generation starts only after a complete upload.
- The harness calls `completeSimple` separately for compaction. For an eligible session, POST to `/v1/main/sonnet/summary`. Send the system message, user timestamp, declared text length and options, then JSON strings of 65,536 UTF-16 code units except for the last. Node verifies the length and reconstructs one user text block before calling the provider. Only the final reply crosses back. The harness retains summary validation, retry and checkpoint policy. AgentDO records usage once.
- The summary path avoids an extra transcript-sized JSON encoding in the Worker. The harness still constructs the summary input string there. This change does not enable compaction or change its thresholds. Upgrade the server before enabling this client. An older server will reject the summary path.
- Up to four simultaneous calls per process. The client and server each have a ten-minute timeout. Disconnects cancel the model request on the server when propagated by the transport.
- Partial snapshots are sampled at most four times a second. After 16 MiB of progress, the server reserves the final frame and stops sending progress. Slow clients apply backpressure to the HTTP writer. The model SDK may still queue events in the Node process.
- A broken stream keeps partial text as an error. The adapter never reissues an ambiguous request or executes a partial tool call. pi-durable retains its own retry and restart rules. A restart may still incur another provider charge. There is no cross-process exactly-once guarantee.

## Before expanding the rollout

1. Measure isolate peak memory, first-token latency, errors and token costs on the same long Main workloads with the switch off and on. Include a cold restart, repeated screenshots and disconnects through the actual TLS proxy. Loopback tests establish correctness only.
2. To remove the active transcript from the isolate, change where pi-durable derives context. Give a generation a fixed transcript cutoff and a bounded reader for authorized entries and image references. Test redaction, revocation and restart before allowing the process to pull history. Never expose an unrestricted database or blob reader.
3. If moving the execution loop, persist a generation identity and lease in the DO before dispatch. Validate the lease and current run on every result. Fence late replies after stop, steer or restart. Keep approval records, tool invocation IDs, decisions and receipts in the DO, and reconcile uncertain outcomes before retrying external effects.
4. Move another provider or conversation class only after comparing normal and failure behavior, including usage accounting, memory isolation and tool permissions. The hosting choice can follow measurements.
