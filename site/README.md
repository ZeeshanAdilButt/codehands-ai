# The website, codehandsai.com

Plain HTML, CSS and one script in `public/`. There is no build step, no tracking and nothing from another server.

- The app window at the top plays the list in `public/jobs.js`. Its data comes from the test cases of the examples. When an example changes, change it there too.
- Blue marks what a person does. Everything the machine does is ink and grey.
- Say only what works today. The section "Where it stands today" follows "An honest status" in the main README.
- `public/og.png` is the picture that is shown when somebody shares the link.

To look at it, serve the folder `public` with any static server. To publish it (needs `cf` 1.4 or newer, signed in to the Cloudflare account of the domain):

```bash
cd site
cf deploy ./public --dry-run
cf deploy ./public
```

The start page is sent with `no-transform`, so that Cloudflare does not add its counting script to it. This also turns off compression, so the rule is only for the page and not for the styles and scripts.
