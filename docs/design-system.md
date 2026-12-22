# Code Hands AI design system

Every console screen is built from the pieces in `apps/console/web/src/ui.tsx`, styled by `apps/console/web/src/styles.css`. A live copy of every piece, in the light and the dark theme, is at `#/design` (not in the navigation). Icons are in `icons.tsx`.

## Principles

- Calm and neutral. The accent is black (white in dark mode) on true greys. Colour is kept for state: good, warning, bad.
- State never depends on colour alone. A coloured badge carries an icon, a failed field carries an icon and words.
- One primary button per area. Everything else is secondary or quiet.
- Plain words, sentence case, no jargon, no em dashes.
- Keyboard first: every control is reachable, focus is always visible (2 px outline), dialogs keep focus inside and give it back.
- Motion is short (140 ms) and switched off when the person asks for less motion.

## Scales

| Scale | Values |
| --- | --- |
| Spacing (`--s1` to `--s6`) | 4, 8, 12, 16, 24, 32 |
| Radius (`--r0`, `--r1`, `--r2`, `--rp`) | 6 (chips, small buttons), 8 (controls), 12 (cards, dialogs), pill |
| Type (`--t-xs` to `--t-2xl`) | 12 caption, 13 small and buttons, 14 body, 16 heading 2, 20 stat value, 24 heading 1 |
| Control height | 36 px (30 small, 44 large); 40 px on a phone |

Colours are tokens at the top of `styles.css` (`--bg`, `--surface`, `--sunk`, `--ink`, `--muted`, `--line`, `--accent`, `--accent-soft`, `--good`, `--warn`, `--bad` and their `-soft` backgrounds). Light, dark and auto are supported; never write a colour value in a screen, use a token. Muted text is at least 4.5 to 1 against the surfaces.

## Primitives

| Primitive | Use it for | Props |
| --- | --- | --- |
| `Button` | Any action | `variant` primary, secondary, quiet, danger; `size` sm, md, lg; `icon`, `iconRight`; `loading` (blocks a second press, spinner in place of the icon); `block` |
| `LinkButton` | Going to another screen (never put a button inside a link) | same look props, plus anchor props |
| `IconButton` | An action with only an icon | `icon`, `label` (required: name and tooltip), `variant`, `size` |
| `Chip` / `Badge` | A short label or state | `status` neutral, accent, success, warning, danger (or `tone` g, w, b, a); coloured ones get an icon |
| `StatusText`, `Dot`, `Avatar`, `KeyHint` | State in a table, an initial, shortcut keys | |
| `Card` | A boxed group | `title`, `description`, `actions`, `flush` (no padding, for tables and lists) |
| `PageHeader` (`PageHead`) | Top of every screen | `title`, `description`, `actions`, `breadcrumbs` |
| `Toolbar` | Controls that belong together | `label` |
| `DataTable` | Any list of records | `columns` (`header`, `cell`, `sort`, `primary`, `align`, `secondary`), `rows`, `rowKey`, `rowHref` or `onRowClick`, `actions`, `caption`, `empty`, `defaultSort`. Sticky header, sortable, keyboard reachable, stacked cards on a phone |
| `EmptyState` (`Empty`) | A place with nothing in it | `title` (what this is), children (why it is empty and what to do), `action` (the one next step), `icon` |
| `Skeleton`, `SkeletonLines`, `Loading` | While data loads | `Loading what="runs"` shows the error with Try again when the load failed |
| `InlineError` | A failure where the content would be | `title`, `message`, `onRetry` |
| `Notice` | A message inside a page | `tone` warn, bad, good; `action` |
| `Field`, `Input`, `Select`, `Textarea` | Forms | `Field` takes `label`, `help`, `error`, `optional` and wires them to its one child for screen readers |
| `Tabs`, `SegmentedControl` | Switching a view, choosing one of a few | arrow keys move; `Tabs` takes `[id, label, count?]` |
| `Tooltip` | A label for a control with no text | `text`, `side` |
| `Menu` | A list of choices from a button | `trigger`, `items` (`label`, `icon`, `onSelect`, `href`, `danger`, `checked`, `separator`, `heading`) |
| `Dialog` | A modal task | `title`, `description`, `footer`, `size`, `as="form"` with `onSubmit`, `busy`. Esc closes, Tab stays inside, focus returns |
| `confirmDialog(options)` | Before anything that cannot be taken back. Returns a promise | `title`, `body` (say what will happen and whether it can be undone), `confirmLabel`, `tone` |
| `toast(text, bad?)` | A short result | `toast('Saved.')`, `toast('Failed.', true)`, `toast('Deleted.', { action: { label: 'Undo', onClick } })` |
| `Spinner` | Work in progress inside a control | |

## Rules

- Never call the browser's `confirm()`, `alert()` or `prompt()`. Use `confirmDialog` or a `Dialog`. The confirm text names the thing and says if it can be undone.
- A list or screen with nothing in it uses `EmptyState`: what this is, why it is empty, the one next action.
- A screen that loads shows `Loading` (skeleton), never a bare spinner, and a failed load shows `InlineError` with Try again.
- A form field has a visible label. Help text says why the field is needed. A validation message says what to do, next to the field, and the button stays available so the message can be read.
- Secrets are typed into password fields, cleared after sending and never shown again.
- Tables with raw `<table>` markup inside `.scroll-x` get a sideways scroll hint on a phone for free; new tables should use `DataTable`.
- A coloured state also has an icon or a word. A dot alone is never the only signal.
- Text is never under 12 px. Tap targets on a phone are at least 36 px.

## Shell

Navigation is grouped by task (Home, Build, Operate, Setup), groups collapse and are remembered, the rail collapses to icons, and on a phone the groups move to a drawer behind a bottom bar. Ctrl+K or `/` opens the command palette, `?` the shortcut list. See `App.tsx` and `Shell.tsx`.

## Checking it

`pnpm console:walk` opens every screen at 1280 and 375 wide in light and dark and fails on a console error, a failed request, sideways scrolling, a control with no name, text under 12 px, a focusable element with no visible focus outline or a spinner that never stops.
