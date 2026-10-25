# pi-term web app: performance baseline (pre-React), 2026-10-25

Repo pi-term, branch `main` @ beeb2b5. No tracked file was modified.
Measured with Chromium through Playwright MCP on an Apple-silicon Mac (macOS 26), 1280x800 viewport, local `wrangler dev`.
Where a phone is relevant, numbers are also given at 4x CPU throttle (CDP `Emulation.setCPUThrottlingRate`).

Scripts used, kept out of the repo (one-off Playwright/CDP harnesses):
- `meta.mjs`: same esbuild options as `scripts/build.ts` + `metafile:true`, output to `distmeta/` (`node meta.mjs <outdir>`). Hashes differ from `dist/`; byte sizes are identical.
- `load.js`: 5 cold loads in fresh browser contexts (performance APIs + CDP `Performance.getMetrics` + one trace).
- `render.js` / `render4x.js`: synthetic streaming harness (patched WebSocket, injected frames). Run through `browser_run_code_unsafe` with `filename` (copy them under `.playwright-mcp/` first; the MCP only reads files under the repo root).
- Screenshots: `fresh.png` (fresh profile after token), `after-stream.png`.

---

## 1. Bundle

`npm run build` (esbuild, ~0.7 s). Sizes are raw / gzip -9.

| Output | Raw | Gzip | When loaded |
|---|---|---|---|
| `dist/app/app.js` | 293,810 B | 96,414 B | first paint (module script, `index.html:665`) |
| `dist/app/style.css` | 95,777 B | 17,514 B | first paint (render-blocking) |
| `dist/index.html` | 44,503 B | n/a | first paint (whole UI skeleton is static HTML, 618 tags) |
| `chunks/chunk-*.js` (shared runtime stub) | 149 B | ~0.4 KB | first paint (static import of app.js) |
| `chunks/dist-*.js` = **@pierre/trees** (+ preact, preact-render-to-string) | 256,604 B | 75,478 B | **every page load** (see finding below) |
| `chunks/dist-*.js` = **@pierre/diffs** (+ shiki core, hast, oniguruma-to-es…) | 665,985 B | 185,728 B | only when a diff is opened (`app.js:5230`) |
| `chunks/wasm-*.js` (oniguruma wasm inlined) | 622,400 B | 230,215 B | only if the diff view uses the wasm engine |
| ~395 other chunks: one per shiki language grammar / theme | 11.6 MB raw total for all JS / 2.25 MB gz | | only when that language is highlighted |

`dist/app/chunks` is 29 MB on disk because it holds 800 files: ~401 `.js` and their `.map` sourcemaps. JS alone is 11.6 MB raw / 2.25 MB gz, almost all shiki grammars (largest: emacs-lisp 790 KB, cpp-macro 786 KB, wolfram 262 KB, typescript/jsx/tsx/js ~175-181 KB each).

**Finding: @pierre/trees is not lazy.** `const diffTree = changedFilesTree(...)` runs at module top level (`public/app/app.js:5186`), and `changedFilesTree` calls `import("@pierre/trees")` immediately (`app.js:4825`). All 5 measured loads fetched the 256 KB trees chunk ~200-340 ms after navigation, and the `load` event waits for it. Only `makeFolders` (`app.js:351`) is truly on-demand.
**Effective first-load JS = app.js 96 KB gz + trees 75 KB gz ≈ 172 KB gz (550 KB raw).**

### Top contributors to app.js (esbuild metafile, minified bytesInOutput)

| Input | Bytes | Share |
|---|---|---|
| `public/app/app.js` | 181,460 | 62% |
| `public/app/state.js` | 46,491 | 16% |
| `marked` 14.1.4 | 35,603 | 12% |
| `dompurify` 3.2.4 | 21,736 | 7% |
| `public/app/usage.js` | 7,071 | 2% |
| `public/app/ticker.js` | 1,124 | <1% |

Third-party code in the entry is only marked + DOMPurify (~57 KB min). Note @pierre/trees already bundles **preact** into its chunk, so a framework runtime is already shipped (lazily, but currently on every load).

