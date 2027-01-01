# Blueprints

A blueprint is a ready-made, tested workflow for one kind of business problem. It is reusable work: when a new client says "we retype supplier invoices", the builder's interview starts from the invoice blueprint instead of a blank canvas, and most of the work is tuning, not building.

Everything here runs in the demo engine with fakes. No blueprint calls a paid model or a real outside system. Status of each is in the table below; how the pieces work is in [architecture.md](architecture.md). Long tasks are in [long-running.md](long-running.md).

## The library

| Blueprint | For | What it does | Person asked | Test set |
| --- | --- | --- | --- | --- |
| `order-intake` | wholesale, distribution, manufacturing | Emailed purchase orders are read, checked against the ERP and created, or sent to the order desk. The same order in a second email goes to the order desk too | order desk | 10 cases, passing |
| `invoice-matching` | wholesale, manufacturing, construction, retail | Supplier invoices are read and matched to the purchase order and goods received, then posted, or sent to accounts payable (duplicates always held) | accounts payable | 7 cases, passing |
| `support-ticket-triage` | software, e-commerce, services | Support email is sorted, matched to your own documents, and a suggested reply is put on the ticket (never sent). Urgent or unsure goes to senior support first | senior support | 7 cases, passing |
| `lead-qualifying` | software, agencies, b2b services | A web form is checked against the CRM, scored against the ideal customer, filed hot (sales told), nurture, or dropped | none (sales acts on the message) | 6 cases, passing |
| `document-intake` | legal, property, insurance, hr, finance | Contracts and forms become typed records; missing required fields go to the back office | back office | 7 cases, passing |
| `nordline-intake` | wholesale, distribution | The mixed mailbox of a made-up wholesaler. Orders as sheets, PDFs or typed into the email are read, checked line by line against the ERP and booked once. Packing lists are checked too | order desk | 15 cases, passing |
| `wrong-delivery` | wholesale, distribution | From a complaint to a credit note. It asks the customer once for what is missing, waits days for the reply, works out the credit in code | one person, two above 500 | 7 cases, passing |
| `referral-letters` | healthcare | Referral letters are read and compared with themselves, and the sending practice is asked once for what is missing. Office work only: no diagnosis, no medical advice, and no AI says how urgent something is | secretary before a question goes out; a person for the queue and priority of every letter | 11 cases, passing |
| `claim-first-notice` | insurance | A loss reported by email is confirmed, read, laid beside the policy and handed to a motor or home specialist workflow that lists the papers still needed. Then a claim file is opened. It never says anything about cover, fault or money | claims handler for injuries, doubts and repeats | 11 cases, passing |
| `contract-playbook` | legal, insurance, finance, services | Each clause of an incoming contract is held against your own playbook, with the words and the rule beside it. Required topics that no clause is about are named. No legal advice | a lawyer, for every contract | 12 cases, passing |
| `lesson-review` | education, training, publishing | A lesson draft is judged by three judges with the same questions and different eyes. Where they differ is shown and settled by a person, then the author gets a few suggestions | an editor, for every draft | 11 cases, passing |
| `business-customer-file` | banking, payments, leasing | The papers of a new business customer are read, held against each other and the company register, and the owners worked out through other companies and trusts. It opens no account, gives no risk score and is not a compliance product | analyst, and a second person for the unusual files | 14 cases, passing |
| `record-migration` | modernization, software, wholesale | An export of an old system moves to a new one. A long-running agent only proposes what the old fields mean, code converts, and the new system is read back and compared with what was written. The old system is only read | owner of the data, and two people sign | 9 cases, passing |
| `help-center-assistant` | online shops, software, any team with a help center | A chat that answers from help articles, with the passage and the link of each source | the support team, on request and after two answers in a row that found nothing | 7 cases, passing |
| `order-desk-assistant` | wholesale, distribution, suppliers | A chat that reads the order list, answers from the shipping and returns pages, and reads what was agreed with a customer only in that customer's conversations | the order desk lead, on request and for damaged goods or complaints | 11 cases, passing |
| `staff-policy-assistant` | any company | A chat for staff that answers from internal policies and shows the asker no sources | the office manager, on the rules in the blueprint | 7 cases, passing |
| `claim-check` | any company that approves expense claims | A claim is laid beside the rule documents, with the words of each rule quoted. It approves and refuses nothing | the finance lead, for every claim | 4 cases, passing |

