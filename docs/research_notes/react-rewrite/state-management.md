# State management for the React rewrite of pi-term

Repo: pi-term at `main` (beeb2b5). This is a read-only evaluation, and no tracked files were changed.

## Verdict

**Use Zustand v5 (vanilla `createStore` plus `useStore`, without immer) for client and socket state, and TanStack Query v5 for the HTTP lists.** Route state lives in the URL, read through a small `useRoute()` hook. `public/app/state.js` stays exactly as it is. A `commit()` wrapper sits in front of it, bumps a version, and publishes an immutable *view* once per animation frame. The view has per-row structural sharing, so React's reference equality works even though `reduce` mutates.

The reducer does not decide which library to use. Its in-place mutation forces the same bridge whichever library we pick (see section 1). The library is chosen for the other ~60 module-level variables in app.js. Most of those are fetch-then-cache lists, which TanStack Query covers, and Zustand covers the rest at 0.8 KB gz.

---

## 1. `reduce` mutates in place (verified)

`public/app/state.js:128` has the docstring "Apply one server message to `state` (mutating it) and return it". Every branch returns the **same** `state` reference:

| What changes | How | Line |
|---|---|---|
| snapshot | builds `next = emptyState()`, then `Object.assign(state, next)`: top-level identity is kept, fields are replaced | 133-153 |
| `entries` | `state.entries.push(entry); state.entries.sort(...)` (same array) | 54-58 |
| `live` | `content[i].text = ... + delta` deep inside the same object on every `text_delta` / `thinking_delta` / `toolcall_delta` (`appendAtPath`) | 99-122, 230-231 |
| `tools` | `Map.set` / `Map.delete`, and `tool.output = ...` changed on the stored object | 239-252 |
| `notices` | `push` / `shift` on the same array | 82-86 |
| replaced wholesale (new ref) | `summaries`, `conversations`, `runners`, `choices`, `approvals`, `tickers`, `inbox`, `agent`, `usage`, `focus`, `pendingReactions` | various |

The mutation also happens outside `reduce`. app.js changes `state` directly at 605 (`dropReaction(state, …)`), 1452 (`addReaction(state, …)`), 5606 (`state.focusId = id`), 5618 (`resetConversation(state)`), 5862, 7424 and 7431 (`state.focus = …`).

The tests depend on this contract. `test/node/state.test.ts:18-33` calls `reduce(state, …)` without reassigning the result and then asserts on `state`. `cli/pt.ts:105` and `cli/printer.ts:138` share the same reducer. So `reduce` can never become pure. The constraints that follow:

- **Reference equality is useless at every level** (`state`, `state.entries`, `state.live`, `state.tools`). A `useSyncExternalStore` or Zustand selector like `s => s.entries` would never re-render on a new entry.
- **The only bridge is a version counter.** One `commit(fn)` wrapper takes every mutation (from `reduce` or anywhere else), runs it on the private mutable object, marks it dirty, and schedules a flush. Nothing else touches the mutable object.
- At flush time we derive a published **view** with stable references: unchanged rows keep their old object, and fields `reduce` mutates in place are copied (`notices`) or exist only through derivation (`tools`, `live` go through `transcript()`).
- A side note: `state.js` holds one hidden module global, `pluginLabels` (1781), which `learnPluginLabels` fills on each snapshot and `extensionLabel` reads. It only needs a single store per page, which is what we have, and it is filled inside `reduce` before the flush that derives labels. So it is harmless.

Bridges I rejected:
- **immer `produce(state, d => { reduce(d, msg) })`**: (1) immer auto-freezes the result, so the next direct `state.focusId = id` (app.js 5606) or `addReaction(state, …)` throws. (2) `tools` is a Map and needs `enableMapSet()`. (3) `appendEntry` sorts a thousand-entry draft through proxies on every append. It also adds 3.5-3.8 KB gz to give us structural sharing that we need to recompute per row anyway, because `transcript()` joins tool results, live tools, reactions and summaries across entries.
- **Structural clone per frame** (`structuredClone` or `JSON.parse(JSON.stringify(state))`): this copies the whole transcript on every text delta. Rejected for the hot path.

