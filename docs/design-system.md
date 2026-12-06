# PiTerm design system

The rules and tokens every screen of the web app (`public/`) draws from. It replaces the ad-hoc values the
[design audit](design-audit.md) found: 121 hex colours (about 70 of them greys), 34 font sizes, 20 line heights, and
section headings at six different sizes.

| File | What it is |
|---|---|
| [scripts/design-tokens.ts](../scripts/design-tokens.ts) | The source: colour pins, colour roles as data, type, space, radius, shadow, motion and layer tokens, and the contrast checks. |
| [public/app/tokens.css](../public/app/tokens.css) | Generated from the script. `style.css` imports it first. |
| [test/node/design-tokens.test.ts](../test/node/design-tokens.test.ts) | Fails CI if tokens.css is stale, any contrast check fails, the number of checks changes, or style.css bypasses the tokens. |
| [scripts/design-audit.ts](../scripts/design-audit.ts) | Counts what the stylesheet uses; `--check` is the guard. |
| [styleguide/](../styleguide/README.md) | The styleguide: foundations, surfaces, components and page patterns drawn by the app's own stylesheet, a writing guide, the specimen and the mockup. |

Edit the script, then run `node scripts/design-tokens.ts`. It prints the scales, refuses to write tokens.css if a
contrast check fails, and lists the failures. `--verbose` prints every check; `--check` only verifies.