Serving: local wrangler serves assets gzip, `Cache-Control: public, max-age=0, must-revalidate` with ETag; `app.js`/`style.css` are unhashed names (chunks are hashed). The service worker (`public/sw.js`) does no caching.

---

## 2. Driving the app locally (no runner attached)

1. `npm run dev` in the background (it runs `node scripts/build.ts` first, then `wrangler dev --local --enable-containers=false --var PI_TERM_TOKEN:dev`).
2. Wait for `[wrangler:info] Ready on http://localhost:8787` in its output (~15-20 s first time). Port is 8787.
3. Open `http://localhost:8787/`.
4. Token: a fresh browser profile gets the modal `#token-dialog` open (it calls `/whoami`, gets 401). Fill `#token-input` with `dev` and press Enter. Or pre-seed before load: `context.addInitScript(() => localStorage.setItem('pi-term.token','dev'))`. The Playwright MCP's default profile already has `pi-term.token = dev` stored.
5. Ready signal: wait until `document.querySelectorAll('#log > *').length > 0` (or `#empty` not hidden for an empty chat). This happens ~300-350 ms after navigation once the token is set (the WebSocket `/client` snapshot arrives).

What renders with no runner: the full layout (bar with model picker "DeepSeek V4.1 Flash", Temporary button, project chip), sidebar (Agents list: Main/Trip helper/Haiku buddy/Reddit scout; Today, Files, Artifacts, Memory, Usage; Devices: **Mac asleep**; Projects list), the composer, the context meter, and the Main transcript (25 items). The transcript and sidebar data come from local Durable Object state in `.wrangler/state/v3/do` (29 MB of earlier local sessions); on a clean clone the chat would be empty.
What does not work: anything that needs the Mac/cloud runner: tools, the Files tree, git/projects changes, diffs (so the @pierre/diffs chunk cannot be exercised without faking data).
Console: exactly 2 errors on a fresh profile, `Failed to load resource: 401 (Unauthorized)` from the requests made before the token is entered; zero errors/warnings afterwards and with a stored token.

**Warning:** `.dev.vars` holds real `ANTHROPIC_API_KEY` and `DEEPSEEK_API_KEY`, and the AI/Artifacts bindings hit remote resources even in local dev. Sending a message in the dev UI makes paid model calls. To exercise streaming, inject frames instead:

```js
// before load (addInitScript): capture the socket
const Orig = window.WebSocket; window.__sockets = [];
window.WebSocket = class extends Orig { constructor(...a) { super(...a); window.__sockets.push(this); } };
// after the first snapshot: feed any server message through the app's own handler -> reduce() -> scheduleRender()
const inject = (msg) => window.__sockets.at(-1).dispatchEvent(new MessageEvent('message', { data: JSON.stringify(msg) }));
inject({ type: 'snapshot', snapshot: { entries, tools: [], run: { id: 1 }, inbox: [], agent: { model: { provider: 'deepseek', modelId: 'deepseek-flash' } }, usage: { models: {}, tools: {} } }, runners: [] });
inject({ type: 'events', events: [{ type: 'message_start', message: { role: 'assistant', content: [], provider: 'deepseek', model: 'deepseek-flash' } }] });
inject({ type: 'events', events: [{ type: 'message_update', changes: [{ type: 'text_start', contentIndex: 0, block: { type: 'text', text: '' } }] }] });
inject({ type: 'events', events: [{ type: 'message_update', changes: [{ type: 'text_delta', contentIndex: 0, delta: 'Hello ' }] }] });
inject({ type: 'events', events: [{ type: 'run_end' }] });
```
Entry shapes: user `{id, kind:'pi.user', model:[{role:'user', content:'text'}]}`; assistant `{id, kind:'pi.assistant', model:[{role:'assistant', content:[{type:'text',text}|{type:'toolCall',id,name,arguments}], provider, model, stopReason}]}`; tool result `{id, kind:'pi.tool-result', model:[{role:'toolResult', toolCallId, toolName, content:[{type:'text',text}], isError:false}]}`. Frames without `conversationId` count as in focus. The real server stays connected and idle, so it does not overwrite injected state (it sends a `status` reply every 30 s).

