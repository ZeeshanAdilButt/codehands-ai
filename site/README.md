# The website, codehandsai.com

The plain HTML, CSS and scripts in `public/` work without a build or analytics. For the separate opt-in PostHog build, see [analytics setup](../docs/posthog.md). That version is served from `site/dist/`.

## What the page says

- Code Hands AI is the open source engine for AI agents in production. The page shows the engine, not one use of it.
- The first screen shows the real app: three screenshots in `public/shots/` (the steps of a workflow, the Review screen, a finished run), taken from the app in its own dark theme with practice data. Take them again when those screens change, at the same sizes (2000x1125, and 1464x972 without the side menu for phones). Never recolour or edit them.
- Right after it is a run you can play. It stops at a person, shows the sentence that was found in the order sheet, and you approve or reject it. What it says after your answer is what the workflow does: read it from the arrows in `blueprints/nordline-intake/workflow.yaml` before you change the words.
- Every system, step count, test count and hard case on the page is in the repository. They are in `public/systems.js`, taken from `blueprints/*/workflow.yaml` and `blueprints/*/tests/cases.yaml`. When a blueprint changes, change that file too.
- "59 of 59" is the number of test cases of the seven blueprints that passed on the date next to it. Run them again before you change the number or the date.
- The ten answers of the receipt test are real and word for word. `docs/receipt-test.md` says how we got them, and `tests/receipt-test.test.ts` fails when the page says something else. Do not change a number there without a new run.
- The screens of the app (prompt, test cases, versions, a run) are redrawn with sample data, and the page says so.
- "What you can build, and what not yet" follows `architecture.md`, section 16. A part moves to the first column only when it runs in a ready-made system.
- Connections and models: the upper grid is what the code has today, tested against stand-ins. The sliding row is planned and says "Not built yet".
- Say only what works today, and say what does not. No numbers without a source in the repository.

## How it looks

- Near black ground, white text, one yellow. Yellow marks what is active and where a person decides. Green and coral are only small marks for passed and failed.
- One font, Schibsted Grotesk, in `public/fonts/` with its licence (SIL Open Font License 1.1, from the package `@fontsource-variable/schibsted-grotesk` 6.0.2).
- One icon for each kind of part (trigger, AI step, code, decision, loop, wait, person, action), used the same way everywhere.
- Few lines. Parts are set apart by their surface and by space. An outline only marks what is chosen.
- Each section has one sentence under its title and one thing to press. More detail opens on request.
- Little moves by itself: the three tabs of the first screen (two rounds, then they stop, and they stop for good when the visitor picks one), the loop, the limits picture and the row of coming connections. They move only while they are in view, each has a Pause button, and they stand still when the visitor asks for less motion. Other movement plays once when a section comes into view.
- The page shows its finished state without scripts: all dots filled, all text there, the first picture shown. Script only adds the movement.
- Wording: plain words, one idea in a sentence, one line under a title. The step names in the sample runs are the real ones from `blueprints/`, and the numbers and sentences of the receipt test are measured, so shorten around them and never reword them. A text that also stands in `site.js` must say the same in both places.
- No red and no green. Right, wrong, passed and failed are told by an icon and a word, in white, grey and a little yellow.
- Every feature tile in "What you can build" has one mark in `data-mark`: `now` (in the app today), `works` (being built, not in main) or `soon`. Change the mark when the code lands, never before.
- The pins on the app pictures are placed in percent by classes in `site.css` (`pin-build-1` and so on), once for the wide picture and once for the phone crop. Check them again when a screenshot is taken again.
- No code blocks on the page.
- Design for a phone first. A phone gets a link that sends the page to a computer, because it cannot run the app.
- Everything can be read without the scripts.
- The logos in `public/logos/` are from Simple Icons (CC0 1.0) and belong to their owners. They name what a connection talks to and claim no partnership.

## Rules the server sets

`public/_headers` allows styles and scripts only from files of this site. So never write `style="..."` into the HTML, also not from a script: the browser drops it without a word on the live site, and the page looks fine when it is opened as a file. Setting `element.style.width` from a script is allowed.

The start page is sent with `no-transform`, so that Cloudflare does not add its counting script to it. This also turns off compression, so the rule is only for the page and not for the styles and scripts.

The browser version on `app.codehandsai.com` is a Worker of its own, so that people's keys are kept apart from this site. It is built from `apps/web`.

`public/og.png` is the picture that is shown when somebody shares the link. Raise `?v=` in `index.html` when it changes.

## Look at it and publish it

Serve the folder `public` with any static server that sends the headers of `_headers`, and look at it at 360, 390 and 1440 wide. To publish it (needs `cf` 1.4 or newer, signed in to the Cloudflare account of the domain):

```bash
cd site
cf deploy ./public --dry-run
cf deploy ./public
```
