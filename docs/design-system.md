# PiTerm design system

The rules and tokens every screen of the web app (`public/`) draws from. It replaces the ad-hoc values the
[design audit](design-audit.md) found: 121 hex colours (about 70 of them greys), 34 font sizes, 20 line heights, and
section headings at six different sizes.

| File | What it is |
|---|---|
| [scripts/design-tokens.ts](../scripts/design-tokens.ts) | The source: colour pins, colour roles as data, type, space, radius, shadow, motion and layer tokens, and the contrast checks. |
| [public/app/tokens.css](../public/app/tokens.css) | Generated from the script. `style.css` imports it first. |
| [test/node/design-tokens.test.ts](../test/node/design-tokens.test.ts) | Fails CI if tokens.css is stale or any contrast check fails. |
| [docs/design-system.html](design-system.html) | A specimen: the scales, colour roles and type, in light and dark. |
| [docs/design-preview.html](design-preview.html) | A mockup of Today and a chat, on a computer and a phone, drawn only with the tokens. |

Edit the script, then run `node scripts/design-tokens.ts`. It prints the scales, refuses to write tokens.css if a
contrast check fails, and lists the failures. `--verbose` prints every check; `--check` only verifies.

The app does not use the system yet. tokens.css loads, but nothing reads it: its three names that the app also
defines (`--type-label`, `--type-code`, `--radius-lg`) lose to the app's later definitions. Migration is §7.

## 1. Principles

1. **Ink first, colour for meaning.** The interface is neutral: ink on white, or near-white on graphite. A hue
   means one thing (§3.3), and nothing else uses it. This is PiTerm's existing rule. Linear and Vercel's Geist work
   the same way, with one accent on neutral greys.
2. **Every value is a token.** Rules read semantic tokens (`--color-*`, `--type-*`, `--space-*` …), never a hex value,
   a raw font size or a scale step. A one-off value means a token is missing; add it to the script.
3. **One type scale, a few sizes.** Seven sizes on every screen, each with one job. Hierarchy comes from size steps
   that can be seen, not from half-pixel differences.
4. **Write each theme once.** Each colour is `light-dark(light, dark)`, and the root's `color-scheme` picks the theme.
5. **Contrast is checked by CI.** The checks are generated from the roles, for every surface in both themes: text
   4.5:1 (7:1 for body text on the page), control edges, focus rings and marks 3:1, a hover visibly different.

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
| 3 / 4 / 5 | A component's fill: normal / hover / pressed or picked |
| 6 / 7 / 8 | Borders: subtle (cards, dividers) / a pill's / hovered |
| 9 / 10 | Solid fill and the 3:1 control edge / their hover |
| 11 / 12 | Low-contrast text / high-contrast text |

Pins are colours PiTerm already uses, put at the step whose job they do; the script interpolates the rest. Step 10
is derived from step 9 (6% darker in light, 4% lighter in dark, OKLCH lightness) unless pinned, so a hover shows.

| Family | Reference | Light pins | Dark pins | Used for |
|---|---|---|---|---|
| gray | Radix slate | 2 `#f5f6f8` canvas, 3 `#f1f3f6` pill, 4 `#e9ebee`, 6 `#e2e5ea` card edge, 7 `#d5dae2` pill edge, 8 `#b6bec9`, 9 `#868d96` control edge, 11 `#5c626b`, 12 `#101214` | 1 `#0d0e10`, 2 `#121315`, 3 `#1c1e21`, 4 `#26292d`, 6 `#2d3138`, 7 `#363b44`, 8 `#5d626a`, 9 `#6f7680`, 11 `#a0a6af`, 12 `#f1f2f3` | everything neutral |
| sand | Radix sand | 2 `#faf9f7`, 5 `#ebe8e0`, 9 `#8b877e`, 11 `#625f59`, 12 `#1e1d1b` | none (the dark sidebar is gray) | the light sidebar |
| blue | Radix indigo | 9 `#2456d6` | 9 `#3562d4`, 10 `#456fde`, 11 `#7fa8ff` | accent |
| green | Radix grass | 9 `#17a34a`, 11 `#0b6e33` | 9 `#17a34a`, 11 `#3ddc84` | success, live |
| red | Radix red | 9 `#c4281c`, 11 `#b21f06` | 9 `#c23528`, 10 `#d73e30`, 11 `#ff6b5e` | danger |
| amber | Radix amber | 9 `#f5a524`, 11 `#9a4a07` | 9 `#f5a524` | warning, your turn |
| violet | Radix violet | 9 `#6e48c4`, 11 `#5b37b7` | 9 `#6e48c4`, 11 `#c4a2f5` | merged PR |