**Status:** the app is migrated (§7, all eight steps). style.css reads only tokens; CI fails on a colour, a type
value, a corner, a layer, a spacing value, a size, a letter-spacing or a duration or curve outside tokens.css
(`node scripts/design-audit.ts --check`; what it doesn't check is in §7). Minified with esbuild and gzipped,
tokens.css and style.css are 55.6 kB against main's 52.5 kB, mostly the four surfaces each re-declaring every colour
role.

## 1. Principles

1. **Ink first, colour for meaning.** The interface is neutral: ink on white, or near-white on graphite. A hue
   means one thing (§3.4), and nothing else uses it. This is PiTerm's existing rule. Linear and Vercel's Geist work
   the same way, with one accent on neutral greys.
2. **Every value is a token.** Rules read semantic tokens (`--color-*`, `--type-*`, `--space-*` …), never a hex value,
   a raw font size or a scale step. A one-off value means a token is missing; add it to the script.
3. **One type scale, a few sizes.** Seven sizes on every screen and pointer, each with one job.
4. **Write each theme once.** Each colour is `light-dark(light, dark)`, and the root's `color-scheme` picks the theme.
5. **Contrast is checked by CI.** 1,130 checks, generated from the roles for every surface in both themes: text 4.5:1
   (7:1 for body text on the page), control edges, focus rings, marks and solids against their ground 3:1, and
   hover and pressed states visibly different.

## 2. What it's based on

- **Colour scales: [Radix Colors](https://www.radix-ui.com/colors/docs/palette-composition/understanding-the-scale).**
  Every scale has 12 steps, and each step has a job: 1–2 app backgrounds, 3–5 component fills (normal, hover,
  pressed), 6–8 borders, 9–10 solid fills, 11–12 text. PiTerm's scales take Radix's lightness and chroma curves in
  OKLCH and are bent through the colours PiTerm already ships (§3.1), so the look stays PiTerm's.
- **Generated from a few seeds in a perceptual space: [Linear's redesign](https://linear.app/now/how-we-redesigned-the-linear-ui).**
  Linear moved theme generation from HSL to LCH, which is perceptually uniform, and derives each theme from a base
  colour, an accent and a contrast value instead of about 98 hand-set variables. Our script does the same in OKLCH.
- **Type roles: [Vercel Geist](https://vercel.com/geist/text)** (PiTerm's font), **[Material 3](https://m3.material.io/styles/typography/applying-type)**
  and **[IBM Carbon](https://www.carbondesignsystem.com/building-blocks/foundations/typography/style-strategies)**.
  Geist separates single-line *label* styles from multi-line *copy* styles, with 14px the most common size for both.
  Material 3 names roles by purpose. Carbon keeps fixed-size "productive" styles for product UI.
- **Token tiers:** primitives, then semantic, then component
  ([zeroheight](https://zeroheight.com/learn/naming-your-design-tokens-a-practical-guide/)).
- **Themes:** [`light-dark()`](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Values/color_value/light-dark)
  picks a value from the used `color-scheme` of the element that reads the property.
- **Motion:** Material 3's standard easing `cubic-bezier(0.2, 0, 0, 1)` at 150ms, which style.css already uses 64 times.

Content from these sources was rephrased for compliance with licensing restrictions.

## 3. Colour

### 3.1 Scales (tier 1)

Seven families, steps 1–12: `--gray-N`, `--sand-N`, `--blue-N`, `--green-N`, `--red-N`, `--amber-N`, `--violet-N`.
Each step also has fixed theme values, `--gray-l5` (light) and `--gray-d5` (dark), which only tokens.css uses.

| Steps | Job |
|---|---|
| 1–2 | App backgrounds, canvas, sidebar |
| 3 / 4 / 5 | A component's fill: normal / hover / pressed or picked (each ≥6% apart) |
| 6 / 7 / 8 | Borders: subtle (cards, dividers, tab tracks) / a pill's / hovered |
| 9 / 10 | Solid fill and the 3:1 control edge / their hover (≥15% apart) |
| 11 / 12 | Low-contrast text / high-contrast text |

Pins are colours PiTerm already uses, put at the step whose job they do; the script interpolates the rest. Step 10
is derived from step 9 (6% darker in light, 4% lighter in dark, OKLCH lightness) unless pinned.

| Family | Reference | Light pins | Dark pins | Used for |
|---|---|---|---|---|
| gray | Radix slate | 2 `#f5f6f8` canvas, 3 `#f1f3f6` pill, 4 `#e7eaee`, 5 `#dee2e7`, 6 `#d9dde3` card edge, 7 `#cfd4dc` pill edge, 8 `#b6bec9`, 9 `#868d96` control edge, 11 `#5c626b`, 12 `#101214` | 1 `#0d0e10`, 2 `#121315`, 3 `#1c1e21`, 4 `#26292d`, 5 `#2b2e34`, 6 `#2d3138`, 7 `#363b44`, 8 `#5d626a`, 9 `#6f7680`, 11 `#a0a6af`, 12 `#f1f2f3` | everything neutral |
| sand | Radix sand | 2 `#faf9f7`, 3 `#f5f3ef`, 4 `#efece6`, 5 `#e8e4db`, 6 `#e2ded5`, 9 `#8b877e`, 11 `#625f59`, 12 `#1e1d1b` | none (the dark sidebar is gray) | the light sidebar |
| blue | Radix indigo | 9 `#2456d6` | 9 `#3562d4`, 10 `#456fde`, 11 `#7fa8ff` | accent |
| green | Radix grass | 9 `#17a34a`, 11 `#0b6e33` | 9 `#17a34a`, 11 `#3ddc84` | success, live |
| red | Radix red | 9 `#c4281c`, 11 `#b21f06` | 9 `#c23528`, 10 `#d73e30`, 11 `#ff6b5e` | danger |
| amber | Radix amber | 9 `#f5a524`, 11 `#9a4a07` | 9 `#f5a524` | warning, your turn |
| violet | Radix violet | 9 `#6e48c4`, 11 `#5b37b7` | 9 `#6e48c4`, 11 `#c4a2f5` | merged PR |

Changed from today's values, and why:
- **Contrast:** light green-11 (`#12813f`, 4.37:1 on its tint), light amber-11 (`#b45309`, 4.37:1 on its tint), light
  red-11 (under 4.5:1 on its hover tint), sand-11 (`#706d67`, 4.21:1 on a picked row), sand-9 (`#9b978e`, 2.77:1 as a
  control edge), dark blue and red 9 and 10 (`#2456d6`, `#c4281c` were under 3:1 against a dialog, and white on a
  lighter hover under 4.5:1).
- **Fill states that show:** today a hovered pill (`#e5e8ed`) and a pressed one are 1.03:1 apart, and the sidebar's
  hover and picked row 1.065:1. Spreading 3→4→5 darkens light card edges (`#e2e5ea` → `#d9dde3`), pill edges
  (`#d5dae2` → `#cfd4dc`) and the sidebar's picked row (`#ebe8e0` → `#e8e4db`) by a step.
- **Dark, smaller shifts:** pill fill `#22252b` → `#1c1e21`, pill hover edge `#4d5461` → `#5d626a`, cards `#16181c`
  → `#121315` (told from the `#0d0e10` canvas by their edge), sidebar `#111214` → `#0d0e10`.

### 3.2 Surfaces

A surface re-declares **every** `--color-*` and `--code-*` role, so a component reads the same names wherever it
sits, and surfaces nest in any order (the innermost wins):

| Surface | Where | Light | Dark |
|---|---|---|---|
| `:root`, `.surface-page` | the page; `.surface-page` returns to it inside another surface | ink on white | near-white on gray-2 |
| `.surface-nav` | the sidebar | sand ground, sand ink and fills; accent is ink, as today | gray-1 ground; accent ink |
| `.surface-graphite` | Today's running block | the dark roles on `#17181a` | the dark roles on gray-5 |
| `.surface-raised` | menus, popovers, dialogs, the avatar picker, the Save bar, toasts and the update notice | as the page (white) | gray-3 ground, fills a step up (gray-4/5/6); a sheet under 720px (full-screen or a bottom sheet) is the page there, as on main |

- Graphite is dark in both themes: its roles use the fixed dark steps, its fills and borders are tints of white,
  and its muted words and hues sit a little nearer white than on the dark page, because graphite is lighter.
- On graphite a filled button is the light hue with dark words (accent, danger, merged): a mid-tone solid can't clear
  3:1 against graphite and 4.5:1 under white words at once.
- Each surface class also sets its own `background` and `color`.
- An approval card is not graphite: it is a hairline card on the page with a Slack-style header (avatar, name,
  status), as on main.
- Roles are written in terms of scale steps, never another `--color-*`: a custom property's `var()` resolves where
  it is declared, so a role derived from `--color-text` at `:root` would keep the page's value inside a surface.
  The same is true of legacy aliases (§7).

### 3.3 Neutral roles (tier 2)

| Token | Light | Dark | Use |
|---|---|---|---|
| `--color-bg` | white | gray-2 | the chat, the bar, a page's head |
| `--color-canvas` | gray-2 | gray-1 | a page's ground, under its cards |
| `--color-surface` | white | gray-2 | a card |
| `--color-raised` | white | gray-3 | the ground of a menu, popover or dialog (put `.surface-raised` on it) |
| `--color-fill` / `-hover` / `-active` | gray-3 / 4 / 5 | same | pills, the user's bubble, code, tool output, a picked row |
| `--color-control` | white | gray-6 | the face of a control raised on a fill: a segmented thumb |
| `--color-knob` | white | gray-2 | a switch's knob (≥3:1 on the off and on track) |
| `--color-tint-subtle` / `-hover` / `-active` | gray-12 at 5% / 7% / 10% | same | a quiet ground (an empty state, a code span), a hover, and what is current or pressed, on a transparent control; re-declared on every surface from its own words, and checked: text and muted text on each tint over bg, canvas and surface. They replace 49 `color-mix()` tints at 11 strengths (4 to 13%), each moved to its nearest step, so a few hovers read `-subtle` and a few static grounds `-hover`: the names say the strength's usual use, not a rule. |
| `--color-text` | gray-12 | gray-12 | content |
| `--color-text-muted` | gray-11 | gray-11 | hints, metadata, descriptions; ≥4.5:1 on every ground and fill |
| `--color-text-faint` | gray-9 | gray-9 | disabled and decorative only |
| `--color-border-subtle` | gray-6 | gray-6 | dividers, card edges, the bar's rule, a segmented track |
| `--color-border` | gray-7 | gray-7 | pills |
| `--color-border-hover` | gray-8 | gray-8 | a hovered pill or card |
| `--color-border-strong` / `-hover` | gray-9 / 10 | gray-9 / 10 | inputs, outlined buttons, the composer, a switch's off track (≥3:1) |
| `--color-border-overlay` | gray-6 | gray-8 | a dialog's or popover's edge against the scrim |
| `--color-primary` / `-hover` / `--color-on-primary` | ink | ink | the primary button, Stop |
| `--color-tooltip` / `--color-on-tooltip` | ink / white | gray-7 / near-white | a tooltip (in dark a lighter grey, not an inverted near-white) |
| `--color-focus` | gray-12 | gray-12 | focus rings |
| `--color-selected` / `--color-on-selected` / `--color-selected-edge` | ink / white / ink | gray-8 / white / gray-12 | the picked segment, chip, menu row or file |
| `--color-mark-edge` | ink | transparent | the ring round a status dot that lets amber and bright green reach 3:1 on light grounds |
| `--color-mark-edge-selected` | white | white | that ring on a selected fill, where ink would vanish |
| `--color-input` / `--color-placeholder` | white / gray-11 | gray-2 / gray-11 | a field's ground and hint |
| `--color-disabled-fill` / `-text` / `-border` | gray-3 / gray-9 / gray-6 | same | a disabled control. `:disabled` and `[aria-disabled="true"]` re-theme a control's roles onto these (tokens.css), as a surface does, so a button, field, switch or menu row each take the one look through the roles it reads; nothing is dimmed by opacity. It goes on a control, never on a row or a container that holds live controls or words to read (a machine that can't be picked is `data-unavailable`, its name muted). A button disabled because it has nothing to open (a heading pinned open, a row with no detail, a repo's "Added") is `data-static` and keeps its look. Buttons drawn in ink or a section's own fill (primary, danger, ghost) take the look in one rule, last in style.css; a switch's knob is the disabled text; a ticked box or chosen radio keeps its mark in it. Checked: disabled text 3:1 on the disabled fill, and on bg, canvas and surface. |
| `--color-text-selection` | blue-5 | blue-6 | `::selection` |
| `--color-scrim` | black 45% | black 70% | behind a dialog |
| `--color-chart-1` / `-2` / `--color-chart-grid` | gray-12 / 11 / 6 | same | Usage's bars: charts are ink, not hue |

### 3.4 Meaning roles (tier 2)

| Role | Hue | Means |
|---|---|---|
| `accent` | blue (ink in the sidebar) | Send, links, checked switches |
| `success` | green | working, live, passed, added lines |
| `danger` | red | failed, destructive, removed lines |
| `warning` | amber | your turn: an agent waits on you |
| `merged` | violet | a merged pull request |

| Token | Step | Use |
|---|---|---|
| `--color-{role}` | 11 | its words, icons and edges (≥4.5:1 on every ground, fill and its own tints) |
| `--color-{role}-solid` / `-solid-hover` | 9 / 10 | a filled button (accent, danger) or badge |
| `--color-on-{role}` | white; dark amber ink for warning | words on the solid (≥4.5:1 on the solid and its hover) |
| `--color-{role}-bg` / `-bg-hover` | 3 / 4 | a tinted badge, banner or pill |
| `--color-{role}-border` / `-border-hover` | 6 / 8 | a tinted badge's edge |
| `--color-success-mark`, `--color-warning-mark`, `--color-danger-mark` | 9 / 11 (amber in light) | a dot, a check's ring, the block cursor |

Rules:
- **No words on the success solid.** White on green-9 is 3.3:1, enough for a mark only, so success has no
  `-solid-hover` or `on-success`. A success badge is `success-bg` with `--color-success` words.
- **A mark carries an edge where it needs one:** `box-shadow: 0 0 0 1.5px var(--color-mark-edge)`, and
  `--color-mark-edge-selected` inside a selected fill. Where the edge is transparent (dark, graphite), the marks
  reach 3:1 alone. CI checks each case.
- **A danger or invalid edge** (an input in error) uses `--color-danger`, which clears 3:1 as an edge.
- **Warning words stay ink**, as today: amber means "your turn" through its mark and its solid. `--color-warning`
  is for an icon or short label that must be amber.
- **Accent and danger solids** are the same in light and dark apart from a small lift in dark, with white words.
  Dark Send and Delete were light blue and salmon with dark words.

### 3.5 Code (tier 3)

`--code-token-keyword`, `-string`, `-function`, `-constant` (Shiki's names) keep today's Shiki colours, which sit outside
the meaning hues and are only for code; `--code-token-comment` is the surface's muted words. The file viewer now gets them too (before, only a reply's code blocks defined them). Every surface re-declares
them (graphite takes the dark halves), and CI checks each at 4.5:1 on a fill and a card on every surface.

### 3.6 Forced colours and print

Under `forced-colors: active` the system draws text, grounds and edges in its own colours and drops backgrounds
and shadows. What is current or picked (`aria-current`, `aria-selected`, `aria-pressed`, `.is-active`) takes a
2px `CanvasText` outline inset by 2px, in `:where()` so a focus ring (2px `Highlight`, offset 2px) still wins over
it; selects, checkboxes and radios go back to the system's own (`appearance: auto`), which keep their arrow and tick;
a status mark is a 1px `CanvasText` ring beside its words (style.css, end). Printing uses the light theme whatever this device chose
(tokens.css: `@media print { :root:root, :root:root[data-theme] { color-scheme: light } }`, doubled to outrank
style.css' theme rules, which load after it).

## 4. Type

### 4.1 Families

- **Geist** (`--font-sans`) for the interface. Weights 400, 500 and 600; 700 is not in the font request. `<b>` and
  `<strong>` are 600 (`:where(b, strong)` in style.css), so the browser never fakes a 700 it hasn't loaded.
- **Martian Mono** (`--font-mono`), semi-condensed, for what the machine produced: times, amounts, counts, paths,
  commands, ids, model names, code and diffs. This is today's rule (style.css's header) and stays. `.mono` means
  mono: the Usage rules that set Geist under `.mono` change.
- **Emoji** (`--font-emoji`) for emoji avatars.

### 4.2 Scale

Seven sizes, the same on every screen and pointer: 11, 12, 13, 14, 16, 20, 28. Line heights sit on a 2px grid.

| Token | Spec | Role |
|---|---|---|
| `--type-display` | 600 28/36, −0.02em | an empty chat's greeting, at most once per screen |
| `--type-figure` | mono 500 28/36 | a figure the page is about (Usage's total) |
| `--type-title-1` | 600 20/28, −0.01em | a page's or dialog's title, in the bar, on every width |
| `--type-title-2` | 600 16/24 | a section's heading; the chat bar's agent name |
| `--type-figure-sm` | mono 500 16/24 | a figure in a card or row (a metric's value) |
| `--type-title-3` | 600 14/20 | a card's or a group's heading inside a section |
| `--type-label` | 500 14/20 | an item's name: a row, a setting, a field |
| `--type-label-sm` | 500 13/18 | an item's name in a dense list: sidebar, menus, tabs |
| `--type-label-xs` | 500 12/16 | a pill's, a small button's or a table head's words |
| `--type-body` | 400 14/22 | a paragraph |
| `--type-reading` | 400 16/26 | chat messages, notes, documents |
| `--type-small` | 400 13/18 | a secondary line: hint, description |
| `--type-caption` | 400 12/16 | a sidebar row's preview, axis labels |
| `--type-badge` + `.tabular` | 600 11/16 | a count or state in a pill: unread, a tab's count |
| `--type-overline` + `.overline` | 600 11/16, +0.06em, uppercase | a group label in a rail (sidebar groups, Files' folders), and nowhere else |
| `--type-code` / `--type-code-sm` | mono 13/20 / 12/16 | mono beside 14px text / beside 12–13px text |
| `--type-button` | 500 14/20 | a button's or toggle's words |
| `--type-input` | 400 14/20; **16/24 on touch** | a field's words; 16px keeps iOS Safari from zooming in on focus |

Rules:
- **Touch screens keep the same sizes.** `pointer: coarse` raises control heights to 44px and the input to 16px;
  text does not change, so the hierarchy is the same on every device. `[data-pointer="coarse"]` on an element applies
  the same values, for previews and tests on a computer.
- Use a token whole (`font: var(--type-label)`). The `font` shorthand resets `font-variant-numeric` and leaves
  `letter-spacing` alone, so: figures that line up add `tabular-nums`; display and title-1 add their `--tracking-*`.
- Allowed modifiers: `font-weight` 400, 500 or 600 (a strong word, a count, a mono badge); `line-height: 1` where
  main had it: a bare `button` and the controls sized by their padding rather than a height (their boxes keep main's
  size), and a few one-line things that sit in a fixed box (the sidebar's brand, a tile's letter, a folded approval's
  place); a unitless line height for prose sized in `em` (a reply's tables and headings).
- **Every field is 16px on a touch screen** (tokens.css, `pointer: coarse`, `!important`), whatever its type token,
  so iOS Safari doesn't zoom in on focus; a one-line field's line grows to 1.25 with it. The composer's model picker is
  one of them: on a phone it reads 16px mono and truncates sooner than main's 12.5px.
- **Glyphs aren't text:** an emoji or a letter sized to its tile, a symbol in a control, a miniature preview use
  `--glyph-size-*` (10, 15, 18, 22, 24, 26, 30, 38), not the type scale.
- Muted colour goes with `small`, `caption` and `overline`, and with a navigation entry that isn't the current one
  (a tab, a sidebar group's toggle). Other labels and titles are `--color-text`.
- A heading is never smaller than what it heads: title-3 (14/600) over 14/500 labels; title-2 (16) over title-3;
  title-1 (20) over title-2.

### 4.3 What changes from today

- Pages: rows and paragraphs 15px → 14px, section headings 17px → 16px, page title stays 20px. On a phone the bar
  title goes from 17px to 20px; section headings stay 16px. Dialog titles in the chat go from 18px to 20px.
- Chat chrome 14.5px → 14px, inline code 12.5px → 13px; messages stay 16px.
- Sidebar rows 13.5px → 13px, its group names 12px → 11px small capitals.
- Usage's figure 34px Geist → 28px mono; the chat greeting stays 28px.
- Inputs on touch go to 16px.

## 5. Space, size, corners, elevation, motion, layers

- **Space** (4px grid): `--space-0-5` 2, `-1` 4, `-1-5` 6, `-2` 8, `-3` 12, `-4` 16, `-5` 20, `-6` 24, `-8` 32,
  `-10` 40, `-12` 48, `-16` 64. Today's 10, 14, 5, 7, 3 and 1px gaps round to the nearest step.
- **Layout tokens stay as they are:** `--gutter` (16 → 28px at 720px), `--page-x` (16 / 24 / 40), `--card-pad-x` /
  `-y` (20 / 18), `--measure` (860 / 1120). They are raw px, set per width; the guard allows a raw length in these
  custom properties and no others (`LAYOUT_TOKENS` in scripts/css-guard.ts). `--card-pad-y` stays 18px for now:
  moving it to 16 moves every card.
- **Control heights:** `--control-h-sm` 32 (a button in a row; was `--control-h-row`), `-md` 36 (was `--control-h`),
  `-lg` 44. On touch: 44, 44, 48. style.css reads these; its own `--control-h` tokens are gone. A control's height
  reads one of them, not a `--size-*`, so a touch screen raises it: 30 controls moved in PR 3 (the meter's summary,
  the toast's answer, chips, folds, search fields, Approve and Deny on a phone). A control a computer draws at 40px
  (an icon button, a menu's rows) and a one-word segment or a checkbox's label take `--touch-target` on touch. The
  styleguide's rendered check holds every control to 44px each way on touch (§7).
- **Sizes** (widths, heights, their min and max, flex bases): `--size-*`, named by the px value as `--font-size-*`
  are (and as Primer's base sizes are): 2px steps from 2 to 40, then 44, 48, 52, 56, 64, 72, 96, 120, and the layout
  widths 200, 240, 280, 320, 360, 400, 420, 480, 520, 560, 600, 640, 680, 720, 760. The scale fixes which sizes
  exist; what a size is for is the rule's. Semantic sizes on top: `--icon-size-xs` … `-2xl` (12, 14, 16, 18, 20, 24),
  `--touch-target` (44, a finger's target: inside `pointer: coarse`, and in the phone-width rules, 640 and 719px),
  `--control-h-*`, and the layout tokens below. A spacing token is not a size: a box 16px wide is `--size-16`.
  Relative sizes stay relative: %, viewport units, `ch`, `em` (an icon sized to its text). A 1px hairline is a
  literal. The migration snapped the sizes off the scale to its nearest step: icons 11, 11.5, 12.5 → 12, 13 → 14,
  15 and 17 → 16; dots, marks and thin bars 3 → 4, 4.5 → 4, 5 and 6.5 → 6 (also the tile's line, the agent meter
  and its pips), 7 → 8, 9 → 10; boxes 15 → 16 (the collapsed rail's attention badge), 42 → 44, 46 → 48, 60 → 64,
  74 → 72, 100 → 96; layout 190 → 200, 220 and 248 → 240, 260 → 280, 300 → 320, 340 → 360, 460 → 480.
- **Focus:** `outline: var(--focus-ring-width) solid var(--color-focus); outline-offset: var(--focus-ring-offset)` (2px, 2px).
- **Corners:** `--radius-xs` 4 (a badge in text), `-sm` 6 (chips, file pills), `-md` 8 (controls, rows), `-lg` 12
  (cards, composer, bubbles), `-xl` 16 (sheets), `-full` (pills, dots). Today's 5, 7, 10 and 13px corners go.
- **Elevation:** `--shadow-1` card, `-2` hovered control or pill, `-3` menu, popover, approval card, `-4` dialog;
  `--shadow-control` a raised control on a fill; `--shadow-up` a bar docked at the foot; `--shadow-highlight` a
  solid button's top edge; `--shadow-3-up` a menu that opens upward (+, @, the context meter);
  `--shadow-edge-down` / `-edge-up` a scroll edge where content passes under a bar. Dark mode raises a surface by
  lightening it too (`.surface-raised`).
- **Motion:** durations `--duration-fast` 120ms (a hover, a press), `-base` 150ms (a state change), `-moderate`
  200ms (something moving or arriving: a toast, a meter's fill, a skeleton), `-slow` 240ms (sheets, drawers); loops
  `--duration-blink` 1.1s (a caret, the syncing line), `-spin` 1.2s, `-pulse` 1.6s (a live dot); `--delay-notice` 2s
  (how long a wait goes unremarked before the interface says what it waits for). Curves: `--ease-standard` for what
  changes in place (it replaces CSS's `ease` everywhere), `--ease-emphasized`, `--ease-decelerate` for what arrives
  (CSS's ease-out), `--ease-loop` for what goes and comes back (CSS's ease-in-out). `linear` and `steps()` stay
  keywords. The agent faces' choreography is tier 3 (`--face-*`: each loop's period, the dots' stagger, the wince;
  `--face-blink` every 7.2s, `--face-blink-fast` every 6.4s on a face whose turn it is). The migration moved
  110–130ms to fast, 140ms to base, 180–220ms to moderate; the sidebar drawer (`--sidebar-slide`) from 220ms on its
  own curve to `--duration-slow` and `--ease-emphasized`.
- **Reduced motion** (`prefers-reduced-motion: reduce`, in tokens.css): the four transition durations become 0.01ms,
  so nothing slides or fades (the drawer included) and a `transitionend` still fires; every animation is off, those of
  `::before` and `::after` too. A test holds every transition to those four durations, so a new one can't keep
  moving. A rule whose animation leaves a resting state (a skeleton fading in) sets that state under its own
  `prefers-reduced-motion` block.
- **Tracking:** `--tracking-display` −0.02em, `-title` −0.01em, `-overline` 0.06em, `-code` 0.08em (a code read out
  and typed on another device: the pairing code). Otherwise none: the −0.005em, 0.01em and 0.02em nudges went.
- **Layers:** a backdrop sits one below what it backs (`calc(var(--z-dialog) - 1)`). The composer's popups (the
  context meter's spend, the @ picker) sit at `--z-popover` − 2: over the drawer and the page's bars, under a
  long-press's scrim (− 1), which takes the tap that closes its menu. Opening the drawer over them closes them.

  | Token | Value | Today |
  |---|---|---|
  | `--z-raised` | 1 | 1 (sticky table heads, a code block's copy button) |
  | `--z-sticky` | 10 | 2 (page bars, over sticky table heads); `--z-sticky` + 1: the changes panel (15), the project page's session dock (5) and the avatar picker (5), over the page's sticky bars and under the drawer |
  | `--z-drawer` | 20 | 19 / 20 (sidebar backdrop / sidebar) |
  | `--z-popover` | 30 | 25 (menu scrim), 35 (rail tooltip); the composer's popups were 20, now `--z-popover` − 2 |
  | `--z-dialog` | 40 | 40 / 41 (avatar picker scrim / picker) |
  | `--z-toast` | 50 | 30. Toasts are `popover` and dialogs `showModal()`: the browser's top layer orders them, not z-index |

- **Breakpoints** (media queries can't read custom properties, so these are constants): 480 small phone, 640 phone,
  720 two panes, 960 docked sidebar. 641, 719 and 959 are their complements (`min-width: 641px`, `max-width:
  719px`, `max-width: 959px`), so no width is in neither. Two strays remain, one rule each, to fold into 480 and 640:
  420 (a branch rule's buttons) and 520 (an agent's ask preview). 720, 820 and 1116 in `@container` rules are a
  page's column widths, not the screen's.

## 6. Hierarchy

### 6.1 Page anatomy

```
Bar        title-1 page name · small muted summary · actions (button)
Canvas     --color-canvas, content column
  Section  title-2 heading · optional small muted description
    Card   --color-surface, border-subtle, radius-lg, shadow-1
      Group  title-3 (a day, a kind)
      Row  label name · small muted second line · code-sm muted time or amount · min-height control-h-sm
  Empty    title-2 · body muted · one button
Dialog     .surface-raised (Dialog.tsx adds it; a whole-screen viewer says surface="page") · title-1 · body ·
           buttons; border-overlay and shadow-4
```

The page's or entity's name appears once, in the bar. The page body doesn't repeat it.

### 6.2 Each page

| Page | Title | Sections | Groups and items | Supporting | Changes from today |
|---|---|---|---|---|---|
| Chat | agent name `title-2`, status `code-sm` muted | — | tool name `label`; approval title `title-3` | messages `reading`; tool state `small` muted (beside its 14px name); command `code-sm`; from labels `caption` muted | Greeting stays `display`. Tool rows 14.5 → 14. `.approval-what` gets one definition (15 and 14.5 today). |
| Today | bar `title-1` | Needs attention, Next up, Today… `title-2` | a day or "In 2 hours" `title-3`; item `label` | detail `small` muted; time `code-sm` muted | The running block's title (17/600, a section heading's size) becomes `title-3` on graphite. "In 2 hours" (15/600 under a 17px heading) becomes `title-3` under `title-2`, and so does Next up's empty line ("Nothing coming up"), which was already 14px. |
| Memory | bar `title-1` | `title-2` + `small` description | group `label` | role tag `caption` muted, not uppercase; source pills `label-xs`; budgets `code-sm` | Empty state `title-2`. |
| Artifacts | bar `title-1` | `title-2` when the list is grouped | name `label` | `small` meta; tile title `label-sm` (was 12/600) | — |
| Usage | bar `title-1` | `title-2` | figure label `small` muted; figure `figure-sm` | the total `figure`; cells `code-sm`; axis `caption`; table head `label-xs` muted | Figure 34 → 28, in mono. |
| Settings | bar `title-1` | `title-2` + `small` description | setting `label`; an integration's sub-heading `title-3` | value and hint `small` muted (a value was label-sized) | `.settings-head` gets one definition (three today). |
| Project | bar `title-1` (the project's name) | cards `title-2` | side column heading `title-3`; session, PR `label` | facts `small` muted; badges and pills `label-xs` | The in-page h1 goes, so the name shows once at every width. The side column's heading was 13.5px over 15px items. |
| Files | bar `title-1` | rail groups `.overline` | file rows `label-sm`; README name `title-3` | sizes, dates `code-sm` muted | Empty and error titles `title-2` (16/600 off-scale today). |
| Agent page | bar `title-1` (the agent's name) | Today, Setup at a glance `title-2` | form groups (`.agent-section`) `title-3`; field labels `label` | hints `small`; metric heads `small` muted; metric values `figure-sm` | The name field becomes an ordinary input, not an 18px hero repeating the bar. The 11px uppercase eyebrows become `title-2`; the 15px section heads, which tied with field labels, become `title-3`. |
| Sidebar | product name `title-3` | groups `.overline` | rows `label-sm` | preview `caption` muted; times `code-sm` muted; unread `badge` | Rows 13.5 → 13. |
| Menus, sheets | `.surface-raised`; sheet title `title-1` | — | menu rows `label-sm` | shortcuts `code-sm` muted | — |

## 7. Migration

Done, one commit per step on `pi/design-tokens-audit`. Screenshots of eight routes (the chat, Today, Settings, Memory,
Usage, Files, Artifacts, a new agent; a project page too from the review fixes on) in both themes at 1280×800 and
390×844 were compared pixel by pixel after each step (two identical runs differ by 0 pixels).

| Step | What changed | Measured |
|---|---|---|
| 1. Rename the colliding tokens | `--type-label` / `--type-code` → `--legacy-type-*`; the duplicate `--radius-lg` gone | style.css identical apart from that line |
| 2. Split mixed tokens by use | fill readers of `--brand`, `--danger`, `--live` read `--*-fill`, defined in every scope that defines the base | 0 pixels differ |
| 3. Page colours | the legacy `:root` colours alias the roles; both dark copies deleted; one `color-scheme` rule | the small shifts listed in §3.1 |
| 4. Surfaces | `.surface-nav` on the sidebar, `.surface-graphite` on Today's running block, `.surface-raised` on menus, dialogs, sheets and the Save bar; their palettes and every dark-only block deleted | dark sidebar `#111214` → `#0d0e10` |
| — Rename readers | every rule reads `--color-*` and `--shadow-*`; the aliases deleted; the undefined `--ink` fixed | 45 pixels (a device dot) |
| 5. Type | every `font` reads a `--type-*` token, sizes `--font-size-*`; the page-scale block and Geist 700 gone; titles 20px at every width; the per-page table (§6.2) applied | the changes in §4.3 |
| 6. Space, corners, shadows, layers | radii, drop shadows, z-index and spacing on the tokens; safe-area arithmetic (`calc(8px + env(…))`) and 1px/3px hairline nudges stay | spacing moves by up to 4px (28 → 24 between Usage's and the pages' sections) |
| 7. Guard | code and avatar colours generated; the last raw colours replaced; `design-audit.ts --check` in CI | the switch track |
| 8. Sizes, tracking, motion | every width, height and flex basis reads a `--size-*` or a semantic size; letter-spacing a `--tracking-*`; every duration, delay and curve a token, the drawer's too | the snaps listed in §5: the sidebar's nav icons 17 → 16px, status dots 7 → 8px, Memory's meter 9 → 10px; CSS's `ease` becomes the standard curve; the drawer slides in 240ms, not 220ms |
| Review fixes | the sidebar's group labels; diff corners; phone sheets are the page; padding-sized controls keep main's height; picker layer; control heights and 16px touch fields; forced colours and print; tooltip roles; per-page table; a stronger guard | fixtures of the running block and an approval card against main's stylesheet |

The guard (scripts/css-guard.ts, tested in test/node/css-guard.test.ts, each case by the reason it gives) reads
every declaration of style.css and of every `*_CSS` / `unsafeCSS` template in the app's TypeScript, with a
tokenizer that respects strings, url()s and brackets. It reads every length in a value wherever it sits (signed, with
or without a leading digit, nested in a function, a `var()` fallback), and fails on:

- a colour in any form (hex, `rgb()` … `oklch()`, `color()`, a named colour, a `var()` fallback's, one inside a data
  URI, base64 or not);
- a px/rem/pt font size; a weight other than 400/500/600 (`font-weight` or the `font` shorthand's); a px line height;
- a corner length, unless it is `calc()`'s adjustment of a `--radius-*`;
- a raw z-index, or a `--z-*` adjusted by more than 2;
- a gap, padding or margin length, unless it is a 1px or 3px nudge on its own, or sits in arithmetic
  (`calc()`, `env()`, `max()`, `min()`, `clamp()`) whose innermost function reads `env()` or `var()` itself:
  `calc(8px + env(…))` passes; `calc(17px + 2px)` fails, nested in a `max()` that reads a token too;
- a width, height, min or max of either, or flex basis with any length but 0 or 1px, or with a spacing token for a
  size;
- a letter-spacing other than 0, `normal` or a `--tracking-*`;
- a duration or delay other than 0s (a negative one too), or a curve (the ease keywords, `cubic-bezier()`,
  `linear()`), in a transition or an animation, or in a custom property that holds one (`--sidebar-slide`);
- a read of a scale step (`var(--gray-5)`, `var(--blue-d9)`) instead of a role, and a `--color-*` or
  `--code-token-*` declared outside tokens.css (five are allowed by their rule, each re-theming what sits inside it:
  the changes tree on the canvas, a selected @ row, a checked switch);
- a raw length in a custom property, unless the property is a layout token (§5);
- any other token declared outside tokens.css (a `--duration-*` redefined in style.css would undo reduced motion);
- a family other than `--font-sans`, `--font-mono` or `--font-emoji`, in `font-family` or the `font` shorthand
  (a `@font-face` names its own);
- a border, outline or column-rule width other than 1, 1.5, 2 or 3px, 0 or `--focus-ring-width`: no keyword (`thin`,
  `thick`), no other unit, no other token;
- a `box-shadow` other than a `--shadow-*`, a ring (`0 0 0 N`, N one of 1, 1.5, 2, 2.5, 3px, `--focus-ring-width`, or
  a viewport unit for a spotlight's shade) or a 1px rule on one axis (`0 1px 0`, `-1px 0 0`), with no `calc()` or
  other token in a length's place;
- `var(--x)` where nothing declares `--x`, with or without a fallback (a fallback that always wins is a retired
  name), where a declaration is a CSS one or a script's `setProperty` or style-object key (a read doesn't count,
  nor a comment).

A colour's name counts everywhere except in a property whose value is a name, so `animation: pulse-red` and
`grid-area: red` pass and `border-image: linear-gradient(red, …)` fails. Three debts the guard doesn't fail yet are
counted over style.css and the injected CSS and pinned in test/node/design-tokens.test.ts, so each can only fall:
102 `color-mix()` tints, 34 opacities between 0 and 1 (dimmed controls and words, whose contrast nothing checks; a
value a script sets is not counted), and 116 definitions of a selector after its first in the same context.

It allows mask gradients, em and % sizes, unitless line heights, `linear` and `steps()`, named colours anywhere
inside `@media (forced-colors: active)` (not inside `not (forced-colors: active)`), `color-mix()` of tokens (not
contrast-checked), and seven declarations by their rule: `.files-media-video { background: #000 }` (a video's
letterbox), `.viewer-body iframe { background: #fff }` (a hosted page's own ground), and the five colour roles
re-themed in place above. Outside it: index.html's boot splash (it paints before the stylesheet loads), inline
`style={{}}` (runtime values, but for the Files tree's indent), the layout tokens' raw lengths (§5), shadows other
than `box-shadow` (`text-shadow`, `filter: drop-shadow()`; none are used), and three kinds of length the tokens don't
cover: positions (`top`, `inset`), grid tracks (`grid-template-columns: 76px …`) and transforms.

The styleguide is checked as it renders (scripts/visual.ts, `.github/workflows/visual.yml`): axe-core's colour
contrast in both themes, touch targets of 44px at 390px on a touch screen, and screenshots of every page and example
against the PR's base. What those allow today is listed with its reason and its worst value in `EXCEPTIONS`
(scripts/visual-rules.ts), which only shrinks: the faint role's own swatch, and PR 3's debts (line numbers and a
pill's count dimmed by opacity below 4.5:1; eleven controls under 44px on touch). axe gives no verdict on disabled
controls; their look is held by the screenshots alone. The styleguide shows what they check: the components' disabled,
invalid and busy states, the context meter, toasts and tooltips, sidebar rows, filters with counts, code lines and the
empty states.

Every colour role is read somewhere or reserved on purpose (test/node/design-tokens.test.ts). Reserved: the meaning
families' unused steps (accent, success, danger, warning and merged each have the same text, bg, border, solid, hover
and on- steps, so a new badge or button finds the step it needs), `--color-raised` (the ground `.surface-raised` gives
its `--color-bg`; rules paint `bg`), and `--color-chart-2` (a chart's second series). A role outside those that
nothing reads fails the test: wire it where §3 says it applies, or delete it.

Browser floor: Safari 17.5 (iOS 17.5), Chrome 123, Firefox 120, for `light-dark()`. From step 3 an older browser
draws no colours; that is accepted.

### 7.1 Legacy → new (what each old name became)

Colour (values from style.css's `:root` and dark blocks):

| Legacy | New | Note |
|---|---|---|
| `--bg` | `--color-bg` | |
| `--surface`, `--card-bg` | `--color-surface` | dark cards `#16181c` → gray-2 |
| `--page-canvas` | `--color-canvas` | |
| `--surface-2`, `--pill-bg`, `--seg-track`, `--bubble` | `--color-fill` | dark pill `#22252b` → `#1c1e21` |
| `--fill-2`, `--pill-bg-hover` | `--color-fill-hover` | |
| `--side-sel` (on graphite) | `.surface-graphite`'s `--color-fill-active` | `#2c2e33` → a 12–16% white tint |
| `--seg-thumb` | `--color-control` | |
| `--seg-thumb-shadow`, the switch knob's shadow | `--shadow-control` | |
| `--rule`, `--card-border`, `--seg-track-border`, `--approval-edge` | `--color-border-subtle` | light `#e2e5ea` → `#d9dde3` |
| `--pill-border` | `--color-border` | light `#d5dae2` → `#cfd4dc` |
| `--pill-border-hover`, `--approval-bar` | `--color-border-hover` | dark `#4d5461` → `#5d626a` |
| `--edge`, `--border-strong`, the off switch track | `--color-border-strong` | |
| `--modal-edge` | `--color-border-overlay` | |
| `--text`, `--on-bubble`, `--waiting`, `--signal`, `--mine` | `--color-text` | |
| `--ink-2` | `--color-text` | drops a text tier on purpose (18 uses); muted where it explains |
| `--muted`, `--dot-idle` | `--color-text-muted` | |
| `--primary`, `--approval-go` | `--color-primary` | |
| `--approval-go-hover` | `--color-primary-hover` | |
| `--on-primary`, `--approval-on-go` | `--color-on-primary` | |
| `--focus` | `--color-focus` | |
| `--sel-bg`, `--sel-ink`, `--sel-edge` | `--color-selected`, `--color-on-selected`, `--color-selected-edge` | |
| `--pop` | `.surface-raised`'s `--color-bg` | |
| `--dot-edge` | `--color-mark-edge` | |
| `--brand` (words, edges) | `--color-accent` | |
| `--brand-fill` (step 2) | `--color-accent-solid` | dark: light blue → blue with white words |
| `--on-brand` | `--color-on-accent` | |
| the switch knob (`--surface`) | `--color-knob` | |
| `--brand-bg` | `--color-accent-bg` | |
| `--live`, `--added`, `--badge-live-ink` | `--color-success` | |
| `--live-fill` (step 2) | `--color-success-solid` | |
| `--live-mark` | `--color-success-mark` | dark stays `#3ddc84` |
| `--badge-live-bg`, `--badge-live-solid` | `--color-success-bg` | |
| `--badge-live-solid-hover` | `--color-success-bg-hover` | |
| `--badge-live-border` | `--color-success-border` | |
| `--danger` (words, edges) | `--color-danger` | |
| `--danger-fill` (step 2) | `--color-danger-solid` | dark: salmon → red with white words |
| `--on-danger` | `--color-on-danger` | |
| `--badge-fail-bg`, `--badge-fail-border` | `--color-danger-bg`, `--color-danger-border` | |
| `--amber` | `--color-warning-solid` | |
| `--on-amber` | `--color-on-warning` | |
| `--amber-mark` | `--color-warning-mark` | |
| `--pr-merged-ink`, `--pr-merged-icon` | `--color-merged` | |
| `--pr-merged-bg` / `-bg-hover` | `--color-merged-bg` / `-bg-hover` | |
| `--pr-merged-border` / `-border-hover` | `--color-merged-border` / `-border-hover` | |
| `--side`, `--side-raised` | `.surface-graphite`'s `--color-bg` | the dark `--side` (`#0b0c0d`) has no reader once the sidebar is `.surface-nav` |
| `--side-ink`, `--side-muted` | `.surface-graphite`'s `--color-text`, `-text-muted` | |
| `--side-edge` | `.surface-graphite`'s `--color-border` | light: transparent → an 18% white edge |
| `--scrim` | `--color-scrim` | |
| `--code-token-*` | generated into tokens.css, same names and values | |
| `--avatar-*` (14) | generated into tokens.css, unchanged | the faces' palette: illustration, the same in both themes |
| `--trees-*-override` | stay; point them at roles | read by `@pierre/trees` |

The sidebar's own tokens (`.sidebar`, inside `.surface-nav`):

| Legacy | New |
|---|---|
| `--sidebar-bg` | `--color-bg` |
| `--sidebar-ink` | `--color-text` |
| `--sidebar-ink-soft`, `--sidebar-icon` | `--color-text-muted` (text and icons that must be read) |
| `--sidebar-muted` | `--color-text-muted` |
| `--sidebar-faint` | `--color-text-muted` where it labels (times, counts); `--color-text-faint` only for decoration |
| `--sidebar-hover` | `--color-fill-hover` |
| `--sidebar-sel` | `--color-fill-active` |
| `--sidebar-sel-border` | `--color-border` |
| `--sidebar-badge-bg` | `--color-fill-active` |
| `--sidebar-border` | `--color-border-subtle` |
| `--sidebar-live-dot` | `--color-success-mark` |
| `--sidebar-tooltip-bg`, `-fg` | `--color-tooltip`, `--color-on-tooltip` |
| `--sidebar-w`, `--sidebar-rail-w`, `--sidebar-slide` | stay (layout and motion, not colour) |

Delete, no readers or transparent: `--line`, `--input`, `--ring`, `--knob`, `--knob-on`, `--go-edge`, `--on-live`,
`--sidebar`, `--sidebar-drawer`, `--sidebar-accent`, `--pressed`, `--pressed-edge`, `--bubble-edge`.

Everything else:

| Legacy | New |
|---|---|
| `--card-shadow`, `--shadow-xs`, `--btn-shadow` | `--shadow-1` |
| `--shadow-sm`, `--btn-shadow-hover`, `--pr-merged-shadow-hover` | `--shadow-2` |
| `--btn-primary-shadow*`, `--btn-danger-shadow*` | `--shadow-1` / `--shadow-2` plus `--shadow-highlight` |
| `--shadow-lg`, `--approval-shadow` | `--shadow-3` |
| `--shadow-xl`, `--pop-shadow` | `--shadow-4` (its dark half is `--pop-shadow`'s value) |
| `--approval-waitbar-shadow` | `--shadow-up` |
| `--radius` | `--radius-md` |
| `--control-h`, `--control-h-row` | `--control-h-md`, `--control-h-sm` |
| `--body`, `--reading` | `--font-sans` |
| `--mono` | `--font-mono` |
| `--type-page` | `--type-title-1` (18px in the chat's scope → 20) |
| `--type-section` | `--type-title-2` |
| `--legacy-type-label` | `--type-label` |
| `--type-text` | `--type-body` |
| `--type-hint` | `--type-small` |
| `--type-eyebrow` | `--type-caption` (weight 500 → 400) |
| `--legacy-type-code` | `--type-code` (chat 12.5px → 13px) |
| `--type-control` | `--type-button` (line height 1 → 20px: buttons sized by padding need their padding cut by 3px) |
| `--gutter`, `--page-x`, `--card-pad-x`, `--card-pad-y`, `--measure` | stay, in space steps (§5) |

Raw sizes map by role: 11–12.5px → `caption`, `badge` or `.overline`; 13–13.5px → `small` or `label-sm`;
14–15.5px → `label` or `body`; 16–18px → `title-2` or `reading`; 20–22px → `title-1`; a figure → `figure`.

## 8. Decided

- **Touch keeps 14px text**; only control heights and inputs grow (§4.2).
- **Browser floor** Safari / iOS 17.5, Chrome 123, Firefox 120 (§7).
- **Times, amounts and counts stay mono** (§4.1); badge counts are Geist, tabular.
- **Martian Mono stays**, semi-condensed, rather than Geist Mono.
- **The sidebar's accent stays ink** (§3.2).