## 2. What app.js keeps in module-level variables (7,611 lines)

Counts are approximate. Line numbers are from `public/app/app.js`.

### 2a. Server-fetched caches (~22) are TanStack Query's job
- `integrations`, `integrationsListNote`, `integrationsFailure` (2965, 2974, 2976): GET `/plugins` (2987)
- Connectors list: GET `/connectors` (2743, 2929). `connectorNotice` (2737) is the mutation result.
- `projects` (3751) with `projectFiles` (3753), `projectTrash` (3755), `projectSessions` (3762), `projectLoading` (3808), `projectsCheckedAt` (3775, a 5-minute recheck): `/projects`, `/projects/:id/{files,trash,sessions}`
- `sheetRepos` (4643): `/projects/github-repos`, asked once per sheet opening
- `lastGit` (3605), `gitMachines` (3566), `gitTimer`/`gitLoading`/`gitAgain` (3561-3564, a hand-rolled debounce, in-flight flag and refetch-after), `gitTrees` (4773): GET `/git`, `/git?repo=…`
- `runs` (4847): background runs. `artifacts` (4904): GET `/gallery` (5068).
- `agentRecords`, `agentOffered`, `agentConnectors` (6057-6061): all come from one GET `/agents` (6092)
- `today` (5382): `/reminders`, `/jobs`, `/capture` (5432)
- `usageUi.report` / `.asked` (2289), `memoryLines` (2335), `branchDefaults` (2660, `/branch-rules`), approval grants (2643, `/approval-grants`)
- `chatSearch.hits` / `.asked` (5579): `/conversations?q=` (7492). `asked` is a hand-rolled "latest reply wins" counter.
- `folders` / `foldersLoaded` / `treeListing` (334-339, 305): `/browse`

### 2b. Socket and protocol state (~19) stays in a plain `connection.ts`, publishing a few booleans
`state`, `socket`, `connected`, `backoff`, `outbox` (48-53), `memoryToken` (73), `pendingOpen`, `pendingOpenAt`, `lastOpen`, `newChatRequest`, `heldForChat`, `loadedFocus` (5460-5473), `temp` (5712), `pendingEnds` (5719), `keeping` (5761), `seenSent` (5961), `inSight`, `heldUnread`, `resetsSeen` (7164-7170).

### 2c. Persisted in localStorage (8 keys)
`pi-term.token` (7), `pi-term.sidebar` (77), `pi-term.theme` (2474), `pi-term.style` (2476), `pi-term.agents` (5957, the agents section open/closed), `pi-term.seen` (5966, the unread `marks` / `marksSaved` 5967-5975), `pi-term.flag.threads` (state.js 1223, `threadsOn` 5959), and `pi-term.pending-end.*` (state.js 1465, `storeEnd`/`storedEnds`, a cross-tab contract).

### 2d. URL and route state (2 variables plus the hash)
`readRoute()` (7536), `route()` (7548), `pagePushed` (7534), `parseRoute` / `chatHash` / `sessionHash` / `projectHash` / `focusHash` in state.js (964-1060). About 20 `history.replaceState` / `pushState` call sites.

