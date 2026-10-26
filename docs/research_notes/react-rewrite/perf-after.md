# pi-term web app: performance after the React rewrite, 2026-10-25

Branch `pi/react-rewrite` @ d04baae (React 19 + Zustand 5 + TanStack Query 5; nothing pushed, no PR). Compared with
`baseline.md` (main @ beeb2b5, same machine, same Chromium via Playwright MCP, 1280x800, same synthetic transcript,
same 4,008-char reply in 100 deltas, same CDP counters). No tracked file was modified.

## Setup and method notes

- Port 8787 (and 8788) were already in use by a concurrent agent's `wrangler dev` (parity check). To stay isolated, the
  commit was exported with `git archive d04baae` into `scratchpad/perf-app/` (node_modules symlinked, a *copy* of
  `.wrangler/state`, **no `.dev.vars`**, so no paid model call was even possible) and served by
  `wrangler dev --local --enable-containers=false --var PI_TERM_TOKEN:dev --port 8790 --inspector-port 9232`.
  Same build (`scripts/build.ts` runs as wrangler's build step), same DO data (25-item Main transcript, 923 elements vs 924).
  The server was stopped afterwards; 8790/9232 are free. 8787/8788 belong to the other agent and were left alone.
- Machine load average was 4.5-6.5 during the runs (other wrangler instances and browsers). The 1x render scenario was
  run twice; both runs are shown (`run1 / run2`) and agree within ~10%.
- Harnesses (adapted copies; the baseline originals are untouched in `scratchpad/render.js`, `render4x.js`, `load.js`):
  `scratchpad/render-after.js`, `scratchpad/render4x-after.js`, `scratchpad/load-after.js`, `scratchpad/meta-after.mjs`.
  Changes vs baseline: URL, hashed file names (`main-*.js`, `style-*.css`) in the resource/trace filters, `#log` may not
  exist at DOMContentLoaded (React mounts later; the observer falls back to `body`, as the baseline code already did).
- **Timing equivalence.** The baseline's `renderCallbackMs` was the app's rAF callback (`render()` + its forced layout).
  In the React app the rAF callback only runs `flush()` (store/conversation.ts) and `app.setState`; React then renders
  and commits in a **microtask** after the callback (useSyncExternalStore updates are a sync lane). So each step is timed
  as `work = inject (sync socket handler) + micro (renders from patches made in the handler) + raf span` where the raf
  span runs from the start of the app's rAF callback to the start of the harness's own rAF callback registered after it
  in the same frame (that includes the flush, React render + commit, layout effects and any forced layout).
  `work` is the number compared with the baseline's `renderCallbackMs`. Browser style/layout/paint after the callbacks
  are in the CDP totals for both.
- Screenshots: `scratchpad/react-fresh.png` (after load), `scratchpad/react-after-stream-1x.png`, `react-after-stream-4x.png`.
  (Mistake on my side: a copy step overwrote the baseline's `scratchpad/fresh.png` with the React one; the baseline's
  stream screenshots were restored from `.playwright-mcp/baseline/`.)

---

## 1. Bundle (esbuild, minified; gzip -9)

| Output | Before (main) | After (React) | Change |
|---|---|---|---|
| Entry JS | `app.js` 293,810 B / 96,414 gz | `main-<hash>.js` 623,830 B / 193,352 gz | **+112% raw, +101% gz** |
| Static-import stub chunk (modulepreloaded) | 149 B | 681 B / ~0.4 KB gz | |
| @pierre/trees chunk on every load | 256,604 / 75,478 gz (**yes**, top-level `diffTree`) | same size, **not fetched at load** (verified in all 5 loads) | fixed |
| **JS fetched on a normal load** | 550 KB raw / **172 KB gz** | 624 KB raw / **194 KB gz** | **+13% gz** |
| **JS needed before first contentful paint** | 96 KB gz (the UI was static HTML) | 194 KB gz (body is empty until React's first commit) | **2x** |
| `style.css` | 95,777 / 17,514 | 95,786 / 17,524 (hashed name) | = |
| `index.html` | 44,503 (618 tags of static UI) | 2,412 / 1,077 gz | -95% |
| @pierre/diffs chunk (on diff open) | 665,985 / 185,728 | 665,985 / 185,725 | = |
| All JS outputs | 11.6 MB / 2.25 MB gz, ~401 files | 11.9 MB / 2.35 MB gz, 401 files | ≈ |

Entry composition after (bytesInOutput, minified): react-dom 209,871 · react 8,478 · scheduler 3,713 ·
@tanstack/query-core 33,393 + react-query 2,942 · zustand 1,613 · marked 35,661 · dompurify 21,819 · state.js 46,491 ·
usage.js 7,130 · app code (ui/ + store/ + lib/) ~245 KB (old app.js was 181 KB). By region: ui/projects 52 KB,
ui/settings 41 KB (Integrations.tsx alone 19 KB), ui/agents 31 KB, ui/transcript 28 KB, store 25 KB, ui/sidebar 21 KB,
ui/composer 19 KB, ui/pages 19 KB. Everything but the diff view and file trees is in the entry.

Serving: names are now content-hashed, but still `Cache-Control: public, max-age=0, must-revalidate` (ETag), so every
visit revalidates the 194 KB entry.

---

## 2. Load timing (5 cold loads, fresh context, token pre-seeded, localhost)

Baseline medians are runs 1-5 (run 1 there had a cold server cache); after medians are all 5 (server already warm).

| Metric (ms) | Before median | After runs | After median | Change |
|---|---|---|---|---|
| TTFB | 8 | 5-16 | 9 | = |
| First paint | 232 | 68-96 | 84 | -64% (blank styled body) |
| **FCP** | 280 | 148-168 | **164** | **-41%** |
| DOMContentLoaded end | 245 | 77-102 | 92 | -62% |
| load event end | 413 | 211-224 | 212 | -49% |
| **First transcript item** | 326 | 185-216 | **193** | **-41%** |
| Long tasks > 50 ms | none | none | none | = |
| CDP ScriptDuration @ ~1.5 s | 32-43 | 84-91 | 88 | **+2.3x** |
| CDP TaskDuration | 117-139 | 162-175 | 166 | +30% |
| CDP Layout (count) | 26-32 (8-9) | 21-25 (10) | 23 | = |
| CDP RecalcStyle | 7-14 | 13-16 | 13 | ≈ |
| JS heap | 4.2 MB | 6.4-6.6 MB | 6.4 | +52% |
| JS event listeners | 165 | 549-552 | 549 | React's root delegation (one per event type x capture/bubble); not a per-row cost |
| Trace: entry `parseOnBackground` | 8.3 | 18.3 | | +2.2x (off main thread) |
| Trace: `FunctionCall` attributed to entry | 57 | 83.3 | | +46% |

Why the timings got better although the JS doubled: (1) the Google Fonts stylesheet is no longer render-blocking
(`media="print" onload` swap in `public/index.html`), and it was what gated FCP before (it still finishes at ~200-215 ms,
now after FCP); (2) the trees chunk is no longer fetched, so `load` no longer waits for 75 KB gz. Neither is a React
effect. On localhost the extra 50 ms of script hides inside the old font wait; on a phone (4x) it is ~200 ms more main
thread before the first useful paint, and on a slow network the 2x critical-path JS is what gates FCP.

Network: `/git`, `/projects`, `/helpers`, `/gallery` are each fetched **twice** on every load (the queries' own mount
fetch, then `refreshSideLists()` 800 ms after the socket opens, `store/connection.ts:83`, the socket open handler). The old app fetched
them once (`refreshGitSoon` on open).

---

## 3. Streaming: 100 text deltas, one per frame

### 1x CPU

| Entries (items) | Metric | Before | After run1 / run2 | Change |
|---|---|---|---|---|
| 0 | work per delta mean / p95 / max | 3.18 / 3.8 / 4.0 | 1.37 / 2.1 / 2.5 · 1.39 / 1.8 / 2.0 | **-57%** |
| **200 (150)** | work per delta mean / p95 / max | 2.93 / 3.3 / 6.2 | 1.51 / 1.8 / 2.8 · 1.55 / 1.9 / 2.0 | **-48%** |
| 200 | CDP Script / 100 deltas | 113 ms | 155 / 161 ms | **+40%** |
| 200 | CDP Layout (count) | 151 ms (201 = 2/frame) | 66 / 70 ms (98 = 1/frame) | **-55%, no forced layout** |
| 200 | CDP RecalcStyle | 42 ms | 29 / 31 ms | -28% |
| 200 | **CDP Task per delta** | **4.9 ms** | **4.1 / 4.4 ms** | **-13%** |
| 800 (600) | work per delta mean / p95 / max | 3.68 / 4.2 / 4.6 | 1.86 / 2.3 / 3.5 · 1.87 / 2.2 / 2.7 | **-49%** |
| 800 | CDP Script / Layout | 164 / 175 ms | 189 / 91 · 192 / 93 ms | Script +16%, Layout -48% |
| 800 | **CDP Task per delta** | **6.0 ms** | **5.0 / 5.1 ms** | **-16%** |

Of the after `work`, the flush (`rafSync`: transcript rebuild + live-row JSON compare + setState) is 0.17 ms at 0
entries, 0.38 ms at 200, 0.75 ms at 800; `reduce()` + socket handler (`inject`) is 0.04-0.06 ms; nothing renders in
the handler's microtask (`micro` ≈ 0). The rest is React rendering the live row + markdown.

Growth over the reply (work per delta, first 10 → last 10 deltas carrying text, 200 entries): 1.4 → 1.8 ms. Still
linear in reply length per delta, i.e. O(n²) over a reply.

### 4x CPU throttle

| Entries | Metric | Before | After | Change |
|---|---|---|---|---|
| 200 | work per delta mean / p95 / max | 15.1 / 20.3 / 27.1 | 5.1 / 8.1 / 11.8 | **-66%** |
| 200 | Task per delta | 22.7 ms | 14.3 ms (Script 5.3, Layout 2.3, Style 1.0) | **-37%, now inside a 16.7 ms frame** |
| 800 | work per delta mean / p95 / max | 15.2 / 18.7 / 24.9 | 6.9 / 9.7 / 11.4 | **-55%** |
| 800 | Task per delta | 24.8 ms | 19.6 ms (Script 7.1, Layout 3.6, Style 1.2) | -21%, **still over budget** (frame mean 20.7, p95 32 ms) |
| 800 | work growth first 10 → last 10 | | ~5.8 → ~9 ms | O(n²) over a reply |
| 800 | flush (`rafSync`) per delta | | 2.8 ms of the 6.9 ms | O(entries) per frame |

### DOM per streamed delta

| | Before | After |
|---|---|---|
| In `#log` | live `<li>` replaced (75 nodes avg, `replaceWith`) | live `.body`'s innerHTML replaced: 96.8 nodes added / 94.9 removed (counts include the whitespace text nodes between blocks; the live row is 145 elements at the end in both) |
| Outside `#log` | ~14 nodes + ~24 attributes per frame (devices, connection label, Main row, bar) | **0** (one text change in `agent-main-preview` over the whole reply) |

---

## 4. Idle no-op frame (`memory_spend`, 40 frames)

| Entries | Before 1x | After 1x run1 / run2 | Before 4x | After 4x |
|---|---|---|---|---|
| 0 | 2.05 ms | 0.23 / 0.43 ms | | |
| 200 | 2.2 ms | 0.98 / 1.02 ms | 6.4 ms | **1.22 ms** |
| 800 | 2.75 ms | 1.57 / 1.71 ms | 8.3 ms | **2.83 ms** |
| DOM mutations per idle frame | 8 added + 8 removed + 24 attrs | **0** | | |
| Layouts per idle frame | 2 | 0 | | |

The fixed per-frame cost is gone (2.05 → ~0.3 ms). What remains scales with entries (~1.3 µs/entry at 1x, ~3 µs at 4x):
`flush()` rebuilds `groupTools(transcript(state))` on every commit, even one that cannot change a row.

---

## 5. Snapshot render (chat switch / open a long chat)

| Entries (items) | Before: render callback (JS + forced layout) | After: work (JS) · CDP Task for the frame · long task |
|---|---|---|
| 0 | 5 ms | 3.8 / 8.5 ms · 9 / 19 ms |
| 200 (150) | 22-39 ms | 25.7 / 23.0 ms · 40 / 39 ms (Layout 6) · none |
| 800 (600) | 72-77 ms | 39.2 / 52.5 ms · 87 / 98 ms (Layout 16-18, Style 12) · **75 / 85 ms** |
| 4x, 200 | 108 ms | 65.5 ms · 167 ms (Layout 50, Style 17) · **121 ms** |
| 4x, 800 | 177 ms | 120 ms · 227 ms (Layout 45, Style 30) · **211 ms** |

JS is down 30-50%, but the after numbers exclude layout (which runs after the callbacks now) while the baseline's
included its forced layout. Counting layout+style, opening a long chat costs about the same as before: still one long
task (75-85 ms at 1x, 120-210 ms at 4x) because every row mounts in one synchronous commit.

---

## 6. Status of the baseline's hot spots

| Hot spot (baseline) | After |
|---|---|
| Streaming reply rebuilt + markdown re-parsed per delta (O(n²)) | **Not fixed.** `markdown(text, {live: true})` (lib/markdown.ts:46) re-lexes, re-sanitizes and re-`enhance`s the whole reply each delta, and `<div className="body" dangerouslySetInnerHTML>` (ui/transcript/Rows.tsx:213) replaces the live body's whole subtree. The cache pollution part is fixed (live text is not cached; LRU 500). |
| JSON.stringify signature of every item per frame | **Fixed** (settled-input fast path in `flush()`); only live rows are `JSON.stringify`'d and then `JSON.parse`'d (store/conversation.ts:118-119), O(reply) per delta. |
| Forced layout twice per frame | **Fixed**: 98 layouts per 100 deltas (1/frame, the browser's own); pinning moved to a ResizeObserver; ModelPicker reads `getComputedStyle` once per style. |
| Devices/notices/chats/title rewritten every frame | **Fixed**: 0 mutations per idle frame. |
| @pierre/trees imported at load | **Fixed**: not fetched on load. |
| Render-blocking fonts | **Fixed** (non-blocking swap). |
| New: client-rendered shell | The static HTML is gone, so first paint now waits for 194 KB gz of JS + module eval + React's first render. |

---

## 7. Verdict

Streaming and idle frames are clearly better: per-delta main-thread task time -13 to -16% at 1x and -21 to -37% at 4x,
render work about halved, forced layouts and off-transcript DOM churn gone. At 4x with 200 entries a delta now fits in
a frame; with 800 entries it still does not. Load timings improved, but that comes from the font and trees changes;
the React cost shows up as 2x critical-path JS and 2.3x script time at load. Script time per delta is also higher than
before (+16 to +40%); the forced layouts that went away more than make up for it. Opening a long chat costs about the same.

---

# Final (5b60506)

Branch `pi/react-rewrite` @ 5b60506 (the parity/perf fix commit), served by `npm run dev` on 8787 (tracked files untouched;
build = `scripts/build.ts`). Same harnesses as above, copied to `scratchpad/final/` (`load-after.js`, `render-after.js`,
`render4x-after.js`; URL → 8787, the load harness also lists `/git /projects /helpers /gallery` and lazy chunks).
Load average 2.2-5.7 during the runs. Because the machine/server differed from the d04baae runs above, **the load timings
were re-measured A/B in the same session**: d04baae from `scratchpad/perf-app` on 8790 (no `.dev.vars`) interleaved with
5b60506, 10 cold loads each. The d04baae column below is the same-session control where it says so; otherwise it is the
number from the section above. No chat message was sent; streaming is injected frames only.

## Bundle

| | main (beeb2b5) | d04baae | 5b60506 |
|---|---|---|---|
| Entry JS (`app.js` / `main-*.js`) raw / gz | 293,810 / 96,414 | 623,830 / 193,352 | **303,592 / 93,941** |
| Static-import chunks (modulepreloaded, `build.ts:55`) | 1 (149 B) | 1 (681 B) | **18** (shared modules split out: state.js+react+query-core 97 KB, marked+dompurify+markdown 64 KB, store/chat+connection+route 17 KB, ...) |
| **JS before first paint** (entry + its static closure) | 96 KB gz (+75 KB trees on every load) | 624 KB / 194 KB gz, 2 files | **525 KB / 175 KB gz, 19 files** (-10% gz); 181,123 B on the wire |
| Lazy chunks (13 dynamic imports + 2 shared) | n/a | none | Settings 42.6/12.4 · AgentSheet 19.2/6.0 · ProjectPage 20.2/7.8 · Usage 8.2/3.7 · ProjectSheet 6.8/2.5 · Memory 5.6/2.5 · Diff 4.0/2.0 · ProjectTrash 3.8/1.7 · Viewer 3.8/1.9 · Today 3.4/1.4 · Files 2.4/1.1 · AgentDelete 1.0/0.5 (KB raw/gz) ≈ 121 KB / 43 KB gz |
| Lazy chunks fetched on a normal load | | | **all 14, every load**, requested at the first render (~140-210 ms) and done by ~180-340 ms (44.6 KB on the wire) |
| JS fetched on a normal load (wire) | ~172 KB gz | 195 KB | **226 KB (+16%)** |
| @pierre/trees on load | yes | no | no |

## Load (cold, fresh context, token pre-seeded)

| Metric (median) | main | d04baae (section above, 5 loads) | d04baae same-session control (10) | **5b60506 (10)** |
|---|---|---|---|---|
| FCP | 280 | 164 | 190 (148-360) | **242 (188-272)** (+27% vs control) |
| DOMContentLoaded | 245 | 92 | 115.5 | **159.5** (+38%) |
| load event | 413 | 212 | 223.5 | 226.5 (=) |
| First transcript item | 326 | 193 | 255 | **283.5** (+11%) |
| Critical-path JS finished (responseEnd of last preload/entry) | | | 85.5 | 137 |
| CDP ScriptDuration @1.5 s | 32-43 | 88 | 89.5 | 90.5 (=) |
| CDP TaskDuration | 117-139 | 166 | 171.5 | 176.5 |
| JS heap | 4.2 MB | 6.4 | 6.45 | 6.85 |
| JS event listeners | 165 | 549 | 549 | 579-822 (varies run to run) |
| Long tasks > 50 ms | none | none | none | none |
| Trace: entry parseOnBackground / FunctionCall | 8.3 / 57 | 18.3 / 83 | 23-26 / 85 | 10-14 / 87-100 |
| `/git /projects /helpers /gallery` | once | **twice** (~150 ms and ~1000 ms) | twice | **once each, at ~1.0-1.06 s** (800 ms after the socket opens) |

The A/B says the split made the first paint *later* on localhost: the critical path is now 19 module requests instead of 2,
and `wrangler dev` is HTTP/1.1 (6 connections per origin), so the last preload lands ~50 ms later; DCL waits for it, and
the 14 "lazy" chunks are requested immediately after and compete with `/whoami`, `/agents` and the socket. On Cloudflare
(HTTP/2/3) the request-count cost should be much smaller, so this may be a local-only regression; it was not measured
there. The lazy chunks do not save bytes on load (they are all fetched at first render); they only move ~43 KB gz of
parse/eval off the critical path. The side lists now arrive ~850 ms later than in d04baae (once, at ~1 s, as app.js's
refreshGitSoon did).

## Streaming: 100 text deltas, one per frame (1x)

| Entries | Metric | main | d04baae | **5b60506** |
|---|---|---|---|---|
| 0 | work per delta mean / p95 / max | 3.18 / 3.8 / 4.0 | 1.37 / 2.1 / 2.5 | **0.93 / 1.6 / 2.5** |
| 200 | work per delta mean / p95 / max | 2.93 / 3.3 / 6.2 | 1.51 / 1.8 / 2.8 | **1.00 / 1.5 / 1.7** |
| 200 | CDP Script / 100 deltas | 113 | 155-161 | **104** |
| 200 | CDP Layout (count) | 151 (201) | 66-70 (98) | **35 (98)** |
| 200 | CDP RecalcStyle | 42 | 29-31 | **16** |
| 200 | **CDP Task per delta** | 4.9 | 4.1-4.4 | **2.8** (-35% vs d04baae, -43% vs main) |
| 200 | growth first 10 → last 10 deltas | | 1.4 → 1.8 | 0.9 → 1.5 (still grows: whole text lexed per delta) |
| 800 | work per delta mean / p95 / max | 3.68 / 4.2 / 4.6 | 1.86 / 2.3 / 3.5 | **1.32 / 1.6 / 2.6** |
| 800 | CDP Script / Layout | 164 / 175 | 189-192 / 91-93 | **137 / 62** |
| 800 | **CDP Task per delta** | 6.0 | 5.0-5.1 | **3.7** (-27% / -38%) |
| 200/800 | flush (`rafSync`) per delta | | 0.38 / 0.75 | 0.34 / 0.69 (copy() vs JSON: small) |
| all | **DOM per delta** (deep nodes added / removed) | ~75 (li replaced) + 14 outside | 96.8 / 94.9 | **5.3 / 3.3** (only the last block); live row still 145 elements at the end |

## Streaming at 4x CPU

| Entries | Metric | main | d04baae | **5b60506** |
|---|---|---|---|---|
| 200 | work mean / p95 / max | 15.1 / 20.3 / 27.1 | 5.1 / 8.1 / 11.8 | **3.34 / 4.5 / 5.9** |
| 200 | Task per delta | 22.7 | 14.3 | **8.7** (Script 3.4, Layout 1.1, Style 0.4) |
| 800 | work mean / p95 / max | 15.2 / 18.7 / 24.9 | 6.9 / 9.7 / 11.4 | **4.72 / 5.8 / 7.0** |
| 800 | Task per delta | 24.8 | 19.6 (over budget) | **13.5 (inside 16.7 ms)** (Script 4.8, Layout 2.3, Style 0.6) |
| 800 | frame mean / p95 | | 20.7 / 32 | 16.6 / 19.9 |
| 800 | flush (`rafSync`) | | 2.8 | 2.5 |

## Idle no-op frame (40 × `memory_spend`)

| Entries | main 1x | d04baae 1x | **5b60506 1x** | main 4x | d04baae 4x | **5b60506 4x** |
|---|---|---|---|---|---|---|
| 0 | 2.05 | 0.23-0.43 | 0.35 | | | |
| 200 | 2.2 | 0.98-1.02 | 0.69 | 6.4 | 1.22 | 1.2 |
| 800 | 2.75 | 1.57-1.71 | 1.29 | 8.3 | 2.83 | 2.11 |
| DOM mutations / layouts per idle frame | 40 / 2 | 0 / 0 | 0 / 0 | | | |

## Snapshot render (open a chat)

| Entries | main (callback incl. forced layout) | d04baae work · Task · long task | **5b60506 work · Task · long task** |
|---|---|---|---|
| 0 | 5 | 3.8-8.5 · 9-19 | 6.4 · 14 · none |
| 200 | 22-39 | 23-26 · 39-40 · none | 25.4 · 44 · none |
| 800 | 72-77 | 39-53 · 87-98 · 75-85 | 60.2 · 109 · 89 |
| 4x 200 | 108 | 65.5 · 167 · 121 | 74.9 · 168 · 121 |
| 4x 800 | 177 | 120 · 227 · 211 | 113 · 252 · 203 |

Unchanged (nothing in the commit targets it): every row still mounts in one synchronous commit.

## Verdict for 5b60506

Streaming is now clearly better than both main and d04baae: per-delta main-thread task -35%/-27% vs d04baae at 1x and
-39%/-31% at 4x; 800 entries at 4x now fits a frame; DOM churn per delta fell from ~97 nodes to ~5. Idle frames are
slightly cheaper. Snapshot render is unchanged. The lazy split cut the critical-path entry to 175 KB gz but, measured A/B
on local wrangler, made FCP/DCL later (+27%/+38%) because of 19 critical-path requests over HTTP/1.1, and every load now
fetches 16% more JS since all lazy chunks are requested at first render.

Live Markdown (block-wise) vs settled (whole document): (b) after run_end == (c) snapshot: **equal**. Live vs settled
differ in two cases (block cache ignores reference definitions; an HTML block split by blank lines is sanitized per
block), shown live until run_end, when the body is redrawn (70 px height change in the test). See the report.

# Final (26424bc): headless cold loads

After the lazy pages were folded into one chunk (fetched by the route or a tap, otherwise at idle after the first snapshot). Headless Chromium, two runs of 10 interleaved cold loads per build, each build served from its own `git archive` export. Headless numbers run lower than the headed ones above; compare within this table only. Medians in ms (run 1 / run 2).

| | main | d04baae | 5b60506 | 26424bc |
|---|---|---|---|---|
| First contentful paint | 244 / 240 | 108 / 102 | 132 / 128 | 104 / 98 |
| DOMContentLoaded | 242 / 238 | 60 / 57 | 85.5 / 83 | 62 / 57.5 |
| load event | 400 / 384 | 202 / 196 | 200 / 197 | 196 / 194 |
| First transcript item | 322 / 323 | 164.5 / 157 | 188 / 189 | 144.5 / 135 |
| Script time (CDP) | 43.5 | 85 | 92 | 78.5 |

JS before first paint: 3 files, 175 KB gz (main: 96 KB gz plus the 75 KB gz trees chunk on every load). The lazy chunk is 26 KB gz. Streaming is unchanged from 5b60506: about 1.1 / 1.6 ms of work per delta at 200 / 800 entries, 5.3 nodes added and 3.3 removed per delta.
