# Knowledge: answering from your own documents

A support reply, a price or a policy has to come from your documents, not from what a model remembers. A **knowledge base** holds
those documents. A step of a workflow searches it and hands the passages that fit to the step that writes the answer, which
cites them. When nothing fits, the step says so, and a person can take over.

This is what people call RAG (retrieval augmented generation).

## Use it

1. Open **Knowledge**, add a knowledge base, and add files (PDF, Word, Excel, Markdown, text, CSV, web pages) or write a text.
2. **Try a question** with a message a customer could send. You see the passages a workflow would get, how each was found and how well it fits.
3. In a workflow, use the step `code/search-knowledge`:

```yaml
find:
  use: code/search-knowledge
  config: { base: help-center, max: 4 }        # tags: [billing] searches only documents with that tag
  in: { question: $.nodes.triage.summary, more: $.trigger.body }
```

It gives `{ found, passages, searched, warnings }`. A passage has an `id` to cite (`returns-policy#4`), its document, title,
headings, page and text. The support example (`blueprints/support-ticket-triage`) shows the whole way, with a decision that
sends a ticket to a person when no source fits. Every run keeps the passages it used, so a replay works with the same ones,
whatever changed in the documents since.

A document can be switched off without deleting it. Adding a document under the same id replaces it.

## How documents are cut

A search finds passages, not files. The setting is per knowledge base, and changing it cuts every document again.

| Cut | What it does | Best for |
| --- | --- | --- |
| By heading (the default) | never crosses a heading, and each passage keeps the headings above it | policies, manuals, help articles |
| By paragraph | whole paragraphs, put together up to the size | text without headings |
| By sentence | whole sentences, put together up to the size | long running text |
| By size only | cut at the size, between two words | text without any structure |
| Not at all | one passage for each document | short questions and answers |

The longest passage is 1,200 characters, about 200 words, unless you change it. A passage repeats up to 150 characters of the
one before, in whole sentences, so that an answer on a cut is not lost. Rows of a table that is cut keep the first row with the column names.

## How it is searched

| Way | How it works | Good at | Weak at |
| --- | --- | --- | --- |
| Words | BM25: rare words count more, long passages less, the title and headings twice | names, codes, exact terms | other words for the same thing |
| Words with typing mistakes | the same, and a word that no document has counts as the closest one, by groups of three letters | messages typed in a hurry | other words for the same thing |
| Meaning | embeddings: a model turns text into numbers, and close numbers mean a close subject | a customer's own words | codes and numbers |

Several ways together are joined by **rank**, not by score (reciprocal rank fusion), because a BM25 score and a cosine cannot be compared.

**What counts as found** keeps a weak passage out. For words it is the share of the question that the passage covers. For
meaning there is no fixed number: an unrelated question scores about 0.1 with one model and 0.5 with another. So each base
also measures twenty everyday sentences that have nothing to do with it, and a passage must score clearly better than those.

### Search by meaning needs a model

Claude offers no embedding model, and neither do the plans of Claude Code and Codex. Choose one of these in the settings of the knowledge base:

- **OpenAI**, with a key in AI settings. Your documents and every question are then sent to OpenAI. The screen shows about what it costs.
- **Your own server** that speaks the OpenAI language, such as [Ollama](https://ollama.com) on the same computer, for free and
  without sending anything out. In AI settings choose the compatible API, with the address `http://127.0.0.1:11434/v1` and
  any word as the key. Then name the model here, for example `nomic-embed-text`.

Without a model, search by words works and is free. If the model cannot be reached during a run, the step searches by words and says so in `warnings`.

## Choose with numbers

**Compare ways to search** takes questions with a known answer (also some that no document answers) and shows how often each way of
cutting and searching finds the right document. Nothing is changed by it. Twenty real questions tell more than any advice, this page included.

What we measured on the seven documents of the support example, with `nomic-embed-text` on one computer: of eight questions in a
customer's own words ("locked out of my account"), words found the right document for four, meaning for seven, and all ways
together for seven. Of eight questions that no document answers, each way still gave a passage for three or four. So the step
that writes the answer must be allowed to say "not in the documents", and "Very well" is the safer setting when a wrong answer is costly. It is a small test, not a benchmark.

## Limits, and what is not there

- A document has at most 2,000,000 characters, a base 20,000 passages. Passages are compared in memory; there is no vector database.
- A scan without text is refused with a message. Turn it into text first.
- The cost of embeddings is shown on the screen and is not part of a run's budget.
- Search by meaning was tried with a real model through Ollama. With OpenAI it was tried only with a stand-in.
- Documents are added by hand or through the API. There is no sync with a website, Drive or SharePoint yet.
- There is no second model that sorts the passages again (a reranker).

## Where the code is

`packages/documents/src/knowledge` (`chunk.ts`, `search.ts`, `store.ts`, `read.ts`), the tool and the step in `packages/components`,
the embeddings in `apps/control-api/src/embeddings.ts`, the addresses in `apps/control-api/src/knowledge-routes.ts` ([API](api.md)),
the screen in `apps/console/web/src/screens/Knowledge.tsx`. A blueprint ships its first documents in `knowledge/<base>/` ([blueprints](blueprints.md)).
