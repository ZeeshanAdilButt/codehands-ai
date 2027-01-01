# Routes for other products

Another product (a shop, a portal, the server behind a help widget) can keep the documents of a workspace up to date
and let its users talk to a chat assistant of that workspace. It calls the routes under `/v1/x` with a **key** that the
client's own people made for it.

This page is the guide. The list of routes is also in [api.md](api.md) under "Routes for other products", keys are
explained there under "API keys", assistants in [assistants.md](assistants.md) and collections of documents in
[knowledge.md](knowledge.md). What is built, what was only tried with stand-in models and what is not built is said
in the last section.

The examples use `https://flows.example.test` for the address of the API and `$KEY` for the key.

## The key

A key looks like `chk_<workspace>.<id>.<secret>` and is sent on every call:

```
Authorization: Bearer chk_...
```

- It is made in the console, or with `POST /v1/api-keys`, by the agency owner or the client's admin. The whole key is
  shown once.
- It is a secret of the other product's **server**. Anyone who holds it can do what the key may do. Do not put it in
  a web page or an app that users install: a key that is safe there is not built.
- The workspace is the one in the key. The routes under `/v1/x` take no `x-tenant-id` header (one that is sent is
  ignored), no session and not `AP_API_KEY`. A key opens no route outside `/v1/x`.

What a key may do is decided when it is made, and nothing in a request changes it:

| Field of the key | What it decides |
| --- | --- |
| `scopes` | which routes it may call. Each route below names the one scope it needs: `documents.read`, `documents.write`, `settings.read`, `settings.write` or `chat` |
| `bases` | a list of collections. When set, the key reaches only those |
| `assistants` | a list of assistants. When set, the key reaches only those |
| `customer` | the id of one customer. The key then speaks for that customer only (see "One customer" below) |
| `view` | `customer` (the default) or `admin`: how much of an answer leaves the server |
| `turnsPerDay` | how many chat turns it may take in one day (UTC) |

