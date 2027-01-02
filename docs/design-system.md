# Code Hands AI design system

Every console screen is built from the pieces in `apps/console/web/src/ui.tsx`, styled by `apps/console/web/src/styles.css`. A live copy of every piece, in the light and the dark theme, is at `#/design` (not in the navigation). Icons are in `icons.tsx`.

## Direction

The console is a workshop ledger: work comes in, goes through steps and goes out, and a person signs where a decision is needed. The page is the paper. It is quiet until something needs you.

- **Type.** The reader's own interface face, nothing downloaded. Lists are 13, text 14, section heads 15 semibold, the page title 22, and 28 for the one number a page is about. Size and weight say what matters. No capitals for labels, and a fixed-width face only for code and ids.
- **Colour: blue is you.** The machine works in ink and grey. Blue is kept for what you can do (the main button), where you are (the selected place) and what waits for you ("Needs you"). Amber is a real warning, red is a failure. Work that went as planned gets no colour, so trouble is the first thing seen.
- **Spacing.** Sections are 24 apart with one rule between them. Things that belong together are 8 apart. The most room is left where a person decides something.
- **Density.** A list row is one line, about 38 high, with the name first and numbers at the right. On a phone it is the name and one line of facts.
- **Surfaces.** Content sits on the page itself. A box is for what floats (menus, dialogs) or for one decision, never for a group that a heading already names, and never inside another box.
- **Navigation.** The everyday places first (Home, Runs, Review), then Build, then Operate. Everything that is set up once is behind Settings, which has its own side list.
- **Words.** What a shop owner would say. A page head says what is true now ("3 need you, 12 failed today"), not what the page is for.
- **Signature: the run line.** One small tick per recent run, oldest at the left. Finished is a short quiet tick, failed a tall red one, waiting for you a blue one, running an open one. It means the same on every screen that shows it.

### One word for one thing

| On screen | Not | In code and the API (unchanged) |
| --- | --- | --- |
| step | box, node | `node`, `box` |
| version | bundle, deployment id | `bundle` |
| what starts it | trigger, ingress | `trigger` |
| run | job, execution | `run` |
| needs you | pending review, asked | `waiting`, `asked` |
| customer | tenant | `customer` |
| note (under Memory) | memory, rule, fact | `memory` |
| workspace | tenant | `tenant` |
| good, bad, not sure (of a run); yes, no (of a question) | pass, fail, unsure | `pass`, `fail`, `unsure` |
| mark | label, verdict of a person | `human-label` |

## Principles

- State never depends on colour alone. A state is always a word, and trouble also has an icon.
- One primary button per area. Everything else is secondary or quiet.
- Plain words, sentence case, no jargon, no em dashes.
- Keyboard first: every control is reachable, focus is always visible (2 px outline), dialogs keep focus inside and give it back.
- Motion is short (140 ms) and switched off when the person asks for less motion.

## Scales

| Scale | Values |
| --- | --- |
| Spacing (`--s1` to `--s6`) | 4, 8, 12, 16, 24, 32 |
| Radius (`--r0`, `--r1`, `--r2`, `--rp`) | 4 (chips), 6 (controls), 10 (dialogs, menus), pill |
| Type (`--t-xs` to `--t-2xl`) | 12 caption, 13 lists and buttons, 14 body, 15 heading 2, 18 stat value, 22 heading 1 |
| Control height | 34 px (28 small, 44 large); 40 px on a phone |

Colours are tokens at the top of `styles.css` (`--bg`, `--surface`, `--sunk`, `--ink`, `--muted`, `--line`, `--accent`, `--accent-soft`, `--fill` for bars, `--good`, `--warn`, `--bad` and their `-soft` backgrounds). Light, dark and auto are supported; never write a colour value in a screen, use a token. Muted text is at least 4.5 to 1 against the surfaces.

## Primitives

