# Help center chat that answers from your help articles

**For:** online shops, software companies and any team whose customers ask the same questions that the help center already answers.

Everything in this folder is made up: the shop "Fernhollow", its articles, its web addresses (on `.example`, a domain that belongs to nobody) and the people in the test cases.

## The problem

Questions about delivery, returns and accounts come in all day. The answers are written down in the help center, but customers do not find them and write to the team instead.

## What this does

1. A customer writes a message in a chat.
2. The assistant searches the collection **Help articles** and gets the passages that fit the question.
3. A model is told to write the answer from those passages only, and to mark what each sentence rests on: `[1]`.
4. The customer sees the answer, the passage behind each mark, and a link to the article.
5. When the search finds no passage, code gives the customer the sentence for "nothing found" and no model answer. When passages were found and none covers the question, the model is told to say so. How well a real model keeps to that is not measured here.
6. The support team takes over in the same conversation when the customer asks for a person, or at the second answer in a row that found nothing.

A follow-up such as "And express?" is first made into a full question ("How long does express delivery take?"), and that question is searched.

## Where a person is asked

| When | Who | What happens |
| --- | --- | --- |
| The customer asks for a person | the support team | The customer is told that the team will answer here. The question is in the review queue. What the team writes there becomes a turn of the conversation |
| Two answers in a row found nothing | the support team | The same. The count starts again after the team answered, and an answer that found something ends it |

## What each audience sees

The same turn is shown in three ways. One function on the server builds each of them from a list of allowed fields.

| Who | Sees | Never sees |
| --- | --- | --- |
| The customer | the answer, whether a person took over, and for each source the answer cites: its number, the title of the article, the heading, the passage and the link | how well a passage matched, which way of searching found it, passages the answer does not cite, the steps, the cost, the run, the ids of documents, the name of the collection, the full question that was searched, why a person took over |
| Your own people (the console) | all of the above, and the run, whether something was found, the full question, every step, the cost, the reason of a handover, and every passage the search found with its score | |
| Another product with a key | what the key is made for: a key with the `customer` view gets what the customer sees, a key with the `admin` view gets what your own people see | what its view leaves out |

What a customer sees of the sources is the setting `show.customer` of the assistant: `quotes` here. `titles` leaves out the heading and the passage. `none` shows no source and takes the marks out of the text. The articles are written for customers, so showing the passage is safe here.

## What a workspace gets

- The collection **Help articles** (`help-articles`) with seven sample articles, a web address for each, and eleven questions for the test bench. Replace the articles with yours on the Knowledge screen.
- The assistant **Help center chat** (`help-chat`), which may read that collection and nothing else.
- The workflow `help-center-assistant`: one message in, one answer out, and a person when the rules above say so.
- Both the collection and the assistant have the switch for other products on. Nothing can call them until one of your own people makes a key.

## How to try it

```bash
pnpm blueprints run help-center-assistant          # the seven cases, in the demo engine
pnpm vitest run tests/blueprint-help-center-assistant.test.ts
```

With the API running and the blueprint set up in a workspace, one of your own people can ask:

```bash
curl -X POST https://flows.example.test/v1/assistants/help-chat/ask \
  -H "Authorization: Bearer $AP_API_KEY" -H "x-tenant-id: demo" -H "x-role: agency-builder" -H "Content-Type: application/json" \
  -d '{ "message": "How many days do I have to send an item back?" }'
# { "conversation": {...}, "admin": { ...the turn as your own people see it... }, "customer": { ...as the customer sees it... } }
```

`https://flows.example.test` stands for the address of your own API process, here and below. With no real model chosen, a question that the script of this folder does not know gets a practice answer. It starts with "Practice answer, not from a real model." and repeats the first passage that was found.

**In the console.** When a workspace takes this blueprint, the collection is there at once. The assistant is not: the console deploys the workflow as a draft, and an assistant can only be made on a workflow that is live. Move the draft to live on the Deployments screen. The assistant is made the next time the console prepares the workspace for this blueprint, for example when a test of it is started. The console does not say this yet.

## The calls of another product

Your shop site or your app can show this chat. Its **server** calls the routes under `/v1/x` with a key. The key is a secret: never put it in a web page or in an app that people install.

These calls follow `docs/external-api.md`. They were not run against this blueprint: the tests of this folder ask the assistant through the console routes and through the service.

The agency owner makes the key once. It is shown one time only:

```bash
curl -X POST https://flows.example.test/v1/api-keys \
  -H "Authorization: Bearer $AP_API_KEY" -H "x-tenant-id: demo" -H "x-role: agency-owner" -H "Content-Type: application/json" \
  -d '{ "name": "shop site", "scopes": ["chat"], "assistants": ["help-chat"], "view": "customer", "turnsPerDay": 2000 }'
# 201 { "id": "...", "key": "chk_demo....", "scopes": ["chat"], "view": "customer", ... }
```

The server of the shop asks for a customer. `customer` is the shop's own id of the person who asks, not a name or an email address:

```bash
curl -X POST https://flows.example.test/v1/x/assistants/help-chat/ask \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{ "message": "How many days do I have to send an item back?", "customer": "cust-4411" }'
```

```json
{
  "conversation": { "id": "conv_...", "assistant": "help-chat", "status": "open", "turns": 2 },
  "turn": {
    "id": "turn_...", "n": 2, "role": "assistant", "status": "done", "handedOver": false,
    "text": "You can send an item back within 30 days of the day it arrived. It must be unused and in its box [1].",
    "sources": [ { "n": 1, "title": "Sending an item back", "heading": "How long you have", "page": 1,
                   "quote": "You can send an item back within 30 days of the day it arrived. It must be unused and in its box.",
                   "link": "https://help.fernhollow.example/returns" } ]
  }
}
```