Two switches in the console come before every key: a collection and an assistant each have a switch **api** ("other
products may reach it"), and it is off until somebody turns it on. With the switch off, the collection or the
assistant does not exist for any key. An assistant answers from the collections in its `knowledge` setting, so an
assistant that is set to read a collection whose switch is off does not exist for a key either, even with its own
switch on: otherwise a chat would read the closed collection out.

## What a key cannot see answers 404

A collection or an assistant with `api` off, one that is not on the key's list, a collection or a conversation of
another customer, and anything of another workspace all answer `404` with the same words as something that does not
exist, and are left out of every list. So a key cannot find out what else is there.

The other refusals:

| Status | When |
| --- | --- |
| `400` | the body is not what the route takes (a field it does not know is refused, not ignored). Also a text of the body, or a name or an id in the address, that holds a zero character (`\u0000`) or half of a character pair (`\ud800` alone), which cannot be kept. Also a name for a new collection that cannot be used |
| `401` | no key, an unknown, revoked or expired key, or anything that is not a key. One message for all of them |
| `403` | a good key without the scope of the route; a key that speaks for one customer and names another, or tries to change a collection that is not that customer's, or an assistant; a change to an assistant that no key may make; a workspace that is suspended |
| `404` | see above |
| `409` | a name that is taken by a collection the key can see, a second message while the first is still being answered, or a conversation that is closed |
| `413` | a body over 25 MB |
| `429` | the key has used its chat turns for today |
| `500` | the server failed. The answer is a fixed sentence and a `requestId`, never the words of the error: those are in the log of the server under that id |

An error is `{ "error": "<a plain sentence>" }`.

## Collections of documents

| Call | Scope | What it does |
| --- | --- | --- |
| `GET /v1/x/collections` | `documents.read` | the collections the key reaches |
| `POST /v1/x/collections` | `settings.write` | makes one |
| `GET /v1/x/collections/:name` | `settings.read` | one collection with its settings |
| `PATCH /v1/x/collections/:name` | `settings.write` | its title, and how it is cut and searched |
| `GET /v1/x/collections/:name/documents` | `documents.read` | its documents |
| `POST /v1/x/collections/:name/documents` | `documents.write` | adds a document, or a new version of one |
| `GET /v1/x/collections/:name/documents/:id` | `documents.read` | one document with its text and passages |
| `PUT /v1/x/collections/:name/documents/:id` | `documents.write` | other content under the same id |
| `DELETE /v1/x/collections/:name/documents/:id` | `documents.write` | removes it |
| `POST /v1/x/collections/:name/reindex` | `documents.write` | cuts again and makes what is missing in the index |
| `POST /v1/x/collections/:name/search` | `documents.read` | searches it |

Make a collection and put a document in it:

```bash
curl -X POST https://flows.example.test/v1/x/collections \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{ "title": "Help center" }'
# 201 { "name": "help-center", "title": "Help center", "customer": null, "documents": 0, ... }

curl -X POST https://flows.example.test/v1/x/collections/help-center/documents \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{ "id": "refunds", "title": "Refunds", "data": "A refund is paid within 5 working days.",
        "details": { "url": "https://shop.example.test/help/refunds" } }'
# 201 { "id": "refunds", "title": "Refunds", "version": 1, "status": "ready", "passages": 1, ... }
```

- A collection made here is open to other products from the start (its `api` switch is on). `name` is made from the
  title when it is left out.
- Names are one per workspace, whoever a collection belongs to. When the name is taken by a collection the key can
  see, the answer is `409` and says so. When it is taken by one the key cannot see (of another customer, off the
  list of the key, or closed to other products), the answer is `400` and says only that the name cannot be used,
  not that a collection has it. This does not hide that the name is taken: a name that is free would have been
  made. So a key with `settings.write` can find out, one try at a time, which names are in use in the workspace. It
  learns nothing else of such a collection: not whose it is, and nothing of what is in it. Do not put anything
  secret into the name of a collection.
- The answer to `POST` and `PATCH` of a collection holds its settings only when the key also has `settings.read`.
  With `documents.read` and not `settings.read` it holds what the list of collections holds. With neither it holds
  the `name`, `title`, `customer` and `updatedAt`.
- A text of a call that holds a zero character (`\u0000`) is refused with `400` before anything is written: a
  name, a title, a tag, a detail, a message, a customer key or a question, and a name, an id or `?customer=` in the
  address of the call too (`%00`). The content of a document (`data`) is the one exception: zero characters are
  taken out of it when it is read.
- The same goes for half of a character pair. JSON writes a character outside the basic plane (an emoji, say) as two
  halves, `\ud83d\ude00`. One half with no other half next to it (`\ud800`) is what a text that was cut in the middle
  of an emoji ends in. A text of the body that holds one is refused with `400` in plain words before anything is
  written or counted, also in a title or a customer key, where the database would have kept it as a replacement
  character. The content of a document (`data`) is again the exception: it is kept, with the half as the database
  leaves it.
- A document is text (`data`), or a file: `{ "filename": "terms.pdf", "encoding": "base64", "data": "<base64>" }`.
  The kinds of file that can be read are listed in [knowledge.md](knowledge.md).
- The `id` of a document is at most 80 letters, digits, dots, dashes and underscores, and not dots alone. Left out,
  it is made from the file name or the title.
- Sending an `id` that exists with other content makes a new version and keeps the earlier content. `PUT` does the
  same for a document that must already be there (`404` otherwise). Earlier versions are read and brought back in the
  console; the routes for other products do not list them.
- `details` are short facts about a document, such as its `url` or its owner: up to 30, each a name and a text.
- A passage of a search and a source of an answer carry a `link` when the document has a detail called `url` that
  is an `http` or `https` address. A customer key gets the link of a source with the views `titles` and `quotes`,
  so put no internal address into `url`.

Search:

```bash
curl -X POST https://flows.example.test/v1/x/collections/help-center/search \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{ "question": "how long does a refund take", "take": 3 }'
# { "found": true, "passages": [ { "id": "refunds", "document": "refunds", "title": "Refunds", "page": 1,
#     "text": "A refund is paid within 5 working days." } ] }
```

The search is the one the collection is set to: a call cannot bring settings of its own. A key with the `admin` view
also gets how well each passage matched (`match`), which way of searching found it (`by`), `searched`, `warnings` and
`sorted`. When the collection is set to have a model sort the passages again, every search asks that model, which
costs money.

Settings. `PATCH` takes `title` and `settings: { chunk?, search? }` with the fields of
`PATCH /v1/knowledge/:base` in [api.md](api.md), except `rerank`. Which models a collection uses (to sort again, for
search by meaning, for lines of context), whose it is, which workflows may search it and the `api` switch are set in
the console and cannot be changed with a key. Another way of cutting cuts every document again.

`POST .../reindex` takes `{ "document": "<id>" }` or `{}` for the whole collection. When the collection has a model
for vectors or for lines of context, this asks it for what is missing, which costs money.

## Assistants

| Call | Scope | What it does |
| --- | --- | --- |
| `GET /v1/x/assistants` | `chat` | the assistants the key reaches |
| `GET /v1/x/assistants/:name` | `chat` | one of them |
| `PATCH /v1/x/assistants/:name` | `settings.write` and the `admin` view | how it speaks and what it shows, whether it answers only from what was found, when a person takes over, how much of a conversation it reads, whether it rewrites a follow-up question and the model steps of a turn |
| `POST /v1/x/assistants/:name/ask` | `chat` | one message of a customer |
| `GET /v1/x/conversations/:id` | `chat` | a conversation with its turns |
| `GET /v1/x/conversations/:id/turns/:turn` | `chat` | one turn, by its id or its number |

A key with the `customer` view is told the `name` and `title` of an assistant and nothing else. A key with the
`admin` view gets the assistant with its settings. Reading an assistant takes the scope `chat`, so the answer to
`PATCH` holds the settings only when the key has `chat` too. Without it the answer is the `name` and the `title`.

`PATCH` takes `{ title?, settings? }`, and of the settings only these: `instructions`, `nothingFound`, `grounded`,
`followUps`, `history`, `maxSteps`, `show`, and of `handover` the fields `whenAsked`, `afterMisses`, `topics` and
`message`. Any other setting is refused with `403`: what an assistant may read and call (`knowledge`,
`customerKnowledge`, `tables`, `tools`), its `model`, who takes over (`handover.to`), its workflow and its `api`
switch are set in the console. Otherwise a key could give an assistant a collection the key itself may not read, and
read it through a chat. A key that speaks for one customer cannot change an assistant at all (`403`): an assistant
answers every customer.

### Ask

```bash
curl -X POST https://flows.example.test/v1/x/assistants/help-desk/ask \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{ "message": "How long does a refund take?", "customer": "cust-4411" }'
```

```json
{
  "conversation": { "id": "conv_5f0c...", "assistant": "help-desk", "status": "open", "turns": 2, "updatedAt": "..." },
  "turn": {
    "id": "turn_91ab...", "n": 2, "role": "assistant", "status": "done", "handedOver": false, "at": "...",
    "text": "A refund is paid within 5 working days [1].",
    "sources": [ { "n": 1, "title": "Refunds" } ]
  }
}
```

- Send the next message of the same conversation with `"conversation": "conv_5f0c..."`.
- `customer` is the other product's own id for the user who asks. The turn runs for that customer: the assistant
  also searches the collections that belong to that customer when its settings say so, and never those of another.
  Leave it out for a user who is nobody's customer. On a conversation that exists it has to be the customer the
  conversation started with (`404` otherwise).
- Use an id, not a personal detail. A customer key that the recording rules of the workspace would change (an email
  address, a card number) is refused with `400`: such keys are all kept as the same placeholder, and one customer
  could then go on with the conversation of another.
- `status` of the conversation is `open`, `waiting-person` (the assistant passed it to a person, and `handedOver` is
  true on that turn) or `closed`.
- What a customer key gets of a turn is exactly: `id`, `n`, `role`, `text`, `at`, `status`, `handedOver` and, when the
  assistant's setting `show.customer` allows, `sources` (`titles`: `n`, `title` and, when there is one, `link`;
  `quotes` adds `heading`, `page` and `quote`; `none`: no sources, and the marks such as `[1]` are taken out of the
  text). It never gets
  scores, steps, cost, the run id, ids of documents, names of collections, the question that was searched, the
  reason of a handover or an error text. A key with the `admin` view gets the turn as the client's own people see it
  (see "Assistants" in [api.md](api.md)).

