# PiTerm design system

The rules and tokens every screen of the web app (`public/`) draws from. It replaces the ad-hoc values the
[design audit](design-audit.md) found: 121 hex colours (about 70 of them greys), 34 font sizes, 20 line heights, and
section headings at six different sizes.

| File | What it is |
|---|---|
| [scripts/design-tokens.ts](../scripts/design-tokens.ts) | The source. Colour seeds and pins, the type, space, radius, shadow and motion tokens, and the contrast checks. |
| [public/app/tokens.css](../public/app/tokens.css) | Generated from the script. `style.css` imports it first. |
| [docs/design-system.html](design-system.html) | A specimen: the scales, colour roles, type and a sample page, in light and dark. Open it in a browser. |

Regenerate after editing the script with `node scripts/design-tokens.ts`. It prints the scales and a WCAG contrast
report, and exits non-zero if a check fails. `--check` fails if tokens.css is stale.

## 1. Principles

1. **Ink first, colour for meaning.** The interface is neutral: ink on white, or near-white on graphite. A hue
   always means one thing (§3.3), and nothing else uses it. This is PiTerm's existing rule. Linear and Vercel's Geist
   work the same way, with one accent on neutral greys.
2. **Every value is a token.** Rules read semantic tokens (`--color-*`, `--type-*`, `--space-*` …), never a hex value,
   a raw font size or a scale step. A one-off value means a token is missing; add it to the script.
3. **One type scale, a few sizes.** Seven sizes, each with one job. Hierarchy comes from size steps that can be seen,
   not from half-pixel differences.
4. **Write each theme once.** Each colour is `light-dark(light, dark)`, and the root's `color-scheme` picks the theme.
   No second copy of the dark theme.
5. **Contrast is checked by the build.** Text reaches 4.5:1, a control's edge and status marks reach 3:1, and the
   script fails otherwise.

## 2. What it's based on