### 2e. Ephemeral UI state (~45) becomes local component state
- Fold and "shown" sets: `treeOpen` (303), `foldersSeenOpen` (344), `connectorsOpen` (2733), `integrationsOpen` (2978), `gitOpen` (3568), `runOpen` (4849), `projectFolds` (4019), `notesShownAll` (4017), `foldedTickers`, `allEventsTickers` (2071-2072), `dismissedApprovals` (1720)
- Selections and sheets: `shownPath` (309), `projectShown` (4010), `projectAsked` (4012), `integrationShown` (2967), `settingsStart` (2496), `agentSheet` (6375), `trashShown` (4453), `artifactKind` (4907), `diffShown` / `shownDiffs` / `diffRequest` (5158-5166), `usageUi.view` (2289)
- In-progress edits: `renaming` (5581), `connectorNameTyped` (2735), `projectEditing` (4014), `editSessions` (4015), `projectDrafts` (3757), `projectUploads` (3759), `sessionDrafts` / `sessionStarting` / `sessionRequests` (4159-4166), `sheetOpening` (4645), `sessionsAsked` (4536)
- Composer: `photos` (657), `attachments` (659), `recording` (836), `drafts` (5478), `composerDraft` (5479)
- Scroll and gesture: `stickToBottom` (965), `stuckBeforeFiles` (236), `swipe` (135), `press` (1540), `toastTimer` (5321), `threadsAll` (5978)