Pins moved from today's values to pass contrast: light green-11 (`#12813f` was 4.37:1 on its tint), light amber-11
(`#b45309`, 4.37:1 on its tint), light red-11 (under 4.5:1 on its hover tint), sand-11 (`#706d67`, 4.21:1 on a picked
row), sand-9 (`#9b978e`, 2.77:1 as a control edge), and dark blue and red 9 and 10. Dark `#2456d6` and `#c4281c` were
under 3:1 against a dialog, and white words on a lighter hover were under 4.5:1; the new pair sits inside that window.

### 3.2 Surfaces

A surface re-declares every `--color-*` role, so a component reads the same names wherever it sits:

| Surface | Where | Light | Dark |
|---|---|---|---|
| page | `:root` | ink on white, gray | near-white on gray-2 |
| `.surface-nav` | the sidebar | sand: `sand-2` ground, `sand-12` ink, sand fills and edges | the page's grays on `gray-1` |
| `.surface-graphite` | Today's running block, an approval card's header | the dark roles on `#17181a` | the dark roles on `gray-5`, lighter than the page |

Graphite is dark in both themes, so its roles use the fixed dark steps (`--gray-d12`), and its fills and borders
are tints of white. Its muted words, links and failures sit a little nearer white than on the dark page, because
graphite is lighter than the page. Each surface class also sets its own `background` and `color`.

Roles are written once in terms of scale steps, never in terms of another `--color-*`: a custom property's `var()`
resolves where it is declared, so a role derived from `--color-text` at `:root` would keep the page's value inside
the sidebar.

### 3.3 Neutral roles (tier 2)

| Token | Light | Dark | Use |
|---|---|---|---|
| `--color-bg` | white | gray-2 | the chat, the bar, a page's head |
| `--color-canvas` | gray-2 | gray-1 | a page's ground, under its cards |
| `--color-surface` | white | gray-2 | a card (told from the dark canvas by its edge) |
| `--color-raised` | white | gray-3 | a menu, popover or dialog, with `--shadow-3/4` |
| `--color-fill` / `-hover` / `-active` | gray-3 / 4 / 5 | same | pills, the user's bubble, code, tool output, a picked row |
| `--color-control` | white | gray-6 | the face of a control raised on a fill: a segmented thumb, a switch knob |
| `--color-tint-hover` / `-active` | currentColor 7% / 12% | same | a hover or press on a transparent control, on any surface |
| `--color-text` | gray-12 | gray-12 | content |
| `--color-text-muted` | gray-11 | gray-11 | hints, metadata, descriptions; ≥4.5:1 on every ground and fill |
| `--color-text-faint` | gray-9 | gray-9 | disabled and decorative only |
| `--color-border-subtle` | gray-6 | gray-6 | dividers, card edges, the bar's rule |
| `--color-border` | gray-7 | gray-7 | pills, segmented tracks |
| `--color-border-hover` | gray-8 | gray-8 | a hovered pill or card |
| `--color-border-strong` / `-hover` | gray-9 / 10 | gray-9 / 10 | inputs, outlined buttons, the composer (≥3:1, WCAG 1.4.11) |
| `--color-border-overlay` | gray-6 | gray-8 | a dialog's or popover's edge against the scrim |
| `--color-primary` / `-hover` / `--color-on-primary` | ink | ink | the primary button, Stop, tooltips |
| `--color-focus` | gray-12 | gray-12 | focus rings |
| `--color-selected` / `--color-on-selected` / `--color-selected-edge` | ink / white / ink | gray-8 / white / gray-12 | the picked segment, chip, menu row or file |
| `--color-mark-edge` | ink | transparent | the ring round a status dot that lets amber and bright green reach 3:1 on light grounds |
| `--color-input` / `--color-placeholder` | white / gray-11 | gray-2 / gray-11 | a field's ground and hint |
| `--color-disabled-fill` / `--color-disabled-text` | gray-3 / gray-9 | same | a disabled control |
| `--color-text-selection` | blue-5 | blue-6 | `::selection` |
| `--color-scrim` | black 45% | black 70% | behind a dialog |
| `--color-chart-1` / `-2` / `--color-chart-grid` | gray-12 / 11 / 6 | same | Usage's bars: charts are ink, not hue |

