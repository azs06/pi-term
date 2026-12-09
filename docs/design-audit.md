# Design audit: colour, type and hierarchy

The resulting design system is [design-system.md](design-system.md).

A snapshot of what the web app (`public/`) uses today, taken on branch `pi/design-tokens-audit` from `main` at
`6790ee7`. All styling lives in one file, [public/app/style.css](../public/app/style.css) (17,835 lines). The counts
come from [scripts/design-audit.ts](../scripts/design-audit.ts); run `node scripts/design-audit.ts` (or `--json`) to
redo them.

## Summary

| What | Count |
|---|---|
| Distinct hex colours in style.css | 121 (254 occurrences) |
| Distinct `rgb()` base colours (mostly shadows and tints) | 10 |
| Of the hex colours, greys | ~70 |
| `color-mix()` calls | 112 (58 of them are `var(--text) N%` over transparent) |
| Custom properties defined / used | 182 / 172 |
| Distinct font sizes | 34 (24 in px, 10 in em) |
| Distinct line heights | 20 |
| Font weights | 4 (400 ×127, 500 ×100, 600 ×84, 700 ×3) |
| `font:` declarations using a `--type-*` token | 258 of 539 (48%) |
| Font families | 2 (Geist, Martian Mono), plus an emoji stack and `system-ui` on the boot splash |

## 1. Colour

### What exists

There is a token layer at the top of style.css: `:root` for light (line 14), a dark block for
`prefers-color-scheme: dark` (line 165), and the same dark block again for `[data-theme="dark"]` (line 244). The
header comment defines six meaning colours:

| Role | Light | Dark | Token |
|---|---|---|---|
| Ink (text, primary, focus, selection) | `#101214` | `#f1f2f3` | `--text`, `--primary`, `--focus`, `--signal`, `--mine` |
| Brand (ultramarine) | `#2456d6` | `#7fa8ff` | `--brand` |
| Green (working / live) | `#12813f` text, `#17a34a` mark | `#3ddc84` | `--live`, `--live-mark`, `--added` |
| Red (failed / destructive) | `#c4281c` | `#ff6b5e` | `--danger` |
| Amber (your turn) | `#f5a524`, `#b45309` as a thin mark | `#f5a524` | `--amber`, `--amber-mark` |
| Violet (merged PR) | `#5b37b7` / `#6e48c4` | `#d4bcfa` / `#c4a2f5` | `--pr-merged-*` |

The tokens are what most rules read: `--text` ×372, `--muted` ×349, `--rule` ×183, `--danger` ×97, `--bg` ×68,
`--card-bg` ×63, `--surface` ×59, `--surface-2` ×50.

### Palette by family (distinct hex values)

| Family | Count | Where |
|---|---|---|
| Cool greys, light | ~25 | page, cards, pills, rules, edges |
| Cool greys, dark | ~38 | dark theme surfaces; many differ by 1–3 steps (`#2a2d31` / `#2a2d34` / `#282b31`, `#5d636d` / `#5d626a`, `#272a30` / `#272a31` / `#262930`) |
| Warm greys | 14 | the sidebar's own palette (`#faf9f7`, `#eceae4`, `#1e1d1b`, `#706d67` …), light and dark |
| Green | 13 | live, added, badges, code strings |
| Blue | 6 + avatars | brand, brand-bg, code constants |
| Violet | 10 | merged PR, code functions, avatars |
| Red | 6 | danger in three variants (`#c4281c`, `#ff6b5e`, `#ff8a7f` on graphite) plus `#c62828` fallback |
| Amber | 4 | amber, amber-mark, on-amber |
| Pink / teal | 6 | code keywords, avatars |

Agent faces ([faces.ts](../public/app/ui/common/faces.ts)) carry another ~60 hard-coded SVG colours. They are
illustration, not UI, and can stay out of the token system.

### Problems

