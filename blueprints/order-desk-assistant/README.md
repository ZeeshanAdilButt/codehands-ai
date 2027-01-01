# Order desk chat for order status, shipping and returns

**For:** wholesalers, distributors and other suppliers whose business customers ask the order desk where an order is and how shipping and returns work.

Everything in this folder is made up: the supplier "Quillmere Office Supply", its pages, its orders, its carriers, the customer "Harbor Cafe" and the people in the test cases.

## The problem

The order desk spends the day on "where is my order" and on the same questions about pallets and returns. What was agreed with single customers is known to two people and written down in a place the others do not look.

## What this does

1. A customer writes a message in a chat.
2. The assistant searches the collection **Shipping and returns pages**. In the conversation of a customer who has a collection of their own, it searches that one too.
3. For a question about one order, the model asks the **order list** (a data table of the workspace) with the order number and the postcode of the delivery address, and then searches the page that says what the status means.
4. The model writes the answer from the passages and from the row that came back, and marks what rests on a page: `[1]`.
5. When neither the pages nor the order list cover the question, the customer is told exactly that, and what is needed to look an order up.
6. The order desk lead takes over in the same conversation when the customer asks for a person, or writes about damaged goods or a complaint.

A follow-up such as "The postcode is 40318" is first made into a full question together with the message before it, and that question is worked on.

## Where a person is asked

| When | Who | What happens |
| --- | --- | --- |
| The message is about damaged goods or a complaint | the order desk lead | The customer is told that a colleague will answer here. The question is in the review queue. What the lead writes there becomes a turn of the conversation |
| The customer asks for a person | the order desk lead | The same |

Both rules are checked in code from the words of the message, so they do not depend on the model alone. An answer that found nothing does not hand over here: the customer is told what is missing and can ask for a person.

## What each audience sees

| Who | Sees | Never sees |
| --- | --- | --- |
| The customer | the answer, whether a person took over, and the title of each page the answer cites | the row of the order list (the buyer, the items, the postcode), the passages, how well a passage matched, the steps, the cost, the run, the ids of documents, the names of collections, why a person took over |
| Your own people (the console) | all of the above, and the run, whether something was found, the full question, every step with what the order list was asked and what came back, the cost, the reason of a handover, and every passage the search found with its score | |
| Another product with a key | nothing: the switch for other products is off for this assistant and for both collections | |

What a customer sees of the sources is the setting `show.customer` of the assistant: `titles` here. Of an order the customer sees only what the model writes into the answer. The script in this folder writes the status, the day the goods left, the carrier and the tracking number, and nothing else of the row.

## The customer's own collection

`harbor-cafe-terms` holds what was agreed with Harbor Cafe and belongs to the customer key `harbor-cafe`. The assistant has `customerKnowledge` on, so a conversation that was started for `harbor-cafe` searches it next to the general pages. A conversation of another customer, or of nobody, does not search it, and its model is not told that the collection exists. This is decided in code before the model is asked. To add the terms of another customer, make a collection with that customer's key on the Knowledge screen: the assistant does not have to be changed.

Who the customer of a conversation is comes from whoever starts the conversation (`customer` in the first message). The chat does not check it.

## The order list

`index.ts` makes the data table `desk_orders` the way a client's own `tables.yaml` is applied, and puts four made-up orders in it, for live and for staging. Setting the blueprint up again makes no second table and leaves every order as it is.

| Column | What it holds |
| --- | --- |
| `order_no` | the order number, the key |
| `customer` | the customer key of the buyer |
| `postcode` | the postcode of the delivery address |
| `status` | received, packed, shipped or delivered |
| `placed_on`, `shipped_on` | dates |
| `carrier`, `tracking` | who has the goods, and the tracking number |
| `items` | what was ordered, as text |

In a real workspace your own system fills this table, for example a workflow that copies the orders every hour. That workflow is not part of this blueprint.

**What protects an order, and what does not.** The assistant may read this one table and no other, and it can only read: that is checked in code. That the order list is asked with the order number and the postcode together is an instruction to the model and the way the script of this folder plays it. Nothing in code forces the postcode.

In a conversation that has a customer, code ties the rows to that customer. The column `customer` holds the customer key of the buyer, and the assistant is given only the rows whose `customer` is the customer of the conversation, whatever the model asks for. In the conversation of `harbor-cafe` an order of `birch-studio` is not found, with or without its postcode. The table needs no setting for this: a table is held to its column `customer` unless the setting `tableCustomer` of the assistant names another column (see "The rows of one customer" in `docs/assistants.md`).

In a conversation with no customer nothing is narrowed: a model that ignores the instruction could read any row of the table. So start the conversation of a customer with the key of that customer. While people who are nobody's customer can reach the chat, do not put anything in this table that a stranger with an order number must not learn, or keep the chat for your own people.

## What a workspace gets

- The collection **Shipping and returns pages** (`shipping-returns`) with seven sample pages and eleven questions for the test bench.
- The collection **Agreed terms for Harbor Cafe** (`harbor-cafe-terms`) with one page, for the customer `harbor-cafe`.
- The data table `desk_orders` with four sample orders.
- The assistant **Order desk chat** (`order-desk`), which may read the pages, the collections of the customer of the conversation, and the order list.
- The workflow `order-desk-assistant`: one message in, one answer out, and a person when the rules above say so.

## How to try it

```bash
pnpm blueprints run order-desk-assistant          # the eleven cases, in the demo engine
pnpm vitest run tests/blueprint-order-desk-assistant.test.ts
```

Questions the script of this folder knows:

