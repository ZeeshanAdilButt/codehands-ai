# Reading list

Status: checked 2026-11-15; every link here returned a page that day. Open-source projects are in [open-source.md](open-source.md).

Each entry says why it is worth your time and what we take from it for our platform. Start with section 1, then read in the order of what we build next.

## 1. The builder's mindset

How we should think, before any tool choice.

1. **Start with the simplest thing that works.** Most business problems need a fixed workflow with a few model calls, not an autonomous agent. Add autonomy only where a fixed path fails. [Building effective agents, Anthropic](https://www.anthropic.com/engineering/building-effective-agents) is the clearest statement of this, with the five workflow patterns (chain, route, parallel, orchestrator and workers, evaluator and optimiser). Every block on our canvas maps to one of them.
2. **Own your prompts, your context and your control flow.** Frameworks that hide these make you slow when something breaks in production. [12-factor agents](https://github.com/humanlayer/12-factor-agents) is the short list; read all twelve.
3. **Look at the data before you build a metric.** Read 50 real failed runs, write down why each failed, group them, fix the biggest group. Only then automate the check. [Hamel Husain, A field guide to rapidly improving AI products](https://hamel.dev/blog/posts/field-guide/) and [Your AI product needs evals](https://hamel.dev/blog/posts/evals/). This is why our Review screen and failure clustering matter more than any dashboard.
4. **Context is the product.** What the model sees decides what it does. Keep it small, relevant and stable. [Effective context engineering for AI agents, Anthropic](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents), [Context engineering lessons from building Manus](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus), [Lance Martin on context engineering](https://rlancemartin.github.io/2025/06/23/context_engineering/).
5. **Tools are an interface for a model, not for a developer.** Clear names, few parameters, helpful errors, outputs that are short and useful. [Writing effective tools for agents, Anthropic](https://www.anthropic.com/engineering/writing-tools-for-agents) and the SWE-agent paper (section 6).
6. **Bet on models getting better; do not over-engineer around today's weaknesses.** Build the harness, data and evals that stay useful as models improve. [The Bitter Lesson, Rich Sutton](http://www.incompleteideas.net/IncIdeas/BitterLesson.html).
7. **Do the first ones by hand.** For an agency, the first clients' systems are built with lots of manual work; the platform grows from what repeats. [Do things that don't scale, Paul Graham](https://paulgraham.com/ds.html).

What this means for us: our IP is not a framework. It is the **harness, the test sets, the reviewed data and the library of proven components** per kind of business. Models will change; those stay.

## 2. Agent design patterns

| Read | Why | What we take |
| --- | --- | --- |
| [Building effective agents, Anthropic](https://www.anthropic.com/engineering/building-effective-agents) | The base vocabulary | The five patterns as our block types |
| [A practical guide to building agents, OpenAI (PDF)](https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf) | Business-focused, with guardrails and when to use one agent vs many | Their guardrail layers for our policy engine |
| [Agents, Chip Huyen](https://huyenchip.com/2025/01/07/agents.html) | Planning, tool choice and failure modes, carefully explained | The list of agent failure kinds for our failure clustering |
| [LLM powered autonomous agents, Lilian Weng](https://lilianweng.github.io/posts/2023-06-23-agent/) | The classic overview: planning, memory, tools | Background |
| [Patterns for building LLM-based systems, Eugene Yan](https://eugeneyan.com/writing/llm-patterns/) | Evals, retrieval, guardrails, caching, user feedback as patterns | Feedback collection designs for the Review screen |
| [Don't build multi-agents, Cognition](https://cognition.ai/blog/dont-build-multi-agents) | Why parallel agents that do not share context break | Keep one writer per piece of state; sub-agents return summaries |
| [How we built our multi-agent research system, Anthropic](https://www.anthropic.com/engineering/multi-agent-research-system) | The other side: when many agents help, and what it costs | When to allow a fan-out of agents, and budgets for it |

## 3. Long-horizon agents

The core of what you want: agents that work for hours or days and still finish well.

| Read | Why | What we take |
| --- | --- | --- |
| [Effective harnesses for long-running agents, Anthropic](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents) | How to keep an agent productive across many context windows | An initialiser step, a progress file, small steps with a commit each, tests as the definition of done |
| [Building agents with the Claude Agent SDK, Anthropic](https://www.anthropic.com/engineering/building-agents-with-the-claude-agent-sdk) | The loop: gather context, act, verify, repeat | The "verify" step as a first-class block, not an afterthought |
| [Claude Code best practices, Anthropic](https://www.anthropic.com/engineering/claude-code-best-practices) | Plan first, small steps, tests, sub-agents for research | How our Code change workflow should be shaped |
| [Harness engineering, OpenAI](https://openai.com/index/harness-engineering/) | Building a product mostly written by coding agents | The repo, docs and checks are the harness; make the codebase readable for agents |
| [Deep agents, LangChain](https://blog.langchain.com/deep-agents/) | Planning tool, file system, sub-agents, detailed prompt | The four parts of a long-running agent on LangGraph |
| [Code execution with MCP, Anthropic](https://www.anthropic.com/engineering/code-execution-with-mcp) | Agents write code that calls tools instead of calling each tool one by one | Fewer tokens and steps for data-heavy boxes |
| [Measuring AI ability to complete long tasks, METR](https://metr.org/blog/2025-03-19-measuring-ai-ability-to-complete-long-tasks/) | How long a task agents can finish, and how fast that grows | Plan for agents taking on longer boxes each year; design boxes to grow |

The long-horizon rules, from all of these:

1. Write the plan down outside the context window and update it as you go.
2. Keep a progress log that a fresh agent can read to continue.
3. Work in small steps, each one checked and saved (a commit, a checkpoint).
4. Define "done" by something that can be checked: tests, a schema, a person's approval.
5. Give sub-agents a fresh context and take back only a summary.
6. Compact or reset context before it fills up, keeping the plan and the progress log.
7. Budgets and stop conditions on every loop.
8. Make pausing for a person a normal state that can last days.

Our platform should give every workflow these for free in the harness.

## 4. Evals and quality

| Read | Why | What we take |
| --- | --- | --- |
| [Your AI product needs evals, Hamel Husain](https://hamel.dev/blog/posts/evals/) | Three levels of evals: unit checks, human and model review, A/B in production | Our Tests screen levels |
| [Creating an LLM-as-a-judge that drives business results, Hamel Husain](https://hamel.dev/blog/posts/llm-judge/) | How to build a judge that agrees with a domain expert | Judge calibration against reviewed runs |
| [Demystifying evals for AI agents, Anthropic](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) | Evals for multi-step agents: tasks, graders, transcripts | Scoring whole runs, not only outputs |
| [Who validates the validators? (paper)](https://arxiv.org/abs/2404.12272) | Criteria for judging change as you look at more outputs | Let reviewers refine checks over time; version the checks |
| [τ-bench (paper)](https://arxiv.org/abs/2406.12045) | Agents with tools talking to simulated users, scored on database end state, run many times | Score by the state the agent left behind, and measure consistency over repeated runs, not one pass |
| [SWE-bench (paper)](https://arxiv.org/abs/2310.06770) | Real GitHub issues with tests as the grader | Tests as ground truth for our code workflows |

## 5. Reasoning, reflection and learning loops

| Read | Why | What we take |
| --- | --- | --- |
| [ReAct (paper)](https://arxiv.org/abs/2210.03629) | Think, act, observe, repeat | The basic agent loop inside our Agent block |
| [Reflexion (paper)](https://arxiv.org/abs/2303.11366) | The agent writes what went wrong and uses it next try | Our "retry with feedback", and saving lessons as memory proposals |
| [Voyager (paper)](https://arxiv.org/abs/2305.16291) | An agent builds a growing library of skills as code | Our component library, grown by the builder from proven runs |
| [DSPy (paper)](https://arxiv.org/abs/2310.03714) and [dspy.ai](https://dspy.ai/) | Prompts as programs that are compiled and optimised against metrics | The prompt optimiser that proposes better prompts from the test set |
| [MemGPT (paper)](https://arxiv.org/abs/2310.08560) | Memory tiers managed by the agent | Our memory levels |
| [SWE-agent (paper)](https://arxiv.org/abs/2405.15793) | The agent-computer interface matters as much as the model | How we design every tool |

## 6. Systems engineering under it all

These are not about AI, and they decide whether the platform is reliable.

| Read | Why | What we take |
| --- | --- | --- |
| [Understanding Temporal](https://docs.temporal.io/evaluate/understanding-temporal) | What durable execution is and why it exists | The workflow and activity split |
| [How Inngest functions are executed](https://www.inngest.com/docs/learn/how-functions-are-executed) | Steps, memoised results, replay, in plain words | The same model in a smaller system |
| [Restate durable execution](https://docs.restate.dev/concepts/durable_execution) | The journal idea | Our recorder |
| [LangGraph persistence](https://docs.langchain.com/oss/javascript/langgraph/persistence), [interrupts](https://docs.langchain.com/oss/javascript/langgraph/interrupts), [time travel](https://docs.langchain.com/oss/javascript/langgraph/use-time-travel) | The exact features our phase 0 spike must prove | Checkpoints, pauses, forks |
| [Event sourcing, Martin Fowler](https://martinfowler.com/eaaDev/EventSourcing.html) | State as a list of events, views built from them | Our event log |
| [Hexagonal architecture, Alistair Cockburn](https://alistair.cockburn.us/hexagonal-architecture/) | Ports and adapters | Our code layers |
| [Designing robust APIs with idempotency, Stripe](https://stripe.com/blog/idempotency) | Safe retries for anything that writes | Idempotency keys on every Action |
| [Monitoring distributed systems, Google SRE book](https://sre.google/sre-book/monitoring-distributed-systems/) | The four golden signals, alerting on symptoms | Our rollups and alerts |
| [OpenTelemetry GenAI conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/) | The standard names for model call traces | Our trace fields |
| [Model Context Protocol](https://modelcontextprotocol.io/) | The tool standard | Our tool catalogue |

## 7. Product docs worth reading closely

| Read | What to look at |
| --- | --- |
| [Langfuse prompt management](https://langfuse.com/docs/prompt-management/overview) | Versions, labels, linking prompts to traces |
| [promptfoo docs](https://www.promptfoo.dev/docs/intro/) | Test case format, assertions, comparison view |
| [Nango docs](https://docs.nango.dev/) | How connections, auth and per-customer credentials are modelled |
| [Activepieces docs](https://www.activepieces.com/docs) | How a "piece" (connector) is built, versioned and published |
| [React Flow](https://reactflow.dev/) | Custom nodes, ports and edges for the real canvas |

## 8. Keep up

- [Simon Willison on AI agents](https://simonwillison.net/tags/ai-agents/): practical, sceptical, daily. Good for noticing new tools early.
- [Anthropic engineering blog](https://www.anthropic.com/engineering): most of section 3 came from here.

## Suggested order

1. Building effective agents, then 12-factor agents. (One evening.)
2. Hamel Husain's field guide and evals post. (One evening.)
3. The three long-horizon Anthropic articles and Deep agents. (One evening.)
4. Understanding Temporal and the LangGraph persistence pages, before the phase 0 spike.
5. Skim the Windmill, Activepieces and Langfuse docs, before we build the component library and tuning store.
6. Papers when a specific piece is being built.