### 3.4 Meaning roles (tier 2)

| Role | Hue | Means |
|---|---|---|
| `accent` | blue | Send, links, checked switches |
| `success` | green | working, live, passed, added lines |
| `danger` | red | failed, destructive, removed lines |
| `warning` | amber | your turn: an agent waits on you |
| `merged` | violet | a merged pull request |

| Token | Step | Use |
|---|---|---|
| `--color-{role}` | 11 | its words and icons (≥4.5:1 on every ground, fill and its own tint) |
| `--color-{role}-solid` / `-solid-hover` | 9 / 10 | a filled button (accent, danger) or badge |
| `--color-on-{role}` | white; dark amber ink for warning | words on the solid (≥4.5:1 on the solid and its hover) |
| `--color-{role}-bg` / `-bg-hover` | 3 / 4 | a tinted badge, banner or pill |
| `--color-{role}-border` / `-border-hover` | 6 / 8 | its edge |
| `--color-success-mark`, `--color-warning-mark`, `--color-danger-mark` | 9 / 11 (amber in light) | a dot, a check's ring, the block cursor |

Rules:
- **No words on the success solid.** White on green-9 is 3.3:1, enough for a mark only, so success has no
  `-solid-hover` or `on-success`. A success badge is `success-bg` with `--color-success` words.
- **A mark on a light ground carries `--color-mark-edge`** (`box-shadow: 0 0 0 1.5px var(--color-mark-edge)`), as
  every status dot does today. Where the edge is transparent (dark, graphite), the marks reach 3:1 alone; CI checks
  both cases.
- **Warning words stay ink**, as today: amber means "your turn" through its mark and its solid. `--color-warning`
  (amber-11) is for an icon or a short label that must be amber, and passes 4.5:1.
- **Accent and danger solids are the same in light and dark** apart from a small lift in dark, with white words.
  Dark Send and Delete were light blue and salmon with dark words.

### 3.5 Code (tier 3)

`--code-keyword`, `--code-string`, `--code-function`, `--code-constant` keep today's Shiki colours, which sit outside
the meaning hues and are only for code blocks; `--code-comment` is muted text. CI checks each at 4.5:1 on a fill and
a card.

## 4. Type

### 4.1 Families

- **Geist** (`--font-sans`) for the interface. Weights 400, 500 and 600; drop 700 from the font request.
- **Martian Mono** (`--font-mono`), semi-condensed, for what the machine produced: times, amounts, counts, paths,
  commands, ids, model names, code and diffs. This is today's rule (style.css's header) and stays. `.mono` means
  mono: the Usage rules that set Geist under `.mono` change.
- **Emoji** (`--font-emoji`) for emoji avatars.

### 4.2 Scale

Seven sizes, the same on every screen and pointer: 11, 12, 13, 14, 16, 20, 28. Line heights sit on a 2px grid.

