# Shop desk chat (a sample for tests)

This folder is the smallest blueprint with a chat assistant. It is not in the library (`blueprints/index.ts` does not list it). It is here for `tests/blueprint-seeding-chat.test.ts`, and to copy from when a real chat blueprint is made. All names, pages and customers in it are made up.

## What it sets up

- **Shop help pages** (`shop-help`): two pages, cut by paragraph, searched by weighted words and by the plain share of words. Only the workflow `chat-sample` may search it. Three questions for the test bench, one of them with no answer. The page on returns has a link.
- **Notes for Acme** (`acme-notes`): one page that belongs to the customer `acme`. It is read only in the conversations of that customer.
- **The assistant "Shop desk"** (`shop-desk`): answers from the help pages and from the notes of the customer of the conversation, shows a customer the quote and the link of each source it cites, and passes the conversation to the shop lead when the customer asks for a person.

## What happens in a turn

1. A message arrives (`triggers/chat`).
2. The assistant box searches what it may read and asks the model (`agents/assistant`).
3. When the answer says that a person takes over, the shop lead is asked, and what they write becomes a turn of the conversation.

## The files to copy

| File | What to take from it |
| --- | --- |
| `blueprint.yaml` | `settings`, `settings_why`, `access`, `questions`, `document_details` and `customer` of a collection, and an entry under `assistants` |
| `workflow.yaml` | a workflow that starts with `triggers/chat` and hands over to a person |
| `prompts/assistant.*.md` | the three prompts of the assistant box. Every blueprint has to bring the prompts its boxes use. Keep the lines that end in a colon as they are: the scripted model reads a turn by them |
| `index.ts` | a scripted model with `chatModel`, and `chatStart` |
| `tests/cases.yaml` | one chat turn in each case, with `customer_view`, `admin_view` and `conversation` |

## What is built and what is not

- Built and tested: everything above, with a scripted model. See `tests/blueprint-seeding-chat.test.ts`.
- Tried only with stand-ins: no real model has answered a turn of this sample.
- Not built: it has no screen and is not offered in the console.
