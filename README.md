# Code Hands AI

**Build AI automations for a business that you can trust, watch and improve.**

Code Hands AI is a platform for building and running agentic AI systems for client businesses. You describe a process in a chat, it turns your answers into a working workflow, and it runs that workflow with a person at the risky points, a full record of every step, and a cost on every call.

See it at work on [codehandsai.com](https://codehandsai.com), or [download the Windows app](https://github.com/ZeeshanAdilButt/codehands-ai/releases/latest).

> Internal package names are still `@ap/*`.

Keep real workflows and credentials outside this public repository. Use a [desktop project](docs/desktop.md#save-and-restore-a-workflow) or set `JIFFY_CLIENTS_DIR` to a separate private folder before starting the console. Changes to tracked demo files remain visible to Git.

## The idea in one minute

A demo of an AI agent is easy: give a model a goal and some tools, and watch it go. Running one for a real company is hard, because on day two things like these happen:

- the model answers in the wrong shape and the next step crashes;
- it sounds sure of itself and invents a product code;
- the server restarts halfway and the order is created twice;
- someone improves a prompt and quality drops for one customer, and nobody notices for a week;
- the client asks "why did it reject my order, and what did that cost?" and you cannot say.

Code Hands AI is what you build after living through those weeks, built once and shared by every client project. The path of the work is a file you can read and test. The model works inside the steps. Every step is checked, timed, retried with feedback and recorded. A person approves what is risky. Every change is a new version you can score on past work and roll back in one click.

**New here? Read [docs/why.md](docs/why.md) next.** It explains each technique and why it matters, in plain words, with one story from start to finish. You do not need to know AI first.

## How it works

```mermaid
flowchart LR
  A["Describe the process in a chat (Ask AI)"] --> B["Files are generated: workflow, contracts, prompts, test cases"]
  B --> C["An AI coding tool writes only the missing boxes. You read the diff and accept"]
  C --> D["Run a test, then deploy as a draft"]
  D --> E["Go live: a person moves the label"]
  E --> F["Runs are recorded: every step, every call, every cost"]
  F --> G["Watch, replay, score, fix"]
  G --> D
```

Two things to notice:

1. **The AI that builds is not the AI that runs.** Ask AI and Build it help you make the workflow, and a person reviews what they write. Inside a running workflow the model has one narrow job per box and can only touch the connections that box declares.
2. **The last arrow goes back.** Records let you replay the past with one change and score it, so you can prove a change helped before customers see it.

## Why each technique matters

Short version. Each row links to the full explanation in [docs/why.md](docs/why.md).

| Technique | Without it | Read |
| --- | --- | --- |
| **A fixed path** (`workflow.yaml`) with the model working inside steps | Different behaviour every run, nothing to draw or test | [1](docs/why.md#1-fix-the-path-let-the-model-work-inside-the-boxes) |
| **Contracts** on every step's input and output | A wrong shape travels quietly and breaks something far away | [2](docs/why.md#2-contracts-say-exactly-what-goes-in-and-what-comes-out) |
| **A harness**: check, time out, retry with feedback, record | Every author re-invents safety and some forget | [3](docs/why.md#3-the-harness-one-safe-wrapper-around-every-box) |
| **People at the risky points** | Confident mistakes reach customers | [4](docs/why.md#4-people-at-the-risky-points) |
| **An event log** of every step and call | "We do not know what happened" | [5](docs/why.md#5-record-everything) |
| **Replay** from the record | Every experiment is live and risky | [6](docs/why.md#6-replay-change-one-thing-without-touching-the-real-world) |
| **Test sets and judges** | Tuning by feel, regressions nobody sees | [7](docs/why.md#7-tests-and-judges-know-if-a-change-made-things-better) |
| **Prompts as versioned data** | An unexplained quality drop and no way back | [8](docs/why.md#8-prompts-are-data-with-versions) |
| **Bundles and labels**: frozen deploys, undo by moving a label | Deploy means overwrite, rollback means panic | [9](docs/why.md#9-bundles-and-labels-ship-and-undo) |
| **A model gateway with prices and budgets** | Surprise bills, one provider outage stops everything | [10](docs/why.md#10-many-models-one-gateway-a-budget) |
| **[Knowledge](docs/knowledge.md)**: your documents, searched by words and by meaning | The model answers from what it remembers, not from your policy | [guide](docs/knowledge.md) |
| **[Assistants](docs/assistants.md)**: a chat that answers from the documents, tables and tools it was given, names its sources and hands over to a person by rules in code | A chatbot that answers beyond what it was given, and nobody can see why | [guide](docs/assistants.md) |
| **[Keys for other products](docs/external-api.md)**: a shop, a portal or a help widget's server keeps documents up to date and talks to an assistant, with scopes and a customer per key | Another product needs the whole admin key to ask one question | [guide](docs/external-api.md) |
| **Memory a person approves** | The system teaches itself wrong things | [11](docs/why.md#11-memory-that-a-person-approves) |
| **Least power**: declared tools, vault secrets, per-client data walls | One bad email reaches the whole database | [12](docs/why.md#12-tools-connections-and-secrets-least-power) |
| **Monitoring and alerts** | The client tells you first | [13](docs/why.md#13-monitoring-that-tells-you-before-the-client-does) |
| **Build is not run**: the code-writing AI is kept apart | A code-writing AI with the keys to production | [14](docs/why.md#14-ai-that-builds-is-not-ai-that-runs) |
| **Checkpoints** for long tasks | A crash on step 40 means starting over | [15](docs/why.md#15-long-tasks-save-your-place) |

## Try it in five minutes

With nothing to install: open [app.codehandsai.com](https://app.codehandsai.com). The whole app runs in that one browser tab, with practice systems and, if you want, an API key of your own. [apps/web](apps/web/README.md) says what it leaves out.

On your computer you need Node.js and `pnpm`. Nothing below calls a paid service or leaves your machine.

```bash
pnpm install
pnpm demo           # the order-intake story end to end, with a fake model and a fake ERP
pnpm start          # builds the web app and opens the console at http://127.0.0.1:8788
pnpm test           # all tests, no network, no Docker
pnpm blueprints     # list the ready-made workflows
pnpm blueprints run # run every blueprint's test set with stand-ins
```

What `pnpm demo` shows you: six emails arrive. One is not an order and stops early. Clean orders are created in the fake ERP. Two orders pause for a person (an unknown product, and a total above the limit) and continue after the order desk answers. One model answer is the wrong shape, so the harness retries it. A finished run becomes a test case. A replay changes one prompt and makes exactly one model call, with every outside call answered from the record. A new bundle is scored on the test set and the score gate refuses to promote it (0.85 against a required 0.9). It ends with the numbers from the event log.

In the console, open **Ask AI**, describe a process, press **Write the workflow**, then **Run a test** on the Workflows screen. The first sign-in for the browser version is `owner@codehands.local`, with the password in `.data/console/first-login.txt`. The desktop app signs you in by itself.

## Run it on your own computer without an API key

If you have Claude Code or Codex with a paid plan, your workflows can use it. You need no API key and pay nothing extra: each step counts toward the limit of your plan.

1. Install one of the two programs and sign in with your plan. In a terminal:
   - **Codex:** `codex login`, then choose **Sign in with ChatGPT**.
   - **Claude Code:** `claude auth login`, then choose your **Claude account**. An API key in Claude's own settings can stay there; it is not used.
2. Start Code Hands AI (`pnpm start`, or the desktop app).
3. On **Home**, press **Use Codex** or **Use Claude Code**. The button also names the live workflows it changes.
4. Open a workflow, press **Run**, and open the run. It says **Answered by: Codex on this computer** and **$0 on your plan**.

To change it later, open **Setup → AI settings** and look at **Run workflows with**. **Practice answers** are free and made up, for trying things out.

| You see | Do this |
| --- | --- |
| A sentence with a command under Claude Code or Codex | Run that command in a terminal, then press **Check again** |
| "The limit of your plan is reached" on a run | Wait until the time it names, then rerun the run from that box, or choose another way in AI settings |
| "Live workflows keep what they were published with" | Press **Change them too** if they should use the new choice |

This works only on your own computer, never on a server that other people reach. The program gets one question at a time, with no tools and no files, because the text can come from a stranger's email. How that works, and what is not proven yet: [docs/builder.md](docs/builder.md#workflows-that-run-on-your-own-plan).

## Choose a provider for Ask AI

Open **Setup → AI settings**. You only need one ready provider. You can use your existing Codex or Claude Code login, an Anthropic key, or one of the following Chat Completions APIs.

| Choose | Server key | Default model for Ask AI |
| --- | --- | --- |
| DeepSeek | `DEEPSEEK_API_KEY` | `deepseek-flash` |
| OpenAI | `OPENAI_API_KEY` | `gpt-4.1-mini` |
| OpenAI-compatible | `COMPATIBLE_API_KEY` | Enter the provider's exact model ID |

1. Choose the service that issued your key, enter the key and model ID, then select **Save API settings**. For a compatible service, enter its HTTPS base URL, such as `https://your-provider.example/v1`. Code Hands AI sends bearer authentication to the service's `/chat/completions` endpoint. Providers that use a different protocol need their own adapter.
2. Click **Test** to send one small, potentially billable request. Saving the key and checking readiness make no model calls. Choose the provider under **Ask with** for interviews and **Build it**.
3. To run a workflow with that service, open **Models** in its workspace. Add the exact model ID and prices, choose `deepseek`, `openai` or `compatible`, and select that model in the workflow box. The catalog's provider determines where the request goes. Changing the interview provider leaves existing workflows unchanged.

The console encrypts the saved keys, the Anthropic one too, in its local vault outside Git. The owner can remove a saved key in AI settings. Protect the data folder, which also holds the local vault key unless you supply `JIFFY_VAULT_KEY`.

For server configuration, set the key from the table before startup. Environment keys take precedence over saved keys. Use the matching `_MODEL` and `_BASE_URL` variables for server defaults, for example `COMPATIBLE_MODEL` and `COMPATIBLE_BASE_URL`. A custom endpoint and key must be supplied together. Only use a provider you trust with the prompts and files you send.

**Codex users** can leave the API key fields empty. Code Hands AI checks `PATH`, and then the registered OpenAI VS Code extension on Windows or the ChatGPT app on a Mac. A blank Codex model or `default` uses the CLI's configured model.

See the [DeepSeek API guide](https://api-docs.deepseek.com/) and the [OpenAI Chat Completions reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) for request formats.

## The desktop app (Windows)

`Code Hands AI.exe` runs the console, API, workers and schedules on one machine, with no source checkout and no `pnpm`. It starts on a Projects screen where you pick or create the folder (its own git repository) that everything is written into. Nothing is committed, pushed or made live without a click from you.

```bash
pnpm desktop:package   # builds apps/desktop/.build/out/Code Hands AI-win32-x64
pnpm desktop:verify    # drives the packaged app with stand-ins, nothing paid, nothing real
```

Details, the data folder and "start with Windows": [docs/desktop.md](docs/desktop.md).

## Ready-made workflows

`blueprints/` holds tested workflows by business type, among them order intake, invoice matching, support ticket triage, lead qualifying and document intake. Ask AI starts from the closest one, so the canvas is a working workflow from the first minute. See [docs/blueprints.md](docs/blueprints.md).

## Check test results without extra model calls

**Run a test** starts one workflow run. The previous **Check determinism (3x)** button started three runs and could triple the model cost for the same sample.

After a test finishes, Code Hands AI compares the recorded path, box outputs and final output with the most recent completed test in the same workspace for the same workflow, input, deployment version and label. The comparison reads stored results and makes **zero additional model calls**. The first matching test establishes a baseline. A match describes those two runs and cannot guarantee future results.

Use **Run it again** only when you want one more execution. Real models can charge for every call, including retries and multiple steps within a single run. Tests recorded before this update do not carry the new test marker, so they cannot serve as baselines.

## What is in this repository

| Folder | What it is |
| --- | --- |
| `packages/core` | The workflow file format, the component contract, events |
| `packages/runtime` | The compiler, the harness, the call broker, the LangGraph graph |
| `packages/components` | The shared library of boxes (triggers, routes, agents, decisions, reviews, actions, the long-running agent) |
| `packages/services` | Runs, prompts, budgets, policy, accounts, tests, ingress |
| `packages/quality` | Judges, proposals, failure clusters, alerts, schedules |
| `packages/builder`, `packages/ai-providers` | Ask AI, file generation, Build it, Claude Code, Codex, Anthropic, DeepSeek, OpenAI and compatible APIs |
| `packages/blueprints`, `packages/documents` | The ready-made workflow library and its search; reading attached documents |
| `packages/adapters`, `packages/connectors`, `packages/ports` | The real implementations, the connections (mail, REST, SQL, CRM, ERP, MCP, Slack, WhatsApp), and the interfaces between them |
| `apps/console` | The web console and its server |
| `apps/control-api` | The control API and the server wiring |
| `apps/desktop` | The Windows app |
| `apps/web` | The same app in one browser tab, without a server |
| `apps/observe` | Observability: traces of AI agents built anywhere. A Cloudflare Worker with its own database and page |
| `site` | The website codehandsai.com, plain files with no build |
| `blueprints/` | The ready-made workflows |
| `clients/` | Client workflows and components, written by the builder. Git ignores everything here except the samples `demo-shop/northwind-supplies` and `demo-shop/expense-claims` |
| `docs/` | The documentation, with an index in [docs/README.md](docs/README.md) |

The full map, including where to find a prompt, a run event, a secret or a cost, is section 3 of [architecture.md](architecture.md).

## An honest status

Be clear about what has and has not been proven.

- **Built and tested against stand-ins.** The whole system works against a fake model, a fake ERP, fake mail, a fake coding agent and an embedded Postgres. There are 249 test files. CI has six jobs: a scan for committed keys; types, layers and tests; the Docker image build; a real Postgres 16 for migrations, races, the load test and a backup restore; the compose stack with a workflow run through it; and the whole test suite on real Postgres under a normal user. Of the scan, the last two and the load test no CI run is known yet.
- **Never called for real by any test:** Claude Code, Codex, Anthropic and OpenAI models, Gmail, HubSpot, Odoo, Business Central, Slack, WhatsApp, SMTP, GitHub and Google sign-in.
- **Tried once, on one Windows PC:** a real Postgres 18 (row level security, a restart while a run waits, a backup restored onto an empty server, the load test with a killed worker), and the packaged desktop app, driven with stand-ins.
- **Known gaps, in short:** A client's own component code runs in a process of its own, away from the server's files and secrets, but it can reach the network and this is no defence against hostile code, so read the diff before you accept it. That has run on Windows only. Nobody has started this version from its Docker image, upgraded a real server with it, or put it behind a real domain. Two-step sign-in has not met a real authenticator app. Gmail polling has never read a real mailbox, and no review notice has been sent through a real mail server or Slack. A hosted stack runs workflows and takes reviews, but building happens on your own machine. How good Build it is with a real AI has not been measured. Recorded runs hide the emails, numbers and keys they recognise, and miss some. There is no OpenTelemetry and no outside security review.

The dated, complete table is section 16 of [architecture.md](architecture.md#16-real-stubbed-or-untried). Before real use: change the first password, sign in the providers and connect real systems.

## Read next

| You want to | Read |
| --- | --- |
| Understand why each part exists | [docs/why.md](docs/why.md) |
| See how it is built and where code is created | [architecture.md](architecture.md) |
| Find any other document | [docs/README.md](docs/README.md) |
| Add a box, tool, connector or workflow | [docs/extending.md](docs/extending.md) |
| Deploy for a client | [docs/deploy.md](docs/deploy.md) |

## Licence

[Apache-2.0](LICENSE).
