# Assistants: a chat that answers from what it was given

An **assistant** answers the questions of a customer from the collections of documents, the tables and the tools it
was given. Code decides what it may read and call. That the answer stays within what was found is something the
model is told, and code enforces it in one case: when the search found nothing, the answer is the sentence from the
settings and not the model's. It names its sources, and it passes the conversation to a person when its rules say so.

An assistant is two things: a set of **settings**, and a **workflow** that runs one turn. Every message of a
conversation is one recorded run of that workflow. So a turn can be opened on the Runs screen, replayed, priced and
checked like any other run, and the rules that hold for runs (budgets, recording, policies) hold for a chat too.

Every part is optional. A workspace with no assistant has none of this, and a workflow with no chat can still use
the box `agents/assistant` with its settings written in the workflow.

This page says what is built, what was only tried with stand-in models, and what is not built. See the last section.

## Use it

1. Make a collection of documents on the **Knowledge** screen (see [knowledge.md](knowledge.md)).
2. Make an assistant that may search it, on the **Assistants** screen (Add an assistant, then try it under Test chat)
   or by the route:

```
POST /v1/assistants
{ "title": "Help desk", "settings": { "knowledge": ["help-center"] } }
```

   This stores the assistant as `help-desk` and deploys its workflow `assistant-help-desk` as live.

3. Ask it:

```
POST /v1/assistants/help-desk/ask
{ "message": "How long does a refund take?" }
```

   The answer holds the conversation and the turn of the assistant twice: as the client's own people see it
   (`admin`) and as a customer would see it (`customer`). Send the next message with `"conversation": "<id>"`.

The routes are in [api.md](api.md) under "Assistants". They are for the console and for the client's own people.
The routes another product calls with a key of its own are a separate set (`/v1/x`).

## The settings, one by one

A change names only what it changes; what is not named keeps its value. Settings saved before a field existed load
with the default of that field.

| Setting | Default | What it does |
| --- | --- | --- |
| `instructions` | empty | What the assistant is for and how it speaks. Put into the prompt as it is written. |
| `model` | empty | The model that answers. Empty means the model the workflow falls back to: the stand-in `fake-fast`, which a deployment answers with what the workspace runs with when the console has set that. There is no other default model of a workspace. |
| `knowledge` | none | The collections it may search. It searches every one of them with the full question before the model is asked. |
| `customerKnowledge` | off | Also search the collections that belong to the customer of the conversation. Which those are is asked from the knowledge service for the customer of the run, never taken from the message. |
| `tables` | none | The client's own tables it may look rows up in (`table-find`). |
| `tableCustomer` | none | For a table, the column that holds the customer key of a row, or `null` for a table that all customers share. A table that is not named here is held to its column `customer`. See "The rows of one customer". |
| `tools` | none | Other tools it may call, by name. A tool that writes is called only when it is named here. `GET /v1/assistants/tools` lists the names, and the Assistants screen offers them to tick. No assistant can be called `tools`. |
| `grounded` | on | Answer only from what was found. With nothing found the answer is `nothingFound`. Off, the model may answer from what it knows where the sources say nothing. |
| `nothingFound` | "I could not find this in what I am allowed to read." | What it says when nothing it may read covers the question. |
| `followUps` | `rewrite` | `rewrite`: a follow-up such as "and for a loan?" is first made into a full question by one model call, and that question is searched. `as-is`: the message is searched as typed. |
| `history` | 6 | How many earlier turns the model sees. |
| `maxSteps` | 4 | How many model steps one turn may take (at most 12). |
| `show.customer` | `titles` | What a customer sees of the sources: `none`, `titles` or `quotes`. See "The two views". |
| `show.admin` | `full` | What the client's own people see: `full` or `none`. |
| `handover.whenAsked` | on | Pass the conversation to a person when the customer asks for one. |
| `handover.afterMisses` | 0 | Pass it on after this many answers in a row that found nothing. 0 means never. |
| `handover.topics` | none | Pass it on when the question is about one of these topics, in plain words. |
| `handover.to` | empty | Who is asked, in words, for example "the support lead". It is shown with the question and gives nobody rights. |
| `handover.message` | "I have passed this to a person. They will answer here." | What the customer is told when the conversation goes to a person. |
| `api` | off | Whether the routes for other products may reach this assistant. The console routes do not look at it. |

What the settings allow is checked in code on every call, whatever the model asks for: a collection or a table that
is not on the list is never searched, a tool that is not named is never called, and the model is told so in its
next step. A source the model cites that is not among the found ones is dropped. Code applies the rules for
whether anything was found and whether a person takes over. It uses the result of the search, the message and
what the model reports about its own answer, so a model that reports wrongly can still mislead those two rules.