| Message | Customer | What comes back |
| --- | --- | --- |
| Where is my order QM-20417? The postcode is 40210. | | the status from the order list, and what the status means from a page |
| Where is my order QM-20418? | | the words for "nothing found", which ask for the postcode. The order list is not asked |
| The postcode is 40318 (as the next message) | | the status of QM-20418 |
| How much does it cost to ship a pallet? | | the price, from the page "Shipping" |
| How long do I have to return goods? | `harbor-cafe` | 60 days, from what was agreed with Harbor Cafe |
| How long do I have to return goods? | any other | 30 days, from the page "Returns" |
| Two of the chairs in my order arrived damaged | | the order desk lead takes over |

With no real model chosen, a question the script does not know gets a practice answer. It starts with "Practice answer, not from a real model." and repeats the first passage that was found.

**In the console.** When a workspace takes this blueprint, the collections and the order list are there at once. The assistant is not: the console deploys the workflow as a draft, and an assistant can only be made on a workflow that is live. Move the draft to live on the Deployments screen. The assistant is made the next time the console prepares the workspace for this blueprint, for example when a test of it is started. The console does not say this yet.

## Why the settings were chosen

| Setting | Value | Why |
| --- | --- | --- |
| Cut | by heading, passages up to 900 characters, no overlap | Every page has a heading for each rule. A passage is one rule under its heading and never mixes two. The rules are short, so nothing is cut in the middle and no overlap is needed |
| Ways to search | words, and words with typing mistakes | "How long does a parsel take?" finds the rule for parcels only with typing mistakes allowed |
| What counts as found | strict | A passage has to cover almost half of the question or more. An answer made from the wrong rule costs more than saying that nothing was found |
| Passages handed over | at most 3 | One answer rests on one or two rules |

What the bench questions show for each: the gain over the defaults comes from `strict`. Typing mistakes decide one question, the one with "parsel". The cut and the limit of 3 change no number on these questions.

Measured on the eleven bench questions of this folder, with the test bench (`tests/blueprint-order-desk-assistant.test.ts` holds these numbers):

| | These settings | The defaults (passages up to 1,200, normal, 4 passages) |
| --- | --- | --- |
| Right page first, of the 9 questions with an answer | 9 | 8 |
| Nothing handed over, of the 2 questions that no page answers | 2 | 0 |
| Passages handed over for all eleven questions | 14 | 29 |

This is a small made-up set, and the pages and the questions were written by the same hand. It shows the direction, not how your pages will do. Put twenty real questions of your customers on the test bench before you change a setting.

What the settings cannot do: "What does it cost to ship a pallet abroad?" shares most of its words with the rule for pallets, which says nothing about other countries. The search hands that passage over, and it is the model that has to say that it does not answer the question.

A message about one order ("Where is my order QM-20417? The postcode is 40210.") finds no page under these settings, which is right: no page is about that order. The answer then rests on the order list and on a second search that the model asks for.

The collection of Harbor Cafe is one short page and keeps the default settings.

## What you can tune

- The pages and the bench questions, and the collections of single customers: the Knowledge screen.
- How the assistant speaks and what it needs before it looks an order up: its `instructions`.
- What a customer sees of the sources: `show.customer`.
- The topics that always go to a person (`handover.topics`), and what the customer is told then.
- The words for "nothing found" (`nothingFound`). They are also what a customer reads when the postcode is missing.
- Who is asked: the box `person` of the workflow.

## What is built, what was only tried with stand-in models, what is not built

**Built and tested** (with a scripted model, on the embedded database, in one process)

- Setting it up: both collections, the order list with its orders for live and staging, the assistant and the workflow. Setting it up twice makes nothing twice and keeps an order that was changed.
- Eleven cases: an order read from the order list, the customer view next to the admin view of the same turn, a wrong postcode, a missing postcode, a follow-up, an answer from a page, the terms of one customer in that customer's conversation and not in another's, a question nothing covers, and both handovers.
- The numbers in the table above.
- That the passage and the name of the collection of Harbor Cafe reach the model only in a conversation of Harbor Cafe.
- That a customer is shown nothing of the row of an order beyond the words of the answer.

**Tried only with stand-in models**

- No real model has answered a turn of this blueprint. The model in the tests is a script. Whether a real model asks the order list only with the postcode, keeps the buyer and the items out of its answer, and says that it found nothing, is not measured.
- Search by meaning was not tried here.

**Not built, or not checked**

- Nothing in code demands the postcode, and in a conversation with no customer nothing ties an order to who asks (see "The order list").
- The test set of this folder has no case in which a customer asks for the order of another customer. The rule that holds the rows to the customer of a conversation is tested on other tables, in `tests/assistant-customer-rows.test.ts`.
- Nothing checks who the customer of a conversation is.
- No workflow fills the order list from a real system.
- Nothing of it was tried through the console or in a browser. A test run that the console starts for this workflow is a plain run of the workflow, not a turn of a conversation with the assistant.
- The assistant is not made when the console takes the blueprint (see "In the console").
- Other products cannot call it: the switch is off, and the key of another product is not tried here.
- The order list is searched by equal values only. "All my open orders" or "orders of last week" are not questions it can answer.
- The words that mean "I want a person" and the topic words are plain English only.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | the two collections with their settings and bench questions, the assistant, the interview questions |
| `workflow.yaml` | the boxes and arrows of one turn |
| `knowledge/shipping-returns/` | the seven sample pages |
| `knowledge/harbor-cafe-terms/` | what was agreed with one customer |
| `prompts/` | first versions of the three prompts of the assistant box. Every assistant of a workspace shares them, so what is special to this one is in its `instructions` |
| `index.ts` | the order list with its sample orders, and the script that plays the model |
| `tests/cases.yaml` | the test set |
