# The website, codehandsai.com

Plain HTML, CSS and one script in `public/`. There is no build step, no tracking and nothing from another server.

- The app window at the top is drawn with HTML, so that its text stays readable. Its runs are in `public/jobs.js`, and the data comes from the test cases of the examples. When an example changes, change it there too. The other small pictures of the app are in `public/index.html`.
- White background, black text and buttons, one font. The only decoration is the artwork of misty hills (`public/hills.webp` and `public/mist.webp`), made for this page. Bold only for titles. Green and red are only small signals inside the pictures of the app. Nothing moves by itself.
- Design for a phone first. A phone gets a button that sends the page to a computer, because it cannot run the app.
- Look at it at 1366 x 650 too. The download button and the question of the example have to be seen there without scrolling.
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