**When the answer takes long.** The call waits up to 60 seconds (`AP_ASSISTANT_WAIT_MS` on the server). After that
it answers `202` with the turn as `"status": "pending"` and an empty text. Read it later:

```bash
curl https://flows.example.test/v1/x/conversations/conv_5f0c.../turns/turn_91ab... \
  -H "Authorization: Bearer $KEY"
```

While a turn is pending, a second message to the same conversation is refused with `409`.

**The turns of a day.** With `turnsPerDay` on the key, every call to `ask` that passes the checks above takes one
turn, and the call after the last one answers `429` until midnight UTC. A message that is refused with `400`, `403`
or `404` before the turn starts takes none, and neither does one refused with `409` (a closed conversation, or the
message before it is still being answered). Both are looked at before a turn is taken. Two messages that reach the
same conversation at the same moment can both pass that look: the one that loses is refused with `409`, and the turn
it took is given back to the day it was counted on, also when midnight UTC passed in between. For that moment the
count of the day is one too high, so with one turn left, a third message of the same moment can be answered `429`
and is right to be sent again. The same holds for every message that fails before a run exists for it (the run
could not be started, for example): nothing of the message is kept, the call answers with the error, and the turn it
took is given back. Once a run exists for the message the turn stays counted, also when that run fails later.

