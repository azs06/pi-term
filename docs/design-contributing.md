# Changing PiTerm's look

A page for whoever changes the web app's stylesheet. The rules and the reasons are in the spec
([design-system.md](design-system.md)); this says what to do, and what each check's message means.

## Where things are

- **Tokens:** `scripts/design-tokens.ts` generates `public/app/tokens.css`. Never edit tokens.css by hand.
- **Components:** `public/app/style/components/` holds each component's own look, one file each (the button, the
  switch, the segmented control, the tag; spec §6.3), in `@layer components`, over the element resets in `base.css` (`@layer base`). Every rule in the parts
  outweighs a layered one, whatever their selectors' weights: a page that places a component differently writes only
  what differs. A state that must win over every page (disabled, a touch size) stays at the end of the parts.
- **Rules:** `public/app/style.css` imports tokens.css and the components, then eleven parts in `public/app/style/`, in
  cascade order. A rule's place decides what it wins against: put a new rule in the part for its area, after what it
  overrides. Add to a selector's definition rather than defining it again (the ones left are pinned and can only fall).
  Don't use `!important` in a component file: a layered one beats every page's.
- **Styleguide:** `styleguide/*.html` draws the app's components with the app's stylesheet. Open
  `styleguide/index.html` from a checkout.

## Common changes

- **A colour.** Use a role (`--color-text-muted`, `--color-accent`, `--color-tint-hover` …; §3). If none fits, add one
  to `ROLES` in `scripts/design-tokens.ts`, with what it draws on each surface. Then run
  `node scripts/design-tokens.ts`: it writes tokens.css, checks every pair the role takes part in, and refuses to
  write on a failure. Update the pinned check count in `test/node/design-tokens.test.ts`.
- **A size, a space or a corner.** Space is `--space-*`, a box's width or height `--size-*`, an icon `--icon-size-*`,
  a control's height `--control-h-*` (on touch `-sm` and `-md` grow to 44px, `-lg` to 48px), and a finger's target `--touch-target`. A layout
  width that changes per screen is a layout token (`LAYOUT_TOKENS` in `scripts/css-guard.ts`).
- **Type.** `font: var(--type-*)`, whole. A weight is 400, 500 or 600.
- **Motion.** A duration is `--duration-*`, a curve `--ease-*`. Reduced motion sets the four transition durations
  to 0.01ms (so `transitionend` still fires) and turns off every animation; a rule that needs a resting state instead says so under its own
  `prefers-reduced-motion` block.
- **A state.** Disabled is `disabled` or `aria-disabled="true"` on the control: the roles do the rest. A button
  disabled because it has nothing to open is `data-static`. Hover and press on a transparent control are the tint
  roles. Don't dim with `opacity` (the guard fails it), and don't mix a colour in a rule (`color-mix()` fails too).
- **Something that floats.** A dialog is `<Dialog>`, which adds `.surface-raised`; a menu or popover puts
  `.surface-raised` on itself and sits on `--z-popover`.
- **A component.** Add its example to `styleguide/components.html` in the markup its `.tsx` renders, with its own
  `data-sg-id`, and name the file under its heading.

## Before you push

```
node scripts/design-tokens.ts --check     tokens.css is current; every contrast pair passes
node scripts/design-audit.ts --check      the guard: style.css draws only with tokens
npx vitest run -c vitest.node.config.ts test/node/design-tokens.test.ts test/node/css-guard.test.ts test/node/styleguide.test.ts
node scripts/visual.ts check              the styleguide's contrast and touch targets (npx playwright install chromium once)
```