Run them:

```bash
pnpm blueprints                      # list
pnpm blueprints search match supplier invoices
pnpm blueprints run                  # every test set, in the demo engine
pnpm blueprints run order-intake
pnpm vitest run tests/blueprints.test.ts
```

## A blueprint is a folder

```
blueprints/invoice-matching/
  blueprint.yaml      title, summary, problem, business types, tags, systems, people in the loop, interview questions
  workflow.yaml       the boxes and arrows (the workflow IR)
  README.md           for a business owner: problem, what it does, where a person is asked, what to connect, what to tune
  components/         boxes this blueprint adds beside the shared library (a blueprint may have none)
  prompts/            first version of each prompt, as <key>.md
  workflows/          optional: small workflows it starts, or that take mail which belongs to no run (see below)
  knowledge/<base>/   first documents of a knowledge base (.md, .txt, .csv, .html); the file name is the id that answers cite
  fixtures/           synthetic inputs (emails, invoices, documents)
  tests/cases.yaml    the test set: input, answers to reviews, what must have happened
  index.ts            code parts: the fake model, the fake outside systems, the components list
```

Shared files:

- `blueprints/index.ts` lists every blueprint. Add yours there.
- `blueprints/_kit.ts` builds fake outside systems: an embedded database seeded with SQL, and a fake REST system that stores what is posted, honours idempotency keys and treats PUT as an upsert. It also has the helpers of a chat blueprint: `chatStart`, `chatModel`, `chatAnswer`, `chatNothing` and `chatTool` (see "A case that is one turn of a chat").
- `blueprints/_sent-mail.ts` is a stand-in mailbox whose answer has the message id that `flow/wait` needs to find a reply.
- `blueprints/_companions.ts` deploys the workflows in `workflows/`. Call `addCompanions` in `setup`. It puts each one on draft, staging and live, because a workflow starts another one on its own label, and it leaves a label alone that has a deployment. The test set runs them only as part of the blueprint's own workflow.

### blueprint.yaml

```yaml
name: invoice-matching            # same as the workflow name
title: Supplier invoice matching against purchase orders
summary: ...                      # two plain sentences for the owner
problem: ...                      # the pain, in the owner's words
business_types: [wholesale, ...]  # search by kind of business
tags: [invoices, ...]
systems:                          # what the client must connect, by connection name
  - { name: purchasing, kind: database (read only), why: ... }
knowledge:                        # optional: documents it answers from, see knowledge.md
  - { name: help-center, title: Help center, why: ... }
people_in_the_loop: [...]
interview: [...]                  # questions the builder asks to tune this blueprint
```

### Collections of documents and chat assistants in blueprint.yaml

A blueprint can say how each collection of documents is cut and searched, who may search it, which questions its test bench starts with, and which chat assistants the workspace gets. All of it is optional. The smallest full sample is `tests/e2e/chat-sample/`.

