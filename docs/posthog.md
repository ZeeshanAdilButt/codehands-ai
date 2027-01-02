# Code Hands AI analytics

Open [Launch and usage](https://us.posthog.com/project/861914/dashboard/2589713) for the team dashboard or [Web Analytics](https://us.posthog.com/project/861914/web) for page traffic. Each surface asks separately on first visit. Decline and ignoring the question both leave analytics off. Reopen **Analytics choices** in the website footer or the browser app's **AI settings**.

## Build and verify

For the Code Hands AI browser app, also set `VITE_PUBLIC_GTM_ID=GTM-55GFNFS8` at build time to load the team's Google Tag Manager container after opt-in. Leave it empty on independent deployments. The container runs in a sandboxed frame with no workspace access. Withdrawing consent removes the frame. The public website uses PostHog alone.

Before enabling GA4, verify the container's administrators and confirm the Google tag targets the intended browser app data stream. The local check intercepts the container request and cannot verify the published tag or GA4 delivery.

1. Set `VITE_PUBLIC_POSTHOG_TOKEN` in `apps/web/.env.local` or the build environment to the US project's public `phc_` token. Never use a personal key. The token is visible in the built JavaScript. Without a configured token no prompt or collection starts.
2. Run `pnpm --filter @ap/web build:site` to prepare `site/dist` and `pnpm --filter @ap/web build` for `apps/web/dist`. The original `site/public` works independently without analytics.
3. With both variables configured at build time, run `node apps/web/scripts/check-analytics.mjs` with Chrome installed. It tests consent, the isolated Google frame, a sample and Review, a mock Knowledge document and search, demo decisions and outbound links. Chrome requests to PostHog and Google are intercepted locally. Only the intercepted test bundle enables the SDK's automated browser option.
4. For a release, serve the two **dist** folders on their respective hosts with their generated `_headers`. Publishing only `site/public` will omit the website integration. Verify the first visit before opting in, then check page views and actions in PostHog. Revoking consent should stop new events.

## The privacy page

While analytics is off, `site/public/privacy.html` says that the website has no analytics, because that is what is true. The text for the day analytics goes on is kept in `site/privacy-with-analytics.html`. Before the first release with a token, copy that file over `site/public/privacy.html`, then build. Never publish one without the other.

## Reading the numbers

| Surface | Actions | Meaning |
| --- | --- | --- |
| Website | `demo_started`, `demo_replayed`, `example_selected` | Starting a demo or hard case, replaying a case, or clicking a system. |
| Website | `demo_approved`, `demo_rejected` | Completed decisions in the public sample run. No workflow data is sent. |
| Website | `browser_app_clicked`, `windows_download_clicked` | Clicks only. They cannot confirm an installation or successful download. |
| Browser | `sample_clicked`, `workflow_test_started`, `review_answered` | The Home sample link, successful test requests and successful review submissions. The latter two cover all workflows. |
| Browser | `knowledge_base_created`, `knowledge_document_added`, `knowledge_searched` | Successful operations. A search can have zero results. |

Use the `surface` property (`site` or `browser`) to separate page views. Screen paths use fixed categories. Referrers are reduced to known public domains, direct or other. No session replay, automatic click capture, person profiles or desktop telemetry. Identifiers are held in memory, so reloads can count as new visitors and the dashboard cannot join a person's actions across the two sites. Blocked requests and declined visits are absent. The synthetic `codehands_integration_verified` event tests ingestion only and is excluded from the dashboard.
