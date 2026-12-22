# What to learn from open source

Status: research notes, checked 2026-11-15. Every repo link and licence below was looked up on GitHub by script that day. Read [reading.md](reading.md) for articles and papers, and [architecture.md](architecture.md) for our design.

How to read this: each section is one part of our platform. For each project there is the link, its licence, and **the idea we take**. "Use" means we could depend on it. "Learn" means we read its code and docs and build our own version, because it does not fit or its licence does not allow it in a product we sell.

A note on licences: MIT and Apache-2.0 are safe to depend on. Projects marked "own licence" use a custom, source-available or mixed licence (for example an enterprise folder under a separate licence, or a "fair code" licence that forbids offering it as a service). Learn from those freely; read the licence before shipping them inside a client system.

## 1. The engine: durable execution

The hardest problem in long-running agents is not the model. It is surviving crashes, deploys and three-day waits without losing or repeating work.

| Project | Licence | Verdict | The idea we take |
| --- | --- | --- | --- |
| [LangGraph JS](https://github.com/langchain-ai/langgraphjs) | MIT | Use | Graph of nodes over shared state, checkpointer after every step, `interrupt()` for people, forking from a checkpoint ("time travel"). Our compiler targets it. |
| [Temporal](https://github.com/temporalio/temporal) | MIT | Learn now, maybe use later | **Workflow vs activity split**: deterministic orchestration code, side effects only in activities, full event history per run, replay to rebuild state. Our event log and "every outside call is recorded" come straight from this. Also: workflow versioning for runs in flight. |
| [Restate](https://github.com/restatedev/restate) | own licence | Learn | A journal of every step's result, so a retried step returns the recorded answer instead of calling again. Same idea as our recorder, in a very small design. |
| [DBOS Transact TS](https://github.com/dbos-inc/dbos-transact-ts) | MIT | Learn, maybe use | Durable workflows using **only Postgres**, no extra server. Proof that our "Postgres first" plan is realistic. Read how it checkpoints steps in tables. |
| [Inngest](https://github.com/inngest/inngest) | own licence | Learn | `step.run`, `step.waitForEvent`, `step.sleep` as the whole API. Concurrency and throttling keys per tenant. Good model for our queue limits. |
| [Hatchet](https://github.com/hatchet-dev/hatchet) | MIT | Learn | Postgres-backed task queue with fair scheduling across tenants and per-key concurrency. Read it before writing our run queue. |
| [Trigger.dev](https://github.com/triggerdotdev/trigger.dev) | Apache-2.0 | Learn | Versioned deploys where **runs stay on the version they started on**, exactly our bundle pinning. Also their run dashboard. |
| [pg-boss](https://github.com/timgit/pg-boss) | MIT | Use | A job queue in Postgres for Node. Likely our first run queue. |
| [Graphile Worker](https://github.com/graphile/worker) | MIT | Use (alternative) | Same job, very fast, uses Postgres LISTEN/NOTIFY. Pick one of the two after a test. |

## 2. The builder: canvas, workflow file, nodes

| Project | Licence | Verdict | The idea we take |
| --- | --- | --- | --- |
| [xyflow (React Flow)](https://github.com/xyflow/xyflow) | MIT | Use | The canvas for the real console: nodes, ports, edges, zoom. What ScaleDojo and most builders use. |
| [n8n](https://github.com/n8n-io/n8n) | own licence | Learn | **Node definition files**: each node declares its parameters and the UI form is generated from them. Credentials kept separate from nodes. Execution data per node. Very close to our component contract. |
| [Activepieces](https://github.com/activepieces/activepieces) | own licence | Learn | **"Pieces"**: each connector is its own small TypeScript package with typed actions and triggers, versioned and published separately. The best model for our component library and how a library component is versioned and pinned. |
| [Sim](https://github.com/simstudioai/sim) | Apache-2.0 | Learn | Open-source visual agent workflow builder in TypeScript. Closest to what we are building; study its block types, how a block's config becomes code, and its run logs. |
| [Dify](https://github.com/langgenius/dify) | own licence | Learn | Workflow canvas plus prompt IDE plus knowledge base plus logs in one product. Good for seeing how a whole "agent platform" UI hangs together, and what feels heavy. |
| [Windmill](https://github.com/windmill-labs/windmill) | own licence | Learn | **Every step is a real script file**, flows are a JSON spec (OpenFlow), and the UI and git stay in sync both ways. The closest existing answer to your "every box is a file, the UI is on top" idea. Study its git sync. |
| [Kestra](https://github.com/kestra-io/kestra) | Apache-2.0 | Learn | Flows are YAML, the UI edits the YAML, plugins are typed. Proof that "yaml is the truth, UI is a view" works at scale. |
| [Mastra](https://github.com/mastra-ai/mastra) | own licence | Learn | TypeScript agent framework with workflows, memory, evals and a local dev studio. Good reference for a TypeScript developer experience. |
| [Rivet](https://github.com/Ironclad/rivet) | MIT | Learn | Visual prompt graph editor from a legal-tech company that built it for their own product. Shows the debugging view: see every node's value during a run. |
| [Flowise](https://github.com/FlowiseAI/Flowise) | own licence, **archived** | Skip | Was popular; the repo is now archived. Do not build on it. |

## 3. Components, contracts and structured output

| Project | Licence | Verdict | The idea we take |
| --- | --- | --- | --- |
| [Zod](https://github.com/colinhacks/zod) | MIT | Use | One schema gives the TypeScript type, the run-time check, JSON schema for the model and the UI form. Our contracts and DTOs. |
| [Vercel AI SDK](https://github.com/vercel/ai) | own licence | Use, check licence | Typed tool calls and structured output from Zod across providers. Could sit inside our model gateway adapter. |
| [Pydantic AI](https://github.com/pydantic/pydantic-ai) | MIT | Learn | Typed agent results, dependency injection of connections into tools (the same as our `ctx`), and validation retries that send the error back to the model. Our "retry with feedback" in a clean form. |
| [DSPy](https://github.com/stanfordnlp/dspy) | MIT | Learn | **Signatures** (typed input and output for a model call) and **optimisers** that improve prompts automatically against a scored test set. Long term this is how our test sets improve prompts by themselves. |
| [OpenAI Agents SDK (JS)](https://github.com/openai/openai-agents-js) | MIT | Learn | Handoffs between agents, guardrails that run beside the agent, built-in tracing. |
| [Claude Agent SDK (TS)](https://github.com/anthropics/claude-agent-sdk-typescript) | Anthropic terms | Use for coding agents | The harness behind Claude Code as a library: tools, sub-agents, context compaction, permissions. Our builder and coding workflows can run on it. |
| [Deep Agents JS](https://github.com/langchain-ai/deepagentsjs) | MIT | Learn | Long-horizon pattern on LangGraph: a planning tool, a virtual file system for notes, sub-agents with their own context. Read it before we build long coding workflows. |

## 4. Prompts, versions and tuning

| Project | Licence | Verdict | The idea we take |
| --- | --- | --- | --- |
| [Langfuse](https://github.com/langfuse/langfuse) | own licence (MIT core) | Learn, maybe use | **Prompt management**: prompts by name, numbered versions, labels like `production` that you move to deploy or roll back, and every trace linked to the prompt version used. Our tuning store copies this model exactly. Also datasets and scores. |
| [Agenta](https://github.com/Agenta-AI/agenta) | own licence | Learn | Prompt playground that compares variants side by side on a test set, then deploys one to an environment. Good UI reference for our Compare screen. |
| [Unleash](https://github.com/Unleash/unleash) | AGPL-3.0 | Learn | Gradual rollout, per-tenant targeting, kill switch. Our "1 run in 10" and per-customer variants are feature flags. |
| [OpenFeature spec](https://github.com/open-feature/spec) | Apache-2.0 | Learn | A standard interface for flags, so the rollout logic is not tied to one tool. |
| [Argo Rollouts](https://github.com/argoproj/argo-rollouts) | Apache-2.0 | Learn | Canary releases with **automatic analysis**: promote if metrics hold, roll back if they drop. Our "roll back by itself if success drops 5 points". |

## 5. Observability, evals and replay

| Project | Licence | Verdict | The idea we take |
| --- | --- | --- | --- |
| [Langfuse](https://github.com/langfuse/langfuse) | own licence (MIT core) | Learn | Traces, sessions, scores from people and from model judges, datasets built from real traces. |
| [Arize Phoenix](https://github.com/Arize-ai/phoenix) | own licence | Learn | Tracing on OpenTelemetry, eval runs, finding clusters of failing cases. |
| [Opik](https://github.com/comet-ml/opik) | Apache-2.0 | Learn, maybe use | Tracing, evals and prompt optimisation under a permissive licence. If we ever embed a tracing UI, this is the safest one. |
| [OpenLLMetry](https://github.com/traceloop/openllmetry) | Apache-2.0 | Use | OpenTelemetry instrumentation for model calls. Our traces should follow the OpenTelemetry GenAI conventions so any tool can read them. |
| [promptfoo](https://github.com/promptfoo/promptfoo) | MIT | Use | Test cases in YAML, assertions, side-by-side comparison of prompts and models, red-teaming, runs in CI. Our `tests/cases.yaml` format can borrow from it. |
| [Inspect AI](https://github.com/UKGovernmentBEIS/inspect_ai) | MIT | Learn | Evals for **agents**, not single calls: tasks, solvers, scorers, sandboxed tools, full transcripts. The right shape for scoring long multi-step runs. |
| [DeepEval](https://github.com/confident-ai/deepeval) | Apache-2.0 | Learn | Eval metrics as unit tests. Ideas for ready-made checks. |
| [Ragas](https://github.com/vibrantlabsai/ragas) | Apache-2.0 | Learn | Metrics for search quality (did we fetch the right things, did the answer use them). For our Search tool. |

## 6. Models and the gateway

| Project | Licence | Verdict | The idea we take |
| --- | --- | --- | --- |
| [LiteLLM](https://github.com/BerriAI/litellm) | own licence (MIT core) | Learn, maybe use | One API for 100+ providers, fallbacks, budgets per key and per team, cost tracking. Our Models screen behind the scenes. |
| [Portkey Gateway](https://github.com/Portkey-AI/gateway) | MIT | Learn | A small, fast gateway with retries, fallbacks and load balancing as config. Slower updates lately (last push May 2026). |

## 7. Connections and tools

| Project | Licence | Verdict | The idea we take |
| --- | --- | --- | --- |
| [Model Context Protocol](https://github.com/modelcontextprotocol/modelcontextprotocol) | own licence (open spec) | Use | The standard way to expose tools to agents. Our tools should be callable as MCP, and we should be able to plug in any MCP server as a tool. |
| [Nango](https://github.com/NangoHQ/nango) | own licence | Learn | **Connections as a product**: OAuth flows, token refresh, per-customer credentials, sync jobs, for hundreds of APIs. Our connection factory and Connections screen should feel like this. |
| [Infisical](https://github.com/Infisical/infisical) | own licence | Learn, maybe use | Secrets per environment, rotation, audit. A self-hosted vault option for clients who will not use a cloud secret manager. |

## 8. Documents and search

| Project | Licence | Verdict | The idea we take |
| --- | --- | --- | --- |
| [Docling](https://github.com/docling-project/docling) | MIT | Use | PDF, Word, Excel and scans to structured text with tables and layout kept. Our "convert attachments to text" tool. |
| [Marker](https://github.com/datalab-to/marker) | Apache-2.0 code, model weights under their own licence | Learn | Very good PDF to markdown; check the weights licence before commercial use. |
| [Unstructured](https://github.com/Unstructured-IO/unstructured) | Apache-2.0 | Learn | Splitting documents into typed elements (title, table, list) before extraction. |
| [pgvector](https://github.com/pgvector/pgvector) | PostgreSQL licence (permissive) | Use | Same-meaning search inside Postgres. No separate vector database at first. |
| [ParadeDB](https://github.com/paradedb/paradedb) | AGPL-3.0 | Learn | Proper keyword search (BM25) inside Postgres, to sit beside trigram and vector search. |

## 9. Memory and learning

| Project | Licence | Verdict | The idea we take |
| --- | --- | --- | --- |
| [Letta (MemGPT)](https://github.com/letta-ai/letta) | Apache-2.0 | Learn | Memory in tiers: what is in the prompt now, what can be searched, what is archived. The agent edits its own memory through tools. Our three memory levels plus "agent may save notes". |
| [Mem0](https://github.com/mem0ai/mem0) | Apache-2.0 | Learn | Pulls facts out of conversations, merges duplicates, updates old facts. The "proposed memory" step on our Memory screen. |
| [Graphiti](https://github.com/getzep/graphiti) | Apache-2.0 | Learn | Facts with **time**: when a fact became true and when it stopped. Customers change price lists; our memories need valid-from and valid-to. |

## 10. People in the loop

| Project | Licence | Verdict | The idea we take |
| --- | --- | --- | --- |
| [12-factor agents](https://github.com/humanlayer/12-factor-agents) | own licence | Read | The best short list of principles for production agents: own your prompts, own your context, small focused agents, pause and resume as a normal state, humans as a tool call. Most of our design agrees with it. |
| [HumanLayer](https://github.com/humanlayer/humanlayer) | Apache-2.0 | Learn | Approvals as a function call that can reach a person over Slack or email and come back with an answer. Our Review block could reach people outside the console the same way. |

## 11. Guardrails

| Project | Licence | Verdict | The idea we take |
| --- | --- | --- | --- |
| [Guardrails AI](https://github.com/guardrails-ai/guardrails) | Apache-2.0 | Learn | Validators that check output and fix or reject it. Our Check stage in the harness. |
| [NeMo Guardrails](https://github.com/NVIDIA-NeMo/Guardrails) | own licence | Learn | Rules that run before and after the model, for topics, safety and tool use. Ideas for a policy layer. |

## 12. Coding agents (the builder and code workflows)

| Project | Licence | Verdict | The idea we take |
| --- | --- | --- | --- |
| [OpenHands](https://github.com/OpenHands/OpenHands) | MIT | Learn | An open coding agent platform: event stream of actions and observations, sandboxed runtime, many agents on one system. Very close to our event log idea for code workflows. |
| [SWE-agent](https://github.com/SWE-agent/SWE-agent) | MIT | Learn | **Agent-computer interface**: tools designed for the model (file viewer with line numbers, search, edit with lint check) matter more than the model. Applies to every tool we build. |
| [Aider](https://github.com/Aider-AI/aider) | Apache-2.0 | Learn | Repo map (a short summary of the whole codebase given to the model) and edit formats. Our builder should give the agent a component map the same way. Slower updates lately (last push May 2026). |
| [E2B](https://github.com/e2b-dev/E2B) | Apache-2.0 | Learn, maybe use | Sandboxes for running AI-written code safely. Where the builder and Code steps run when not on a Code Hands runner. |

## 13. Multi-agent frameworks (read, mostly do not use)

| Project | Licence | Verdict | The idea we take |
| --- | --- | --- | --- |
| [AutoGen](https://github.com/microsoft/autogen) | mixed (code MIT, docs CC-BY-4.0) | Learn | Agents talking in a group chat. Useful to read, but free conversation between agents is hard to test. We prefer explicit graphs. |
| [CrewAI](https://github.com/crewAIInc/crewAI) | MIT | Learn | Roles, tasks and crews. Nice vocabulary for clients; less control than we need. |

## The ideas that matter most, in one list

1. **Workflow and activity split** (Temporal): orchestration is deterministic; every side effect is a recorded step. This is what makes replay, resume and rerun possible.
2. **Journal every step result** (Restate, DBOS): a retried step returns its recorded answer.
3. **Runs stay on their version** (Trigger.dev, Temporal versioning): our bundle pinning.
4. **Pieces as packages** (Activepieces): every library component is its own versioned package; workflows pin versions.
5. **Script files plus a flow spec, synced with git both ways** (Windmill, Kestra): our component folders plus `workflow.yaml`.
6. **Prompt labels** (Langfuse): `live` is a label you move; every trace knows its prompt version.
7. **Signatures and optimisers** (DSPy): typed model calls, and prompts improved against scored test sets.
8. **Evals for whole agent runs** (Inspect AI): score trajectories, not only final answers.
9. **Tools designed for the model** (SWE-agent): the interface of a tool decides how well an agent uses it.
10. **Memory with time** (Graphiti): facts have a start and an end.
11. **Canary with automatic analysis** (Argo Rollouts): promote or roll back from metrics.
12. **Humans as a tool call** (12-factor agents, HumanLayer): asking a person is a normal step, not an exception.

## Components we have not designed yet

These came out of the research. Each is a gap in our current design that long-running systems need.

| Component | Why it matters | Learn from |
| --- | --- | --- |
| **Budgets** | A runaway loop can burn money. Limits per run, per box, per tenant and per day, on tokens, cost, steps and time, with a clear stop event. | LiteLLM budgets, Inngest throttling |
| **Long-horizon working memory** | Agents on long tasks need a plan, a progress file and notes outside the context window, then compaction when the window fills. | Deep Agents JS, Anthropic's long-running harness article, Manus context article |
| **Sub-agent isolation** | A sub-agent gets a fresh context and returns only a summary, so the main agent's context stays clean. | Claude Agent SDK, Anthropic multi-agent research article |
| **Policy engine** | One place for rules such as "never write to the ERP above 10,000 without review", applied to every Action, not written into each box. | NeMo Guardrails, Guardrails AI |
| **Agent identity and scoped credentials** | Each box gets only the connections and permissions it needs, and every call says which box made it. | Nango, Infisical, MCP authorisation |
| **Judge calibration** | Model judges drift; check them against human labels regularly, and show how often they agree. | Hamel Husain's judge article, "Who validates the validators" |
| **Prompt optimiser** | Use the test set to suggest better prompts automatically, as a proposal a person approves. | DSPy, Opik |
| **Failure clustering** | Group failed runs by cause so the worst problem is fixed first. | Phoenix, Hamel Husain's error analysis |
| **Workflow versioning for runs in flight** | Patch a running workflow safely, or move waiting runs when the shape fits. | Temporal versioning |
| **External human channels** | Reach reviewers in Slack, email or WhatsApp, not only in the console, with reminders and escalation. | HumanLayer |
| **Tool catalogue as MCP** | Every tool is also an MCP server, so clients' own agents and CLIs can use our tools. | MCP |
| **Data flywheel** | Every reviewed run feeds test sets, memory proposals and prompt proposals automatically. | Langfuse datasets, Opik |