1. **No primitive layer.** Tokens are semantic names bound straight to hex values. There is no grey ramp
   (`gray-50 … gray-950`) or hue ramps to pick from, so each new surface got its own near-match grey. That is why there
   are ~70 greys.
2. **Aliases for the same value.** In light mode `--bg`, `--surface`, `--card-bg`, `--seg-thumb` are all `#ffffff`;
   `--text`, `--primary`, `--focus`, `--signal`, `--mine`, `--go-edge`, `--dot-edge` are all `#101214`; `--live` and
   `--added` are the same green; `--surface-2` (`#f3f4f6`), `--pill-bg` and `--seg-track` (`#f1f3f6`) are one step apart;
   `--rule` (`#e4e6ea`), `--card-border` and `--seg-track-border` (`#e2e5ea`) likewise.
3. **The dark theme is written twice.** Lines 167–241 and 245–340 are identical, and so are the sidebar's two dark
   blocks (around line 12264 and 12290). Any edit has to be made in both places.
4. **Colours outside the token blocks.** 97 uses of 49 values. Most are fine (`#000` in mask gradients, black-alpha
   shadows), but these are real one-offs:
   - the sidebar palette (14 warm greys, line ~12229) and its tooltip `#1e1d1b` / `#faf9f7` repeated at line ~13092;
   - `.today-now` re-sets `--live-mark` and `--danger` (line ~12208);
   - `.switch` track `light-dark(#848c96, #666d77)` (line ~13592);
   - code syntax colours via `light-dark()` (line ~5420);
   - 14 different `rgb(0 0 0 / x)` shadow alphas next to the `--shadow-*` tokens;
   - `var(--danger, #c62828)` fallback (line 17822).
5. **Broken reference.** `var(--ink)` is used three times (lines 17793, 17810, 17818, the machine folder rows) and
   is never defined, so those rows fall back to the inherited colour.
6. **Implicit tint scale.** 58 `color-mix(in srgb, var(--text) N%, transparent)` calls with ad-hoc percentages act as
   hover/pressed/border tints. They work in both themes but the percentages are not shared.
7. **Unused tokens.** `--line`, `--input`, `--ring`, `--on-amber`, `--go-edge`, `--on-live`, `--sidebar`,
   `--sidebar-drawer`, `--sidebar-accent`, `--pressed`, `--pressed-edge`, `--knob`, `--knob-on`,
   `--sidebar-tooltip-bg/fg` are defined but never read. (The `--trees-*-override` ones are read by `@pierre/trees`.)

## 2. Font sizes

### What exists

A type scale is defined as `font` shorthands (line 155), in two sizes:

| Token | Chat scale (`:root`) | Page scale (`.page-view`, `.settings`, `.files-panel`, sheets; line 7991) |
|---|---|---|
| `--type-page` | 600 18px/1.3 | 600 20px/1.3 |
| `--type-section` | 600 15px/1.3 | 600 17px/1.3 (16px under 640px) |
| `--type-label` | 500 14px/1.35 | 500 15px/1.4 |
| `--type-text` | 400 14px/1.5 | 400 15px/1.55 |
| `--type-hint` | 400 12.5px/1.45 | 400 13px/1.45 |
| `--type-code` | 400 12.5px/1.5 mono | 400 13px/1.5 mono |
| `--type-control` | 500 14px/1 | 500 14px/1 |
| `--type-eyebrow` | 500 12px/1.2 | (inherits chat) |

Chat message bodies are 16px (`.item.user .body`, `.item.assistant .body`).

### What is actually used

Token uses: `--type-hint` ×116, `--type-text` ×57, `--type-label` ×31, `--type-control` ×19, `--type-code` ×16,
`--type-section` ×8, `--type-eyebrow` ×7, `--type-page` ×4.

281 `font:` declarations bypass the tokens, with 155 different size/weight/line-height combinations. All 34 sizes,
by frequency:

