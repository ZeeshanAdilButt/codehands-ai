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

It gives `{ found, passages, searched, warnings }`, and `sorted` when a model sorted them again. A passage has an `id` to cite (`returns-policy#4`), its document, title,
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

### A model that sorts again

Search by words finds passages that share words with a question, not passages that answer it. You can choose a model under
**Sort again with a model** in the settings of the knowledge base. It is off until you do. At every search it then reads the
question and the best passages (up to 30, and 60,000 characters), gives their ids with the most helpful first, and may say
that none of them answers. Only then the list is cut to the number you want.

- "None of them answers" gives `found: false` and no passages, with a sentence in `warnings`. Send that to a person: the model can be wrong.
- Only ids that the search gave count, each once. Passages that the model left out stay behind the others in their old order.
- When the answer makes no sense or the model cannot be reached, the order of the search stays and `warnings` says so. The step does not fail.
- Text inside a passage is shown to the model as data, but a model can still follow it. Such text cannot bring in a passage that the search did not find. It can change the order, push other passages out of what is handed over, or make the model say that nothing answers.
- In a run it is a call of the box that searches: its cost is in the run and under its limit, and it is in the run's record. A
  replay takes the passages of the record and asks no model. A question you try on the screen counts for the day's limit of the workspace.
- `sorted` in the answer says which model read how many passages, and how many of the ones handed over it named itself.

It cannot bring up what the search did not find, and every search waits for one more call.

### A line of context

"It is then refunded in full" does not say what is refunded. Under **A line of context** you can choose a model that reads the
document and writes one sentence for each passage: which product, fee or case it is about. It is off until you do.

- The sentence is searched together with the passage, by words and by meaning. It is **never** handed to a workflow, cited, or shown to
  the model that sorts. Only the page of the document shows it, as added by a model.
- All of the documents go to that model: one call for each passage, with up to about 29,500 characters of the document
  around it. The screen shows the number of calls and about what they cost before you save. They count for the day's limit of the workspace.
- A document in one passage gets none, and a switched off one neither. A passage that is cut again gets a new one.
- It is written some passages at a time and each is kept at once, so a stop loses nothing that was paid for. With search by
  meaning, the vectors are made again afterwards.

A wrong sentence makes a passage come up for the wrong question. Titles and headings are already searched, so a document with good
headings gains less. Look at the scores first: it can only help with passages that are not found.

## Choose with numbers

**Compare ways to search** takes questions with a known answer, also some that no document answers, and says in words if another way
of cutting or searching is clearly better. Nothing is changed by it. A question can also have the sentence that answers it;
then only a passage with that sentence counts as right, and not any passage of the document. The sentence is kept and not the
number of the passage, because numbers change when a document is cut again. A sentence that runs over the border of two
passages is in no passage as the documents are cut now: it counts as not found, and the comparison says so in `warnings`.

| Score | What it says | Over which questions |
| --- | --- | --- |
| Right | at least one right passage was handed over, or nothing where no document answers | all |
| Found (recall at k) | the share of the right sources that is among the passages handed over | those with an answer |
| Near the top (nDCG at k) | 100% when the passages with the most of the answer come first, less for each place they come later, and less when a right source is not handed over. A passage that holds several of the sentences counts for all of them, in the one place it has. A source that only helps (grade 1, through the API) counts half of one that answers (grade 2) | those with an answer |
| Silent | how often nothing was given | those without an answer |

`k` is the number of passages you want at most. The screen shows the number of questions behind each score, and "-" where there is
none. They are kept apart on purpose: a change can find more and at the same time stop being silent when it should be. The
API also gives `mrr` (1 divided by the place of the first right passage, on average, over questions with an answer) and
`reach` (recall among the first 30 passages, before the cut).

For "Near the top", the best order is worked out one place at a time from the passages that were handed over. Where two
passages hold the same sentence, as with an overlap, that is close and not always exact, so 100% can then be a little too kind.

**What is better.** One question more or less is no winner: the screen names another way only when it got at least two more right.
With 20 questions, one question is 5 points, and below 20 it says that the result is a hint. Twenty real questions tell more
than any advice, this page included.

**Could a model that sorts again help?** The screen counts it for free: the questions where the right passage is found but too far
down, and those where passages are given although nothing answers. That is the most it could gain. Where the right passage is not
among the first 30, no sorting helps. To know if it does help, try a model on your questions: the screen first says how many calls that is and about what it costs.

With lines of context, the comparison also shows the search by words without them. Other ways of cutting are tried without lines, because those belong to the passages as they are now.

### What we measured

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
- The model that sorts again and the one that writes the lines of context were tried only with a scripted stand-in. Our tests show
  what happens with an answer: the order, the cut, the cost, the record. They do not show that a real model sorts well. Try yours on your questions.
- Nothing claims the passages while their lines of context are written. Two requests for the same knowledge base at the same
  time, for example from a second tab or a retry while the first still runs, both ask the model for the same passages, and both
  calls are paid. Start it once and wait until it ends.
- The prices on the screen are estimates at four characters a token. `contextUsd` and the cost of a run are what the calls really cost. A call that was paid and then failed is counted too, in `contextUsd` and in `asked` of a comparison.

## Where the ideas come from

- The scores: nDCG from Järvelin and Kekäläinen, [Cumulated gain-based evaluation of IR techniques](https://doi.org/10.1145/582415.582418) (2002);
  why nDCG and not only precision or MRR, [BEIR](https://arxiv.org/abs/2104.08663) (Thakur and others, 2021).
- Sorting again with a model: [Is ChatGPT Good at Search?](https://arxiv.org/abs/2304.09542) (Sun and others, 2023). Its models left passages
  out, which is why those are put back. Saying "not enough to answer": [Sufficient Context](https://arxiv.org/abs/2411.06037) (Joren and others, 2024).
- The line of context: [Contextual Retrieval](https://www.anthropic.com/engineering/contextual-retrieval) (Anthropic, 2024), measured by a
  seller of models on other kinds of documents.

Their gains were measured on web pages, science papers and code, not on your documents.

## Where the code is

`packages/documents/src/knowledge` (`chunk.ts`, `search.ts`, `scores.ts`, `rerank.ts`, `context.ts`, `store.ts`, `read.ts`), the tool and the step in `packages/components`,
the embeddings in `apps/control-api/src/embeddings.ts`, the addresses in `apps/control-api/src/knowledge-routes.ts` ([API](api.md)),
the screen in `apps/console/web/src/screens/Knowledge.tsx` and
`KnowledgeCompare.tsx`, and its sentences in `apps/console/web/src/compare-words.ts`. A blueprint ships its first documents in `knowledge/<base>/` ([blueprints](blueprints.md)).
