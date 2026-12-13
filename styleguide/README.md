# PiTerm styleguide

How PiTerm looks and reads, with live examples. Every page loads the app's real stylesheet
(`../public/app/style.css`, which imports the generated `tokens.css`). So an example here renders exactly as the app
does, and changes with it.

| Page | What it shows |
|---|---|
| [index.html](index.html) | Overview, principles, and how to change the system |
| [foundations.html](foundations.html) | Colour scales and roles, type, space, corners, elevation, motion, layers (values read live from tokens.css) |
| [surfaces.html](surfaces.html) | The page, the sidebar, graphite and raised surfaces, and how each re-themes what sits on it |
| [components.html](components.html) | Buttons, fields and switches with their disabled, invalid and busy states, segmented controls, filters with counts, cards and rows, status dots and pills, menus, sidebar rows, chat messages and link actions, the context meter, toasts and tooltips, the empty states, code with line numbers, dialogs, the approval card. Each is in the markup its React component renders, with that markup under it |
| [patterns.html](patterns.html) | A page's anatomy and the hierarchy rules, with Today assembled from the app's markup |
| [writing.md](writing.md) | How the interface talks: buttons, headings, states, errors, numbers |
| [specimen.html](specimen.html) | Every scale step and colour role, light and dark side by side |
| [mockup.html](mockup.html) | Today and a chat on a computer and a phone, drawn only with tokens |

The rules themselves (why each token exists, the per-page table, the migration) are in
[docs/design-system.md](../docs/design-system.md).

## Opening it

Open any `.html` file from a checkout of the repository in a browser. It needs no build or server, but it does need
the repository's `public/app/` beside it. Use the sidebar to switch between light and dark (as the app's Settings
does) and to show touch sizes (44px controls, 16px fields).

## Keeping it true

- **Examples use the app's classes, never their own.** `test/node/styleguide.test.ts` fails if an example uses a
  class that `public/app/style.css` or `tokens.css` doesn't define. It also fails if `styleguide.css` (the guide's own
  shell) uses a raw colour, size, corner, layer or spacing value.
- **When a component changes,** update its example here in the same change, copying the markup its `.tsx` renders.
  Each example names its component.
- **Every `var(--x)` a page reads is declared** by a stylesheet it loads or by the page itself; the same test fails
  on a renamed token, which would otherwise draw nothing.
- **When a token changes,** edit `scripts/design-tokens.ts` and run `node scripts/design-tokens.ts`. The swatches,
  type samples and spacing bars read the tokens' values live, so a changed value shows without an edit. The lists
  and labels are copied: Foundations' role list (it shows a selection, not every role), each type spec ("600 28/36")
  and each px label. Update those by hand when a token is added, renamed or resized.
- **CI draws it** (`scripts/visual.ts`, `.github/workflows/visual.yml`), in headless Chromium:
  - axe-core's colour contrast in both themes, which reaches what the static checks can't (a `color-mix()` tint, a
    dimmed word);
  - every control's target at 390px on a touch screen, at least 44px each way;
  - a screenshot of each page and each example, light and dark, at 1280px and at 390px on touch, against the PR's
    base drawn on the same machine. A PR that changes what the guide shows carries the `visual-change` label, and the
    diff (before, after, the difference in red) is in the run's artifact.

  What either check allows today is listed, with its reason and the worst value it allows, in `EXCEPTIONS` in
  `scripts/visual-rules.ts`: a finding worse than that fails, the list only shrinks, and an exception that no longer
  applies fails too. axe gives no verdict on a disabled control (its rule exempts inactive ones) or on text over a
  pseudo-element; `check` prints how many, and only the screenshots show those. Every example needs its own
  `data-sg-id`, which names its shot. The fonts are downloaded once and served from that copy, so two runs draw the
  same. Run it yourself with `npx playwright install chromium`, then `node scripts/visual.ts check`, or `shots` and
  `diff` (the file's header says how).