### 2f. Variables React makes unnecessary (~13)
These are render-diff caches that hand-rolled keyed DOM reconciliation needs and React does not: `rendered`, `itemOf` (1254-1256), `approvalsSignature` (1717), `approvalCards` (1719), `tickersSignature` (2069), `meterSignature` (2232), `chatsSignature` (5582), `agentRowsSignature` (6062), `cardDrawn` (4021), `tallest` (138), `folderKeys` (337), `renderQueued` (971, which moves into the store's flush), and `els` / every `*Ui` DOM-ref object.

## 3. The hot path today and in React

Today: each socket frame runs `state = reduce(state, message)` and then `scheduleRender()` (971, coalesced to one per animation frame). `render()` (2272) calls `renderTranscript()` (1572), which runs `groupTools(transcript(state))` over the **whole** transcript, keys each item by `item.id`, and rebuilds an `<li>` only when `JSON.stringify(item)` changes. During streaming only the `"live"` item's signature changes.

React keeps the same scheme and moves it into the store's flush:
1. `commit()` coalesces to one flush per rAF. React 19's automatic batching does **not** span separate socket `message` tasks, so we still need our own rAF coalescing.
2. The flush runs `groupTools(transcript(state))` **once per version**, not once per subscriber. For each item it reuses the previous object when the signature is unchanged. The `ids` array keeps its previous reference when the id sequence is unchanged.
3. `<Transcript>` selects `ids` and re-renders only when a row is added, removed or reordered. Each `memo(Row)` selects `itemById.get(id)` by reference, so only the live row re-renders per delta. The sidebar, composer and meter subscribe to other view fields whose references do not change on a text delta, so they do not re-render.

This costs the same as today: an O(entries) `transcript()` plus per-item `JSON.stringify`, at most once per frame. Later optimisations, none of which need a different library:
- cache per-entry item signatures in a `WeakMap<Entry, string>` (entries are not mutated after they are appended);
- split the settled part of the transcript from the live part;
- virtualise rows once transcripts reach thousands of items.

React 19 specifics:
- **`useSyncExternalStore` updates are always synchronous.** They cannot be interrupted and do not take part in transitions. This holds for Zustand, Jotai, react-redux and a hand-rolled store alike, so `startTransition` will not make chat switching non-blocking. The tool for that is `useDeferredValue(ids)` in `<Transcript>`: a 2,000-row snapshot then renders in the background while the composer stays responsive. Transitions still apply to React-local state, such as the chat-search input and switching tabs.
- **Zustand v5 removed the equality-function argument from `create`/`useStore`.** A selector that returns a new object or array on every call (for example `s => ({a: s.a, b: s.b})`) loops with "getSnapshot should be cached". Use `useShallow`, or return already-shared references (the flush does this for `ids` and `itemById`). `store.subscribe(selector, listener)` for non-React subscribers needs the `subscribeWithSelector` middleware.
- `<Activity mode="hidden">` (React 19.2+) can keep the Files, Today, Artifacts, Memory and Usage tabs mounted while hidden. Their folds and selections can then stay as local `useState` instead of moving to a global store to survive tab switches.
- `useEffectEvent` (19.2+) is the clean way for a long-lived socket or hashchange subscription to read current props without resubscribing.
- `use(promise)` is not needed. TanStack Query's `useQuery` covers loading and error states, and `useSuspenseQuery` exists if we want Suspense later.

## 4. Options compared

Bundle sizes were measured by bundling each library's typical import surface with the repo's esbuild 0.28.2, minified, production mode, with React external. For context, the current `dist/app/app.js` is about 94 KB gz, and React 19.3.1 plus react-dom add about 60-67 KB gz. My measurement also externalised `use-sync-external-store`, which slightly understates RTK and Jotai. On React 19 the shim falls through to the built-in, so the difference does not matter. **Bundle size does not separate the options. Fit and boilerplate do.**

| | (a) Zustand 5.0.16 | (a') + immer 10.2 | (b) Redux Toolkit 2.13 + react-redux 9.3 | (c) Jotai 2.20 | (d) hand-rolled uSES | (e) TanStack Query 5.104 |
|---|---|---|---|---|---|---|
| gzip | **0.8 KB** (incl. `subscribeWithSelector`, `useShallow`) | 3.5 KB | 12.1 KB (25.9 KB with RTK Query) | 5.1 KB (incl. utils) | ~0.3 KB | 10.2 KB |
| Mutating-reducer bridge | `commit()` plus rAF flush calls `setState(view)` | breaks: freeze vs direct writes, Map plugin, proxy sort | `createSlice` is immer, so the same break. Wrapping `reduce` in a plain reducer means turning off `immutableCheck` and `serializableCheck` (Map in state, in-place mutation), which loses RTK's guardrails | one "view" atom set by `commit()`, rows via `atomFamily(id)` | `commit()` plus flush, with `getSnapshot` returning the view | n/a: socket frames are not request/response shaped |
| Streaming granularity | per row (shared refs plus `memo`) | same, once it works | per row via `useSelector` | per row via `atomFamily` (families must be pruned by hand, or they leak) | per row | n/a |
| Fit for the many fetch-then-cache lists | poor alone (rebuilds `gitLoading`/`gitAgain` by hand) | poor | good with RTK Query (tags) | poor (`loadable` / `atomWithQuery` via jotai-tanstack-query) | poor | **excellent**: covers loading, error, dedupe, staleTime, invalidation, retry and latest-wins |
| Boilerplate | low | low | high (slices, actions, typed hooks, Provider) | medium (atoms everywhere; imperative code needs `store.get/set`) | low, but you maintain it | low |
| Devtools | `devtools` middleware, Redux DevTools extension | same | best (time travel) | jotai-devtools (extra package) | none | `@tanstack/react-query-devtools` (lazy, dev only) |
| Use outside React (connection.ts, CLI style) | `store.getState/setState/subscribe` | same | `store.dispatch` | `createStore().get/set` | yes | `queryClient.invalidateQueries` |
| Risk | v5 selector-identity loop (mitigated by shared refs plus `useShallow`) | high | medium (fights the reducer) | medium (atomFamily leaks, many small atoms to keep consistent) | low code, but no devtools and we own the edge cases | low |

**(d) is a close second to (a).** Zustand's vanilla store is a tested version of the same 80 lines, and it adds `devtools`, `subscribeWithSelector` and `useShallow` for 0.8 KB. If the team would rather have zero dependencies, (d) with the same view and commit design is fine. Nothing else in this report changes.

**(e) TanStack Query is the strongest single win.** The socket already says when to refetch, and app.js does that by hand today. At 613-616, `run_end`, `tool_execution_end` for `GIT_TOOLS` / `PROJECT_TOOLS`, and `pt.github-event` call `refreshGitSoon()`, and at 618-622 a runner coming online does too. These become `queryClient.invalidateQueries({ queryKey: ["git"] })` and `["projects"]`, which removes `gitTimer`, `gitLoading`, `gitAgain` and `gitMachines`' refetch role. `projectsCheckedAt` with `PROJECTS_RECHECK_MS` (3775-3776) becomes `staleTime: 5 * 60_000`. `chatSearch.asked` becomes the query key `["conversations", "search", q]`. The roughly 40 `api(...)` mutation call sites (connectors sign-in/out, plugins use/settings/tools, projects open/close/trash, agents CRUD, jobs pause/run) become `useMutation` calls with `onSuccess: invalidate`. RTK Query would do the same, but it costs about 26 KB and needs the whole Redux setup.

## 5. Recommended design

### File layout
```
public/app/state.js                 unchanged (reduce, emptyState, transcript, groupTools, parseRoute, groupChats, markUnread, ...)
public/app/store/
  conversation.ts   the bridge: private mutable State, commit(), receive(), flush() producing the published view (ids/itemById/...)
  app.ts            createStore(subscribeWithSelector(devtools(...))): slices conv | session | chats | prefs | ui
  connection.ts     WebSocket, backoff, outbox, pendingOpen/lastOpen/heldForChat, pendingEnds, keeping, temp, seenSent (plain module)
  persist.ts        per-key localStorage readers/writers, keeping today's key names and formats
  unread.ts         store subscriber: inSight, markUnread, sends "seen", saves pi-term.seen
  queries.ts        QueryClient, query keys, fetchers (api() wrapper), socket-frame-to-invalidation map
  route.ts          useRoute() via useSyncExternalStore(hashchange/popstate) + parseRoute; goTo(); useRouteFocus()
  hooks.ts          useTranscriptIds, useTranscriptItem, useChatList, useMeter, useConnected, ...
```

### Store shape
```ts
type AppState = {
  // conv: the published view of state.js's State; rebuilt in flush(), never mutated
  conv: {
    version: number;
    ids: string[];                 // same ref while the id sequence is unchanged
    itemById: Map<string, Item>;   // per-item ref kept while its signature is unchanged
    busy: boolean; focusId: number; focus: State["focus"];
    summaries: Summary[]; conversations: State["conversations"];   // replaced wholesale by reduce, so already new refs
    approvals: any[]; tickers: any[]; tickerSkew: number;
    runners: Runner[]; choices: State["choices"]; usage: any; agent: any; inbox: State["inbox"];
    notices: State["notices"];     // copied in flush (reduce push/shifts in place)
    meter: ReturnType<typeof meter>;
    empty: boolean;
  };
  session: { connected: boolean; loadedFocus?: number; temp?: { id?: number; from: number }; keeping: boolean; held: number };
  chats:   { marks: Record<string, Mark>; inSight?: number; drafts: Map<number, Draft> };  // drafts: per chat, moved by swap/carry/adopt
  prefs:   { theme: "system" | "light" | "dark"; style: string; sidebarOpen: boolean; agentsOpen: boolean; threadsOn: boolean };
  ui:      { agentSheet?: AgentSheetTarget; projectSheet: boolean; settingsStart: string; integrationShown?: string; toast?: string };
};
```

### The bridge (`conversation.ts`)
```ts
import { emptyState, reduce, transcript, groupTools, meter } from "../state.js";
let state = emptyState();               // private, mutable, the only place reduce runs
let version = 0, queued = false;
let prevById = new Map<string, { item: Item; sig: string }>(), prevIds: string[] = [];

/** Every mutation goes through here: reduce, addReaction, dropReaction, resetConversation, focus writes. */
export function commit(fn: (s: State) => void, { sync = false } = {}) {
  fn(state); version++;
  if (sync) return flush();             // e.g. openChat: clear the log before the next paint
  if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; flush(); }); }
}
export const receive = (message: any) => commit((s) => { reduce(s, message); });
export const current = () => state;     // imperative readers (send(), connection.ts) read live state, never the view

function flush() {
  const items = groupTools(transcript(state));
  const byId = new Map<string, { item: Item; sig: string }>(); const itemById = new Map<string, Item>();
  for (const item of items) {
    const key = String(item.id), sig = JSON.stringify(item), old = prevById.get(key);
    const kept = old && old.sig === sig ? old : { item, sig };
    byId.set(key, kept); itemById.set(key, kept.item);
  }
  const ids = items.map((i) => String(i.id));
  const sameIds = ids.length === prevIds.length && ids.every((id, i) => id === prevIds[i]);
  prevById = byId; if (!sameIds) prevIds = ids;
  app.setState({ conv: {
    version, ids: prevIds, itemById, busy: state.busy, focusId: state.focusId, focus: state.focus,
    summaries: state.summaries, conversations: state.conversations, approvals: state.approvals ?? [],
    tickers: state.tickers ?? [], tickerSkew: state.tickerSkew ?? 0, runners: state.runners, choices: state.choices,
    usage: state.usage, agent: state.agent, inbox: state.inbox, notices: [...state.notices], meter: meter(state),
    empty: items.length === 0 && !state.busy,
  } }, false, "conv/flush");
}
```
Notes:
- `itemById` is a new Map each flush, but row selectors return the item inside it, and that item keeps its reference.
- A `sync` commit made while a rAF flush is queued causes a second, redundant flush. Flushing is idempotent, so this is harmless.
- The `devtools` middleware would log one action per frame while streaming, and Redux DevTools serialises Maps as `{}`. Enable `devtools` only in dev builds, pass `serialize: { options: { map: true } }`, or leave `conv` out of what devtools sees (for example with `actionsDenylist: ["conv/flush"]`).
- Any Map or Set kept in the store (`chats.drafts`) must be **replaced** on write (`new Map(old).set(...)`), or be a `Record`. An in-place `Map.set` is invisible to selectors, which is the same trap `reduce` sets.

### How socket frames flow in (`connection.ts`)
Socket `message`: `JSON.parse`, then the same pre-`reduce` steps as app.js 568-606 (`acceptOpened`, draft moves through `chats` actions, outbox ack, `settleEnd`, `keepAnswer`, `dropReaction`, all of them in `commit`), then `receive(message)`, then `invalidateFor(message)` from `queries.ts`:
```ts
export function invalidateFor(m: any) {
  const ev = m.type === "events" ? m.events ?? [] : [];
  if (ev.some((e) => e.type === "run_end" || (e.type === "tool_execution_end" && GIT_TOOLS.has(e.toolName)) || (e.type === "entry_appended" && e.entry?.kind === "pt.github-event")))
    queryClient.invalidateQueries({ queryKey: ["git"] });
  if (ev.some((e) => e.type === "tool_execution_end" && PROJECT_TOOLS.has(e.toolName))) queryClient.invalidateQueries({ queryKey: ["projects"] });
  if (m.type === "runners" && onlineChanged(m.runners)) queryClient.invalidateQueries({ queryKey: ["git"] });
}
```
`open` / `close` set `session.connected` through `app.setState`. `send()` reads `current().focusId` (live, not the view). The WebSocket object itself never goes into the store.

### Selectors
```ts
// Transcript list: re-renders only when rows are added, removed or reordered
export const useTranscriptIds = () => useDeferredValue(useStore(app, (s) => s.conv.ids));
// One row: re-renders only when its own item changed (during streaming, just "live")
export const useTranscriptItem = (id: string) => useStore(app, (s) => s.conv.itemById.get(id));
const Row = memo(function Row({ id }: { id: string }) { const item = useTranscriptItem(id); return item ? <TranscriptItem item={item} /> : null; });

// Sidebar chat list: summaries + marks + focus, none of which change on a text delta
export function useChatList() {
  const { summaries, marks, inSight, focusId } = useStore(app, useShallow((s) => ({
    summaries: s.conv.summaries, marks: s.chats.marks, inSight: s.chats.inSight, focusId: s.conv.focusId })));
  return useMemo(() => groupChats(summaries.filter((r) => r.kind === "thread")).map((g) => ({
    ...g, chats: g.chats.map((c) => ({ ...c, current: c.id === focusId, unread: shownUnread(c.id, inSight, marks[c.id], c) })) })),
    [summaries, marks, inSight, focusId]);
}
```
Relative times ("3m ago") come from a local `useNow(60_000)` in the row and are not kept in the store. Notices' 5-second expiry (app.js 2285) is a local interval in `<Notices>`.

### Unread and title as subscribers, not render side effects
Today `trackUnread()` (7172) runs inside `renderChats()`, sends `seen` over the socket and writes localStorage during render. In React this becomes `unread.ts`: `app.subscribe((s) => [s.conv.summaries, s.conv.focusId, s.session.loadedFocus, tab, visible, covered], recompute, { equalityFn: shallow })`. It calls `inSightOf`, `forgetSentOnReset`, `seenToSend`, `markUnread`, then `setState({ chats: { marks, inSight } })`, and saves `pi-term.seen`. Visibility, dialog and drawer state are fed in by small listeners. `document.title` becomes one `useEffect` in `<App>`.

### localStorage persistence
Do **not** use Zustand's `persist` middleware. It writes one JSON blob under one key, while today's keys are separate and hold raw strings (`"open"`/`"closed"`, `"on"`, theme names). Switching would drop every existing user's settings and break `threadsFlag(storage)` / `storeEnd(storage)` in state.js, which the tests exercise. Instead, `persist.ts` reads each key once at store creation, wrapped in try/catch as `safeStorage()` does today. A `subscribeWithSelector` writer per pref key (`pi-term.sidebar`, `.theme`, `.style`, `.agents`, `.flag.threads`, `.seen`) writes back on change. Theme and style also get a subscriber that sets `documentElement` attributes and the font link. `pi-term.token` stays in `connection.ts` (`readToken`/`writeToken`) and never enters the store. `pi-term.pending-end.*` stays with state.js's `storeEnd`/`storedEnds`/`forgetEnd`, called from `connection.ts`.

### Route
The URL is the source of truth, so it is **not** copied into the store:
```ts
const subscribe = (cb: () => void) => { addEventListener("hashchange", cb); addEventListener("popstate", cb); return () => { removeEventListener("hashchange", cb); removeEventListener("popstate", cb); }; };
export const useRoute = () => { const hash = useSyncExternalStore(subscribe, () => location.hash); return useMemo(() => parseRoute(hash, KNOWN), [hash]); };
```
`useRouteFocus()` in `<App>` handles the routing side effects. When a route of kind `main`, `thread` or `session` names an id that differs from `current().focusId`, it calls `openChat(id)` (connection plus `commit(resetConversation, { sync: true })`). A `fallback` route and a stale `#temp` call `replaceState`. Views (`#files`, `#today`, …) pick the tab, and pages (`#settings`, `#diff?repo&path`) open their dialog from the route. `pagePushed` stays as a module variable in `route.ts`. `setupTarget` links write `ui.settingsStart` / `ui.integrationShown`. No router library is needed: there are about 8 route kinds and `parseRoute` is already tested.

### What goes where

| Today's variable(s) | Goes to |
|---|---|
| `state` (48) | private mutable object in `conversation.ts`, published as `conv` |
| `socket`, `backoff`, `outbox`, `pendingOpen/At`, `lastOpen`, `newChatRequest`, `heldForChat`, `pendingEnds`, `seenSent`, `resetsSeen`, `heldUnread`, `memoryToken` | plain module state in `connection.ts` / `unread.ts` (imperative protocol; state.js helpers already test it) |
| `connected`, `loadedFocus`, `temp`, `keeping`, held count | `session` slice (published copies for the UI) |
| `marks`/`marksSaved`, `inSight` | `chats` slice plus `unread.ts`. `drafts` + `composerDraft` (text, photos, attachments per chat) go in `chats.drafts`, because `opened` moves them (`swapDraft`/`carryDraft`/`adoptPendingDraft`) |
| `threadsOn`, theme, style, sidebar, agents-open | `prefs` slice plus `persist.ts` |
| `agentSheet`, project sheet, `settingsStart`, `integrationShown`, toast | `ui` slice (opened from many places: approvals strip, sidebar, proposals, setup links) |
| `integrations*`, connectors, `projects` + 5 project Maps + `projectsCheckedAt` + `projectLoading`, `sheetRepos`, `lastGit` + git timers, `gitTrees`, `runs`, `artifacts`, `agentRecords/Offered/Connectors`, `today`, `usageUi.report`, `memoryLines`, `branchDefaults`, grants, `chatSearch.hits`, `folders`/`treeListing` | TanStack Query: `["plugins"]`, `["connectors"]`, `["projects"]`, `["projects", id, "files" \| "trash" \| "sessions"]`, `["github-repos"]`, `["git"]`, `["git", repo, path]`, `["runs"]`, `["gallery"]`, `["agents"]` (one fetch, `select` per consumer), `["today"]`, `["usage", days]`, `["memory"]`, `["branch-rules"]`, `["approval-grants"]`, `["conversations", "search", q]`, `["browse", machine, path]` |
| every fold set, `renaming`, `threadsAll`, `artifactKind`, `shownPath`, `projectShown` (it is the route), `trashShown`, `diffShown`, `usageUi.view`, `connectorNameTyped`, `projectEditing`, `projectDrafts`, `projectUploads`, `session*` maps, `sheetOpening`, `dismissedApprovals`, `stickToBottom`, `recording`, `swipe`, `press`, `toastTimer` | local `useState` / `useRef` in the owning component (with `<Activity>` keeping hidden tabs mounted) |
| `rendered`, `itemOf`, 5 `*Signature`s, `approvalCards`, `cardDrawn`, `tallest`, `folderKeys`, `renderQueued`, `els`, `*Ui` | deleted (React plus the flush replace them) |

### Not in the global store
- DOM refs (`els`, `*Ui`), `matchMedia` results (use a `useMediaQuery` hook), the WebSocket object, timers, gesture state (`swipe`, `press`) and the scroll-stick flag.
- Memo caches: `notesCache` / `markdownCache` (1003, 1014) stay module-level LRUs or `useMemo`. Lazy libraries `treesLib` (4775) and `diffLib` (5156) stay as `import()` promises.
- Anything the server owns and HTTP serves: that is TanStack Query's cache, and copying it into Zustand creates two sources of truth.
- The route: the URL owns it.
- The raw mutable `State`, and `tools` / `live` / `entries` directly: only the flushed view is published.
- Per-component folds and in-progress form edits: if no other component reads them, they are `useState`.
- The bearer token.

## 6. Rejected, and why

- **Zustand + immer** (or RTK's `createSlice`): auto-freeze conflicts with the direct writes to `state` (app.js 605, 1452, 5606, 5618, 5862, 7424, 7431), `tools` needs `enableMapSet`, and `appendEntry`'s sort runs through proxies. Structural sharing gains nothing over the per-row signature sharing we need anyway.
- **Redux Toolkit**: 12.1 KB, plus 25.9 KB with RTK Query. Its value comes from immer reducers and the immutability and serializability checks, and this reducer defeats all of them. We would turn them off and keep only the boilerplate.
- **Jotai**: atom-per-row via `atomFamily` works, but families leak unless pruned, imperative protocol code needs `store.get/set` everywhere, and local folds are better as `useState`. 5.1 KB.
- **Hand-rolled `useSyncExternalStore`**: viable, and the design is identical. It loses `devtools`, `subscribeWithSelector` and `useShallow` in exchange for saving 0.5 KB. Pick it only if zero dependencies is a goal.
- **TanStack Query for socket state** (`setQueryData` per frame): socket frames are a streamed, mutating protocol, not a cache of requests. Rejected.
- **Structural clone per frame**: copies the whole transcript on every delta.
- **Route in the store, or a router library**: the URL already owns it, and `parseRoute` is tested.
- **Zustand `persist` middleware**: one JSON blob would break the existing per-key formats and state.js's storage helpers.