### The rows of one customer

In a turn that has a customer, the table tools of the assistant see and write only the rows of that customer. The
box does this in code on every call, whatever the model asks for.

| The table | In a turn that has a customer |
| --- | --- |
| has a column `customer`, and `tableCustomer` does not name it | held to the rows whose `customer` is the customer of the turn |
| is named in `tableCustomer` with a column, for example `{ "orders": "buyer" }` | held to the rows whose `buyer` is the customer of the turn |
| is named in `tableCustomer` with `null` | shared by all customers: every row is read, and nothing is added to a row |
| has no column `customer` and is not named in `tableCustomer` | not read and not written. The model is told in plain words that the table is not set up for customers, and the step says so |

What "held" means for each tool:

- `table-find`: the column with the customer of the turn is added to the condition. What the model sent for that
  column is replaced.
- `table-insert`: the column is set to the customer of the turn, whatever the model sent for it.
- `table-update`: the row is changed only when it is a row of that customer, and the column itself is never changed.
  The tool looks at the row first and then changes it, in two statements: a row that moves to another customer
  between the two is still changed.
- `table-claim`: the row is written as a row of that customer. A key that another customer has taken is answered as
  taken, and nothing of that row is given.
- Any other tool whose name starts with `table-` is not called for such a table in a turn that has a customer.

The customer of a turn is the customer of its run: the one a key speaks for, or the one that whoever starts the
conversation names. A turn with no customer is not narrowed: a person of the team who asks in the console with no
customer, or an assistant for the client's own people, reads every row of its tables. So an assistant that other
products reach with a key that names no customer reads every row too. Give such a product a key that speaks for one
customer, or have it send the customer with every conversation.

The box learns that a table has no such column from the refusal of the table itself: the call is made with the
column, and the table answers that it has none. Nothing is read in that call. There is no field for `tableCustomer`
on the Assistants screen yet: it is set through the API (`PATCH /v1/assistants/:name`).

### Which collections an assistant can be saved with

Making or changing an assistant is refused with 400 and a plain sentence when `knowledge` names:

| The collection | What the sentence says to do |
| --- | --- |
| does not exist | make it under Knowledge first, or take it out of the list |
| belongs to one customer | take it out of the list and turn on `customerKnowledge`: the assistant then reads it in the conversations of that customer only |
| lists the workflows that may search it, and the workflow of the assistant is not one of them | add the workflow to that list under Knowledge, or take the collection out |

A change is checked only when it names `knowledge` or moves the assistant to another workflow. A change of the title
or of another setting is never held up by a collection that was removed since.

This check happens when the assistant is saved. It cannot see what happens later: a collection can be removed, given
to a customer or shut to the workflow after the assistant was saved. At the time of a turn nothing changed: the
knowledge service refuses the search, nothing is read, and the turn is `failed` with that reason in the admin view.
The customer sees no text.

### The link of a source

A document whose detail `url` is an `http` or `https` address gives that address to every passage of it, and the
assistant box puts it on the source as `link`. Any other value (no scheme, `javascript:`, `ftp:`, spaces) gives no
link. A customer gets the link only with `show.customer` `titles` or `quotes`, and only for a source the answer
cites. The box `code/search-knowledge` hands the same link on, as `link` of a passage.

## How a turn becomes a run

`ask` does this, in this order:

1. It stores the customer's message as a turn, and after it a turn of the assistant with the status `pending`.
   The text is stored as the workspace records things (see [recording-privacy.md](recording-privacy.md)): an
   address or a card number that a run would show as a marker is a marker in the conversation too. The run of
   this message works with the message as typed. The earlier turns of a later message are the stored ones, so
   from the next message on the model sees the marker and not the value: an assistant cannot look up an order by
   an address the customer gave two messages ago when the workspace does not record addresses.
