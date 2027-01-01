# Code Hands AI in one browser tab

The same console and the same engine as the desktop app, without a server. `pnpm --filter @ap/web build` writes plain files to `dist/`, for any static host. The workspace stays in the browser. [Optional PostHog analytics](../../docs/posthog.md) requires a configured build and visitor opt-in.

## How it works

- `page/` takes a lock, so only one tab uses the database, starts a worker and then loads the ordinary console page from `apps/console/web`. Calls to `/v1` and `/api` go to the worker, not over the network.
- `worker/` starts the ordinary server code (`createConsoleContext`) on PGlite. The database and the files are kept in IndexedDB. An answer to a change is given after the change is stored.
- The build makes an empty database once and ships it, because making one in the browser takes seconds.
- `node/` holds stand-ins for the Node modules the server code imports. Hashing and encryption are done by @noble/hashes and @noble/ciphers, and `test/crypto.test.ts` compares them with Node's own.

## Hosting

- `dist/_headers` sets the security policy. Cloudflare Pages and Netlify read that file. On another host, set the same headers yourself. The page carries the policy in a meta tag too, but the worker only gets it from the header.
- Files must be served with their right type (`.wasm` as `application/wasm`) and compressed, or the download is about twice as large.
- It needs https, or localhost.

- Ours is https://app.codehandsai.com, a Worker of its own, so that people's keys are kept apart from the website. To publish it (needs `cf` 1.4 or newer, signed in to the Cloudflare account of the domain): build it, then run `cf deploy ./dist` in `apps/web`. The page is sent with `no-transform`, so that Cloudflare adds no script of its own.

## Checks

- `node apps/web/scripts/serve.mjs 8790` serves the build on this computer.
- `node apps/web/scripts/walk.mjs [folder for pictures]` goes through the main flow in Chrome, with a made-up key and a stand-in for the AI provider. It fails on any browser error and on any call to another address.

## AI providers

The visitor's key goes from the browser straight to the provider. These answer a browser, checked on 1 January 2027 with calls that had no key:

| Provider | What its documents say |
| --- | --- |
| Anthropic | Works with the header `anthropic-dangerous-direct-browser-access: true`. [Its documents](https://platform.claude.com/docs/en/cli-sdks-libraries/sdks/typescript#browser-usage) advise against it, and some organizations, such as those with zero data retention, are refused with a 401. |
| OpenAI | Also for search by meaning in Knowledge. [Its library](https://github.com/openai/openai-node#requirements) supports it, off by default, with a warning about exposed keys. |
| DeepSeek | Its documents say nothing about it. |

The warnings are about a page that ships the owner's key. Here each visitor types their own. The key is encrypted in the browser's storage, but the key that opens it is stored there too, so a person or program with access to that browser profile can read it.

A new provider goes in `hosts.ts` (which also changes the security policy) and in `onlyProviders` in `worker/start.ts`.

## Left out

Sign-in and other people, projects and Git, writing and testing custom code, Claude Code and Codex, models on this computer or on a server of your own, real connections (mail, databases, web APIs), incoming webhooks and mail, and another database. Those need the desktop app or a server. Schedules run only while the tab is open.

Calls from other products are left out too. The Assistants and API keys screens work in the tab, and a key can be made there, but the routes a key opens (`/v1/x`) exist inside the tab only, so no other product can call them. The API keys screen says so.
