# The website, codehandsai.com

Plain HTML, CSS and one script in `public/`. There is no build step, no tracking and nothing from another server.

- The sign of the page is a thin black line with papers on it, over misty hills (`line.js`). AI reads a paper, code checks it, most go straight on, and one that is not right turns off to the visitor. The others do not wait for it, as in the app. The page never answers for the visitor: a person decides, and that is the point.
- `scenes.js` has the sentence that becomes a workflow, and "Try to break it". The six problems stand as text in `index.html`, so they are there without the script too. `site.js` has the app window. All of them take their examples from `jobs.js`, whose data comes from the test cases of the examples in this repository: when an example changes, change it there.
- White background, black text and buttons, one font. The only artwork is the hills (`hills.webp` and `mist.webp`), made for this page. Bold only for titles. Green and red are only small signals.
- Something moves only when it shows what the app does: a paper on its way, a sentence being written, a comparison. No fading in, no floating, nothing that follows the mouse. The line has a pause button and stops when it is out of view. For visitors who ask for less motion, everything stands still and still works.
- Design for a phone first. A phone gets a button that sends the page to a computer, because it cannot run the app.
- Look at it at 1366 x 650 too. The download button and the whole question on the line have to be seen there without scrolling.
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