2. It starts a run of the assistant's workflow. The run starts with the name of the assistant, a copy of its
   settings as they are at that moment, the conversation, the message, the earlier turns the model may see, and how
   many answers in a row found nothing. Because the settings travel with the run, a replay of the run answers with
   the settings of that day, whatever the assistant was changed to later. The box takes settings from the input
   only in a run that this service started as a turn of a conversation, or in a replay of such a run. The engine
   knows how a run was started and the input cannot claim it. A run of the same workflow that somebody started
   through the route that starts runs, a schedule, a webhook or another workflow stops at the box when its input
   carries settings, before anything is searched or asked. A run of a chat workflow that was started that way with
   the message only stops at the box too, with the same words: the chat trigger fills in the default settings when
   none came, so the box cannot tell the two apart. Ask the assistant instead (`POST /v1/assistants/:name/ask`, or
   its test chat). The settings written in a workflow under `assistant` are used only by a workflow that does not
   hand `$.trigger.settings` to the box.

   **Run a test** and a try in the Playground are the other way to run a chat workflow. The request gives the
   message (a sample may also give a `customer` key and earlier messages of the customer), and settings in the
   request are refused with `400` before any run. The server reads the settings itself: from the assistant of the
   workspace that answers with the workflow, else from `assistants.yaml` of its folder, else from its blueprint, and
   the answer of the call says which (`chat.settingsFrom`). The run is then started as one turn of a conversation.
   It makes no assistant and no conversation, so earlier messages of a sample are given to the model as what the
   customer wrote, without the answers they got. When no assistant answers with the workflow, or more than one
   does, the call answers `409` in plain words and starts nothing. A try that starts from a real turn keeps the
   settings that turn was kept with.
3. It waits for the run: until it has ended, or until it waits for a person. With the embedded database (the desktop
   app, the browser version, a server with no `DATABASE_URL`) the call runs the worker itself, one pass at a time.
   With `DATABASE_URL` set, the worker process does the work and the call only looks again every 100 milliseconds.
4. It writes what the run gave into the turn: the answer, the sources, the steps, the cost of the run and the status
   `done`. This step is called **settle**. It reads everything from the run record, as the run record shows it.

The hard cases:

- **The run takes too long.** After 60 seconds (`AP_ASSISTANT_WAIT_MS`, in milliseconds) the call gives back the
  turn as `pending` (the route answers 202). Nothing is lost: reading the conversation settles every turn whose run
  has ended since.
- **A second message while the first is still answered.** It is refused with 409 and a plain sentence. One message
  of a conversation at a time.
- **The same call twice.** The request id of the run is the id of the pending turn, so a repeated start gives the
  same run. Turn numbers are unique in a conversation, and a run has one turn of the assistant, so two calls at the
  same moment cannot both write.
- **The run fails or is cancelled.** The turn is `failed`. The customer sees no text; the admin view has the error
  of the run. The conversation goes on, and a failed turn is not among the earlier turns of the next one.
- **The program stops between the turn and its run.** The next read looks for the run by its request id and goes
  on with it. When there is none after 30 seconds, the turn is `failed` with "the run of this turn was never
  started".
- **The run cannot be started at all** (for example the workflow is not live). The two turns are taken away again,
  the conversation is as it was, and the call answers with the error.

Settle is safe to call any number of times and from two places at once: every write names the state it expects,
so the second call finds nothing left to do.

### The customer of a conversation

`ask` may name a customer key. The run is started for that customer, as a webhook with a customer header is: the
customer's own prompt texts, values and workflow apply, and with `customerKnowledge` on, the customer's own
collections are searched. A key with no customer of that name on the Customers screen works too: the run carries
the key, has no customer name and no customer texts, and `GET /v1/customers` reports the key under `unlisted`.

The conversation keeps the key. Later messages need not name it again, and a message that names another key is
answered as if the conversation did not exist.

### What counts as a miss

The count that `handover.afterMisses` looks at is the number of answers in a row that found nothing, counted back
from the newest. An answer that found something ends the count. So does a turn that went to a person, and so does
the answer of a person: after a handover the count starts again. A turn that failed or still waits is passed over.

## The workflow of an assistant

Making an assistant deploys this workflow as live, unless the assistant names another one:

```yaml
workflow: assistant-help-desk
nodes:
  message: { use: triggers/chat }
  answer:
    use: agents/assistant
    in: { message: $.trigger.message, history: $.trigger.history, settings: $.trigger.settings, misses: $.trigger.misses }
  handover: { use: decisions/rules, config: { rules: ["data.handover exists"] }, in: { data: $.nodes.answer } }
  person:
    use: reviews/person
    config: { who: a person, question: "This conversation was passed to a person. ..." }
    in: { data: $.nodes.answer.forPerson, why: $.nodes.answer.handover.reason }
edges:
  - message -> answer
  - answer -> handover
  - handover.yes -> person
```

The person box is given `forPerson` of the reply and not the whole reply: see "What the person is given" below.

The settings travel with every message, so a change of settings needs no new deployment. Two things are written
in the workflow itself: who is asked (`handover.to`), so the workflow is deployed again when that changes, and the
prompt versions, which a deployment keeps as they were when it was made. To take up a prompt text that was changed
since, send `PATCH /v1/assistants/:name` with `{ "workflow": null }`: that deploys the assistant's own workflow
again.