### The answer as a stream of events

Send `Accept: text/event-stream` and the same call answers with events while the turn is worked on:

```bash
curl -N -X POST https://flows.example.test/v1/x/assistants/help-desk/ask \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -H "Accept: text/event-stream" \
  -d '{ "message": "How long does a refund take?" }'
```

```
event: started
data: {"conversation":{"id":"conv_5f0c...", ...},"turn":{"id":"turn_91ab...","n":2,"status":"pending","text":"", ...}}

event: step
data: {"kind":"search"}

event: step
data: {"kind":"model"}

event: answer
data: {"conversation":{...},"turn":{"id":"turn_91ab...","status":"done","text":"A refund is paid within 5 working days [1].","sources":[...]}}

event: done
data: {"status":"done"}
```

- `started` comes first and holds the ids, so the turn can be read later if the connection breaks.
- `step` comes once for each search, tool call and model call the turn makes. A customer key gets only its `kind`
  (`search`, `tool` or `model`). An `admin` key also gets its `name` (the collection, the tool or the model). The
  question, the passages and the words of the model are in no step event.
- `answer` holds the same as the answer of a call without a stream, and `done` ends it. `done` with
  `"status": "pending"` means the time limit passed first: read the turn later, as above.
- There is **no stream of the words** of the answer. The models are asked for whole answers, so the text comes in one
  piece in `answer`. The steps are there so a page can show that something is happening.
- What is wrong with the call (`400`, `403`, `404`, `409`, `429`) is answered as plain JSON with that status, before
  any event.
- When something goes wrong on the server after the stream has begun, the last event is `error` with
  `{ "status": "failed" }` and nothing else. The words of the error are written to the log of the server and are
  sent to no key. The turn is not lost: read it later with the ids from `started`. If the failure came before
  `started` could be sent, there are no ids and `error` is the only event.
- A stream that ends without `done` and without `error` was cut (the connection). Read the turn later in the same
  way.
- Where the API and the worker are one process (the desktop app, a server with no `DATABASE_URL`), the steps of a
  short turn can arrive close together, just before the answer.

### Conversations

`GET /v1/x/conversations/:id` gives `{ conversation, turns }` and `GET /v1/x/conversations/:id/turns/:turn` gives
`{ conversation, turn }`, both in the view of the key. Reading first writes down what has happened since: a run that
has ended, a person who has answered. A key that speaks for no customer can add `?customer=<id>` to say whose
conversation it expects; when it is another customer's, the answer is `404`. There is no route that lists
conversations: the other product keeps the ids of the ones it started.

## One customer

A key made with `customer` speaks for that one customer. It is for a product where each customer of the client has
an account of their own on the other side.

- It lists and reads the collections of that customer, and the client's own collections (those with no customer)
  that are open to other products and, when the key has a list, are on it.
- It changes only the collections of that customer: adding, replacing and removing documents, settings and reindex on
  one of the client's own collections answer `403`.
- A collection it makes is that customer's own. A body that names another customer is refused with `403`.
- Every chat turn is for that customer. A body that names another one is refused with `403`.
- In such a turn an assistant that looks rows up in tables is given only the rows of that customer. A table that
  has no column for the customer, and that the assistant's settings do not call shared, is not read at all.
- It cannot change an assistant (`403`), whatever its view and scopes.
- It reads and continues only the conversations of that customer. Those of another customer, and those that were
  started for no customer, answer `404`.

A key with no `customer` is for a product that keeps track of its users itself: its server names the customer in
each call and vouches for it. Such a key reaches the collections and conversations of every customer of the
workspace, within its lists.

## Lists of collections and assistants

- With `bases` on the key, every collection route reaches only the collections on the list. To make a collection,
  the key has to send a `name` that is on its list and not taken yet.
- With `assistants` on the key, only those assistants are reached, and only conversations with them.
- An assistant answers from the collections it is set to read. So a key reaches an assistant only when every
  collection in the assistant's `knowledge` setting is open to other products and, when the key has `bases`, is on
  the key's list. This holds also for an assistant that the key's `assistants` list names. Otherwise a chat turn
  would read out what the collection routes refuse.