- **Colour scales: [Radix Colors](https://www.radix-ui.com/colors/docs/palette-composition/understanding-the-scale).**
  Every scale has 12 steps, and each step has a job: 1–2 app backgrounds, 3–5 component fills (normal, hover,
  pressed), 6–8 borders, 9–10 solid fills, 11–12 text. Radix tunes the text steps to an APCA contrast level over
  step 2 of the same scale. PiTerm's scales take Radix's lightness and chroma curves in OKLCH and are bent through
  the colours PiTerm already ships (§3.1), so the look stays PiTerm's.
- **Generated from a few seeds in a perceptual space: [Linear's redesign](https://linear.app/now/how-we-redesigned-the-linear-ui).**
  Linear moved theme generation from HSL to LCH, which is perceptually uniform. It now derives each theme from a
  base colour, an accent and a contrast value instead of about 98 hand-set variables. Our script does the same in
  OKLCH.
- **Type roles: [Vercel Geist](https://vercel.com/geist/text)** (PiTerm's font), **[Material 3](https://m3.material.io/styles/typography/applying-type)**
  and **[IBM Carbon](https://www.carbondesignsystem.com/building-blocks/foundations/typography/style-strategies)**.
  Geist separates single-line *label* styles from multi-line *copy* styles, with 14px the most common size for both.
  Material 3 names roles by purpose (display, headline, title, body, label). Carbon keeps fixed-size "productive"
  styles for product UI. PiTerm used to have a chat scale and a page scale 1px apart. It now has one scale with
  roles, and touch screens get one step up for reading text (§4.2).
- **Token tiers:** primitives, then semantic, then component, as most token-architecture guides describe
  ([zeroheight](https://zeroheight.com/learn/naming-your-design-tokens-a-practical-guide/)).
- **Themes:** [`light-dark()`](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Values/color_value/light-dark)
  picks a value from the element's used `color-scheme`. style.css already relies on it for the switch and code
  colours. It needs Safari 17.5, Chrome 123 or Firefox 120.
- **Motion:** Material 3's standard easing `cubic-bezier(0.2, 0, 0, 1)` at 150ms. style.css already uses it 64 times.

(Content from these sources was rephrased for compliance with licensing restrictions.)

## 3. Colour

### 3.1 Scales (tier 1)

There are seven families, each with steps 1–12: `--gray-N`, `--sand-N`, `--blue-N`, `--green-N`, `--red-N`,
`--amber-N`, `--violet-N`. Each step also has explicit theme values, `--gray-l5` (light) and `--gray-d5` (dark). Only
the token layer should use those.

| Steps | Job |
|---|---|
| 1–2 | App backgrounds, canvas, sidebar |
| 3 / 4 / 5 | A component's fill: normal / hover / pressed or picked |
| 6 / 7 / 8 | Borders: subtle (cards, dividers) / interactive / hovered |
| 9 / 10 | Solid fill (buttons, dots) / its hover |
| 11 / 12 | Low-contrast text / high-contrast text |

Pins are colours PiTerm already used, kept at the step whose job they do. The script interpolates between pins.

| Family | Reference | Light pins | Dark pins | Used for |
|---|---|---|---|---|
| gray | Radix slate | 2 `#f5f6f8`, 4 `#e9ebee`, 6 `#d5dae2`, 9 `#868d96`, 11 `#5c626b`, 12 `#101214` | 1 `#0d0e10`, 2 `#121315`, 3 `#1c1e21`, 4 `#26292d`, 9 `#6f7680`, 10 `#7f8691`, 11 `#a0a6af`, 12 `#f1f2f3` | everything neutral |
| sand | Radix sand | 2 `#faf9f7`, 5 `#ebe8e0`, 9 `#9b978e`, 11 `#67645e`, 12 `#1e1d1b` | none | the light sidebar |
| blue | Radix indigo | 9 `#2456d6` | 9 `#2456d6`, 11 `#7fa8ff` | accent |
| green | Radix grass | 9 `#17a34a`, 11 `#0e7a3a` | 9 `#17a34a`, 11 `#3ddc84` | success, live |
| red | Radix red | 9 `#c4281c`, 10 `#a82216` | 9 `#c4281c`, 11 `#ff6b5e` | danger |
| amber | Radix amber | 9 `#f5a524`, 11 `#b45309` | 9 `#f5a524` | warning, your turn |
| violet | Radix violet | 9 `#6e48c4`, 11 `#5b37b7` | 9 `#6e48c4`, 11 `#c4a2f5` | merged PR |

Two pins moved to pass contrast: light green-11 went from `#12813f` to `#0e7a3a` (4.37:1 on its tint before), and
sand-11 from `#706d67` to `#67645e` (4.21:1 on a picked row before).

### 3.2 Neutral roles (tier 2)

| Token | Light | Dark | Use |
|---|---|---|---|
| `--color-bg` | white | gray-2 | the chat, the bar, a page's head |
| `--color-canvas` | gray-2 | gray-1 | a page's ground, under its cards |
| `--color-surface` | white | gray-2 | a card |
| `--color-raised` | white | gray-3 | a menu, popover or dialog (with `--shadow-3/4`) |
| `--color-fill` / `-hover` / `-active` | gray-3 / 4 / 5 | gray-3 / 4 / 5 | pills, the user's bubble, code, tool output |
| `--color-tint-hover` / `-active` | currentColor 7% / 12% | same | a hover or press on a transparent control, on any ground |
| `--color-text` | gray-12 | gray-12 | content |
| `--color-text-muted` | gray-11 | gray-11 | hints, metadata, descriptions (≥4.5:1 on bg, canvas and fill) |
| `--color-text-faint` | gray-9 | gray-9 | disabled and decorative only (not for text that must be read) |
| `--color-border-subtle` | gray-5 | gray-5 | dividers, card edges, the bar's rule |
| `--color-border` | gray-6 | gray-6 | pills, segmented tracks |
| `--color-border-strong` | gray-9 | gray-9 | inputs, outlined buttons, the composer (≥3:1, WCAG 1.4.11) |
| `--color-border-hover` | gray-10 | gray-10 | a hovered input or outlined button |
| `--color-primary` / `-hover` / `--color-on-primary` | ink | ink | the primary button, Stop |
| `--color-focus` | gray-12 | gray-12 | focus rings |
| `--color-selected` / `--color-on-selected` | ink / white | gray-8 / white | the picked segment, chip, menu row or file |
| `--color-scrim` | black 45% | black 70% | behind a dialog |

### 3.3 Meaning roles (tier 2)

Each hue has one job. Every role has the same six tokens:

| Role | Hue | Means |
|---|---|---|
| `accent` | blue | Send, links, checked switches |
| `success` | green | working, live, passed, added lines |
| `danger` | red | failed, destructive, removed lines |
| `warning` | amber | your turn: an agent waits on you |
| `merged` | violet | a merged pull request |

| Token | Step | Use |
|---|---|---|
| `--color-{role}` | 11 | its words and icons |
| `--color-{role}-solid` / `-solid-hover` | 9 / 10 | a filled button or badge |
| `--color-on-{role}` | white (dark ink for warning) | words on the solid |
| `--color-{role}-bg` / `-border` | 3 / 6 | a tinted badge or banner |
| `--color-success-mark`, `--color-warning-mark` | 9, amber-11 on light | a dot or ring that must reach 3:1 |

Rules:
- Never put words on `success-solid`: white on green-9 is 3.3:1, enough for a mark but not for text. A success
  badge uses `success-bg` with `--color-success` words.
- Warning words on white use `--color-text`, not amber (amber text on white is under 4.5:1). Amber is for the mark
  and the solid.
- Accent and danger solids are the same colour in both themes (step 9), with white words. This changes dark mode:
  Send was light blue with dark words, and Delete was salmon with dark words.

### 3.4 Component tokens (tier 3)

These are for surfaces that re-theme what sits on them:
- `--graphite-bg`, `-text`, `-muted`, `-edge`: Today's running block and the approval card's header.
- `--nav-bg`, `-text`, `-text-muted`, `-border`, `-hover`, `-selected`, `-icon`: the sidebar. Sand in light, gray-1
  in dark.

A region that re-themes (the sidebar, graphite) re-declares the tier-2 roles it needs at its root, for example
`.sidebar { --color-text: var(--nav-text); … }`, so components inside keep reading `--color-*`.

## 4. Type

### 4.1 Families

- **Geist** (`--font-sans`) for the interface. Weights 400, 500 and 600 only. Drop 700 from the font request; it was
  used three times.
- **Martian Mono** (`--font-mono`), semi-condensed, for what the machine produced: paths, commands, ids, model names,
  code and diffs. Times, amounts and counts stay in Geist with `font-variant-numeric: tabular-nums`, so they line up
  without the mono's width. The `.mono` class should mean mono; today some `.mono` rules set Geist.
- **Emoji** (`--font-emoji`) for emoji avatars.

### 4.2 Scale

The scale has seven sizes: 11, 12, 13, 14, 16, 20, 28. Line heights sit on a 4px grid, except 18px for 13px text.

| Token | Spec | Role |
|---|---|---|
| `--type-display` | 600 28/36, −0.02em | a hero figure or an empty chat's greeting, at most once per screen |
| `--type-title-1` | 600 20/28, −0.01em | a page's or dialog's title |
| `--type-title-2` | 600 16/24 | a section's heading |
| `--type-title-3` | 600 14/20 | a card's or small group's heading; a heading in a dense column |
| `--type-label` | 500 14/20 (15/22 touch) | an item's name: a row, a setting, a field (one line) |
| `--type-label-sm` | 500 13/18 | an item's name in a dense list: sidebar, menus, tabs |
| `--type-body` | 400 14/22 (15/24 touch) | a paragraph |
| `--type-reading` | 400 16/26 | chat messages, notes, documents |
| `--type-small` | 400 13/18 | a secondary line: hint, description, metadata |
| `--type-caption` | 400 12/16 | tertiary: times, counts, badges, axes |
| `--type-overline` + `.overline` | 600 11/16, +0.06em, uppercase | a group label in a rail (sidebar groups, Files' folders), and nowhere else |
| `--type-code` / `--type-code-sm` | mono 13/20 / 12/16 | code beside 14px text / beside 12–13px text |
| `--type-button` | 500 14/20 | a button's or toggle's words |

Rules:
- Use a token whole (`font: var(--type-label)`). The one allowed modifier is `font-weight: 600` for a strong word
  inside small or body text, as Geist's "Strong" works.
- Muted colour goes with `small`, `caption` and `overline`. Labels and titles are `--color-text`.
- Pair sizes: a 14px label takes a 13px small line under it and 12px caption metadata beside it. Mono goes one step
  under the text it sits in (`code` in 14px text, `code-sm` in 13px or 12px text).
- Touch screens (`pointer: coarse`) raise label and body to 15px, the same way `--control-h-md` grows to 44px.

### 4.3 What changes from today

- Pages on a desktop go from 15px to 14px for rows and paragraphs, and stay at 15px on touch. Section headings go
  from 17px to 16px.
- The chat chrome goes from 14.5px to 14px. Messages stay at 16px.
- The sidebar goes from 13.5px to 13px.
- The Usage figure goes from 34px to 28px (`display`), and the chat greeting stays at 28px.

## 5. Space, size, corners, elevation, motion

- **Space** (4px grid): `--space-0-5` 2, `-1` 4, `-1-5` 6, `-2` 8, `-3` 12, `-4` 16, `-5` 20, `-6` 24, `-8` 32,
  `-10` 40, `-12` 48, `-16` 64. Today's 10px, 14px, 5px, 7px, 3px and 1px gaps round to the nearest step.
- **Control heights:** `--control-h-sm` 28, `--control-h-md` 36 (44 on touch), `--control-h-lg` 44.
- **Corners:** `--radius-xs` 4 (badges inside text), `-sm` 6 (small chips), `-md` 8 (controls, rows), `-lg` 12
  (cards, composer, bubbles), `-xl` 16 (sheets, dialogs on a phone), `-full` (pills, dots). This replaces today's 5,
  7, 10 and 13px corners.
- **Elevation:** `--shadow-1` card, `-2` raised or hovered control, `-3` menu or popover, `-4` dialog. Each is
  themed with `light-dark()`. Dark mode raises a surface by lightening it (`--color-raised`) as well as by shadow.
- **Motion:** `--duration-fast` 120ms (hover), `-base` 150ms (most state changes), `-slow` 240ms (sheets, drawers);
  `--ease-standard` and `--ease-emphasized`. Reduced motion keeps stopping all of it, as today.

## 6. Hierarchy

### 6.1 Page anatomy

Every page in `.page-view` has the same structure:

```
Bar        title-1 page name (title-2 on a phone) · small muted summary · actions (button)
Canvas     --color-canvas, content column
  Section  title-2 heading · optional small muted description · space-3 below · space-8 between sections
    Card   --color-surface, border-subtle, radius-lg, shadow-1
      Row  label name · small muted secondary line · caption muted trailing meta · min-height control-h-md
  Empty    title-2 · body muted · one button
Dialog     title-1 · body · buttons, on --color-raised with shadow-4
```

The page's name appears once, in the bar. The page body doesn't repeat it.

### 6.2 Each page

| Page | Title | Sections | Items | Supporting | Changes from today |
|---|---|---|---|---|---|
| Chat | agent name `title-2`, status `code-sm` muted | — | tool name `label`, card title `label`, approval title `title-3` | messages `reading`; tool state `small` muted; command `code-sm`; from/eyebrow labels `caption` muted | Greeting stays `display`. Tool rows 14.5→14. Approval title has one definition (was 15 and 14.5). |
| Today | bar `title-1` | Attention, Recent, Next… `title-2`; a day inside a section `title-3` | item `label`; the running block's title `label` on graphite | detail `small` muted; time `caption` | The running block's title was 17/600 and read as a section heading. It is an item now. |
| Memory | bar `title-1` | `title-2` + `small` description | group `label` | role tag `caption` muted (not uppercase); budgets `code-sm` | Empty state `title-2`. `.memory-role` loses uppercase. |
| Artifacts | bar `title-1` | add `title-2` groups if the list is grouped | name `label` | `small` meta; tile title `label-sm` (was 12/600) | — |
| Usage | bar `title-1` | `title-2` | figure label `small` muted, figure `title-2` tabular | KPI `display`; table head `caption` 500 muted; cells `body` tabular; axis `caption` | Figure 34→28. Table cells drop the misleading `.mono`. |
| Settings | bar `title-1` | `title-2` + `small` description | setting `label` | value `small` muted (was label-sized); hint `small` muted; integration sub-heading `title-3` | `.settings-head` gets one definition (has three). |
| Project | bar `title-1` (the project's name) | cards `title-2`; side column `title-3` | session, PR `label` | facts `small` muted; badges `caption` | Drop the in-page h1 so the name shows once at every width. The side column's heading was 13.5px, smaller than its 15px items. |
| Files | bar `title-1` | rail groups `.overline` | file rows `label-sm`; README name `title-3` | sizes, dates `caption` | Empty and error titles `title-2` (were 16/600, off-scale). |
| Agent page | bar `title-1` (the agent's name) | Today, Setup at a glance, sections `title-2` | field labels `label` | hints `small`; metric heads `small` muted; metric values `title-2` | The name field becomes a normal `label`/`body` input, not an 18px hero that repeats the bar. Section heads were 15px, the same as field labels. The 11px uppercase eyebrows become `title-2`. |
| Sidebar | product name `title-3` | groups `.overline` | rows `label-sm` | session line `caption`; place and branch `code-sm`; tooltip `caption` | Rows 13.5→13. |
| Menus, sheets | sheet title `title-1` | — | menu rows `label-sm` | shortcuts `caption` | — |

## 7. Migration

`tokens.css` is loaded and costs nothing yet. Where a name exists in both files (`--type-label`, `--type-code`,
`--radius-lg`), style.css's older definition comes later and wins, so nothing looks different until a region moves.
Suggested order, one PR each, each checked in both themes and at phone and desktop widths:

1. **Theme switch.** Set `color-scheme: light dark` on `:root`, with `[data-theme]` forcing `light` or `dark`. Point
   the legacy tokens at the new ones (table below) and delete both copies of the dark theme. This one PR replaces
   the hard-coded colour values in the legacy token blocks.
2. **Sidebar.** Move it to `--nav-*`, and delete its 14 hard-coded warm greys and its two dark blocks.
3. **Type, page by page:** Settings, Memory, Usage, Today, Project, Files, Agent page, then chat chrome. Replace the
   281 raw `font:` declarations and the page-scale override block.
4. **Space, corners, shadows.** Replace raw values with tokens.
5. **Guard.** Extend `scripts/design-audit.ts` with a `--check` that fails CI on a new hex colour or raw font size
   outside tokens.css (illustrations such as faces.ts excepted).

| Legacy | New |
|---|---|
| `--bg` | `--color-bg` |
| `--surface`, `--card-bg` | `--color-surface` |
| `--page-canvas` | `--color-canvas` |
| `--surface-2`, `--pill-bg`, `--seg-track`, `--bubble` | `--color-fill` |
| `--fill-2`, `--pill-bg-hover` | `--color-fill-hover` |
| `--rule`, `--line`, `--card-border`, `--input`, `--modal-edge` | `--color-border-subtle` |
| `--pill-border`, `--seg-track-border` | `--color-border` |
| `--edge`, `--border-strong`, `--ring`, `--pill-border-hover` | `--color-border-strong` |
| `--text`, `--ink-2`, `--on-bubble`, `--waiting` | `--color-text` |
| `--muted`, `--knob` | `--color-text-muted` |
| `--primary`, `--on-primary`, `--approval-go*` | `--color-primary`, `--color-on-primary`, `--color-primary-hover` |
| `--focus`, `--signal`, `--mine`, `--go-edge` | `--color-focus` / `--color-text` |
| `--sel-bg`, `--sel-ink`, `--sel-edge` | `--color-selected`, `--color-on-selected` |
| `--brand`, `--on-brand`, `--brand-bg` | `--color-accent` (words) / `--color-accent-solid` (fill), `--color-on-accent`, `--color-accent-bg` |
| `--live`, `--added`, `--badge-live-ink` | `--color-success` |
| `--live-mark` | `--color-success-mark` |
| `--badge-live-bg`, `--badge-live-border` | `--color-success-bg`, `--color-success-border` |
| `--danger`, `--on-danger` | `--color-danger` / `--color-danger-solid`, `--color-on-danger` |
| `--badge-fail-bg`, `--badge-fail-border` | `--color-danger-bg`, `--color-danger-border` |
| `--amber`, `--on-amber`, `--amber-mark` | `--color-warning-solid`, `--color-on-warning`, `--color-warning-mark` |
| `--pr-merged-*` | `--color-merged-*` |
| `--side`, `--side-ink`, `--side-muted`, `--side-raised`, `--side-edge` | `--graphite-bg`, `-text`, `-muted`, `-edge` |
| `.sidebar`'s `--sidebar-*` colours | `--nav-*` |
| `--scrim` | `--color-scrim` |
| `--shadow-xs`, `--card-shadow` | `--shadow-1` |
| `--shadow-sm`, `--btn-shadow*` | `--shadow-2` |
| `--shadow-lg`, `--approval-shadow` | `--shadow-3` |
| `--shadow-xl`, `--pop-shadow` | `--shadow-4` |
| `--radius` | `--radius-md` |
| `--body`, `--reading` | `--font-sans` |
| `--mono` | `--font-mono` |
| `--type-page` | `--type-title-1` |
| `--type-section` | `--type-title-2` |
| `--type-label` | `--type-label` |
| `--type-text` | `--type-body` |
| `--type-hint` | `--type-small` |
| `--type-eyebrow` | `--type-caption` |
| `--type-code` | `--type-code` |
| `--type-control` | `--type-button` |

Raw sizes map by role: 11–12.5px → `caption` (or `.overline` in a rail); 13–13.5px → `small` or `label-sm`;
14–15.5px → `label` or `body`; 16–18px → `title-2` or `reading`; 20–22px → `title-1`; 24px and up → `display`.

## 8. Open decisions

- **Desktop page density.** This system puts desktop pages at 14px (Geist's, Linear's and Material's default)
  and keeps 15px for touch. If the pages should keep their current 15px everywhere, set `--type-label` and
  `--type-body` to the touch values; nothing else changes.
- **Dark solids.** Send and Delete become blue-9 and red-9 with white words in dark mode (Radix's convention).
  Keeping today's light-blue and salmon fills would need a dark-only `--color-{role}-solid` at step 11 with dark
  words.
- **Martian Mono vs Geist Mono.** Geist Mono is drawn to sit with Geist. Martian Mono is wider and part of
  PiTerm's identity. This system keeps Martian Mono, semi-condensed.