The prompts of the box (`assistant.answer`, `assistant.open`, `assistant.rewrite`) are put into the prompt store of
a workspace the first time an assistant is made there. A prompt that already has a version is left alone.

The name of this workflow, `assistant-<name>`, is the name a collection lists (`access.workflows`) when it limits
which workflows may search it. That limit belongs to the collections ([knowledge.md](knowledge.md)); no test of
this page ran an assistant against a collection with such a limit.

**Another workflow.** An assistant may name a workflow of your own instead (`workflow` when it is made or
changed). It has to be live and start with `triggers/chat`. The answer of a turn is then read from the box
`agents/assistant` of that workflow, whatever the box is called there. A run in which no such box answered makes
the turn `failed`.

## Handover to a person

When the box decides that a person takes over, its answer is the handover message, and the workflow asks a person
through the review box. From there on:

- The turn is `done` with the handover message. Both views say `handedOver: true`. Only the admin view says why.
- The conversation is `waiting-person`. The question is in the review queue like any other review
  ([review.md](review.md)). Whether somebody is told about it by mail or in a chat follows the review notices of
  the workspace; that was not tried for a handover.
- The conversation still takes messages. Each is its own turn and its own run, and the open handover stays open.
- The person answers the review. What the customer is told is the field `answer` when the person changed it, else
  the person's comment.
- When the run has gone on and ended, the next read of the conversation adds a turn with the role `person` and
  those words, once, and the conversation is `open` again (when no other handover of it is still open).
- A person who approves or rejects without changing the answer and without a comment said nothing to the customer:
  the handover is closed and no turn is added. The same happens when the run is cancelled.

The person's words are stored as the review keeps them, so the recording rules of the workspace apply to them too.

### What the person is given

A review is read by everybody in the workspace who may read reviews, and not all of them may have the admin view
of a turn. So the data of the review of a handover is cut down to three things, which the box writes into every
reply as `forPerson`:

| Field | What it is |
| --- | --- |
| `question` | The full question of the turn: the message as typed, or the follow-up as it was rewritten. |
| `answer` | What the customer was told (the handover message). The person writes the words for the customer here. |
| `sources` | The titles of the documents the search found. |

It holds no passage, no step, no score and no setting. A person who needs those opens the conversation on the
Assistants screen, which shows the admin view of the turn to those who may have it.

What this does not cover yet:

- **The workflow an assistant gets by itself** (above) is wired this way, and that is tested
  (`tests/assistant-chat.test.ts`). An assistant that was made before this change keeps the workflow it was deployed
  with, which gives the person the whole reply, until it is deployed again: `PATCH /v1/assistants/:name` with
  `{ "workflow": null }`.
- **The blueprints** `help-center-assistant`, `order-desk-assistant` and `staff-policy-assistant`, and a chat
  workflow that the builder writes, map `forPerson` to the person box too. The builder is told to, and a check refuses
  a review that is given the whole reply of the assistant. A workspace that was set up from one of
  them before this change keeps the workflow it was deployed with until it is deployed again. In a workflow of your
  own, map `$.nodes.answer.forPerson`: nothing stops a workflow from mapping the whole reply.
- **The field `source` of a review** in the review queue is the input of the run. For a turn of a conversation it is
  cut to the message alone, in the list of open reviews and in the list of answered ones, so the settings of the
  assistant and the earlier turns are not in it.

## The two views

A stored turn holds everything: the passages, their scores, the steps, the cost. It never leaves the server as it
is. One function, `viewFor(settings, audience, turn)`, builds what an audience gets, field by field from a list of
allowed fields. A field that is added to a stored turn later is in no view until it is written down there. Every
route that gives out a turn calls it, with the settings of the assistant as they are now.

**A customer** gets `{ id, n, role, text, at, status, handedOver, sources? }`:

| `show.customer` | `text` | `sources` |
| --- | --- | --- |
| `none` | the marks such as `[1]` are taken out | not there |
| `titles` | as stored | `{ n, title, link? }` of each source the answer cites |
| `quotes` | as stored | adds `heading?`, `page` and `quote`, the passage |

Only the sources the answer cites are shown. The other passages a search found stay on the server, also in a turn
that went to a person or found nothing. A customer never gets: scores, which search found a passage, the steps,
the cost, the run id, the ids of documents and passages, the name of a collection, the full question that was
searched, the reason of a handover, the error of a failed turn, or who wrote a turn.

**The client's own people** get the same fields, with `text` as it is stored (with the marks), and `runId`,
`found`, `question`, `steps`, `cost`, `handover`, `handoverState`, `cites`, `by` and `error`. With `show.admin`
`full` they also get `sources` with the passages, their scores and which search found them. With `none` they get
no sources, and each step comes without its `detail`, because the detail of a step can repeat passages, rows of a
table or the model's own words.