| Primitive | Use it for | Props |
| --- | --- | --- |
| `Button` | Any action | `variant` primary, secondary, quiet, danger; `size` sm, md, lg; `icon`, `iconRight`; `loading` (blocks a second press, spinner in place of the icon); `block` |
| `LinkButton` | Going to another screen (never put a button inside a link) | same look props, plus anchor props |
| `IconButton` | An action with only an icon | `icon`, `label` (required: name and tooltip), `variant`, `size` |
| `Chip` / `Badge` | A short label or state | `status` neutral, accent, success, warning, danger (or `tone` g, w, b, a); warnings and failures get an icon |
| `StatusText`, `Dot`, `Avatar`, `KeyHint` | State in a table, an initial, shortcut keys | |
| `Card` | A group with a heading. Open on a page, boxed only in a dialog or beside other content | `title`, `description`, `actions`, `flush` (no padding, for tables and lists) |
| `Facts`, `Fact` | A settings page: one row per setting, its name at the left, what it is or its form at the right | `title`, `hint`, `actions` |
| `.ql`, `.ql-row` (operate.css) | A list where each line is a thing with a state and an action: `.ql-what` (name and one quiet line), `.ql-num` (the number that matters, `data-warn`, `data-bad`), then the buttons. Columns line up across the list; `.ql-more` opens under a line | |
| `PageHeader` (`PageHead`) | Top of every screen | `title`, `description`, `actions`, `breadcrumbs` |
| `Toolbar` | Controls that belong together | `label` |
| `DataTable` | Any list of records | `columns` (`header`, `cell`, `sort`, `primary`, `align`, `secondary`), `rows`, `rowKey`, `rowHref` or `onRowClick`, `actions`, `caption`, `empty`, `defaultSort`. Sticky header, sortable, keyboard reachable. On a phone a row is its name and a line of facts; `phone` on a column says where it goes (`end`, `bare`, `wide`, `hide`) |
| `EmptyState` (`Empty`) | A place with nothing in it | `title` (what this is), children (why it is empty and what to do), `action` (the one next step) |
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
| `Starting` | The whole page while the app opens, and nowhere else | `what` |
| `Spinner` | Work in progress inside a control: the same run line at 14 px | |

## Rules

- Never call the browser's `confirm()`, `alert()` or `prompt()`. Use `confirmDialog` or a `Dialog`. The confirm text names the thing and says if it can be undone.
- A list or screen with nothing in it uses `EmptyState`: what this is, why it is empty, the one next action.
- **The loader is the run line with work passing along it**, in ink only: blue means a person is needed and red means a failure. `starting.css` draws it for the console and for the start of the browser version; `apps/desktop/status.html` has a copy, so change both. With less motion asked for, the ticks stand still and the words say what happens.
- A button that starts work shows the spinner. When buttons share one `disabled={busy}`, `onClick` returns the promise of its work (not `void work()`), and only the pressed one spins.
- A screen that loads shows `Loading` (skeleton), never a bare spinner, and a failed load shows `InlineError` with Try again.
- A form field has a visible label. Help text says why the field is needed. A validation message says what to do, next to the field, and the button stays available so the message can be read.
- Secrets are typed into password fields, cleared after sending and never shown again.
- Tables with raw `<table>` markup inside `.scroll-x` get a sideways scroll hint on a phone for free; new tables should use `DataTable`.
- A coloured state also has an icon or a word. A dot alone is never the only signal.
- Text is never under 12 px. Tap targets on a phone are at least 36 px.
- **A form opens when asked for.** One primary button in the page head opens it in a `Dialog`; a form that is always open under a list is not read as part of the page.
- **The line under the page title says what is true now** ("3 alerts to look at"), not what the page is for.

## Shell

Home, Runs and Review come first. Build and Operate are groups that collapse and are remembered. Settings is one entry that opens its own list beside the page (`.settings`, with the page in `.page-in`); add a set-up screen to the `Settings` group in `nav.ts` and it appears there. A view that is a tab of another screen goes in `TABS`, so the command palette finds it. The rail collapses to icons, and on a phone the groups move to a drawer behind a bottom bar. Ctrl+K or `/` opens the command palette, `?` the shortcut list. See `App.tsx` and `Shell.tsx`.

## Checking it

`pnpm console:walk` opens every screen at 1280 and 375 wide in light and dark and fails on a console error, a failed request, sideways scrolling, a control with no name, text under 12 px, a focusable element with no visible focus outline or a spinner that never stops.