| Token | Spec | Role |
|---|---|---|
| `--type-display` | 600 28/36, −0.02em | a hero figure or an empty chat's greeting, at most once per screen |
| `--type-title-1` | 600 20/28, −0.01em | a page's or dialog's title, in the bar, on every width |
| `--type-title-2` | 600 16/24 | a section's heading; the chat bar's agent name |
| `--type-title-3` | 600 14/20 | a card's or a group's heading inside a section |
| `--type-label` | 500 14/20 | an item's name: a row, a setting, a field |
| `--type-label-sm` | 500 13/18 | an item's name in a dense list: sidebar, menus, tabs |
| `--type-body` | 400 14/22 | a paragraph |
| `--type-reading` | 400 16/26 | chat messages, notes, documents |
| `--type-small` | 400 13/18 | a secondary line: hint, description |
| `--type-caption` | 400 12/16 | counts, badges, axes, a sidebar row's preview |
| `--type-overline` + `.overline` | 600 11/16, +0.06em, uppercase | a group label in a rail (sidebar groups, Files' folders), and nowhere else |
| `--type-code` / `--type-code-sm` | mono 13/20 / 12/16 | mono beside 14px text / beside 12–13px text |
| `--type-button` | 500 14/20 | a button's or toggle's words |
| `--type-input` | 400 14/20; **16/24 on touch** | a field's words; 16px keeps iOS Safari from zooming in on focus |

Rules:
- **Touch screens keep the same sizes.** `pointer: coarse` raises control heights to 44px and the input to 16px;
  text does not change, so the hierarchy is the same on every device.
- Use a token whole (`font: var(--type-label)`). The `font` shorthand resets `font-variant-numeric` and leaves
  `letter-spacing` alone, so: figures that line up add `.tabular`; display and title-1 add their
  `--tracking-*`. The one allowed modifier is `font-weight: 600` for a strong word inside text.
- Muted colour goes with `small`, `caption` and `overline`. Labels and titles are `--color-text`.
- A heading is never smaller than what it heads: title-3 (14/600) sits over 14/500 labels; title-2 (16) over
  title-3; title-1 (20) over title-2.

### 4.3 What changes from today

- Pages: rows and paragraphs 15px → 14px, section headings 17px → 16px, page title stays 20px. On a phone the bar
  title goes from 17px to 20px; section headings stay 16px.
- Chat chrome 14.5px → 14px, inline code 12.5px → 13px; messages stay 16px.
- Sidebar rows 13.5px → 13px, its group names 12px → 11px small capitals.
- Usage's figure 34px → 28px; the chat greeting stays 28px.
- Inputs on touch go to 16px.

## 5. Space, size, corners, elevation, motion, layers

- **Space** (4px grid): `--space-0-5` 2, `-1` 4, `-1-5` 6, `-2` 8, `-3` 12, `-4` 16, `-5` 20, `-6` 24, `-8` 32,
  `-10` 40, `-12` 48, `-16` 64. Today's 10, 14, 5, 7, 3 and 1px gaps round to the nearest step.
- **Control heights:** `--control-h-sm` 32 (a button in a row; was `--control-h-row`), `-md` 36 (was `--control-h`),
  `-lg` 44. On touch: 44, 44, 48.
- **Focus:** `outline: var(--focus-ring-width) solid var(--color-focus); outline-offset: var(--focus-ring-offset)` (2px, 2px).
- **Corners:** `--radius-xs` 4 (a badge in text), `-sm` 6 (chips, file pills), `-md` 8 (controls, rows), `-lg` 12
  (cards, composer, bubbles), `-xl` 16 (sheets), `-full` (pills, dots). Today's 5, 7, 10 and 13px corners go.
- **Elevation:** `--shadow-1` card, `-2` hovered control, `-3` menu, popover, approval card, `-4` dialog;
  `--shadow-control` a raised control on a fill; `--shadow-up` a bar docked at the foot; `--shadow-highlight` a
  solid button's top edge. Dark mode raises a surface by lightening it too (`--color-raised`).
- **Motion:** `--duration-fast` 120ms (hover), `-base` 150ms, `-slow` 240ms (sheets, drawers); `--ease-standard`,
  `--ease-emphasized`. Reduced motion keeps stopping all of it.
- **Layers:** `--z-raised` 1, `-sticky` 10, `-drawer` 20, `-popover` 30, `-dialog` 40, `-toast` 50. Today uses 11
  values from 1 to 41.
- **Breakpoints** (media queries can't read custom properties, so these are constants): 480 small phone, 640 phone,
  720 two panes, 960 docked sidebar.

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
Dialog     title-1 · body · buttons, on --color-raised with border-overlay and shadow-4
```

The page's or entity's name appears once, in the bar. The page body doesn't repeat it.

### 6.2 Each page

| Page | Title | Sections | Groups and items | Supporting | Changes from today |
|---|---|---|---|---|---|
| Chat | agent name `title-2`, status `code-sm` muted | — | tool name `label`; approval title `title-3` | messages `reading`; tool state `small` muted; command `code-sm`; from labels `caption` muted | Greeting stays `display`. Tool rows 14.5 → 14. `.approval-what` gets one definition (15 and 14.5 today). |
| Today | bar `title-1` | Needs attention, Next up, Today… `title-2` | a day or "In 2 hours" `title-3`; item `label` | detail `small` muted; time `code-sm` muted | The running block's title (17/600, a section heading's size) becomes `title-3` on graphite, no bigger than the items around it. |
| Memory | bar `title-1` | `title-2` + `small` description | group `label` | role tag `caption` muted, not uppercase; budgets `code-sm` | Empty state `title-2`. |
| Artifacts | bar `title-1` | `title-2` when the list is grouped | name `label` | `small` meta; tile title `label-sm` (was 12/600) | — |
| Usage | bar `title-1` | `title-2` | figure label `small` muted; figure `title-2` in mono | the main figure `display`; table head `caption` muted; cells `code-sm`; axis `caption` | Figure 34 → 28. |
| Settings | bar `title-1` | `title-2` + `small` description | setting `label`; an integration's sub-heading `title-3` | value and hint `small` muted (a value was label-sized) | `.settings-head` gets one definition (three today). |
| Project | bar `title-1` (the project's name) | cards `title-2` | side column heading `title-3`; session, PR `label` | facts `small` muted; badges `caption` | The in-page h1 goes, so the name shows once at every width. The side column's heading was 13.5px over 15px items. |
| Files | bar `title-1` | rail groups `.overline` | file rows `label-sm`; README name `title-3` | sizes, dates `code-sm` muted | Empty and error titles `title-2` (16/600 off-scale today). |
| Agent page | bar `title-1` (the agent's name) | Today, Setup at a glance `title-2` | form groups (`.agent-section`) `title-3`; field labels `label` | hints `small`; metric heads `small` muted; metric values `title-2` mono | The name field becomes an ordinary input, not an 18px hero repeating the bar. The 11px uppercase eyebrows become `title-2`; the 15px section heads, which tied with field labels, become `title-3`. |
| Sidebar | product name `title-3` | groups `.overline` | rows `label-sm` | preview `caption` muted; times and counts `code-sm` muted | Rows 13.5 → 13. |
| Menus, sheets | sheet title `title-1` | — | menu rows `label-sm` | shortcuts `code-sm` muted | — |

## 7. Migration

Each step is one PR, checked in both themes at phone and desktop widths. A token is deleted only when its last
consumer has moved; no step deletes a whole block of declarations at once.

1. **Rename the colliding tokens.** `--type-label` → `--legacy-type-label`, `--type-code` → `--legacy-type-code`
   in style.css (both its `:root` and the page-scale block) and every reader; delete the legacy `--radius-lg` (the
   same 12px). No visual change. After this a rule can opt into the new names one region at a time.
2. **Split mixed tokens by use.** `--brand`, `--danger`, `--live` and `--added` are each read both as words and as a
   fill (`--danger`: 61 as `color`, 10 as `background`). Add `--brand-fill`, `--danger-fill`, `--live-fill` with
   today's values and point the fill readers at them, including local overrides such as `--primary: var(--brand)`.
   No visual change.
3. **Theme switch.** Set `color-scheme: light dark` on `:root`, `light` or `dark` under `[data-theme]`. Point legacy
   colour tokens at the new roles (table below), one family per commit, deleting each legacy declaration (in all
   three theme blocks) as it is aliased. `test/node/style-boot.test.ts` and `brand-color.test.ts` read hex values from
   style.css's `:root`; move them to read tokens.css in this PR.
4. **Surfaces.** Put `.surface-nav` on the sidebar and `.surface-graphite` on the graphite blocks; delete the
   sidebar's 14 warm greys, its two dark blocks and `.today-now`'s overrides.
5. **Type, page by page:** Settings, Memory, Usage, Today, Project, Files, Agent page, chat chrome, sidebar. Replace
   the 281 raw `font:` declarations and the page-scale block.
6. **Space, corners, shadows, layers.**
7. **Guard.** Give `scripts/design-audit.ts` a `--check` that fails CI on a new hex colour or raw font size outside
   tokens.css (faces.ts and other illustrations excepted).

Browser floor: Safari 17.5 (iOS 17.5), Chrome 123, Firefox 120, for `light-dark()`. From step 3 an older browser
draws no colours; that is accepted.

### 7.1 Legacy → new

Colour (light / dark values from style.css's `:root` and dark blocks):

| Legacy | New | Note |
|---|---|---|
| `--bg` | `--color-bg` | |
| `--surface`, `--card-bg` | `--color-surface` | dark cards `#16181c` → gray-2, with a brighter edge |
| `--page-canvas` | `--color-canvas` | |
| `--surface-2`, `--pill-bg`, `--seg-track`, `--bubble` | `--color-fill` | |
| `--fill-2`, `--pill-bg-hover` | `--color-fill-hover` | |
| `--side-sel` (on graphite), `.sidebar --sidebar-sel` | `--color-fill-active` on that surface | |
| `--seg-thumb` | `--color-control` | |
| `--seg-thumb-shadow`, the switch knob's shadow | `--shadow-control` | |
| `--rule`, `--line`, `--card-border`, `--seg-track-border`, `--approval-edge`, `--input` | `--color-border-subtle` | |
| `--pill-border` | `--color-border` | |
| `--pill-border-hover`, `--approval-bar` | `--color-border-hover` | |
| `--edge`, `--border-strong`, `--ring`, the off switch track | `--color-border-strong` | |
| `--modal-edge` | `--color-border-overlay` | |
| `--text`, `--on-bubble`, `--waiting`, `--signal`, `--mine` | `--color-text` | |
| `--ink-2` | `--color-text` | drops a text tier on purpose (18 uses); muted where it explains |
| `--muted`, `--knob`, `--dot-idle` | `--color-text-muted` | |
| `--primary`, `--approval-go` | `--color-primary` | |
| `--approval-go-hover` | `--color-primary-hover` | |
| `--on-primary`, `--approval-on-go` | `--color-on-primary` | |
| `--focus`, `--go-edge` | `--color-focus` | |
| `--sel-bg`, `--sel-ink`, `--sel-edge` | `--color-selected`, `--color-on-selected`, `--color-selected-edge` | |
| `--pop` | `--color-raised` | |
| `--dot-edge` | `--color-mark-edge` | |
| `--brand` (words) | `--color-accent` | |
| `--brand-fill` (step 2) | `--color-accent-solid` | dark: light blue → blue with white words |
| `--on-brand`, `--knob-on` | `--color-on-accent` | |
| `--brand-bg` | `--color-accent-bg` | |
| `--live`, `--added`, `--badge-live-ink` | `--color-success` | |
| `--live-fill` (step 2) | `--color-success-solid` | |
| `--live-mark` | `--color-success-mark` | dark stays `#3ddc84` |
| `--badge-live-bg`, `--badge-live-solid` | `--color-success-bg` | |
| `--badge-live-solid-hover` | `--color-success-bg-hover` | |
| `--badge-live-border` | `--color-success-border` | |
| `--danger` (words) | `--color-danger` | |
| `--danger-fill` (step 2) | `--color-danger-solid` | dark: salmon → red with white words |
| `--on-danger` | `--color-on-danger` | |
| `--badge-fail-bg`, `--badge-fail-border` | `--color-danger-bg`, `--color-danger-border` | |
| `--amber` | `--color-warning-solid` | |
| `--on-amber` | `--color-on-warning` | |
| `--amber-mark` | `--color-warning-mark` | |
| `--pr-merged-ink`, `--pr-merged-icon` | `--color-merged` | |
| `--pr-merged-bg` / `-bg-hover` | `--color-merged-bg` / `-bg-hover` | |
| `--pr-merged-border` / `-border-hover` | `--color-merged-border` / `-border-hover` | |
| `--side`, `--side-raised` | `.surface-graphite`'s `--color-bg` | the dark `--side` (`#0b0c0d`) is unused once the sidebar is `.surface-nav` |
| `--side-ink`, `--side-muted`, `--side-edge` | `.surface-graphite`'s `--color-text`, `-text-muted`, `-border` | |
| `.sidebar --sidebar-*` colours | `.surface-nav`'s roles | tooltip → `--color-primary` / `--color-on-primary` |
| `--scrim` | `--color-scrim` | |
| `--sidebar`, `--sidebar-drawer`, `--sidebar-accent`, `--pressed`, `--pressed-edge`, `--bubble-edge`, `--on-live` | delete | unused or transparent |

Everything else:

| Legacy | New |
|---|---|
| `--card-shadow`, `--shadow-xs`, `--btn-shadow` | `--shadow-1` |
| `--shadow-sm`, `--btn-shadow-hover` | `--shadow-2` |
| `--btn-primary-shadow*`, `--btn-danger-shadow*` | `--shadow-1` / `--shadow-2` plus `--shadow-highlight` |
| `--shadow-lg`, `--approval-shadow`, `--pop-shadow` | `--shadow-3` |
| `--shadow-xl` | `--shadow-4` |
| `--approval-waitbar-shadow` | `--shadow-up` |
| `--radius` | `--radius-md` |
| `--control-h`, `--control-h-row` | `--control-h-md`, `--control-h-sm` |
| `--body`, `--reading` | `--font-sans` |
| `--mono` | `--font-mono` |
| `--type-page` | `--type-title-1` |
| `--type-section` | `--type-title-2` |
| `--legacy-type-label` (step 1) | `--type-label` |
| `--type-text` | `--type-body` |
| `--type-hint` | `--type-small` |
| `--type-eyebrow` | `--type-caption` (weight 500 → 400) |
| `--legacy-type-code` (step 1) | `--type-code` (chat 12.5px → 13px) |
| `--type-control` | `--type-button` (line height 1 → 20px: buttons sized by padding need their padding cut by 3px) |
| `--trees-*-override` | stay: read by `@pierre/trees`; point them at roles |

Raw sizes map by role: 11–12.5px → `caption` (or `.overline` in a rail); 13–13.5px → `small` or `label-sm`;
14–15.5px → `label` or `body`; 16–18px → `title-2` or `reading`; 20–22px → `title-1`; 24px and up → `display`.

## 8. Decided

- **Touch keeps 14px text**; only control heights and inputs grow (§4.2).
- **Browser floor** Safari / iOS 17.5, Chrome 123, Firefox 120 (§7).
- **Times and amounts stay mono** (§4.1).
- **Martian Mono stays**, semi-condensed, rather than Geist Mono.