What `show` governs is the answers of the assistant. The run record of a turn holds everything the run did, and it
stays behind the permissions of runs: whoever may open runs can read it there. The client view of runs
(`GET /v1/client/runs/:id`, which every role may read) gives for a turn of a conversation the answer text and the
names and states of the steps, and nothing else of the run: no passages, no step details, no searched question and
no settings of the assistant.

## Where it runs

The service and the routes are the same server code everywhere, and they use nothing that only a server has.

- **Desktop app:** everything, on your own computer. A call to `ask` runs the worker itself.
- **Browser version with no server:** the same code runs inside the tab, on the embedded database. This was not
  tried in a browser by the tests of this page.
- **API process:** the same routes. With `DATABASE_URL` set, a worker process has to run, or every turn stays
  `pending`.

## What is built, what was only tried with stand-ins, what is not built

**Built and tested**

- The box `agents/assistant`, the trigger `triggers/chat` and the tool `list-knowledge`.
- Assistants: make, list, read, change, remove, with a workflow of their own or one they name.
- Conversations: `ask` and settle as described above, the earlier turns and the count of misses carried from turn
  to turn, handover and the person's turn, the time limit, the refusal of a second message, the repair of a turn
  whose run was lost.
- The two views and the console routes.
- The refusals when an assistant is saved with a collection it cannot read, and the refusal at the time of a turn.
- The link of a source, from the detail `url` of its document to the customer view.
- A customer's own collections through `ask`: two customers with a collection each, a third with none and a
  conversation with no customer. Each reads its own and nothing of the other.
- Assistants that a blueprint sets up, and chat turns as test cases of a blueprint (see
  [blueprints.md](blueprints.md)).
- The rows of one customer in the tables of an assistant, for the four table tools, a table with another column, a
  shared table and a table with no column for the customer (`tests/assistant-customer-rows.test.ts`).
- The data of the review of a handover, for the workflow an assistant gets by itself
  (`tests/assistant-chat.test.ts`).

**Practice answers**

With no real model chosen, the stand-in model answers a turn so that a new assistant says something in a demo. The
answer starts with "Practice answer, not from a real model." It repeats the start of the first source and cites it,
or says that nothing covers the question when the search found nothing. A follow-up is searched as it was typed. A
blueprint's scripted model comes first; the practice answer is only for a turn no script plays. It is not a real
answer and says nothing about how a real model would do.

**Tried only with stand-in models**

- Every test uses a scripted model that plays what the test tells it to. No real model has answered a turn. How
  well a real model keeps to the JSON shape of the box, cites, and says that it found nothing is not measured.
- Everything ran on the embedded database, in one process. Two calls at the very same moment on a real Postgres
  with several processes are guarded by a row lock and two unique keys, and were not run there.
- The customer's own collections (`customerKnowledge`) were tried on the embedded database only, with customer keys
  that are not on the Customers screen.
- The Assistants screen with its test chat was checked by the type check and by tests of its words and of what it
  sends (`apps/console/test/assistants-screen.test.ts`). It was not clicked through in a browser.

**Not built**

- No token by token streaming: the model port of the engine has none. The console routes do not stream at all.
- No notice to the customer when a person has answered. The person's turn is there the next time the conversation
  is read; nothing is pushed.
- No way to close a conversation. The status `closed` exists and is refused by `ask`, but nothing sets it.
- The retention rules of a workspace do not reach conversations. Turns stay until their assistant is removed,
  also after the data of their runs was purged.
- Removing an assistant removes its conversations and turns. It does not take away its workflow, and it does not
  cancel runs that still wait for a person: their reviews stay in the queue. An assistant that came with a blueprint
  and was removed is not made again when the console sets the workspace up the next time (see docs/blueprints.md).
- The list of conversations is not brought up to date: a conversation shows `waiting-person` there until it is
  opened after the person answered.
- A replay of a turn's run is a run like any other. It writes nothing into the conversation.
- A turn in which a tool call failed cannot be replayed: the engine keeps no failed calls for a replay.
- The check of the collections of an assistant runs when it is saved, not when a collection changes. Nothing tells
  the owner of an assistant that a collection it names was removed or shut since; the next turn fails with the reason.
- A field for `tableCustomer` on the Assistants screen and in the builder. It is set through the API.
- The handover rule `model` is in the type and is never given.
- The phrases that mean "I want a person" and the match of topics are plain English words only.
- The messages of the test chat in the console are live runs: they count in the numbers and the cost of the
  workspace.