```yaml
knowledge:
  - name: shop-help                 # the folder knowledge/shop-help/ holds its documents
    title: Shop help pages
    why: the pages the assistant answers from
    settings:                       # only what differs from the defaults, see knowledge.md
      chunk: { by: paragraphs, size: 600, overlap: 0 }
      search: { methods: [keyword, terms], take: 3 }
    settings_why: The pages are short and each paragraph answers one question.   # shown to the owner, changes nothing
    access: { workflows: [chat-sample] }     # only these workflows may search it; left out: every workflow
    questions:                      # first questions of the test bench
      - { question: How long may I take to send a parcel back?, document: returns }
      - { question: Which page is it on?, documents: [returns, opening-hours] }
      - { question: Do you sell boats? }     # no document: nothing answers it, and nothing is the right result
    document_details:               # details of a document, by its id (the file name without its ending)
      returns: { url: "https://shop.example.test/help/returns" }   # the link a customer is shown with the source
  - name: acme-notes
    title: Notes for Acme
    customer: acme                  # belongs to one customer: read only in that customer's conversations
    api: false                      # whether the routes for other products may reach it (optional)
assistants:
  - name: shop-desk
    title: Shop desk
    why: answers the questions of customers in the chat
    # workflow: left out, the assistant runs the blueprint's own workflow, which must start with triggers/chat.
    #           `workflow: assistant-shop-desk` gives it the standard workflow of its own instead.
    settings:                       # the settings of an assistant, see assistants.md. Only what differs from the defaults.
      instructions: You answer customers of the shop. Be short and friendly.
      knowledge: [shop-help]
      customerKnowledge: true       # also read the collections of the customer of the conversation
      show: { customer: quotes }
      handover: { whenAsked: true, to: the shop lead }
```

What the names mean and what is checked:

