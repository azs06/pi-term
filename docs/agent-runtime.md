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
    entry references ── bounded chunks ─▶ assemble and normalize transcript
                                            build Anthropic payload
                                            call model, parse stream
    pi-durable    ◀── tools or final ───────┘
    commit result ── checkpoint ─────────▶ schedule next call or finish batch
```

The Worker has one writer for run state. The runtime keeps a short-lived set of attempt IDs for duplicate detection. It has no durable conversation state or tool dispatcher. Node decides whether to yield a tool batch or a final result. The harness checks that decision and commits the outcome. The same usage, empty-answer retry, approval and tool hooks still run. The server uses the same Claude adapter, including the settled memory cache breakpoint.

The Worker selects direct Anthropic Sonnet 5.6 in Main by conversation and model at the generation or compaction task. The checkpoint fixes the model for a request even after restart. Relayed providers, advisor calls, threads, side tasks and OptChat’s separate memory summarizer keep their local model paths. The current harness passes tools and prompts in system messages. Unexpected separate prompts, tool lists or missing session IDs fail closed. Payload callbacks cannot cross this boundary. Revisit routing before adding a Main provider hook.

## Reading Main's transcript

The registry adapter scopes the change to preparation, generation, compaction selection and summarization. It preserves the task runtime identity used for crash accounting and provider sessions. The adapter relies on the locked pi-durable 1.7 phase definitions and internal context and compaction helpers. Check those contracts on upgrades, including how each hook consumes messages. Hooks that need message bodies must resolve them explicitly.

1. Capture the head and inclusive tail, using the persisted cutoff for requests. Ask SQLite for one entry per page. The storage implementation also reads a lookahead row. Keep system messages, tool identities, usage and lengths for planning. Reuse pi-durable’s edit selection, tool ordering and estimates on this outline. Never persist the outline.
2. Main's memory hook locates the first message by entry ID and attaches the memory view to its reference. Empty-reply continuation text stays request-only. References are keyed by object identity and rebuilt on each invocation. A replacement reads the replacing entry, never the omitted content.
3. As the upload advances, read each selected message through Main's conversation-scoped storage API. Stream large fields to Node, where the full transcript is assembled. There is no callback endpoint, shared database credential or second durable copy. Missing rows and cancelled requests stop the upload.
4. For compaction the Worker measures the selected serialized parts and streams them into the normal prompt template. The runtime joins the complete prompt. The same truncation, tool pairing, instructions and retry rules apply.

## Memory assessment

PR #455 advances a silent head in Main at boot and after runs. Its idle thresholds are 100 entries or roughly 2 MiB, then it aims to keep a recent user turn within 20 entries and roughly 512 KiB. These are serialized string lengths, not heap measurements. The full transcript remains available to history and memory. Boot preserves the active run, and normal trimming skips a busy run.

Two remaining costs differ.

- A memory rebuild previously collected the entire unread transcript before indexing. The branch reads four entries oldest-first and checkpoints the view and position before the next page. The memory view and summary tree still have their own costs.
- The Worker still reads and parses individual SQLite rows. Planning costs grow with entry count, system sections and memory view size. A compacted opening can need the original question and adjacent user blocks together. Selected rows are reread during upload, trading storage work for lower retention. The harness's idle context cache is disabled for all conversations when the runtime is configured so a previous local range cannot keep collecting remote commits. Other chats still use their local context readers.
- No hard isolate memory guarantee follows from the wire limits. Tool execution, copying a single large entry, live responses and concurrent work can still consume memory. An upload over 32 MiB is rejected.

See the [local request benchmark](agent-runtime-benchmark.md) for sampled Worker heap, SQLite reads, payload parity and latency across four workloads.

## Running locally

Use the repository's Node 24 and locked dependencies. The following tests use a fake model and a captured Anthropic request, with no live credentials.

```sh
npx vitest run test/runtime-{transcript,transport}.test.ts test/agent-runtime.test.ts test/memory.test.ts test/empty-reply.test.ts
npx vitest run -c vitest.node.config.ts test/node/agent-runtime.test.ts
```

For a trusted test environment, provision an independent high-entropy bearer secret (at least 32 characters) as `AGENT_RUNTIME_TOKEN` on both ends. Set `ANTHROPIC_API_KEY` on the Node process. The Worker keeps its existing provider configuration for model registration and other requests. Start the server with `node scripts/agent-runtime.ts`. It binds to loopback on `PORT` (default 8789). Put it behind a trusted TLS endpoint with request buffering, caching, body logging and automatic POST retries disabled. Set `AGENT_RUNTIME_ORIGIN` on the test Worker to the bare HTTPS origin without a trailing slash. Remove that variable to revert on subsequent requests. No stored data needs conversion.

**Trust boundary.** The endpoint receives real conversation content, tool results, images and system instructions. Use dedicated infrastructure that the user controls. Keep it isolated from sandboxes where generated code runs. Never place the token or provider secret in those sandboxes. The client rejects redirects. The server authenticates before reading messages, fixes the provider and model locally, and only accepts selected generation options.

## Tool rounds

Each request advances the run by one model step. Node sends a `tools` frame only for a complete tool-use response with distinct, nonempty call IDs. An ordinary `final` frame cannot dispatch tools. Invalid batches fail visibly. AgentDO still checks the tools offered at the cutoff, asks for approvals, records decisions, executes calls and commits their results. The HTTP request ends before approvals or execution.

The harness creates a new task after each batch. The Worker verifies the current task against the live run and sends its first entry ID, turn count, current head marker and transcript cutoff. Each attempt has a separate lease. The harness applies steering, stops and turn limits before submitting the next request. Node receives the fresh authorized transcript on every step.

Before upload, AgentDO rebuilds the preceding batch's receipt from the original assistant entry and each terminal tool task in SQLite. It checks the generation owner, conversation, call ID and committed result entry. Replacement edits cannot act as receipts. This reads the original proposal once more for its arguments and leaves result bodies for the streaming uploader.

Each Node replica checks the proposal fingerprint, unique task and entry IDs, cutoff, error flags and one result per call in order. Tool errors and denials count as results. A synthetic missing result blocks continuation. A changed head can remove an entire batch during compaction or handoff. For a run with no first entry yet, the first request uses single-step classification.

A warm process additionally checks a fingerprint of the pending proposal under a hash of the provider session and first entry. At most 4,096 pending fingerprints are retained for up to ten minutes, without retaining arguments, results or prompts. A fresh replica trusts the authenticated Worker for the database checks. A receipt records a committed outcome and cannot establish whether an interrupted external action took effect. Neither path authorizes retrying a side effect. A new attempt for a disconnected run can replace the aborted request without waiting for the old provider to finish.

## Scheduling and recovery

Node admits up to four uploads and provider calls at a time per process. Further requests wait in arrival order before prompt assembly. The server reserves capacity for scheduling decisions and rejects excess requests. Cancellation removes a waiter. No queue survives process loss. AgentDO retains the durable checkpoints, approvals, turn cap, hooks, timers and atomic task creation.

Every reply request carries the tool names that require sequential execution and the local retry base delay. Node returns an initial dispatch mode and a retry base delay with the terminal frame. A batch containing MCP or a plugin write always runs sequentially. With requests queued, Node serializes other batches too and doubles the retry base. The Worker rejects a plan that violates ordering or supplies a delay outside the one-to-two-times range. The harness still checks retry eligibility, retry count and the delay cap, then persists the wake time. Transport failures without a plan use the local policy.

A continuation with no new input can start at its own tool proposal. A receipt may refer to that first entry, never an earlier one.

When Main reaches a tools checkpoint, the Worker verifies task outcomes against the live slots. It posts only call IDs, generation and assistant IDs and committed task and result entry IDs to `/v6/main/sonnet/schedule`. Node returns one instruction under a fresh 30-second lease. A sequential dispatch must match the first pending call. The Worker rechecks ownership and the slot before creating the task and advancing the checkpoint together. Once every call has settled, Node releases the post-tool boundary. No model slot is held while tools run or wait for approval.

If the Worker dies while waiting for the instruction, another replica can schedule from the same checkpoint. A stale response or unavailable scheduler ends the run visibly. An interrupted unsafe tool, a failed task or an unconfirmed MCP, HTTP API or plugin write stops the run before another call or generation. The Worker records blocked results for unstarted calls, settles the submission as interrupted and keeps queued input under the normal failure policy. A denied approval is a settled result. Parallel calls already launched may have run.

Check the destination before requesting another attempt. The runtime cannot infer external success from a lost response. It relies on the tool's replay policy and structured outcome. Codemode only admits reads and rechecks permissions before reusing a journal result. No general recovery is implied for tools that hide uncertain effects in ordinary results or introduce new nested write paths. Keep the pilot enabled through recovery of in-flight work.

## Generation leases and recovery

A Main model attempt belongs to one durable generation or compaction task. Before dispatch, AgentDO stores the task, phase, attempt number, transcript cutoff, fresh UUID and expiry under `runtime-lease:<task>` and waits for storage to sync. The record contains no prompt, tool arguments or credentials. Only the UUID and expiry cross the boundary in `x-pi-attempt` and `x-pi-expires` (Unix milliseconds). The bearer token still authenticates requests.

Every partial, tools and final frame carries the UUID in `attempt`. The Worker checks the signal, deadline, durable owner and frame ID before forwarding it. Cancellation revokes ownership immediately. Cleanup uses the ID to avoid deleting a successor. Once the result enters the harness, its existing abort and commit checks guard the transition into a tool round. Steering retains the harness’s normal queue semantics.

On startup AgentDO retires abandoned leases before resuming any tasks. The old HTTP stream cannot be reattached. The harness handles a crashed generation as an interrupted attempt and applies its existing retry policy. A new dispatch, including a repeated summary, gets a fresh ID. A provider may still bill a request whose response was lost. There is no automatic replay of tools by the runtime.

Each Node process rejects duplicate IDs until expiry, with room for 4,096 unexpired IDs. This guard does not survive server restart or coordinate replicas. Keep proxy retries off. Disable offloading during protocol upgrades and upgrade both sides before enabling it. A version mismatch fails closed.

## Protocol and failure behavior

- One HTTP POST per attempt, to `/v6/main/sonnet`. UTF-8 newline-delimited JSON carries a count and options, then messages in order. A user or tool message with images or more than 65,536 text code units can have a block descriptor followed by string chunks. Numeric image data or text fields declare exact UTF-16 lengths. Node fills them in order, 65,536 code units per chunk except at each field’s end. References cannot name a file or URL. Keep the pilot disabled while upgrading both sides to v6. Both sides cap uploads at 32 MiB, 4 MiB per line, 4096 messages. Generation starts only after a complete upload.
- The harness calls `completeSimple` separately for compaction. For an eligible session, POST to `/v6/main/sonnet/summary`. Send the system message, user timestamp, declared text length and options, then JSON strings of 65,536 UTF-16 code units except for the last. Node verifies the length and reconstructs one user text block before calling the provider. Only the final reply crosses back. The harness retains summary validation, retry and checkpoint policy. AgentDO records usage once.
- The summary path avoids an extra transcript-sized JSON encoding in the Worker. The harness generates the prompt template with an empty conversation and the Worker streams the selected conversation into it. This change does not enable compaction or change its thresholds. Upgrade the server before enabling this client. An older server will reject the summary path.
- Up to four simultaneous calls per process. The Worker sets a ten-minute lease. The server uses the remaining time and checks expiry again after upload. Disconnects cancel the model request on the server when propagated by the transport.
- Partial snapshots are sampled at most four times a second. After 16 MiB of progress, the server reserves the final frame and stops sending progress. Slow clients apply backpressure to the HTTP writer. The model SDK may still queue events in the Node process.
- A broken stream keeps partial text as an error. The adapter never reissues an ambiguous request or executes a partial tool call. pi-durable retains its own retry and restart rules. A restart may still incur another provider charge. There is no cross-process exactly-once guarantee.

## Before expanding the rollout

1. Measure isolate peak memory, first-token latency, errors and token costs on the same long Main workloads with the switch off and on. Include a cold restart, repeated screenshots and disconnects through the actual TLS proxy. Loopback tests establish correctness only.
2. Profile SQLite reads and CPU as the active range grows. A persisted projection would require invalidation on erasure, schema versioning and a rebuild path. Keep the runtime unable to request arbitrary rows or blobs.
3. Exercise real connector outages and overload across replicas. Compare per-process queue times and check that uncertain writes are reconciled before any new user-requested attempt.
4. Move another provider or conversation class only after comparing normal and failure behavior, including usage accounting, memory isolation and tool permissions. The hosting choice can follow measurements.
