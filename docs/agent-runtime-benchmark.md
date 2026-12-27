# Main request benchmark

Run `node scripts/runtime-bench.mjs 5` from the repo root with Node 24 and the locked dependencies. The argument is repetitions per workload and path, from 1 to 20, default 3. Output is newline-delimited JSON. Use a single repetition for a smoke check. No provider credentials or real chats are needed.

## First measurements

Median of five runs per path on macOS arm64, Node 24.24.0 and workerd 1.20260815.1, on top of #479. Each pair produced byte-identical provider request bodies. Each cell shows local → offloaded.

| Synthetic tool results | Highest sampled Worker JS heap (MiB) | SQL statements | Rows read | Provider received body (ms) | Reply complete (ms) |
|---|---:|---:|---:|---:|---:|
| 8 × 64 KiB text | 7.15 → 6.07 | 2 → 70 | 18 → 86 | 18 → 20 | 26 → 30 |
| 256 × 4 KiB text | 10.06 → 6.12 | 6 → 2,054 | 518 → 2,566 | 32 → 97 | 42 → 106 |
| 48 × 128 KiB text | 29.04 → 11.69 | 2 → 390 | 98 → 486 | 52 → 97 | 85 → 133 |
| 24 × 512 KiB image data | 53.02 → 19.45 | 2 → 198 | 50 → 246 | 42 → 92 | 75 → 137 |

The largest observed heap reduction was on the 12 MiB image workload. The many-small-results case shows the cost of entry-by-entry reads most clearly. In `src/runtime/transcript.ts`, each scan requests one entry with an adapter lookahead. The uploader then resolves each message by its conversation and entry ID. The pinned SQLite adapter checks the conversation for both operations. For 513 messages, that gives 2 × 513 statements for scans, another 2 × 513 for resolution and two for the head lookup.

The next experiment should reduce the scan count while retaining a bound on bytes read at once. Compare the many-small-results case against large images, check the same payload digests, and include edited entries and revocation in correctness tests. A fixed large page could raise memory on image-heavy runs.

## Method and limits

- A dedicated local Durable Object seeds only the SQLite read tables, using one question and alternating calls and results. Image fields are synthetic base64 strings. The benchmark exercises transport and serialization without image decoding. Restarting workerd on the same temporary storage keeps seeding allocations out of the measurements. The harness alternates which path runs first.
- The local path runs pi-durable's cold context derivation and the Sonnet adapter in the Worker. The remote path uses the referenced transcript, streaming client and actual Node runtime on loopback. Both send to the same kind of local fake streaming provider. Each trial checks the message count, provider request count, minimum payload size and final answer. Each pair checks the SHA-256 digest of the outgoing provider body.
- The inspector polls V8's `Runtime.getHeapUsage` with a 2 ms pause between replies and takes a final sample. These runs had 5–11 samples each. Synchronous work can hide short peaks. `baseline`, `peak`, `delta` and `backing` are bytes. The table reports the maximum observed `usedSize`, including the cold baseline. Backing storage is reported separately. Native allocations, total isolate memory and the Node server's heap are outside this metric.
- SQL counts exclude schema setup and seeding. Wall times start before dispatch to the cold object and include measurement overhead. `uploadMs` ends when the mock provider receives the whole body. `totalMs` ends when the caller receives the result. Neither measures real model latency. The token counts in the fixture are synthetic.
- This isolates the request path. It omits AgentDO boot, live tools, memory indexing, approvals, compaction, concurrent chats and production TLS. These results cannot establish that Main stays under the 128 MiB limit. Before rollout, compare real Main workloads with the pilot off and on, including cold starts, errors, disconnects, CPU, first visible response and billed usage.
