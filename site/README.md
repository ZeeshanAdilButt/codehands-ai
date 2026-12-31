# The website, codehandsai.com

Plain HTML, CSS and one script in `public/`. There is no build step, no tracking and nothing from another server.

- The run at the top plays the list in `public/jobs.js`, and the big sentence comes from the same file. Its data comes from the test cases of the examples. When an example changes, change it there too.
- Strong blue marks what a person does, and the download. Red marks what was caught. Everything else is white, navy and light blue.
- Design for a phone first. The run is one column on every screen, and a phone gets a button that sends the page to a computer, because it cannot run the app.
- Look at it at 1366 x 650 too. The download button and the question of the run have to be seen there without scrolling.
- Say only what works today. The section "Where it stands today" follows "An honest status" in the main README.
- `public/app.webp` and `public/app-phone.webp` are real pictures of the Review page, with the data of the examples. Take new ones when that page changes.
- `public/og.png` is the picture that is shown when somebody shares the link.

To look at it, serve the folder `public` with any static server. To publish it (needs `cf` 1.4 or newer, signed in to the Cloudflare account of the domain):

```bash
cd site
cf deploy ./public --dry-run
cf deploy ./public
```

The start page is sent with `no-transform`, so that Cloudflare does not add its counting script to it. This also turns off compression, so the rule is only for the page and not for the styles and scripts.