The next message of the same conversation names it:

```bash
curl -X POST https://flows.example.test/v1/x/assistants/help-chat/ask \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{ "message": "And how do I send it back?", "conversation": "conv_...", "customer": "cust-4411" }'
```

Read the conversation again later, for example to show what the support team wrote after a handover. Nothing is pushed to the shop: it has to ask.

```bash
curl https://flows.example.test/v1/x/conversations/conv_... -H "Authorization: Bearer $KEY"
```

With `Accept: text/event-stream` the same `ask` call sends events while the turn is worked on (`started`, `step`, `answer`, `done`). The answer arrives in one piece: there is no word by word stream.

To keep the articles up to date from your help center, make a second key with `documents.read` and `documents.write` and send an article under its id. The same id with other text makes a new version and keeps the old one:

```bash
curl -X POST https://flows.example.test/v1/x/collections/help-articles/documents \
  -H "Authorization: Bearer $DOCS_KEY" -H "Content-Type: application/json" \
  -d '{ "id": "returns", "title": "Sending an item back", "data": "## How long you have\n\nYou can send an item back within 30 days.",
        "details": { "url": "https://help.fernhollow.example/returns" } }'
```

## Why the settings were chosen

| Setting | Value | Why |
| --- | --- | --- |
| Cut | by heading, passages up to 800 characters, no overlap | Each article has a heading for every question it answers. A passage is one section under its heading, so it never mixes two subjects, and the heading is shown to the customer with the passage. The sections are short, so nothing is cut in the middle and no overlap is needed |
| Ways to search | words, and words with typing mistakes | Customers type fast. The one word "pasword" finds the article on signing in only with typing mistakes allowed ("I forgot my pasword" is found by the word "forgot" too) |
| What counts as found | strict | A passage has to cover almost half of the question or more. An answer made from the wrong article is worse than saying that nothing was found |
| Passages handed over | at most 3 | One answer rests on one or two sections. Fewer passages leave less that a wrong answer could be made of |

What the bench questions show for each: the gain over the defaults comes from `strict`. Typing mistakes decide one question, "pasword". The limit of 3 instead of 4 hands over one passage less. The cut changes no number, so it is there for what it shows the customer, not for a score. `strict` still hands over a passage of the wrong article for "Can I still change my order?", next to the right one.

Measured on the eleven bench questions of this folder, with the test bench (`tests/blueprint-help-center-assistant.test.ts` holds these numbers):

| | These settings | The defaults (passages up to 1,200, normal, 4 passages) |
| --- | --- | --- |
| Right article first, of the 9 questions with an answer | 9 | 9 |
| Nothing handed over, of the 2 questions that no article answers | 2 | 0 |
| Passages handed over for all eleven questions | 16 | 33 |

This is a small made-up set. It shows the direction, not how your articles will do. Put twenty real questions of your customers on the test bench before you change a setting.

What the settings cannot do: "Can I change the coffee in my subscription?" shares most of its words with the article on the subscription, which does not answer it. The search hands those passages over, and it is the model that has to say that they do not answer the question. Search by meaning is not used, because it needs an embedding model that only a workspace can choose.

## What you can tune

- The articles, their web addresses and the bench questions: the Knowledge screen.
- How the assistant speaks: its `instructions`.
- What a customer sees of the sources: `show.customer`.
- After how many answers that found nothing a person takes over (`handover.afterMisses`), topics that always go to a person (`handover.topics`), and what the customer is told then.
- Who is asked: the box `person` of the workflow.

## What is built, what was only tried with stand-in models, what is not built

**Built and tested** (with a scripted model, on the embedded database, in one process)

- Setting it up: the collection with its settings, access, web addresses and bench questions, the assistant, and the workflow. Setting it up twice makes nothing twice.
- Seven cases: an answer with its source and link, the customer view next to the admin view of the same turn, a follow-up, a typing mistake, a question nothing covers, a handover on request with the answer of a person, and a handover at the second miss.
- The numbers in the table above.
- The count of misses: it starts again after a person answered, and an answer that found something ends it.

**Tried only with stand-in models**

- No real model has answered a turn of this blueprint. The model in the tests is a script that knows nine questions. How well a real model keeps to the passages, cites them and says that it found nothing is not measured.
- Search by meaning was not tried here.

**Not built, or not checked**

- The calls of another product above were not run against this blueprint.
- Nothing of it was tried through the console or in a browser. A test run that the console starts for this workflow is a plain run of the workflow, not a turn of a conversation with the assistant.
- The assistant is not made when the console takes the blueprint (see "In the console").
- There is no chat window for a web site. Another product shows the chat itself and calls the routes from its server.
- Nothing tells the customer that a person has answered. The other product has to read the conversation again.
- The articles are not kept in step with a real help center. They are added by hand or through the API.
- The words that mean "I want a person" are plain English only.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | the collection with its settings and bench questions, the assistant, the interview questions |
| `workflow.yaml` | the boxes and arrows of one turn |
| `knowledge/help-articles/` | the seven sample articles |
| `prompts/` | first versions of the three prompts of the assistant box. Every assistant of a workspace shares them, so what is special to this one is in its `instructions` |
| `index.ts` | the script that plays the model |
| `tests/cases.yaml` | the test set |
