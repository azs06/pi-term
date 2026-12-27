# Post-Mortem: `AgentDO` 128 MB Durable Object OOM Crash

**Date:** 2026-12-27  
**Component:** `AgentDO` (`pi-term` Durable Object) + web client  
**Severity:** High — Main chat repeatedly crashed mid-turn with no error displayed, eventually failing even cold context reads.

---

## 1. Incident Summary

On **2026-12-27**, `AgentDO` repeatedly exceeded Cloudflare's **128 MB Durable Object isolate memory limit** and reset mid-turn during Main chat runs. Because the isolate was killed before writing a `pi.assistant` entry — and the web client dropped `runFailure` on WebSocket reconnect — every crash appeared to the user as the agent silently stopping after running tools.

---

## 2. How It Manifested

- **Trigger:** Six full-page PNG screenshots (inline base64) were appended as `pi.tool-result` entries in Main chat.
- **Degradation curve:**
  1. **Turn 1** on a fresh isolate barely fit under 128 MB and emitted tool calls.
  2. **Turn 2** (after tool results were appended) exceeded 128 MB and killed the isolate.
  3. After a few more turns, **even a cold `GET /context`** (which calls `root().context()`) immediately crashed `AgentDO`.
- **Live Cloudflare log (`wrangler tail pi-term`):**
  ```json
  {
    "wallTime": 1241,
    "outcome": "exception",
    "exceptions": [{
      "name": "Error",
      "message": "Durable Object's isolate exceeded its memory limit and was reset."
    }]
  }
  ```

---

## 3. Root Cause (Why `AgentDO` Hit 128 MB)

Five compounding factors caused the crash and hid it from the user:

1. **Main chat never advanced a `pi-durable` head marker (unbounded lifetime scan):**
   Main chat replaces older turns in the model prompt with OptChat's folded memory view (`src/memory/extension.ts`). Because Main did not run `pi-durable` compaction, no head marker was ever written. On every LLM turn, `GenerationTask.prepare` scanned **every entry ever written to Main** — including ~12+ MB of older inline base64 PNG screenshots that OptChat discarded before sending the request.
2. **Double-loading the full transcript in `beforeRequest`:**
   `memoryExtension.beforeRequest` called `root().context()` to locate the current run's first message while `GenerationTask` already held the full active context in memory, doubling peak heap right before serializing the LLM request.
3. **Uncompressed inline PNGs stored directly inside transcript rows:**
   - `src/screenshot.ts` captured raw PNGs (a 6-part `full_page` capture on a photo-heavy page was ~16 MB, ~7× larger than JPEG).
   - Every screenshot was stored inline as base64 in `pi.tool-result` SQLite rows, inflating every subsequent context scan.
4. **No single-run memory ceiling:**
   - Main had no mid-run auto-compaction, allowing a long tool-heavy run to grow unboundedly before going idle.
   - Even after trimming idle history, a single run taking dozens of screenshots (or many parallel screenshots in one round) could still exceed 128 MB.
5. **Silent failure on OOM reset:**
   - After repeated isolate resets during `GenerationTask`, `pi-durable` ended the run via `endCutOff()` with `status: "unanswered", reason: "restart_limit"` and **no `pi.assistant` entry**.
   - The isolate reset severed the client WebSocket; on reconnect, `snapshot` in `public/app/state.js` did not surface `runFailure`, leaving the chat idle with no error indicator.

---

## 4. Fixes Shipped

| Layer | PR | Merge Commit | Change |
|---|---|---|---|
| **Bound lifetime context scan** | **#455** | `192bd521` | Added `trimMainContext()` in `src/memory/extension.ts`: writes a silent `pt.memory-head` marker whenever Main exceeds 100 entries or 2 MB, trimming back to ≤ 512 KB when idle and to `live.run.first` at boot (`allowBusy: true`, before `harness.resume()`) so a mid-run OOM recovers instead of crash-looping. Scans 4 entries per page to cap peak scan memory. |
| **Eliminate double context load** | **#455** | `192bd521` | `memoryExtension.beforeRequest` reads only the single `firstEntry` (`api.entry(firstEntry)`) instead of calling `root().context()`. |
| **Shrink screenshot bytes** | **#458** | `7a3b203f` | `src/screenshot.ts` captures JPEG (quality 85) for the model (up to 7× smaller on photo-heavy pages), keeping real PNGs only when `save_to` is used. |
| **Bound long single runs (tokens)** | **#456** | `3e47ce25` | Enabled mid-run auto-compaction for Main at the selected model's limit (400k tokens / 70% of smaller windows) while preserving OptChat's memory view, first message (capped via `cutFirst`), steers, and forget behavior. |
| **Offload tool screenshots from transcript rows** | **#467** | `f1fdb455` | Added `src/tool-images.ts`: tool-result images are stored in `pt_tool_images`, leaving small neutral placeholders in transcript JSON. Requests hydrate statelessly within a hard 6M-char ceiling across parallel calls (batch-evicted to preserve prompt caching) and prune when idle. |
| **Surface DO crashes in the UI** | **#455**, **#457**, **#465**, **#470** | `192bd521`, `efa291e8`, `ac1cca4a`, `2d251949` | `snapshot` surfaces `runFailure` (`restart_limit` / `interrupted`) into the transcript, and `hasTrailingError()` in `public/app/state.js` inspects entry kinds so older retried errors or agent messages cannot hide a crash or compaction failure. |

---

## 5. Verification & Remaining Bounds

- **Idle & boot trimming (#455):** Verified on ~12 MB of old Main history — trims back to ~0.5 MB on idle, recovers cleanly on mid-run restart, and keeps system prompt/tools intact across `GenerationTask.prepare` (0/12 lost-prompt races, down from 6/12 before fixing mid-run forced trims).
- **Screenshot storage & parallel ceiling (#467):** Verified with 50 large screenshots in one run and 18 parallel 1.89 MB browser captures — transcript rows stay tiny, per-request hydrated images stay ≤ 6M chars (down from 34M before enforcing the parallel ceiling), batch eviction cuts prompt-cache breaks from 40 to 4 over 60 shots, and idle pruning clears blobs.
- **Known limits outside this fix:**
  - User-uploaded photos (up to ~1.4 MB base64 per message) remain inline on `pi.user` entries until trimmed.
  - Legacy inline screenshots from before #467 remain in historical SQLite rows (bypassed on active turns by `pt.memory-head`).

---

## 6. Lessons Learned

1. **Check live runtime logs first:** Code review alone surfaced plausible causes, but 30 seconds of `wrangler tail` immediately isolated the exact 128 MB Durable Object reset.
2. **Prompt truncation is not a storage scan bound:** OptChat dropped old turns from the *prompt*, masking that `pi-durable` was still loading Main's entire lifetime history into DO RAM on every turn.
3. **Never trim a busy conversation concurrently with `GenerationTask.prepare`:** Only boot-time trimming (before `harness.resume()`) is safe while busy; trimming mid-flight can hide `pi.system` after `prepare` planned not to write a new baseline.
4. **Never let an OOM fail silently:** Because a Durable Object reset drops the WebSocket, `runFailure` must be reconstructed from `snapshot` on reconnect, not only from live events.