CI also draws the styleguide against your PR's base (`.github/workflows/visual.yml`). If your change is meant to
change what it shows, add the `visual-change` label and read the diff in the run's artifact. Rest shots compare
strictly (0 px over the 2-level anti-aliasing tolerance); forced `--hover--` and `--active--` shots allow up to 10
over-tolerance pixels for a control's edge landing a pixel apart between runs, and forced `--focus--` shots up to 150
for Chromium's focus-outline compositing jitter (still catching a checkbox's ~216 px focus ring). `summary.md` lists
every allowed shot with its pixel count. For a change that should
show nothing (moving rules, folding selectors), also draw the app's routes against your base, with the app running
(`npm run dev`). `VISUAL_URL` is the app (default `http://localhost:8787`), `VISUAL_TOKEN` its token (default `dev`),
`VISUAL_PROJECT` the project page to draw (`#p/<id>`; default the app's first project). Besides each page at rest it
draws the composer focused and the model picker focused from the keyboard:

```
node scripts/visual-routes.ts /tmp/routes/base <a checkout of your base>
node scripts/visual-routes.ts /tmp/routes/head .
node scripts/visual.ts diff /tmp/routes/base /tmp/routes/head /tmp/routes/diff
```

For a change that moves rules (into a component file, from one part to another), compare every element's computed
styles, at rest and with each control hovered, focused and pressed; a screenshot sees only the page at rest:

```
node scripts/visual-styles.ts guide /tmp/styles/base <a checkout of your base>
node scripts/visual-styles.ts routes /tmp/styles/base <a checkout of your base>     (the app running)
node scripts/visual-styles.ts guide /tmp/styles/head .
VISUAL_DOM=/tmp/styles/base/dom node scripts/visual-styles.ts routes /tmp/styles/head .
node scripts/visual-styles.ts diff /tmp/styles/base /tmp/styles/head
```

The second routes run reads the same still copies of the pages as the first, so a live chat changes nothing; the
app must still run for the pages' images and icons. It
reads the states only at desk size, and only what the local data draws: a fold must be sound on its own. To fold a
selector's repeated definitions, `node scripts/css-merge.ts --markup public public/app/style/*.css` moves a
declaration up into the first definition, and `--into-last` down into the next, only where no rule between could tie
with it; `--markup public` reads which classes can sit on one element (scripts/css-classes.ts), so a rule that never
meets it isn't a tie. `--skip <file>` names selectors to leave alone.

Before moving a rule into the components layer, list what will override it there: `node scripts/css-layer.ts
<component.css>` prints, for each of its declarations, every page rule that sets the same property on an element it
could match. Each must either have won before too (heavier, or later at the same weight) or be meant to; a focus mark
or a touch size that has to win goes back to the end of the parts.

## What the guard's messages mean

| Message | What to do |
|---|---|
| colour outside tokens, named colour, colour in a data URI | Use a colour role. A mask's `#000` is fine (it sets alpha). |
| raw font size, font weight outside 400/500/600, raw line height | Use a `--type-*` token whole; a size alone is `--font-size-*`; a line height is unitless. |
| raw font family | `var(--font-sans)`, `var(--font-mono)` or `var(--font-emoji)`. |
| raw corner | A `--radius-*`; adjusting one is `calc(var(--radius-lg) - 1px)`. |
| raw z-index | A `--z-*`, or one adjusted by 1 or 2 (a backdrop one below what it backs). |
| raw spacing | A `--space-*`; px only as a 1px or 3px nudge, or inside arithmetic with `env()` or a token. |
| raw size, size from the spacing scale | A `--size-*`, `--icon-size-*`, `--control-h-*` or `--touch-target`; a spacing token isn't a size. |
| raw letter-spacing | A `--tracking-*`, or none. |
| raw duration, raw easing | A `--duration-*` or `--delay-*`, an `--ease-*`; `linear` and `steps()` are fine. |
| border width outside 1, 1.5, 2, 3px | One of those, 0, or `--focus-ring-width`. |
| raw shadow | A `--shadow-*`, a ring `0 0 0 Npx`, or a 1px rule on one axis. |
| raw length in a custom property | Hold a token in it, or make it a layout token (`LAYOUT_TOKENS`). |
| reads a scale step, not a role | Read the role the step is for (`--color-border`, not `--gray-7`). |
| redefines a colour role outside tokens.css, redefines a token outside tokens.css | Change it in `scripts/design-tokens.ts`; a role re-themed in place for what sits inside is allowed by selector in `runGuard`. |
| `--x` is defined nowhere | A typo, or a retired name kept alive by its fallback: read the real token. |
| a fallback for `--x`, which is always defined | Drop the fallback: tokens.css always defines `--x`, so it never draws. |
| raw position | A `--space-*` (or a `--size-*` where the offset follows a box's size); a nudge of 3px or less is fine, alone or adjusting a token (`calc(var(--space-4) - 1px)`). A rem counts as 16px. |
| raw grid track | A `--size-*`, a semantic size or a layout token, as a box's width (not a `--space-*`); `minmax(0, 1fr)` and `1px` are fine. |
| color-mix() outside the roles | Use a role: a tint (`--color-tint-*`), a fill, a border (`--color-border-faint` … `-strong`), a meaning's `-bg` or `-border`, `--color-halo`, `--color-scroll-shade`, `--color-underline`. None fits: add one in `scripts/design-tokens.ts`, where it is checked. |
| dimmed by opacity | Quieter words or icons are `--color-text-muted` or `--color-text-faint`; a disabled control takes the disabled roles; a hover is a `-hover` role. Keyframes may fade, and a script's `var()` may set it. |

The pinned debt (repeated selectors) fails when its count changes: a new one says what to use instead; one removed
asks you to lower its pin to the new count.
