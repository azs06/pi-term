# PiTerm design system: the migration

How the web app moved onto the design system ([design-system.md](design-system.md)): what each step changed, what it
measured, and what each old token became. This is history; the rules are in the spec.

## Steps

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


After #335, the design system's own PRs:

| PR | What changed | Measured |
|---|---|---|
| #336 | The guard's holes closed (scale reads, roles redefined, raw lengths in custom properties, families, border widths, shadows, undefined variables with fallbacks); three debts pinned; reduced motion from the generator | the drawer's transition under reduced motion 0.24s → 0.00001s |
| #337 | The styleguide checked as it renders (axe contrast, 44px targets, screenshots against the base) | 112 shots, the same on every run |
| #338 | States on roles: one disabled look, tints as roles, dialogs own their surface, touch heights, dimmed words | target exceptions 11 → 0; color-mix() 102 → 53; opacities 34 → 11 |
| #339 | Structure: dead declarations removed and repeated selectors folded (116 → 76), controls drawn the same outside a page, style.css split into parts in cascade order, route screenshots | On the styleguide, only its own sidebar differs (its theme radios and Touch box now drawn as the app draws them); 0 pixels on its examples and on nine routes; the bundle byte-identical across the split |
| #340 | Polish: one empty state in two shapes, the composer's focus mark, the stray breakpoints folded | Memory, Today and the composer's two focus states differ, as listed |
| #341 | Adoption: every `color-mix()` and fractional opacity a role (nine new ones; the third chart series and faint words checked at 3:1), and the guard fails both; positions, grid tracks and fallbacks that never draw are checked too | color-mix() 46 → 0; opacities 11 → 0; raw positions and tracks 80 → 0; 1,156 contrast checks |
| #342 | Components: the button and the switch each in one file in a components layer, the element resets in a base layer; repeated selectors folded where nothing between ties (by weight and by the markup's classes); a computed-style diff of every element and control state | repeated selectors 76 → 55; 0 computed values differ on 20 styleguide pages and 36 route views, at rest and hovered, focused and pressed (what the local data draws; reviews found eight changes elsewhere in its first version, all fixed) |
| #343 | The component set: the segmented control and the tag in the components layer (eight page classes for one tag look become `.tag` and its variants); one invalid look for every field and one labelled `Field`; a busy ring on buttons; every component example drawn hovered, focused and pressed in CI | on the routes, 0 computed values differ but the tags' gap, flex display and `white-space: nowrap` on `.repo-badge` and `.published-badge` (one word each, so nothing moves); a disabled segment's cursor is now `default` (Integrations' "Used by" while saving); an invalid field's focus mark is now red; 208 styleguide shots (120 at rest, 88 states; was 116) |

## Legacy → new (what each old name became)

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

