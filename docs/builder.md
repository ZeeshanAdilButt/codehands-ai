# The Ask AI builder

Code Hands AI builds a workflow from a conversation. The owner describes a business process, the builder asks questions, and the answers become files in a client folder that the compiler checks. AI writes code only when the owner presses Build it, and only for boxes that no library component covers.

## The flow

```mermaid
flowchart LR
  A[Owner describes the process] --> B[Interview: questions and answers]
  B --> C[Process spec: one JSON document]
  C --> D[Generators, no AI]
  D --> E[clients/NAME/ files]
  E --> F[Compiler check, errors in plain words]
  F -->|a box has no component| G[Build it: AI in a sandbox]
  G --> H[Type check, tests, diff]
  H -->|owner accepts| E
  F -->|compiles, nothing needs code| I[Deploy as draft, run a sample]
```

Everything between the interview and the compiler check is deterministic. The same spec always gives the same files (the generators have golden file tests).

## Who answers what

Every place that asks an AI shows an **Ask with** choice and remembers the last pick. Before the first pick it offers a program that is signed in with your plan, and an API key only when there is none:

| Choice | How it is called | Notes |
| --- | --- | --- |
| Anthropic API key | Messages API with `ANTHROPIC_API_KEY`, or a key saved in AI settings | Returns files as JSON for builds; Code Hands AI writes them inside the working copy only |
| DeepSeek, OpenAI, OpenAI-compatible | Chat Completions with a key from the environment or the local AI vault | [Setup and workflow routing](../README.md#choose-a-provider-for-ask-ai). Builds use the same JSON file checks as Anthropic. |
| Claude Code CLI | `claude -p --output-format json --no-session-persistence`, prompt on stdin | Chat: `--tools ""`. Build: `--tools Read,Write,Edit,Glob,Grep --permission-mode acceptEdits` in the working copy. Runs without `ANTHROPIC_API_KEY` so it uses the Claude subscription sign-in, unless you tick the box in AI settings. With a key in Claude's own settings file, `--setting-sources ""` is added so that the account is used |
| Codex CLI | `codex exec --skip-git-repo-check --ephemeral --json -s read-only` (chat) or `-s workspace-write` (build), `-C DIR`, `-o FILE`, prompt on stdin | |

To use Ask AI with a ChatGPT login, select **Codex CLI** under **Ask with**. You can leave the Anthropic key and Codex model fields empty. On Windows, Code Hands AI checks `PATH` first, then looks for the Codex executable bundled with the registered OpenAI extension in `%USERPROFILE%\.vscode\extensions`. On a Mac it checks `PATH` first too, then the ChatGPT app in `/Applications` or `~/Applications`. A blank model or `default` lets Codex choose its own model. Check **AI settings** to see which login is active. Workflow steps are separate: see [below](#workflows-that-run-on-your-own-plan).

The flags were read from `claude --help` and `codex exec --help` on claude 2.1.314 and codex-cli 0.164.0. Readiness is checked without spending anything (`--version`, `claude auth status`, `codex login status`). The Test button makes one tiny real call.

## Workflows that run on your own plan

**AI settings, Run workflows with** says who answers the steps that name no real model of their own (they name a `fake-` stand-in, as every sample and every Ask AI workflow does at first). A step that names a real model keeps it.

| Choice | Who answers | Cost on the run |
| --- | --- | --- |
| Claude Code on this computer | `claude -p`, signed in with a Claude account | $0 on your plan. With "Let Claude Code use ANTHROPIC_API_KEY" ticked and a key in use: the program's own figure |
| Codex on this computer | `codex exec`, signed in with ChatGPT. An API key sign-in is refused | $0 on your plan |
| Another model | A model that is on under **Models** and whose key is saved, or a free one (below) | tokens times the price in Models |
| Practice answers | the stand-ins: free and made up | the practice price in Models |

**A model for one step.** The choice above is for the steps that name no real model. A step can also name its own, in its settings on the canvas or in the Playground: Claude Code, Codex or any model under **Models**, alone or as a fallback chain, a router or a vote. In `workflow.yaml` the two programs are called `local/claude-code` and `local/codex`. A step that names one keeps it whatever the choice above is, and on a server that has no such program it fails and says so.
**Free AI** in AI settings has two ways to go without a paid account. Both use the OpenAI-compatible API, so saving one replaces a compatible API that was saved before (the screen asks first), and both put the model under **Models** at price 0.

- **Ollama**, a program that runs models on this computer. The app looks for it at `http://127.0.0.1:11434`, only when the console serves the person at this computer, and lists the models it has; it installs nothing. Models that Ollama runs on its own servers are left out. Ollama cuts a text that is longer than its context length without saying so, and Ask AI sends long ones, so set the context length to 32k or more. Without a graphics card a small model is fine for short steps and slow for Ask AI.
- **A Google Gemini key** from Google AI Studio. The free plan has a daily limit, and Google may use what is sent to improve its products, so it is not for real client data.

**What the choice changes.** It is written into each deployment when that is made, so a run can be explained by its deployment later.

- Drafts and staging versions follow a new choice at once.
- Live and canary keep what they were published with until you publish again or press **Change them too**. **Roll back** on Deployments undoes that, and **Compare** shows it.
- A prompt or setting change keeps what the deployment had. Runs that already started keep theirs too.
- Workspaces where nobody chose yet take the last program (or practice answers) that was chosen on this computer.
- `pnpm ops export-workflow` takes the choice along ([deploy.md](deploy.md#moving-a-workflow-to-a-server)). **Download for the server** does not, and says so.
- With a real choice, a step never falls back to a practice answer. If the choice cannot answer, the step fails and says why.

**What the program may do: answer.** The text of a step can come from a stranger, so both programs start with no tools, in an empty temporary folder, without your settings, instructions, MCP servers or a saved session. Claude Code is told so with `--tools "" --setting-sources "" --safe-mode --strict-mcp-config --disable-slash-commands --no-session-persistence`; Codex with `-s read-only --ephemeral --ignore-user-config --ignore-rules` and each tool switched off by name. What the program reports is watched too: when it was started with a tool or tries one, it is ended with everything it started and the answer is thrown away.

**Two at a time.** At most two steps use the programs at once (**Steps at the same time**); the others wait in line. Waiting does not count toward the time limit of a box, but it does count toward the `maxSeconds` budget of a run.

**A reached limit** is not tried again. The step fails with "The limit of your ChatGPT plan is reached" and the time it ends, if the program said one. For up to five minutes the next steps get the same message without starting the program.

**Only on your own computer.** `pnpm start`, `pnpm console` and the desktop app offer the programs. They do not when `AP_CONSOLE_URL` or `AP_PUBLIC_URL` is another address, when guests may sign in (`AP_GUEST_LOGIN=1`) or in a container. The hosted server (`apps/cli`) never has them.

**Not proven yet.** The options were read from `--help` of Claude Code 2.1.330 and codex-cli 0.164.0 and tried with stand-in programs. Real runs of the order workflow went through on one Windows computer with both, also with Codex on one step and Claude Code on the next. On another computer or version, make one small run first and read its answer. Codex may still read a global `AGENTS.md` in its own folder. Test judges are not part of a run: one that names a stand-in still gives practice answers.

## The interview

State lives in `.data/console/interviews/ID.json`, so an interview can be stopped and resumed. The state machine is in `packages/builder/src/interview.ts`.

**Checklist.** Nine topics: what starts it, what comes in, systems and connections, decisions and their criteria, where a person reviews, what it produces, when something fails, volumes, data shapes. Each is `missing`, `partial`, `known` or `skipped`. The model proposes a status; the code checks it. A topic is only `known` when the spec backs it up or the model gave a reason ("no person review needed, owner confirmed"). `skipped` is only accepted after the owner skipped a question of that topic.

**Question discipline** (borrowed from the `client-writer` and `project-orchestrator` agents):

- Ask only what the owner alone can answer: their business, systems, rules and preferences. Box names, shapes and which library component fits are decided by the builder.
- Never bound their choices: examples are welcome, closed menus are not.
- At most three questions per turn, never one that was asked before (the code removes repeats and questions about topics that are already known).
- A skipped question is never asked again. The builder writes the assumption it will use into the README's open points.
- Questions come with the reason only the owner can answer them.

**Each turn.** The prompt carries the library catalog, the current spec, the checklist, the whole question log and the last messages. The model answers one JSON object: `say`, `spec_patch`, `checklist`, `questions`, `ready`. If the reply is not usable the builder tells the model why and asks once more; if that fails the owner's message is kept and the error is shown in plain words.

**Speak** under a text box of Ask AI turns speech into text in that box, to read and change before it is sent. It uses the speech recognition of the browser (Chrome and Edge), which may send the sound to the maker of the browser; Code Hands AI never gets or keeps the sound. The desktop window has no such service, so there Speak puts the cursor in the box and turns on the voice typing of Windows (the same as Windows + H), which types what is said; Speak again turns it off. When Windows does not start it, the page names the keys.

**The canvas** is drawn from the spec after every turn, so the workflow forms while the owner answers.

## The process spec

`packages/builder/src/spec.ts`. One document: trigger, steps (kind, label, library component or none, config, input mapping, contract fields, exits, prompt, connection), edges, shapes, connections, tests and facts (volumes, failure handling, review points, notes). The model sends patches; arrays are updated by `id` or `name`, `remove: true` deletes. Box ids may not be `request`, `trigger`, `run`, `nodes`, `ports`, `visits`, `each`, `item` or `index`: the engine uses those names for run state and a box with one of them cannot be built into a graph.

A spec may also hold `needs`, `knowledge` and `assistants` (next section). They are left out of a spec that has none of them, so a spec written before they existed reads and writes exactly as it did.

## Documents, chat assistants and routes for other products

Most processes need none of these. Ask AI decides it from what the owner described, and never asks "do you want a chatbot". The code is in `packages/builder/src/documents-chat.ts`.

**What it decides.** `needs: { documents, assistant, api, why }` is the decision, and two lists hold what follows from it:

- `knowledge`: a collection of documents, with `name`, `title`, `holds` (which documents go in), `why`, `audience` (`customers` or `staff`: who the documents were written for), `chunk` and `search` (how they are cut and searched, where that differs from the defaults), `settingsWhy`, `perCustomer`, and `api` with `apiWhy`.
- `assistants`: a chat assistant, with `name`, `title`, `why`, `instructions`, the collections (`knowledge`, `customerKnowledge`) and `tables` it may read, `tools`, `grounded`, `nothingFound`, `show: { customer, admin }` with `showWhy`, `handover`, and `api` with `apiWhy`.

A patch adds, changes and removes a collection or an assistant by `name`, like the other lists. Of `needs`, `chunk`, `search`, `show` and `handover` a patch sends only the values that change, and a value sent as `null` is taken away. A list that becomes empty leaves the spec again. A collection that is removed leaves the lists of the assistants with it.

**The rules it decides by** are in the prompt in plain words (`SYSTEM_PROMPT` in `interview.ts`):

- Documents are needed when answers or decisions rest on texts the owner keeps (policies, help articles, contracts, manuals) that are too many or change too often for a prompt. A short fixed list of rules goes into a prompt or a decision box. Rows of data are a table, not documents.
- An assistant is needed when a person asks in their own words and expects the answer in the same conversation. A process that starts from an event and ends in an action needs none, even when it reads documents: then a box looks the passages up (`code/search-knowledge`).
- Settings: short articles with headings are cut by headings; long running text by paragraphs with a size limit; rule books and contracts that are quoted by clause get `exact` and `terms` beside `keyword`; questions asked in other words than the documents use get `meaning`, only when the workspace has an embedding model; `least` is set when a wrong answer is worse than none. Every choice comes with its reason.
- What each audience sees: a customer sees `quotes` or `titles` only of documents written for customers, and `none` of staff documents. An admin sees `full` unless told otherwise.
- Routes for other products: `api` is on only when the owner says that another product, site or app calls in. `needs.api` is true exactly when something has it on.

**It says what it decided.** Whenever the decision is made or changed, code adds one sentence to the builder's message, whatever the model wrote: what the system needs, the reason, and "Tell me if that is not right." The list of changes under the message names the decision and each collection and assistant that was added, changed or removed. When the owner corrects it, the next patch changes `needs` and the lists together.

**It does not ask.** A question that asks whether the owner wants a chat (a chatbot, a chat assistant, to chat with an assistant) is dropped by code unless the builder decided that an assistant is needed, and one that asks whether they want documents kept (a knowledge base, a collection or library of documents) unless it decided that documents are needed. Each half goes by its own decision, so an owner whose system needs documents and no chat is still not asked about a chatbot. The same holds for a question sentence in the builder's message. A question that only speaks of a chat the owner already has ("Which system keeps the transcripts of your chatbot?") is kept. This is a check on words (`decisionsAsked`): words for the thing together with words that ask for a wish, such as "would you like", "do you want", "should your customers be able to". A question that asks the same in other words gets through; the prompt is what tells the model not to ask.

**What is checked in code.** A reply that breaks one of these goes back to the model once with the reason in a plain sentence, the same way as any reply that cannot be used:

| Check | Where |
| --- | --- |
| `needs` agrees with the two lists, and `needs.api` with what has `api` on | `needsProblems` |
| A list is not there without a decision | `needsProblems` |
| Once the spec has a decision, every box that uses `code/search-knowledge` names a collection of the spec in `config.base`, and not one that each customer has for themselves. So "no documents" cannot be said about a workflow that searches some | `needsProblems` |
| The decision, every collection and every assistant has a `why` | `needsProblems` |
| Settings hold only values the knowledge store accepts (the way of cutting, the ways of searching, the limits of every number, an overlap of at most half the size) | the patch schema and `needsProblems` |
| A collection or an assistant holds only settings the builder knows. Another key is refused by its name, not dropped: a dropped `customer` would make for every customer a collection that was meant for one | the patch schema (`removableKnown` in `spec.ts`) |
| Settings come with `settingsWhy`, what a customer sees with `showWhy`, an open route with `apiWhy` (of an assistant and of a collection) | `needsProblems` |
| An assistant names only collections the spec has, and may read something: a collection or a table. A tool is not something to read | `needsProblems` |
| The `tools` of an assistant hold nothing but `search-knowledge` and `table-find`, which an assistant has anyway for its collections and tables and which only read. Any other name is refused: the assistant box would pass it on, and the platform has tools that change rows (`table-insert`, `table-update`, `table-claim`). A person hands those out under Assistants | `needsProblems` |
| A customer is shown sources only when every shared collection of the assistant has `audience: customers` | `needsProblems` |
| `meaning` only when the workspace has an embedding model, and the reason says so | `workspaceProblems` |
| A chat trigger goes with an assistant. For a trigger that names `triggers/chat` under another kind this holds once the spec has a decision: a system started from a ready-made chat has no decision yet, and its assistant comes with the ready-made system | `needsProblems` |
| A box that uses `agents/assistant` stands only in a workflow that starts with the chat trigger (anywhere else it would answer with the default settings, which show customers the titles of the sources), and once the spec has a decision it needs an assistant in the list | `needsProblems` |
| A chat with an assistant has a box that uses `agents/assistant`, or nothing would answer | `needsProblems` |

A table is not among the checks. The builder makes no tables and a new workspace has none, so an assistant may name a table the workspace does not have yet. The name stays in the spec, code adds a sentence to the builder's message that tells the owner to make the table first (`tablesToMake`), the README says it, and the setup waits with that assistant until the table is applied. An earlier check refused such a table and told the model to take the name out, which another check then refused ("may read nothing"), so an assistant with a table and no documents could not be reached in a new workspace. A name that is only mistyped is not told apart from a table that is still to be made: the sentence to the owner lists the tables the workspace has, so the owner can see it.

The console tells each turn what the workspace has (`WORKSPACE:` in the prompt): the names of its own tables, whether a provider that can make embeddings is set up, and the names of the collections that are there already and that this folder did not make (without those of single customers, and at most 40 names). The prompt tells the model to give a new collection a name that is not among them. A collection of the spec under a taken name is not refused, because the owner may mean that very collection: code adds a sentence to the builder's message that says so (`collectionsTaken`), and the setup then holds the assistants back until a person has confirmed it. The lists of accepted values are written again in the builder, which may not import the documents package; `packages/builder/test/documents-chat.test.ts` holds them against the real ones.

**What is built.** Generate writes `knowledge.yaml` when the spec has a collection and `assistants.yaml` when it has an assistant, with the entries a blueprint.yaml has (`name`, `title`, `why`, `settings`, `settings_why`, `api`; `name`, `title`, `why`, `workflow`, `settings`). A system that needs neither gets neither file, and every other file is byte for byte what it was. With the decision "neither" written down, `spec.json` differs by that one `needs` key and nothing else does.

- A workflow that starts with the chat trigger is one turn of a conversation: `triggers/chat`, then `agents/assistant`, then a decision on `data.handover exists`, then a person. The trigger says so by its kind `chat`, or by naming `triggers/chat` under `use`, which is what a system has that started from a ready-made chat (its kind is `api`). Both are the chat (`isChat`). Generate wires `message`, `history`, `settings` and `misses` from the trigger into the assistant box where the spec left them out, and puts `settings` that are not a path back to the trigger's, because the settings of an assistant are saved with the assistant and travel with every message. The assistant of such a folder runs the folder's workflow.
- A process with another trigger keeps it, and an assistant beside it gets the workflow every assistant gets when it is made by hand (`assistant-NAME`).
- A collection with `perCustomer` is read through `customerKnowledge`, never by name, and is marked `per_customer` in the file.
- `meaning` is never written into the settings of the file. It is marked beside them (`search_by_meaning`), because the embedding model it needs is chosen per collection by a person.

**Setting it up.** Deploy applies the two files to the workspace before the bundle is made (`applyDocumentsChat` in `apps/control-api/src/folder-setup.ts`, called from `apps/console/src/documents-chat.ts`), through the functions a blueprint is set up with. Nothing is made twice.

- Each collection is made once, empty, with its settings. The owner adds the documents under Knowledge. A collection that is there is never changed.
- Each assistant is made through the assistant service, so every rule of that service holds. One with its own workflow is made at once. One that runs the folder's workflow is made only when that workflow is live, and Deploy makes a draft, so on the first deploy it waits. One that names a table the workspace does not have waits too.
- The setup writes down what it made: one row in the audit log of the workspace for each collection (`knowledge.folder-setup`) and each assistant (`assistant.folder-setup`, with the entry of the file as it was applied), under the name of the folder. That log is the workspace's own and is never thinned out. A thing that was made again since (a person removed it and made one of the same name) is no longer the folder's (`setUpBy`).
- An assistant this folder made follows its file. When the owner corrects a decision (customers see no sources, no other product calls in) and Generate writes it into `assistants.yaml`, the next setup puts what the file changed since the last setup into the workspace and names each changed value in a note (`assistants.changed`). Only that: a value a person set on the screen and the file did not touch stays, and a value the file no longer names goes back to its default. A change the assistant service refuses is told in a note and tried again at the next setup.
- An assistant that somebody else made (a person, or another folder) is left as it is. Where it is not as the file says, a note names each value that differs.
- A collection of the file that somebody else made under the same name is left as it is, and no assistant of this folder is put on it. The name a builder picks ("price-lists") may be taken by staff documents a person keeps for builders only, and an assistant made on it would answer customers from them. So the note says that the collection was there before and under which title, and each assistant of the file that names it waits. A person who has looked at the collection confirms it for this folder: `POST /api/clients/NAME/documents-chat` with `{ "confirm": ["price-lists"] }`. That is written down like a thing the folder made, so it is asked once. The collections a folder's blueprint brings are the folder's own and need no confirming.
- The folder's own `code/search-knowledge` step waits for the same. Deploy (also the deploy a test run makes) is refused with 409 before anything is written while a step searches such a collection that `knowledge.yaml` has and the spec asks for, and the answer names the collection and how to confirm it (`confirm` and `folder` beside the words). A folder that was set up before the setup wrote down what it made is asked once for each of its collections.
- The setup makes only what `spec.json` of the folder has, because that is what the owner was told ("no chat assistant and no routes for other products"). Generate keeps a file that was changed by hand, also when the spec no longer asks for it, so `assistants.yaml` can still hold an assistant the owner took out. An entry of either file whose name the spec does not have is not made, and a note says so and what to do. An entry added to a file by hand is held the same way: add it in Ask AI. A folder without a `spec.json` is set up from its files alone.
- Nothing is removed. Removing an assistant takes its conversations with it and removing a collection its documents, so when a file no longer has a thing this folder made, a note says that it is still in the workspace (and that other products still reach it, when they do) and where a person removes it. This is said at every setup until the thing is gone, also when both files are gone.
- The answer of Deploy carries `documentsAndChat`: what was made, what was there, what was changed, what waits and why, and `notes`, plain sentences about what a person has to know or still has to do (add the documents, make the workflow live, choose an embedding model, make a per customer collection for a customer). When a collection waits for a person to confirm it, `documentsAndChat` also has `toConfirm`, the names, and `folder`.
- `POST /api/clients/NAME/documents-chat` does the same without a deploy, for after the workflow went live or a table was applied. The next deploy does it too.
- A test run or a try in the Playground makes what the run needs to answer (the collections, the prompts, the stand-in systems) and no assistant, neither of the folder nor of its blueprint: an assistant is something customers or another product can reach, so it is made by Deploy, or, for one of a blueprint, when the workflow is moved to live on a screen. A test run of a folder that has no draft yet deploys the folder first. The answer then carries `documentsAndChat`, with each assistant of the folder under `waiting` and a note that Deploy makes it. A test of a folder that has a draft already names the assistants that are not there in `assistantsWaiting`, each with why. The first draft of the playground (`POST /api/workflows/NAME/playground/draft`) and a playground run that has to make the draft answer the same way.

**What is not built.**

- The screens show `documentsAndChat` after Deploy as draft (the workflow page and the "draft is older" notice), after a test run that deployed and in the Playground: what was made, what was there, what changed, what waits and why, and the notes. A collection that was there before the folder has a button there that confirms it for the folder, also where Deploy was refused for it. The words are tested. The screens themselves have not been looked at in a browser. What the screen showed is not kept: after leaving the page the next deploy says it again. A person who makes the workflow live has to deploy once more for the assistant of the folder to be made.
- The setup removes nothing. When the owner takes an assistant out of the spec after it was made, the file goes, nothing new is made, and the assistant that exists stays until a person removes it. The setup says so in a note each time, which the screens show after a deploy.
- A collection that is there is never changed by the setup, also when `knowledge.yaml` was changed since.
- The builder does not make tables. An assistant that names a table the workspace does not have waits at the setup until a person has applied that table.
- Search by meaning is never turned on by the setup. The note says how a person does it.
- A per customer collection is not made by the setup, because no customer is known there.
- "Get the code" of a ready-made system writes neither file: a blueprint sets its own documents and assistants up through `blueprint.json`.

**How this was tried.** With a scripted provider only, as every test of the builder is. The replies in the tests are what a model that follows the rules would send, or one that breaks a rule. So the tests show what the builder does with a decision, that it says it, that code stops a decision that breaks a rule, that the files are right and that a workspace is set up from them. No real model was asked. How well a real model follows these rules (whether it decides "neither" for an invoice process, picks good settings, or keeps `api` off) is not known.

## What gets written

Into `clients/NAME/` (the folder name is the client name in lower case):

| File | What it is |
| --- | --- |
| `workflow.yaml` | Boxes, arrows and the mapping of what each box receives. Library components are used where the contract fits; the rest point at a new name and are marked "needs code" |
| `schemas/NAME.ts`, `schemas/index.ts` | Shared data shapes (Zod), one file per shape |
| `components/FOLDER/NAME/contract.ts` | For each box that needs code: Zod `config`, `input`, `output` |
| `components/FOLDER/NAME/README.md` | What the box receives, returns, exits, prompt key and the rules for its code |
| `components/FOLDER/NAME/tests/cases.yaml` | Test cases for that box |
| `tests/cases.yaml` | Workflow level test cases. When the interview started from a blueprint these are the blueprint's cases, copied as written, and its `fixtures/` folder comes along so every `start: { email: fixtures/x.json }` resolves inside the folder. Without a blueprint it holds the one real example the owner gave (the interview asks once, one tap skips it) or, when skipped, a case marked `madeUp` that is built from the trigger's fields and labelled "Made up sample" |
| `prompts/KEY.md` | First version of each prompt. The live text lives in the prompt store; Deploy adds it as a new version |
| `connections.yaml` | Connection names and kinds only. No secret is ever written |
| `knowledge.yaml` | Only when the system needs documents: the collections, how each is cut and searched, and why. No document is in it |
| `assistants.yaml` | Only when the system needs a chat assistant: the assistants, their settings and the workflow each one runs |
| `README.md` | The boxes, connections, volumes, failure handling, open points, and test coverage: every place a run can end and which ones a test case reaches. With documents or a chat, also what was decided and why |
| `spec.json` | What the interview learned. Everything above is generated from it |
| `.jiffy/manifest.json` | Hashes of the generated files |

A workflow test the interview gives with a path (`expect: { status, path, text }`) is made checkable without a model (`packages/builder/src/cases.ts`): the path is checked against the arrows, the trigger is added when left out, the answers to person reviews are read off the arrows taken, and the status follows from where the path ends. The result has the shape of a blueprint case, so the same runner checks it. A path the workflow does not have is kept as plain words and listed under open points.

The compiler check also checks a box that still needs code against its generated contract (`packages/builder/src/contracts.ts`), so a mapping its code could never accept shows up at Generate, not at deploy. A `contract.ts` edited by hand is trusted and skipped.

Regenerating overwrites a file only if it still matches what was written last time. A file you edited is kept and listed. Generate removes nothing, with one exception: `knowledge.yaml` and `assistants.yaml` are taken away when the spec no longer asks for them and they are still as Generate wrote them (the answer lists them under `removed`), because Deploy sets a workspace up from them when they are there. One that was edited by hand stays and is listed as kept. The preview on the Ask AI screen says the same before Generate: which of the two it would take away.

## Choose models by phase

Open **Phase models & cost** from Ask AI or a workflow. Pick a provider and optionally enter an exact model ID supported by that provider. A blank ID uses the configured model. **Ask with** keeps the regular picker. These preferences belong to the current workspace in this browser and stay outside the project repository.

| Phase | When it runs | Example choice |
| --- | --- | --- |
| Understand | First message or a clarifying turn | Low-cost model for gathering requirements |
| Plan | A normal reply, or select Plan in the conversation and send a message | Low-cost model for the first draft |
| Analyze | Select Analyze or request a compiler fix | Stronger reasoning for complex cases |
| Implement | Build it, including generated tests and repairs | A coding model through Codex or Claude Code |
| Review | Request AI review on a pending build and confirm | An independent reviewer |

A normal reply uses the Plan model but adds no phase instruction. Selecting Understand, Plan or Analyze adds the instruction of that phase to your messages until you change it back.

The selector changes the next request. It does not start a five-call sequence. Review shares allowed diffs and check outcomes with the chosen provider. It leaves the approval decision to the human reviewer.

Open the dialog on an interview or workflow to compare local totals by phase, provider and model. If you enter both prices, the estimate for a call is `(input tokens × input rate + output tokens × output rate) / 1,000,000`. Reported costs take precedence. Missing counts or rates leave the cost unknown. Subscription figures and estimates can differ from invoices. Rates apply to future calls only. Viewing costs never runs a model.

## Share a workflow through Git

Keep platform development in the public source repository. Give each client team a separate private project repository and grant access only to authorized collaborators.

1. **Plan.** Choose a model under **Ask with**. Describe the process, review the plan and lock decisions you want to keep. **Generate files** writes the plan to `spec.json` and stores checklist statuses and explicit locks in `.jiffy/rebuild.json`. Generate again to share later planning changes.
2. **Implement.** Choose a coding model under **Build it**. For example, use a lower-cost planning model first and select Codex for coding. The build task includes up to 1,200 characters of the workflow goal, each requested step's purpose, and paths to its contracts and tests. Review the diff, check the tests and accept the code you want to keep. The model choice for running an individual workflow step is separate.
3. **Save a version.** Open **Team handoff**. In the desktop app, use **Projects → Commit changes** and review all changed files for this workflow. Include the project scaffold, workflow definition, specification, schemas, prompts, connection names, accepted code, tests, safe fixtures and hidden `.jiffy` records. The smaller commit after Accept can leave planning files out. A commit is local until you push to the team's private repository.
4. **Continue.** A teammate clones the private project, opens the folder containing `jiffy.project.json` and selects the same workspace. In the workflow, select **Continue from files**. This creates a new local interview without calling a provider. Review the saved plan and choose a model for the next message. Commit further changes on a branch and review the diff together.

For the browser console, point `JIFFY_CLIENTS_DIR` at the private checkout's `clients` directory before starting the server. Commit and push with Git in that checkout. The public checkout ignores new client folders. Already tracked demo files still appear in Git.

**What travels.** The specification can include business details, test inputs and notes. Review those, fixtures and prompts before pushing. Keep keys, vaults, chat logs, session IDs, run data and real customer records outside Git. Each collaborator sets up their own connections. Only open trusted projects because they can contain executable components.

**Switching models.** Inside one local interview, changing provider or the configured CLI model starts a fresh conversation with the specification, checklist, locks, question history and up to six recent messages. A cloned project starts without those private messages or question history. Built steps are detected from the files and locked by default. Older folders without saved checklist statuses use partial or missing statuses from the specification.

**Conflicting versions.** A handoff checks the generated specification and workflow against the rebuild record when available. If a pull changes the source files during the new interview, Generate stops. Compare the branch changes and reopen the latest matching version with **Continue from files**. Hand edits to a workflow do not automatically update the planning specification.

## Compile errors

The same compiler the platform uses runs over `workflow.yaml` (every mapping type checked against the contracts). Errors name the box by its label and carry a hint. The Ask AI screen has "Ask the builder to fix this", which sends the errors back as the next turn.

## Build it

`BuildManager` in `packages/builder/src/build.ts`.

1. A **sandboxed working copy** of the client folder is made under `.data/console/sandboxes/`. It gets `BUILD_TASK.md`, a `tsconfig.json`, and `reference/` with the code of the nearest steps of the library and the blueprints (same kind first, then shared words) as examples.
2. **Extra test cases** are asked for first, and only then does the chosen provider write code in that folder (see [Extra test cases](#extra-test-cases)). The CLIs get only file tools and cannot run commands. The API provider returns files that Code Hands AI writes, refusing any path outside the folder.
3. Checks: the changed files are listed and anything outside `components/FOLDER/NAME/` of the requested boxes is flagged and will not be accepted; the type check (`tsc`) runs in the working copy; the code rules below are checked; each component that passes them is loaded and its test cases run (a case written as a sentence only checks the contract, a case that needs a model or connection is reported as not run, which the screen calls not tested; a box that throws for any other reason fails its case). A case with `refused: true` is bad input: it passes when the contract rejects it or the code throws, and a crash such as a `TypeError` does not count as throwing on purpose. A component that now requires a setting which the contract did not require before the build (in `contract.ts`, or in its own `config`) fails "can still run its test cases", since its cases would otherwise all show as not run.
4. **Repair.** When a check has failed, the same provider is called again in the same working copy, with the task, the failing check lines and the current files of the boxes, and then everything is checked again. It stops as soon as no check fails, or after the number of extra attempts chosen under "If the checks fail" (2 unless changed, 0 to 3). Each extra attempt is one more call to the provider. A failing line can quote the values of a test case or of a real case saved from a run, so those go to the provider too. Before an extra attempt, files the provider changed outside the boxes are put back. A test case that could be checked and was changed or removed fails the check "kept its test cases", and `cases.yaml` is put back before the cases run (on the last attempt too, so **Accept anyway** never copies a weakened case). The file of real cases (`tests/recorded.yaml`) is taken from the client folder again before every check, so one the provider edited, removed or made up is not what the checks read (the edit still shows and still fails "Stayed inside the boxes"); the settings of the type check are written again before every check. If the provider stops with an error during an extra attempt, no further call is made: the working copy is checked as it is and offered for review, with the error. An error on the first attempt fails the build. Every attempt is kept on the build record (`attempts`, each with its checks) and listed on the screen; `checks` are those of the last one.
5. The owner sees the summary, the checks and the diff, then **Accept** or **Reject**. Accept copies the allowed files into the client folder. Nothing is committed and nothing is pushed. Reject deletes the working copy. When a check has **failed**, the build is refused unless a reason is given: the screen shows **Accept anyway** with a reason field, and the reason, the failed checks, the time and the person are kept on the build record (`override`). A check that did not run is not a failure, and the screen lists it as not tested, not as passed. Files outside the boxes are never copied, with or without a reason. Accept also copies nothing, reason or not, when any file of a built box was changed, added or removed in the client folder since the build started (a test case added by hand or saved from a run, a Generate, a Save on the Code tab): the message names the files, and the way on is to reject and build again, or to put them back as they were.
6. After accepting, the component is loaded into the platform and the workflow compiles with no box missing. Only this workspace can use it, and a workflow uses its own component before one of the same name in another workflow.

### Extra test cases

A box that needs code often has one example, or none. So before any code is written, the provider is asked once per box for more (`packages/builder/src/ai-cases.ts`): at least one **normal**, one **edge** and one **bad input** case, at most 8. It is given the box's `contract.ts`, the shared shapes, the rules in the box's `README.md` and the cases the box already has, and never the real cases saved from runs. It answers with JSON and Code Hands AI writes the file, so the provider cannot touch a case in doing so.

- The new cases are added at the end of `components/FOLDER/NAME/tests/cases.yaml`, each with `writtenBy: AI` and its `kind`. The cases already there, and the comments, stay as they were. They reach the client folder only on **Accept**, and show in the diff before that.
- The code must pass them. A failing one is repaired like any failed check, and a build that still fails one needs a reason to be accepted.
- A case the build cannot use is left out and named: no input, an input that does not fit the contract (other than a refusal), an expected field the box does not return, a placeholder, or an input that is there already. A kind that got no case is named too. If the call fails, the build goes on and says so.
- **AI-written cases can be wrong.** Read them in the diff. To keep a case as your own, delete its `writtenBy` line.
- Once code is accepted it is frozen with its cases: a later build of the box asks for none. When a box whose contract changed since is built again, the earlier AI cases are dropped and new ones asked for. Build it offers only boxes with no loadable code, so an old `component.ts` that still loads is not offered; remove it first.
- Generate and the rebuild check look past the AI cases, so adding them does not count as a hand edit. When Generate has new content for that `cases.yaml`, it writes it without the earlier AI cases.

The build screen counts the test cases of the last attempt as passed, failed and not run (`testCase` on a check line says whose case it is), and lists under **Stays untested** every case that did not run, with the reason, and what the AI could not give (`extraCases` on the build record). This is one extra call to the provider for each box.

### Code rules

Every build has a check line **Code rules** (`packages/builder/src/code-rules.ts`), and so does Save on the Code tab. The code is read, not run, so comments and strings do not count. It covers every code file in the box's folder and the files they import. A component:

- imports only `zod`, `@ap/core`, `@ap/components`, `@ap/ports`, files in its own folder and the shared shapes in `schemas/`, and so never another component;
- does not use `process` (which includes `process.env`), `fetch`, `WebSocket`, `XMLHttpRequest`, `EventSource`, `require`, `eval`, `Function(...)`, `globalThis`, `global` or `self`, and imports no `node:` module: network and files go through the ports on `ctx`;
- does not `import()` a name worked out while running;
- is a component the platform can load: it default-exports `defineComponent({...})` with config, input, output and run, its name matches its folder, and its kind is a known one.

The checks do not load or run code that breaks a rule, and its test cases show as not tested. Save on the Code tab is different after the checks: the file stays in the folder and the console loads it at once, also when a check failed. A deployment keeps the code it was made with, so deploy the workflow again to run the change. The components in the library and in the blueprints are tested against the same rules. The rules catch mistakes and shortcuts. **They are not a security boundary**: code written to hide what it does can pass, so read the diff before you accept.

### What a build used

Tokens and cost are stored as the provider reports them, per attempt (`attempts[].usage`), per request for extra test cases (`extraCases[].usage`) and for the build (`usage`: `tokensIn`, `tokensOut`, `costUsd`). Nothing is estimated from a price list. A total is there only when every one of those calls reported that figure, otherwise the screen says the cost is unknown.

| Provider | Tokens | Cost |
| --- | --- | --- |
| Claude Code CLI | yes, cached input included | yes. It is the program's own figure; with a subscription sign-in it is not a charge |
| Codex CLI | yes (from `--json`) | no |
| Anthropic, DeepSeek, OpenAI, OpenAI-compatible | yes | no |

The CLI formats were not checked against a real run; the tests use stand-in programs.

## Measuring Build it

`pnpm build:eval` (`tools/build-eval.ts`) runs Build it on three invented processes (`tools/build-eval-specs.ts`: a library late fee, a meeting room request, an expense claim), 6 boxes that all need code. It writes `report.md` and `report.json` to `.data/build-eval/TIME/`, which git ignores: boxes built, fixed test cases passed, checks passed, failed and not run, attempts, time, and tokens and cost when the provider reports them. The working copies stay next to the report, so the code can be read. Nothing is accepted or written to `clients/`.

On its own it uses prepared answers and calls no AI, which only shows that the harness works (one answer is wrong on purpose, so a repair shows):

```powershell
pnpm build:eval
```

A real provider needs its name and `--yes`. Without `--yes` it prints what the run may spend and calls nothing:

```powershell
pnpm build:eval --provider claude-cli
```

Then try one spec (at most 5 calls):

```powershell
pnpm build:eval --provider claude-cli --yes --only library-late-fee
```

And all three (at most 15 calls):

```powershell
pnpm build:eval --provider claude-cli --yes
```

The names are `anthropic`, `claude-cli`, `codex-cli`, `deepseek`, `openai` and `compatible`. Keys come from the environment or the console's AI settings (`.data/console`, or `JIFFY_DATA_DIR`), and so does the model. Claude Code uses your subscription unless AI settings let it use `ANTHROPIC_API_KEY`; its own settings can still hold a key, so check which account AI settings shows before the first run. `--repairs 0` to `3` sets the extra attempts (2 unless changed).

To read the numbers: the AI is shown the fixed test cases, so passing them does not prove the code is right for other input. A provider that returns files (the API ones) is not shown `contract.ts` or `README.md` on the first attempt, only the task with each box's purpose and the test cases. The prepared answers are in `tools/build-eval-specs.ts`, so a CLI agent that reads outside its working copy could find them.

## Deploy and run

Deploy as draft takes the prompt files that changed since they were last taken as new prompt versions (an unchanged file never replaces a screen edit, and when both changed it asks which to keep), creates a bundle and points the `draft` label at it. The bundle holds the workflow's custom components and the local files they import, so a worker runs it without the client folder, and a run that waits for a person finishes on the code it started with. That code runs as it does here: each box in a process of its own, with nothing to import but its own files, zod and the platform packages. A deployment made before this holds only a path: a run of it that needs custom code fails with "Deploy this workflow again", except on a server that has the folder ([client boxes](deploy.md#client-boxes)). Run a test (on the workflow page, the client folder page and Deployments) deploys the draft first when there is none and says so, then runs a sample with a result in plain words: finished, waiting for a person (with a link to the Review queue), failed (the box and the cause) or refused (budget, input that does not fit, a rule, a missing connection). A folder from a blueprint that has no usable case offers "Add the blueprint's sample cases" (`POST /api/clients/:name/add-samples`, which never overwrites a case the owner wrote and does nothing the second time). A test calls no real system by itself: when a draft or staging connection is a real one, it is refused until the owner presses "Run once against your test system" and confirms, each time. A live connection is never called by a test. The run runs the draft in the demo workspace: the model and the ERP are the stand-ins that ship with the backend, so nothing outside the machine is called.

A folder with `knowledge.yaml` or `assistants.yaml` gets its collections of documents and chat assistants set up by the same Deploy, before the bundle is made. See [Documents, chat assistants and routes for other products](#documents-chat-assistants-and-routes-for-other-products) for what is made at once and what waits.

## Tests

- `packages/builder/test/interview.test.ts`: state machine, patches, question rules.
- `packages/builder/test/generate-build.test.ts`: golden files, folder writes, compiler errors, build with a scripted provider (type check really runs), accept, reject, stray files.
- `packages/builder/test/documents-chat.test.ts`: the decisions about documents, chat assistants and routes for other products with a scripted provider, named by the decision (documents only, an assistant with documents, an assistant with a table and no documents, neither, routes on and off, settings for two kinds of documents, a correction by the owner), each check in code, patches, old specs, and that a system that needs neither is byte for byte what it was.
- `tests/folder-documents-chat.test.ts`: the two files set up on a real platform with a stand-in model: collections empty with their settings, nothing twice, an assistant that waits until its workflow is live or its table is there, and one message answered through the generated chat workflow.
- `apps/console/test/documents-chat.test.ts`: the same path through the routes of the console: interview, Generate, Deploy, and the setup again once the workflow is live.
- `packages/builder/test/repair.test.ts`: repair after failed checks with a scripted provider (passes on the second attempt, stops at the cap, stops on a provider error, cannot pass by changing a test).
- `packages/builder/test/ai-cases.test.ts`: the extra test cases with a scripted provider (asked before the code, added without changing the owner's cases, must pass, cannot be weakened, frozen with accepted code).
- `packages/builder/test/case-runner.test.ts`: bad input cases, who wrote a case, and cases that did not run.
- `packages/builder/test/code-rules.test.ts`: the code rules, the library and blueprint components against them, and what a build records as used.
- `tests/build-eval.test.ts`: `pnpm build:eval` with prepared answers, and that nothing real is called without `--yes`.
- `packages/ai-providers/test/providers.test.ts`: all three providers with a fake executable and a fake HTTP server.
- `packages/ai-providers/test/usage.test.ts`: the tokens and cost each provider passes on.
- `apps/console/test/console.test.ts`: the routes, ending with a scripted interview that generates the folder, builds the missing box, deploys it and runs it in the engine.
- `tools/make-walkthrough-script.ts` writes the same scripted replies to a file so the console can be walked by hand (see [console.md](console.md)).