- An assistant with `customerKnowledge` also searches the collections of the customer of a turn. A turn that a
  key starts searches only those of them that are open to other products and, when the key has `bases`, on the
  key's list. The others are left out of that turn, and the assistant stays reachable.
- The same conversation continued in the console, or with a key that reaches more, is not narrowed there, so a turn
  of it can rest on a collection this key does not reach. When this key reads such a turn, it gets the text of the
  answer, which is what the customer was told, and that text can say what the collection holds. It gets no source of
  that collection, no step that searched it, and no detail of the other steps of that turn. A collection that is
  closed to other products or removed by now counts as one the key does not reach.
- This narrowing is sent to the run with the settings of the turn. An assistant on a workflow of its own that
  does not hand `settings` of the trigger to the assistant box is not narrowed (and ignores its other settings
  too).
- Tables follow the customer of the turn, not the lists of the key. In a turn that has a customer, the table tools
  of an assistant see and write only the rows of that customer, whatever the message asks for (see "The rows of one
  customer" in [assistants.md](assistants.md)). So a key that speaks for one customer is given no row of another.
  A turn that a key with no customer starts without naming one has no customer: it is not narrowed and reads every
  row of the assistant's tables. Which tables an assistant has is set in the console, and `bases` and `assistants`
  of a key do not change it.
- What an assistant does through its other tools is set in the console and is not narrowed by a key.

## Where it works

| Where | Routes for other products |
| --- | --- |
| API process (our cloud, a client's cloud, Docker) | Yes. With `DATABASE_URL` set a worker process has to run, or every turn stays `pending` |
| Desktop app | The routes are there, but the app listens on this computer only (`127.0.0.1`) and refuses requests from other origins, so only a program on the same computer can call them. Useful for trying a key, not for a product that runs elsewhere |
| Browser version with no server | No. There is no address another product could call: everything runs inside the tab |

## What is built, what was only tried with stand-ins, what is not built

**Built and tested** (`tests/external-api.test.ts`, `tests/external-api-isolation.test.ts`,
`tests/external-api-refusals.test.ts`, `apps/console/test/route-access.test.ts`)

- The seventeen routes above, each with its scope, and the refusal of every other scope, of a session and of
  `AP_API_KEY`.
- A key of one workspace with the names and ids of another; a key for one customer on the collections and
  conversations of another; collections and assistants with `api` off; the lists of the key; the day limit; the
  customer view of an answer, a turn and the event stream, checked field by field.
- A turn that somebody else started, read by a key that does not reach a collection the turn read. A text with a
  zero character in each field and in the address of a call, and a text with half of a character pair in a message,
  in the instructions of an assistant, in a title and in the details of a collection and of a document. A message
  that fails before a run exists for it, and the turn of the day it gets back. A name for a new collection that is
  taken by a collection the key sees and by one it does not see. The answer to a key that may change settings and
  not read them.
- A stream that fails on the way, made to fail in the test by a stand-in for the part that reads the events of a
  run. Other ways a stream can fail were not tried one by one: they all pass the same catch.
- The rows of one customer in the tables of an assistant are tested in `tests/assistant-customer-rows.test.ts`,
  through the assistant service and not through these routes.
- The tests run the API inside the test process on the embedded database.

**Tried only with stand-in models**

- Every chat turn in these tests is answered by a scripted model. No test of these routes calls a real model, so how
  good an answer is was not measured here.
- No collection in these tests has a model for vectors, for lines of context or for sorting again, so the calls that
  cost money (`reindex`, a search that sorts again) were not tried with such a model through these routes.

**Not tried**

- A running server with Postgres, a separate worker process and a proxy in front, called over the network. The
  event stream in particular was read from the app in the test process, not through a proxy.
- The desktop app called by a second program.

**Not built**

- A stream of the words of an answer.
- A key that is safe in a browser page or an app, and sign-in of end users. The other product's server stands
  between its users and these routes.
- A list of conversations, closing or deleting a conversation, and the answer of a person to a handover, for a key.
  A person answers in the console.
- Removing a collection, switching a document off, the versions of a document, the saved questions and the test
  bench, for a key. These are in the console.
- Making or removing an assistant, and changing what it may read, with a key.
- An API keys page in the client view. The agency console has one.
- Rate limits other than chat turns per day, and a count of what a key stored or searched.