```
13px ×45   12px ×43   14px ×39   15px ×37   12.5px ×36   13.5px ×22   11.5px ×22   11px ×18
14.5px ×14 16px ×12   17px ×10   18px ×5    20px ×4      22px ×3      24px ×2      9.5px ×3
10.5px ×4  10px ×1    15.5px ×1  26px ×1    28px ×1      30px ×1      34px ×1      38px ×1
em: 0.82 0.85 0.9 0.92 1 1.06 1.07 1.15 1.2 1.35
```

Between 11px and 15px there is a size every 0.5px (11, 11.5, 12, 12.5, 13, 13.5, 14, 14.5, 15). At that spacing two
neighbouring sizes are hard to tell apart, so they add inconsistency without adding hierarchy.

Some rules are defined twice with different values, and the later one wins: `.approval-what` (15px at line 4040,
14.5px at line 14606), `.tool-name` (mono 14px at line 5890, Geist 14.5px at line 13978), `.sidebar-title` (17px at
line 8667, 15.5px at line 12326), `.chat-title`, `.empty-title`.

## 3. Font families

| Family | Token | Uses | Loaded from |
|---|---|---|---|
| Geist 400/500/600/700 | `--body` (and `--reading`, an alias) | 210 + 9 | Google Fonts, `display=swap` ([index.html](../public/index.html) line 22) |
| Martian Mono, variable width 75–112.5, weight 300–600 | `--mono` | 61 | Google Fonts |
| Emoji stack | none | 1 | system (`.agent-avatar[data-emoji]`) |
| `system-ui` | none | boot splash in index.html, one rule | system |

The rule is in the header comment: Martian Mono for what the machine produced, Geist for everything else. Two
things blur it:

- The `.mono` class does not always mean mono. `.usage-figure-value .mono`, `.usage-detail-list .mono` and
  `.page-table td.mono` set Geist with tabular numbers.
- `--reading` is an alias for `--body`, so the "reply text" family isn't separate from the UI family.
- Weight 700 is loaded but used only 3 times (`.avatar-unread`, `.turn-bot-avatar`, `.turn-name`).

## 4. Visual hierarchy by page

Levels: **L1** page title, **L2** section heading, **L3** item name, **Body**, **Meta** (hints, counts, times).
Sizes are at desktop width unless noted. Every page except the chat sits in `.page-view` and so gets the page scale.