Stop: kill the background task, then check `lsof -nP -iTCP:8787 -sTCP:LISTEN` and kill any surviving `workerd` PID.

---

## 3. Load timing (5 cold loads, fresh context, token pre-seeded, localhost)

| Metric | Run 1 (cold server cache) | Runs 2-5 range | Median (1-5) |
|---|---|---|---|
| TTFB | 18 ms | 5-9 ms | 8 ms |
| First paint | 324 | 228-260 | 232 |
| FCP | 356 | 244-292 | 280 |
| DOMContentLoaded end | 346 | 232-250 | 245 |
| load event end | 504 | 386-439 | 413 |
| First transcript item in `#log` (WebSocket snapshot rendered) | 624 | 311-348 | 326 |
| Long tasks (>50 ms, PerformanceObserver) | none | none | none |

- app.js download done at ~55-63 ms; style.css ~31-47 ms. The Google Fonts stylesheet (render-blocking `<link>`) completes at 193-294 ms, which is what gates first paint/FCP, not the JS.
- The trees chunk is requested at ~200-340 ms and finishes at 243-490 ms; it is on the path to `load`.
- CDP totals at ~1.5 s after load: ScriptDuration 32-43 ms, TaskDuration 117-139 ms, LayoutDuration 26-32 ms (8-9 layouts), RecalcStyle 7-14 ms, JS heap 4.2 MB, 165 JS event listeners, ~924 elements in the document (25 transcript items).
- Trace (run 1): app.js `v8.parseOnBackground` 8.3 ms (off main thread), `v8.compileModule` 0.1 ms, `FunctionCall` attributed to app.js 57 ms total during the load window (module evaluation + first render + callbacks).

---

## 4. Render cost: measured (synthetic injection)

