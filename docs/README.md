# Code Hands AI documentation

Everything in this folder, grouped by what you want to do. If you are new, read the first three rows in order.

## Start here

| Read | You get |
| --- | --- |
| [../README.md](../README.md) | What Code Hands AI is, the five-minute run, the map of the repository |
| [why.md](why.md) | **Why every technique in an agentic AI system exists**, in plain words, with one running story. Read this to understand the ideas before the code |
| [../architecture.md](../architecture.md) | How the whole system works: flows, structure, when and where code is created, prompts, models, observability, security, cost, deployments, and a table of what is real, stubbed or untried |

## Use it

| Read | You get |
| --- | --- |
| [demo.md](demo.md) | A script for showing it to somebody in fifteen minutes |
| [console.md](console.md) | The local web console: every screen and what it is for |
| [../apps/web](../apps/web/README.md) | The version that runs in one browser tab, at app.codehandsai.com: how it works and what it leaves out |
| [../apps/observe](../apps/observe/README.md) | Observability for agents built anywhere: the trace format, the storage, the public routes and how to publish it |
| [desktop.md](desktop.md) | The Windows desktop app: projects, data folder, start with Windows |
| [builder.md](builder.md) | Ask AI, the interview, generated files, Build it, Accept |
| [blueprints.md](blueprints.md) | The ready-made workflows and how to start from one |

## Understand a part in depth

| Read | You get |
| --- | --- |
| [receipt-test.md](receipt-test.md) | The test on the website: one AI, one receipt, ten answers, and how to repeat it |
| [quality.md](quality.md) | Test sets, judges, calibration, prompt proposals, failure clusters, alerts |
| [knowledge.md](knowledge.md) | Answering from your own documents: how they are cut, searched by words and by meaning, and compared |
| [assistants.md](assistants.md) | A chat that answers from your documents, tables and tools: its settings, how a turn becomes a run, handover to a person |
| [external-api.md](external-api.md) | Keys for other products and the routes a shop, a portal or a help widget's server calls with them |
| [connectors.md](connectors.md) | Connections: Gmail, SMTP for sending, REST, SQL, HubSpot, Odoo, Business Central, MCP, answering reviews from email or Slack |
| [long-running.md](long-running.md) | The long-running agent: plan, checkpoint, hand off, stop on a budget |
| [accounts.md](accounts.md) | People, roles, client workspaces, invitations |

## Run it for a client

| Read | You get |
| --- | --- |
| [deploy.md](deploy.md) | Docker Compose, environments, backups, running it in a client's own cloud |
| [runbook.md](runbook.md) | Something is wrong on a server: what to look at and what to do |
| [api.md](api.md) | The control API, by screen |
| [operate-screens.md](operate-screens.md) | The Operate screens: Runs, Review, Tests, Deployments, Schedules, Alerts, Cost, Judges, Models, Memory |

## Change it

| Read | You get |
| --- | --- |
| [extending.md](extending.md) | Add a component, tool, adapter, connection kind, trigger or workflow |
| [design-system.md](design-system.md) | The console's design system and the `#/design` page |

## Reviews and background

| Read | You get |
| --- | --- |
| [review.md](review.md) | A "fresh eyes" code review: 40-odd findings, most fixed and proved by tests |
| [spikes.md](spikes.md) | What was checked about LangGraph and the queue |
| [open-source.md](open-source.md) | Open source projects studied and what was taken from them |
| [reading.md](reading.md) | A reading list of links, checked on 15 November 2026 |
| [architecture.md](architecture.md) | The earlier design document. Section 17 of the root `architecture.md` lists where it differs from what was built |

## Documents, assistants and keys: where each part works

| Part | Desktop app | Browser version with no server | API process |
| --- | --- | --- | --- |
| Collections of documents, search, versions, test bench ([knowledge.md](knowledge.md)) | Yes | The same code runs in the tab. The parts added with assistants (versions, test bench, who may search) were not tried in a browser | Yes |
| Assistants and conversations ([assistants.md](assistants.md)) | Yes | The same code runs in the tab. Not tried in a browser by the tests | Yes. With `DATABASE_URL` set a worker process has to run |
| Keys and routes for other products ([external-api.md](external-api.md)) | Only for a program on the same computer | No: another product has no address to call | Yes. This is where they are meant to run |
| Ask AI decides on documents, an assistant and routes ([builder.md](builder.md)) | Yes | Not tried | Through the console it serves |

Everything in this table was tested with stand-in and scripted models and the embedded database. No screen of it was
opened in a browser by a test, and no real model was asked.