| Page | L1 | L2 | L3 | Body | Meta | Notes |
|---|---|---|---|---|---|---|
| Chat | bar: agent name 600 16px (15px for a named agent; thread title 600 15px) | card titles 500 14px; ticker title 600 15px | tool name 500 14.5px; approval title 600 14.5px | **16px** messages; 14.5px tool rows; 15px report body | 12–12.5px hints, 12px mono status, 11.5px mono place | Empty-state title 600 **28px** is bigger than any page title. Body (16px) is larger than the L1 bar title (15–16px). |
| Today | bar 600 20px (17px on phone) | `.page-sec-head` 600 17px | `.today-text` 500 15px; `.today-next-when` 600 15px | 15px | 13–13.5px; day label 600 13px muted | The "running now" title is 600 17px, the same as a section heading, so it reads as a heading and not as an item. |
| Memory | bar 600 20px | `.settings-head` 600 17px | `.memory-group-label` 500 15px | 14–15px | 13px hints; 12–13px mono budget figures | Empty-state title uses the section token (17px), so it matches section heads. |
| Artifacts | bar 600 20px | none | `#artifacts .artifact-name` 500 15px | 15px | 13px; tile title 600 **12px** | Flat page: no L2, so the list relies on the bar title alone. |
| Usage | bar 600 20px | `.page-sec-head` 600 17px | figure label 400 14px muted | 15px | 13–13.5px notes; 13px table; 12px axis | The big figure is 600 **34px**, the largest text in the app (a deliberate KPI). Table cells marked `.mono` are Geist. |
| Settings | bar 600 20px ("Settings", or the section's name on a phone) | `.settings-head` 600 17px | `.setting-text` 500 15px | 15px | 13px | `.setting-value` uses the label token in muted, so a value is as big as its label. `.settings-head` is declared three times (muted, then text/600, then the token). |
| Project | bar 600 20px **and** `h1` 600 20px | project card heads 600 17px; side PR list head 600 **13.5px** | session title 500 15px; PR title 400 15px | 15px | 13px; badge 500 12px | At 720–959px the bar title is hidden because the h1 repeats it; at ≥960px both show. The side column's heading (13.5px) is smaller than the items under it (15px). |
| Files | bar 600 20px | rail label 600 **11px uppercase** | file rows; README name 600 13px | 15px | 13px | Empty/error states use 600 **16px**, a size that is not on the page scale. |
| Agent page | bar 600 20px (agent's name) | `.agent-section` 600 15px; eyebrow 600 **11px uppercase** | field labels 600 15px | 15px | 12.5px metric heads; 13px hints | The name field (hero) is 600 **18px**, so the agent's name shows twice at two sizes (20px bar, 18px field). Section heads (15px) are the same size as field labels. |
| Sidebar | title 600 15.5px | headings 500 **12px** muted | rows 500 13.5px; agent name 500 13.5px | 13.5px | 11.5px mono; 12.5px session line; 11px tooltip sub | The sidebar has its own scale with no tokens; it is internally consistent but shares no sizes with the pages except 12px/13.5px. |

### Cross-page observations

1. **L2 is inconsistent.** Section headings are 17px on Today, Memory, Usage, Settings and the project page; 15px on
   the agent page; 11px uppercase on Files and in the agent page's eyebrows; 12px muted in the sidebar; 13.5px in the
   project side column. Four uppercase labels exist with two recipes: `.files-rail-label`, `.agent-eyebrow` and
   `.memory-role` (600 11px, 0.05em), and `.published-head` (hint token, 0.04em).
2. **L1 → L2 → L3 steps are small.** On the page scale the steps are 20 → 17 → 15 → 13. With weights of 600, 600,
   500, 400, the L2/L3 split relies mostly on weight. Where an item uses 600 (`.today-next-when`, `.agent-field-label`,
   `.today-now-title`), it ties with or beats its section heading.
3. **Duplicate titles.** Project (≥960px) and agent page both show the entity's name in the bar and again in the
   page body.
4. **Outliers above L1.** Chat empty title 28px, Usage big figure 34px, ticker score 22px and headline 20px are larger
   than any page title. Only the Usage figure reads as intentional.
5. **The chat body is the largest regular text (16px)** while the chat's header is 15–16px, so the header doesn't sit
   above the content it heads.

## 5. Suggested next steps

Nothing has been changed in the CSS on this branch. A possible order, each a separate PR:

1. **Fix the broken and duplicated pieces:** define or replace `var(--ink)`; write each theme token once as
   `light-dark(<light>, <dark>)` and pick the theme with `color-scheme` (`light dark` by default, `light` or `dark` from
   `data-theme`), which the stylesheet already relies on for the switch and code colours; delete the unused tokens;
   remove the overridden first definitions of `.approval-what`, `.tool-name`, `.sidebar-title`.
2. **Add a primitive layer:** a cool grey ramp (~12 steps) and short ramps for brand, green, red, amber, violet, plus a
   warm grey ramp for the sidebar. Rebind the semantic tokens to it, then collapse the near-duplicate greys.
3. **Shrink the type scale:** pick about 7 sizes (e.g. 11, 12, 13, 14, 15, 17, 20, plus 16 for chat bodies and one
   display size) and move the 281 raw `font:` declarations onto tokens, starting with the half-pixel sizes.
4. **Settle one L2 style** for every page (including Files' uppercase rail label and the agent page's sections), and
   decide on one place for the entity name on the project and agent pages.