Method (`render.js`): fresh context; WebSocket patched to capture the instance; `requestAnimationFrame` wrapped to time every rAF callback (the app's only rAF callback is `scheduleRender` → `render()`, `app.js:972-979`); a MutationObserver on `document.body` (childList+attributes+characterData, subtree) buffers records per frame. Transcript: synthetic turns of user → assistant toolCall(bash) → tool-result → assistant Markdown (~330 chars: bold, inline code, 3-item list, link, fenced code). Then a streaming reply of 4,008 chars in **100 text deltas** (~41 chars each), one delta per frame.

`renderCallbackMs` = time inside the rAF callback = `render()` JS **plus the forced synchronous layout** it triggers. Style/layout/paint done by the browser after the callback is in the CDP totals. (A "frame" of ~16.6 ms in the raw output is vsync wait, not work; ignore it.)

### 1x CPU

| Transcript entries (items drawn) | Snapshot first render | Idle no-op frame | Streaming delta: render() mean / p95 / max | DOM per delta frame |
|---|---|---|---|---|
| 0 | 5 ms | 2.05 ms | 3.18 / 3.8 / 4.0 ms | ~89 nodes added + ~87 removed |
| **200 (150 items)** | **22-39 ms** (2,400 elements) | **2.2 ms** | **2.93 / 3.3 / 6.2 ms** | **~89 added / ~87 removed (75 in `#log`)** |
| 800 (600 items) | 72-77 ms (7,650 elements) | 2.75 ms | 3.68 / 4.2 / 4.6 ms | same |

200 entries render as 150 items because each toolCall + result pair collapses into one tool-group line (`groupTools`).

CDP totals over the 100 deltas (200 entries): Script 113 ms, **Layout 151 ms (201 layouts = 2 per frame)**, RecalcStyle 42 ms (277), Task 489 ms → **~4.9 ms main-thread work per delta**. With 800 entries: Script 164, Layout 175, Task 604 ms (~6 ms/delta). `reduce()` itself is ~0.04 ms per delta.

### 4x CPU throttle (mid-range phone proxy)

| Entries | Snapshot first render | Idle no-op frame | Streaming render() mean / p95 / max | Task per delta |
|---|---|---|---|---|
| 200 | **108 ms** (long task) | 6.4 ms | **15.1 / 20.3 / 27.1 ms** | 22.7 ms |
| 800 | **177 ms** (long task) | 8.3 ms | 15.2 / 18.7 / 24.9 ms | 24.8 ms |

At 4x, each streamed delta costs more than a 16.7 ms frame budget: streaming drops below 60 fps on a phone-class CPU, and opening a long chat is a 100-180 ms long task.

### What changes in the DOM on each frame (measured)

- Streaming: the live assistant `<li>` is thrown away and rebuilt each delta (75 nodes on average, growing to 145 for the 4 KB reply), via `replaceWith` of a freshly `innerHTML`'d element.
- Every frame, even a no-op one: 8 nodes added/8 removed and 24 attribute mutations outside the transcript: `#devices` (8 nodes, fully rebuilt), `#connection-label`, `agent-main-time`, `agent-main-preview`, `agent-main-unread`, `bar-agent-avatar`, `bar-agent-name` (textContent rewrites replace their text nodes).
- Fixed per-frame overhead (0 entries, idle) ~2 ms; per-entry overhead small (~1 µs/entry at 1x: 2.05 → 2.75 ms from 0 → 800 entries), but at 4x it is 6.4 → 8.3 ms.
- The marginal cost of the live Markdown (parse + sanitize + rebuild) is ~1-1.5 ms per delta at 1x (the last 2 deltas, which carried no text, dropped to ~1.8-2 ms).

---

## 5. Code-read perf smells (file:line)

### Layout thrash (backed by the 2 layouts/frame measurement)
- `render()` ends with `if (stickToBottom) els.scroller.scrollTop = els.scroller.scrollHeight;` (`app.js:2282`): reads `scrollHeight` right after all DOM writes → forced synchronous layout every frame.
- `renderStatus()` calls `fitModel()` on every render while connected (`app.js:1680`); `fitModel` (`app.js:947-953`) does `getComputedStyle(els.model)` + canvas `measureText` + writes `style.width` mid-render.
- The scroll listener (`app.js:966-969`) reads `scrollHeight/scrollTop/clientHeight` on every scroll event.
- (Not per-frame) `autosize()` sets height to `auto` then reads `scrollHeight` (`app.js:937-940`) on each input event.

### What render() rebuilds every frame (`app.js:2272-2283`)
- `renderTranscript()` (`app.js:1572`): calls `groupTools(transcript(state))` which rebuilds **every** display item from `state.entries` each frame (`state.js:333+`), then `JSON.stringify(item)` per item as the change signature (`app.js:1579`), so per-frame cost is O(total transcript bytes) even when one item changed. Keyed reconciliation via the `rendered` Map (`app.js:1254`) avoids replacing unchanged items.
- A changed item is rebuilt from scratch with `renderItem` and `replaceWith` (`app.js:1582-1585`); for the streaming reply this is every delta. Assistant text is `li.innerHTML = \`<div class="body">${markdown(item.text)}</div>\`` (`app.js:1323`).
- `renderDevices()` (`app.js:1619-1636`) `replaceChildren` unconditionally every frame (no signature).
- `renderNotices()` (`app.js:2219-2231`) `replaceChildren` unconditionally every frame, and also on `setInterval(renderNotices, 5000)` (`app.js:2285`).
- `renderChats()` (`app.js:7237`) rewrites `agentsUi.time/preview/busy`, `document.title`, `aria-current`, `hidden` every frame; it computes JSON signatures for the chat list and agent rows (`renderAgents`, `app.js:6104-6115`) each frame. `trackUnread()` (`app.js:7172`) runs `document.querySelector("dialog[open]")` each frame.
- `refreshAgentModels()` (`app.js:6512`) does `JSON.stringify(agentModels())` each frame when an agent sheet is open.
- `send()` calls `render()` synchronously (`app.js:637-647`), bypassing rAF coalescing; so do socket open/close (`app.js:565`, `app.js:626`) and several other call sites (`app.js:776, 5628, 5772, 5847, 5865, 6024, 7425`).

### Markdown re-parsed
- `markdown()` (`app.js:1014-1023`) caches by full text: during streaming every delta is a cache miss, so the **whole** reply is re-lexed by marked, re-sanitized by DOMPurify, and re-`enhance`d (`app.js:1071`, builds a `<template>` and walks images/links) every frame. Cost grows linearly with reply length (O(n²) over a reply).
- That cache stores every intermediate prefix's HTML (100 near-duplicate strings per 100-delta reply) and is wiped entirely at 500 entries (`markdownCache.clear()`), which also evicts all finished messages, so the next full render re-parses everything. `notesCache` same pattern at 50 (`app.js:1003-1011`).

### Listeners re-attached
- `reactionRow()` (`app.js:1424-1447`) creates the React button and per-chip click listeners inside `renderItem`, so every rebuild of an item (each streaming delta for the live reply) creates new closures/listeners. 225 `addEventListener` calls in app.js overall; 44 `innerHTML` and 70 `replaceChildren` sites.

### Reducer / state (`public/app/state.js`)
- `appendEntry` (`state.js:54-58`): `entries.some(...)` dedupe + full `entries.sort()` on every appended entry (O(n log n) per event).
- `clone` is a JSON round-trip (`state.js:52`), used for every `message_start` / `text_start` / `block`.
- `followAgents` does `items.slice(index + 1).some(...)` per agent-ask item (`state.js:419`): O(n²) worst case, run every frame via `transcript()`.
- `transcript()` builds a `reports` Map by filtering all entries every frame (`state.js:337`).

### Unbounded growth
- `state.entries` grows for the whole session; the DOM keeps one `<li>` per item (no virtualization/windowing). The server caps only the initial snapshot at 768 KB (`src/clients.ts:148`). Measured: 800 entries = 7,650 elements and a 72-77 ms (177 ms at 4x) first render.
- `tallest` Map (`app.js:138`) keyed by every viewport width seen (small). `itemOf` is a WeakMap (fine). `rendered` Map is pruned (fine).

### Polling / timers
- `setInterval` 5 s: ticker "updated ago" (`app.js:2210`), `renderNotices` (`app.js:2285`).
- 30 s: `renderRuns` (`app.js:5138`), `refreshStatus` socket ping (`app.js:5272`).
- 60 s: `renderChats` (`app.js:7215`).
- 250 ms while recording a voice note (`app.js:863`).

### Load path
- @pierre/trees (75 KB gz) fetched on every load because `diffTree` is created at module top level (`app.js:5186` → `app.js:4825`).
- Render-blocking Google Fonts stylesheet gates FCP (~200-300 ms response end).
- Unhashed `app.js`/`style.css` with `max-age=0, must-revalidate`: every visit revalidates.

---

## 6. Facts relevant to adopting a state-management library (relayed user question; no recommendation here)

- `reduce(state, message)` in `state.js:128` is described as pure but **mutates in place**: `Object.assign(state, next)` (`state.js:156`), `state.entries.push` + sort, `state.tools.set/delete` (a `Map`), `state.live` mutated by `applyChange` (`text_delta` appends to the existing block). It returns the same object, so reference-equality change detection (what React/Zustand/Redux selectors rely on) would see "no change" without restructuring.
- It is shared with the CLI (`cli/`), so its contract matters beyond the web app.
- Large amounts of UI/session state live outside the reducer as module-level `let`s and `Map`s in app.js (115 top-level `let`/`new Map|Set` declarations), e.g. `outbox` (53), `rendered` (1254), `heldForChat` (5471), `drafts` (5478), `pendingEnds` (5719), `seenSent` (5961), `agentRecords` (6057), `resetsSeen` (7170), `projectFiles/Trash/Drafts/Uploads/Sessions` (3753-3762), `connected`, `stickToBottom`, `socket`, `pendingOpen`.
- Memoization today is hand-rolled string signatures (`JSON.stringify(item)`, `pickerSignature`, `chatsSignature`, `agentRowsSignature`, `meterSignature`).
- Per-delta `reduce()` is ~0.04 ms: the reducer is not the bottleneck; the derived `transcript()` + DOM rebuild + forced layouts are.
