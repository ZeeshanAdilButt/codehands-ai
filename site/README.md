# The website, codehandsai.com

The plain HTML, CSS and scripts in `public/` work without a build or analytics. For the separate opt-in PostHog build, see [analytics setup](../docs/posthog.md). That version is served from `site/dist/`.

- The page is one real run: a receipt with a hidden line goes through reading, rules, your decision and the record. The receipt stays beside the text and shows what each step does to it. On a phone it stands between the sections.
- The receipt is text, not a picture, and the hidden line is white on white, as in `public/client-dinner.pdf`. Both come from the expense claims example.
- The ten answers are real and word for word. `docs/receipt-test.md` says how we got them, and `tests/receipt-test.test.ts` fails when the page says something else. Do not change a number here without a new run.
- White and light grey, black text and buttons, one font. Yellow marks what the AI read, red a broken rule, green an approval. Bold only for titles. Nothing moves by itself, only after a scroll or a click.
- The five jobs are in `public/jobs.js`.
- Design for a phone first. A phone gets a button that sends the page to a computer, because it cannot run the app.
- Look at it at 1366 x 650 too. The download button and the whole receipt have to be seen there without scrolling.
- Everything can be read without the script, and with less motion.
- Say only what works today. The note under the download follows "An honest status" in the main README.
- The browser version on `app.codehandsai.com` is a Worker of its own, so that people's keys are kept apart from this site. It is built from `apps/web`.
- `public/og.png` is the picture that is shown when somebody shares the link.

To look at it, serve the folder `public` with any static server. To publish it (needs `cf` 1.4 or newer, signed in to the Cloudflare account of the domain):

```bash
cd site
cf deploy ./public --dry-run
cf deploy ./public
```

The start page is sent with `no-transform`, so that Cloudflare does not add its counting script to it. This also turns off compression, so the rule is only for the page and not for the styles and scripts.