- `settings` takes `chunk: { by, size, overlap }` and `search: { methods, take, candidates, perDocument, strictness, least, rerank, rerankMode }`, with the same values as the Knowledge screen. A wrong name or value stops the setup and names the blueprint and the collection. `meaning` is not allowed in `methods`: it needs an embedding model, and only a workspace can choose one.
- `access.workflows` must list the workflow the assistant runs (the blueprint's own workflow, or `assistant-<name>`). If it does not, making the assistant is refused.
- A collection with `customer` cannot be named in `knowledge` of an assistant. The assistant reads it through `customerKnowledge: true`.
- `questions` and `document_details` must name documents that are in the folder. Loading the blueprint fails otherwise.

When it is set up (`seedBlueprint`, and the console when a workspace takes a blueprint):

| What | First time | Again |
| --- | --- | --- |
| A collection | made with its settings, access, customer, documents and questions | left as it is: a person may have changed it. No document or question is added twice |
| The prompts of the assistant box (`assistant.answer`, `assistant.open`, `assistant.rewrite`) | first version, labelled live, when the blueprint has an assistant or uses `agents/assistant`: the text from the blueprint's `prompts/` folder, else the one of the platform | by the console: left alone. By `seedBlueprint`: a new version of each prompt the blueprint brings, as for all its prompts |
| An assistant, by `seedBlueprint` | made through the assistant service, after the workflow is live | put back to the blueprint where the title, the workflow or a setting the blueprint names differs. Settings the blueprint does not name stay |
| An assistant, by the console | made once the workflow it names is live in the workspace (a draft is not enough), when a screen moves it to live or at a deploy, never by a test run or a try. Until then it is skipped | left as it is. One that a person removed stays removed |

The console only makes drafts of a blueprint's workflow. So an assistant that runs the blueprint's own workflow (no `workflow` in blueprint.yaml) is not there right after the console took the blueprint. The console says which assistants are waiting and why. When the draft is moved to live on the Deployments screen or in the Playground, it asks for them again (`POST /api/workflows/:name/assistants`), and says what it made. A version made live another way (the API, a script, a rollback) does not ask. Then `POST /api/workflows/:name/assistants` makes them, and so does the next Deploy of a folder. A test run and a try in the Playground make no assistant, neither of the blueprint nor of the folder, because an assistant is something customers or another product can reach: they set up what the run needs to answer, and their answer names each assistant that is waiting and why (`assistantsWaiting`). For a folder, nothing else of the blueprint is set up again by a test, since that was done when the folder was deployed. An assistant with `workflow: assistant-<name>` is there at once, because the assistant service deploys that workflow itself. For that form, `access.workflows` of its collections has to list `assistant-<name>`, and a handover is the one of the standard workflow.

A second workflow made from the same chat blueprint, under another name, gets no assistant of its own: the assistant of that name exists and answers with the first workflow, and the console says so. Add one under Assistants if the second workflow needs it.

An assistant of a blueprint that a person removed from the workspace (under Assistants, or with `DELETE /v1/assistants/:name`) stays removed. The console asks for a blueprint's assistants at every deploy and move to live, and neither makes it again, nor does a test run; `POST /api/workflows/:name/assistants` then names it in `removed`. The console knows it from the audit log of the workspace: the last entry for that name is the removal of an assistant that answered with the same workflow. An assistant of the same name that would answer with another workflow (a folder made from the blueprint has one) is another assistant and is made as usual. To have a removed one back, add an assistant under Assistants. `seedBlueprint`, which sets a workspace up when somebody asks for that, does make a removed assistant again.

Two things to know when `seedBlueprint` is run again: it adds a new version of each prompt the blueprint brings, every time, and it puts an assistant back to what the blueprint names.

### tests/cases.yaml

```yaml
cases:
  - name: a price above the order goes to accounts payable, who approve it
    input: { $file: fixtures/inv-price-up.txt }     # a file is stored and replaced by { filename, contentType, ref }
    answers: [{ decision: approved, by: ap clerk }]  # answers to reviews, in the order they come up
    expect:
      status: finished                               # finished, waiting or failed
      path: [upload, text, read, match, fresh, ok, desk, post]   # boxes that ran, in order (optional)
      outputs: { match.matched: false, post.status: created }    # box.field -> value (optional)
```

A run starts through the real ingress and queue, reviews are answered through the real review path, and the run is compared with the case. A blueprint can replace how a run starts with a `start` hook in `index.ts` (order intake delivers a fixture email through the fake mailbox).

### A case that is one turn of a chat

A blueprint with an assistant starts its cases with `chatStart` from `blueprints/_kit.ts`. The case input is what the customer writes, and the case can check what the customer is shown next to what the client's own people are shown.

```yaml
cases:
  - name: a question the help pages answer comes back with the quote and the link of the page
    input: { message: "How long may I take to send a parcel back?" }   # add `customer: acme` for a conversation of that customer
    expect:
      status: finished
      path: [message, answer, handover]
      outputs: { answer.found: true, answer.cites: [1], answer.handover: null }   # "answer" is the assistant box in workflow.yaml
      customer_view:                       # what viewFor(settings, 'customer', turn) gives
        text: "You can send it back within 30 days [1]."
        sources.0.title: Returns
        sources.0.link: "https://shop.example.test/help/returns"
        sources.1: null                    # null means: not there
        runId: null
      admin_view: { found: true, cites: [1], sources.0.document: returns }
      conversation: { status: open, turns: 2 }

  - name: a follow-up is understood from the message before it
    input: { message: "And on Saturday?", history: ["When is the shop open?"] }
    expect:
      status: finished
      outputs: { answer.question: "When is the shop open on Saturday?" }
      conversation: { turns: 4, said.1.text: "The shop is open from 9 to 17 on weekdays [1]." }

  - name: a customer asks for a person, and the shop lead answers in the conversation
    input: { message: "Can I talk to a person about my order?" }
    answers: [{ decision: approved, by: shop lead, comment: "Hello, this is the shop. Which order is it about?" }]
    expect:
      status: finished
      outputs: { answer.handover.rule: asked }
      customer_view: { handedOver: true, handover: null }
      admin_view: { handover.rule: asked }
      conversation: { turns: 3, said.2.role: person }
```

- `input.message` is this turn. `input.history` lists earlier messages of the customer, oldest first: each is asked as a real turn of the same conversation first, so the scripted model answers those too. `input.customer` is the customer key of the conversation.
- `customer_view`, `admin_view` and `conversation` are maps of `path.to.field` to the value it must have. A number in a path is the place in a list, from 0. `null` means the field is not there, which is how a case says that a customer is not shown something. `conversation` has `status`, `turns`, and `said`: every turn as the customer sees it.
- The views are read after the `answers` of the case were given, so a case with a handover sees the turn of the person.
- `runBlueprintCase` gives both views back as `chat` on its result, for a test that wants to look closer.

The model is a script in `index.ts`. It gets the prompt of the assistant box read back into its parts and says what the model answers:

```ts
import { defineBlueprint } from '@ap/blueprints'
import { chatAnswer, chatModel, chatNothing, chatStart, type ChatScript } from '../_kit.ts'

const script: ChatScript = (turn) => {
  // a follow-up: give the full question as plain words, or nothing to leave the message as typed
  if (turn.kind === 'rewrite') return /saturday/i.test(turn.message) && /shop open/i.test(turn.history) ? 'When is the shop open on Saturday?' : undefined
  // a turn of another assistant: decline it
  if (!turn.collections.includes('shop-help')) return undefined
  if (/talk to a person/i.test(turn.message)) return chatAnswer('I will ask a colleague to help you.', { askedForPerson: true })
  const page = turn.sources.find((s) => /within 30 days/.test(s.text))
  if (/send .*back/i.test(turn.question)) return page ? chatAnswer(`You can send it back within 30 days [${page.n}].`) : chatNothing()
  return undefined
}

export default defineBlueprint(import.meta.url, { fakeModel: chatModel(script), start: chatStart('shop-desk') })
```

- `turn` has `kind` (`answer`, `open` or `rewrite`), `message`, `question` (the full question after a follow-up was rewritten), `history`, `sources` (`{ n, title, text }`, numbered as the model must cite them), `collections` and `tables` the turn may search, `seen` (what tools gave back) and `instructions`.
- `chatAnswer(words, { cites?, found?, askedForPerson?, topic? })` answers. A mark such as `[1]` in the words counts as a cite. `chatNothing()` says that nothing covers the question. `chatTool(name, input)` calls a tool, and what came back is in `turn.seen` at the next step.
- Take the number of a source from `turn.sources`, not from memory: with a customer's own collection the order changes.
- **Decline every turn that is not yours** by giving back nothing. All assistants of a workspace ask with the same prompt keys, and the console and `pnpm blueprints` host every blueprint with one combined stand-in model, so your script is also shown the turns of other blueprints. For `answer` and `open`, check `turn.collections` (or `turn.tables`) first.
- **A follow-up (`rewrite`) cannot be told apart that way.** Its prompt has only the conversation and the new message: no collections, and the request does not name the assistant or the workflow. Answer a follow-up only when both the message and `turn.history` are the ones of your own case, as above, and decline every other one. A loose rule here would rewrite the follow-ups of another blueprint on a server that hosts both.
- A turn nobody plays gets the practice answer of the stand-in model: "Practice answer, not from a real model. ..." with the first source, or that nothing was found. It is there so a new assistant answers something in a demo. It is not a real answer.
- `chatModel(script, other)`: `other` plays the prompts of the blueprint's other boxes.

**The prompts of the assistant box belong in the folder.** `tests/blueprints.test.ts` asks every blueprint for a seed of each prompt its boxes use, and for the words "is data." in each. A workflow with `agents/assistant` uses `assistant.answer`, `assistant.open` and `assistant.rewrite`, so the folder needs `prompts/assistant.answer.md`, `prompts/assistant.open.md` and `prompts/assistant.rewrite.md`. Copy the three from `tests/e2e/chat-sample/prompts/`. Keep the lines that end in a colon and the `{{...}}` values as they are: `chatModel` and the practice answers read a turn by those lines, and a prompt without them gets no scripted answer. These keys are shared by every assistant of a workspace, so what is special to one assistant goes into its `instructions`, not into these files. A workspace that has the keys already keeps its own text.

What this does not do: a case cannot check a turn that is still being answered (the start waits for the answer), and `history` cannot put words of the assistant or of a person into the past, only messages of the customer.

## Search

`BlueprintRegistry` (`packages/blueprints`) searches three ways, alone or together:

| By | Example | How it works |
| --- | --- | --- |
| business type | `wholesale` | filter, matched on the `business_types` list |
| components used | `reviews/person`, or a folder like `actions` | filter; a blueprint must use all of them |
| free text | "we retype purchase orders from email" | ranked on title, summary, problem, tags, business types and component names, with simple stemming |

`closest(text, businessType?)` returns the single best match or nothing. The builder's interview calls it with what the owner said and starts from that blueprint's `interview` questions, `systems` and workflow.

The control API serves it: `GET /v1/blueprints?q=&businessType=&uses=a,b` and `GET /v1/blueprints/:name` (the card, the workflow yaml and the prompts). `createApp(p, { blueprints })` turns it on; `pnpm api` does.

## Add a blueprint

1. Make `blueprints/<name>/` with the files above. Start from the closest existing one.
2. Reuse shared components first (`triggers/email`, `triggers/document`, `code/attachment-text`, `routes/classify`, `decisions/rules`, `reviews/person`). Add your own only for what is specific, in `components/`.
3. Write the workflow. Check it compiles: every mapping is type checked, every exit is wired.
4. Write the fixtures and at least three cases: the clean path, a path that needs a person, and one that exercises a retry or a failure.
5. Write fake outside systems in `index.ts` with `_kit.ts`. Never call a real system.
6. Write the README for the owner, not the developer: the problem, what happens step by step, where a person is asked, what to connect, what to tune.
7. Add it to `blueprints/index.ts` and run `pnpm vitest run tests/blueprints.test.ts`. That test compiles every blueprint, checks prompts and README exist, and runs every case.
8. Add `tests/blueprint-<name>.test.ts` for side effects the cases cannot express (what was posted, what was not).

### Rules every blueprint follows

- **Actions are idempotent.** An action sends `ctx.idempotencyKey` and the outside system ignores a repeat.
- **Nothing reaches a customer or a candidate on its own.** Support replies are suggestions; leads are filed, not contacted.
- **A box declares the connections it may use** (`connections: [...]`). A box cannot reach any other.
- **Models are asked for a shape and checked.** A box that can check a model's answer further (lines add up, cited articles exist, label agrees with score) throws, and the harness asks again with that message as feedback.
- **Prompts are seeds.** The text in `prompts/` becomes version one in the prompt store; later changes are made in the Prompts screen with no deploy.
- **A person always decides what is risky or doubtful**, through a review box, and "approved" means "go ahead".

## The shared components added for blueprints

| Component | Kind | What it is |
| --- | --- | --- |
| `decisions/rules` | decision | Plain-form rules over any data: `data.total < 5000`, `data.tests.passed == true`, `data.tags contains vip`, `data.reply exists`. All pass: exit `yes`, otherwise `no`, and the output lists which failed |
| `triggers/document` | trigger | A stored file arrives: name, type, reference |
| `agents/long-run` | long-agent | The long-task agent, see [long-running.md](long-running.md) |
| `agents/extract-fields`, `code/fill-letter` | agent, code | First made for the document and wrong delivery blueprints, now in the library for all |
| `code/gather`, `code/compare-answers`, `agents/judge`, `code/reconcile` | code, agent | For any trade, see [Parts for any trade](extending.md#parts-for-any-trade) |

## The code change blueprint and the local runner (Code Hands)

**Not available: no process starts a code runner.** `code-change` is not in the library, so it cannot be picked, listed or run with `pnpm blueprints`. The folder and its test are kept; what follows describes that code.

`code-change` is the blueprint where an agent writes code. The agent is not a model call inside the platform: it is a CLI agent on a machine the client controls, started by the local runner.

```mermaid
flowchart LR
  W[code/run-coding-job box] -->|ctx.tools.call code-runner| T[code-runner tool]
  T --> R[LocalRunner]
  R -->|git clone --local| C[private copy of the repo]
  R -->|stdin: task, plan, last failure| A[claude -p or codex exec]
  A -->|edits files, runs tests| C
  A -->|JSON lines| R
  R -->|runner.event, one per line| E[(run event log)]
  R -->|test command| C
  R -->|git diff| D[diff, files, test result]
  D --> W
```

What the runner guarantees:

- **A private working copy.** Every job gets its own `git clone --local` under the runner's work folder, branch `jiffy/<job id>`. The source repository is never written to, never fetched into and gets no branch. The copy is deleted after the job unless the runner is told to keep it.
- **Repositories by name.** The runner is built with `repos: { shop: { path, testCommand } }`. A job names `shop`; it can never name a path. A job id is letters, digits, dash and underscore, so it cannot escape the work folder.
- **No questions, no web tools.** The agent is started with no way to ask for permission, and a tool it was not given is refused, not waited on. Claude Code has WebFetch and WebSearch switched off; Codex runs in its `workspace-write` sandbox.
- **No server secrets.** The agent's environment is built from a list: what any program needs (path, home and temporary folders, language, proxy and certificate settings) plus the names in `passEnv`, by default the agent's own credentials (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, the two base URLs). If your tests need another variable, add it to `passEnv` or `env`.
- **A time limit.** The process tree is killed at `timeoutSec`.
- **Everything is reported in one shape.** Events are written into the run's event log as `runner.event` while the agent works (start, text, tool, tool_result, result, error, stderr, diff, tests). Beyond 400 events per job they are counted, not written, but the diff and test events always are.
- **A diff and a test result come back.** The diff is taken against the commit the job started from, new files included, even if the agent committed. The test command runs in the copy after the agent exits, and the last 4,000 characters of its output come back so the next try can fix exactly that.
- **Replay is safe.** The tool call is recorded like any tool call. A replay answers it from the record and never starts an agent.

### The exact flags

Read from `claude --help` (2.1.314) and `codex exec --help` on this machine. The prompt goes in on stdin for both.

Claude Code:

```
claude -p --output-format stream-json --verbose --permission-mode dontAsk --no-session-persistence
       --allowedTools "Read,Glob,Grep,Edit,Write,Bash(git status:*),Bash(git diff:*),Bash(<test command>:*)"
       --disallowedTools "WebFetch,WebSearch" [--model <m>] [--max-budget-usd <n>]
```

`dontAsk` refuses whatever is not in the allowed list instead of prompting. `--max-budget-usd` is Claude's own spending stop; it only works with `-p`.

Codex:

```
codex exec --json --sandbox workspace-write --ephemeral --skip-git-repo-check -C <copy> -o <last-message-file> [-m <model>] -
```

`workspace-write` lets it edit the copy and nothing else. `-o` writes its final message to a file the runner reads.

The agent is chosen per job (`agent: claude` or `agent: codex` in the change request).

### Wiring it for real

```ts
import { LocalRunner, createCodeRunnerTool } from '@ap/adapters'

const runner = new LocalRunner({
  repos: { shop: { path: 'D:/clients/shop', testCommand: 'pnpm test' } },
  workRoot: 'C:/work/runner',
})
const platform = await createPlatform({ tools: [createCodeRunnerTool(runner)] })
```

Nothing else changes: the blueprint calls the tool by name. On Windows a `claude.cmd` launcher is found on the PATH and started through `cmd.exe` with every argument quoted.

### What is not built

- **Real CLI output formats were not run.** The parsers follow the documented shapes (`stream-json` and Codex JSONL) and keep anything they do not understand as a `raw` event, but they have only been tested against the fake agent, because the rule here is that tests never start the real CLIs. Run one real job by hand and check the events before relying on them.
- **Pushing.** The runner returns a patch, not a pushed branch. The pull request action sends the patch to the code host; creating the branch on the remote belongs to the code host connector (`feat/connectors`).
- **Cost for Codex** is not reported (Claude reports `total_cost_usd`).
- **Job ids** are random unless the caller gives one. Two jobs with the same id would share a folder, so callers should not reuse ids; the code change blueprint leaves the id out.
- **The sample repository and fake agent** are the demo's. A client's blueprint copy points at their real repositories.

## Test status

`pnpm test` runs every blueprint's test set plus a side-effect test file for each. The models are played by stand-ins, so the tests show that the steps and checks work, not how well a real model reads or judges:

| File | What it covers |
| --- | --- |
| `tests/blueprints.test.ts` | every blueprint compiles, has a README and prompts, passes its own cases; registry search; the API routes |
| `tests/blueprint-invoice-matching.test.ts` | nothing posted until a person approves, one bill per invoice, exact reasons in the review, retry on a decimal comma |
| `tests/blueprint-support-ticket-triage.test.ts` | only suggestions reach the help desk, senior edit is kept, invented articles rejected |
| `tests/blueprint-seeding-chat.test.ts` | the sample in `tests/e2e/chat-sample`: settings, access, customer and questions of a collection applied; set up twice; wrong settings refused; an assistant on the blueprint's workflow and on one of its own; chat cases with both views; practice answers; two chat models combined; the console path |
| `tests/blueprint-help-center-assistant.test.ts` | what setup makes, the search settings measured against the defaults, what a customer is shown and never shown, the count of misses, the scripted model leaves other blueprints' turns alone |
| `tests/blueprint-order-desk-assistant.test.ts` | what setup makes, the order list asked with number and postcode, what of an order a customer is shown, one customer's collection read only in that customer's conversations, handover by topic in code |
| `tests/blueprint-staff-policy-assistant.test.ts` | its own cases, the bench questions, the collection kept to its workflow and closed to other products, no source or score shown to the asker |
| `tests/blueprint-claim-check.test.ts` | its own cases, no assistant made, every claim waits for a person, quotes come from passages that were found, no model asked when no rule was found |
| `tests/blueprint-lead-qualifying.test.ts` | hot lead message names the owner, one record per email, spam files nothing, label corrected |
| `tests/blueprint-document-intake.test.ts` | typed fields stored with the original kept, nothing stored with a gap, footer date found on the second look |
| `tests/blueprint-referral-letters.test.ts` | nothing sent before a yes, the address only from the list, no patient in the question, out of office and a colleague's mail do not end the wait, queue and priority always start empty, one entry per letter |
| `tests/blueprint-claim-first-notice.test.ts` | one fixed confirmation, also while the policy system is down, injuries the reader missed, repeats, a failing specialist, opened as not yet reviewed when nobody answers, how a day is worked out |
| `tests/blueprint-companions.test.ts` | a draft run with every blueprint loaded finds the draft of its specialist workflow |
| `tests/blueprint-code-change.test.ts` | events streamed into the log, source repository untouched, one pull request with the patch, failure fed to the second try, replay starts no agent, copies removed |
| `tests/blueprint-contract-playbook.test.ts` | nothing filed until the lawyer approves, also when the lawyer step is removed, no text filed twice, a missing topic with its rule, invented quotes and rules refused, no word lost when the contract is cut |
| `tests/blueprint-lesson-review.test.ts` | nothing reaches the author until the editor approves, the three judges get the same questions and do not see each other, differences are kept, unsettled points stay out, praise and suggestions fit what was decided |
| `tests/runner.test.ts` | the runner against the fake executable: both flag sets, private copy, diff, tests, timeout, crash, env, event cap, parsers |
| `tests/blueprint-business-customer-file.test.ts` | stored once and as approved, one yes is not enough for two, a no stores nothing, a point never goes without a note, the register is only read, parts worked out through companies and trusts. The model is scripted, so nothing is said about how well a real one reads |
| `tests/blueprint-record-migration.test.ts` | nothing written before the mapping is agreed, the same export twice doubles nothing, the agent cannot write, no model converts a record, two people sign, the old system is only read. The model is scripted, so nothing is said about how well a real one understands old fields |
