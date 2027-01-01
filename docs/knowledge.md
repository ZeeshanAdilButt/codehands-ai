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

A document can be switched off without deleting it. Adding a document under the same id replaces it, and the content it had is kept as an earlier version.

In the code and the API it is a "knowledge base". For people it is a collection of documents, and this page uses both words for the same thing.

## Versions, details and the state of a document

**Versions.** A document starts at version 1. Sending other content under the same id makes the next version, and the content before
it is kept: its text, title and file name, who added it and when. Who and when belong to the content: a new tag, a switch off or on, or the same content sent again changes neither. The last 20 earlier contents are kept, and the oldest goes when there are more.
Sending the same content again makes no version. "The same" means the same text as read from the file (its SHA-256, `sha256` in the API), so a file
saved again without a change is not a new version, and a new title alone is none either.

An earlier version can be made the content in use again. That is a new version too, so nothing is lost by it. Only the text of an earlier
version is kept, not the file that was sent, so a document that was brought back has its text and no file.

**Details** are short facts you give a document or a collection, each a name and a text: the owner, a date it is valid from, a department.
Up to 30, a name up to 60 characters and a text up to 2,000. They are kept and given back, and they are not searched. One detail of a document is used: `url`, when it is an `http` or `https` address, goes with every passage of that document as its `link`. The link is the address as a browser writes it (a quotation mark becomes `%22`), and an address with a control character or a mark that turns the reading direction is not handed on. A workflow gets it from the search box, and an assistant shows it to the customer as the link of a source (with the views `titles` and `quotes`). So put no internal address into `url`. No other detail is handed to a workflow or shown to a customer.

**The state** of a document is worked out each time it is read, not stored:

| State | What it means |
| --- | --- |
| `off` | it is switched off and not searched |
| `empty` | no passage could be made of it |
| `needs-context` | a model for the line of context is chosen, and some of its passages have no line yet |
| `needs-vectors` | an embedding model is chosen, and some of its passages have no vector yet |
| `ready` | none of these |

**Index again** (`POST /v1/knowledge/:base/reindex`) cuts one document or every document again and then makes the lines of context
and the vectors that are missing. A passage that comes out the same keeps its line and its vector, so doing it twice asks no model the second
time. One call does a limited amount of work (up to 480 lines and 2,560 vectors) and says what is `left`; call again until nothing is.
When a model cannot be reached, the call still answers, with what went wrong in `warnings`, and it counts what was written and paid before the failure.
A passage that still waits for its line gets no vector in this call, so that no vector is made twice. It is searched by
words until then and is counted in what is `left`. If the model for the lines stays away, make the vectors with the call
that only makes vectors (`POST /v1/knowledge/:base/vectors`).
Calls to index one collection again run one after another on one server process, so a second click does not pay twice.

## Whose a collection is, and who may search it

A collection belongs to the client (the workspace) unless you give it a **customer**: the key of one customer of that client. Then
only a run for that customer may search it. The customer of a run is the one the platform recognised when the run started. A customer
named in the input of a run does not count.

**Workflows.** A collection is open to every workflow of the workspace, or to a list of them. A run of a workflow that is not on the list may not search it.

A run that may not search a collection fails at that step, with a message that says why and names the collection as the step named it. It
gets no passage, no title and no name of a customer. The step is not tried again, because the answer would be the same.

**Readers.** A collection can be kept to builders. The calls of the API that read it then answer 403 to a role that may not build.
With the roles of today, every role that may open these calls may also build, so this setting refuses nobody yet.

**Other products.** The switch `api` says whether other products may read the collection with an API key. The knowledge base only
keeps the switch. The routes for other products are the ones that check it.

The key of a customer is kept as it is given. It is not checked against the list of customers, so a key with a typing mistake gives a
collection that no run may search.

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
| Exact (`exact`) | the question, or the parts of it between quotation marks, must stand in the passage letter for letter, as whole words and numbers. Capital letters, the amount of white space and the kind of apostrophe or quotation mark do not count | a clause number, a product code, a fixed wording | any other wording, and a typing mistake |
| Share of words (`terms`) | the share of the words of the question that the passage has. Every word counts the same, however rare | a number you can read and set a limit on | rare words do not count more, so long questions find less |

Several ways together are joined by **rank**, not by score (reciprocal rank fusion), because a BM25 score and a cosine cannot be compared.

Exact search looks at the title, the headings and the words of the document itself. It does not look at a line of context, because a model wrote that.

"As whole words and numbers" means that `fee` is not found in "coffee", `WT-1` not in "WT-10", and `4.1` not in "14.1" or "4.1.2".
Chinese, Japanese, Thai, Lao, Khmer, Burmese and Korean are matched anywhere, because their words are not set apart by spaces
(Korean joins small words to the one before). In Arabic and Hebrew, where a small word can be written onto the next one, a word
typed without it is not found by this way of searching. Share of words counts a name that ends in a number, such as `WT-1`, as one word.

**What counts as found** keeps a weak passage out. For words it is the share of the question that the passage covers. For
meaning there is no fixed number: an unrelated question scores about 0.1 with one model and 0.5 with another. So each base
also measures twenty everyday sentences that have nothing to do with it, and a passage must score clearly better than those.

You can also give the number yourself: `least`, from 0 to 1, is the lowest match that still counts, for every way of searching. For words it is
the share of the question that is covered, for `exact` the share of the quoted parts that were found, for meaning the cosine. Without it
the level ("Well", "Very well") decides as before. A collection that was saved before these settings were there has none of them and is searched as before.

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
- With `rerankMode: 'pick'` only the passages the model named are handed over, in its order, and the ones it left out are dropped.
  This gives fewer passages and trusts the model more. An answer whose list holds none of the passages that the search found
  hands over nothing, and `warnings` says so. A model that cannot be reached, or an answer that holds no list at all or
  contradicts itself, still leaves the order of the search with every passage. `sort`, the default, is what the points above describe.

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

### The test bench: two settings side by side

The comparison above tries the ways that are built in. The test bench (`POST /v1/knowledge/:base/bench`) takes two settings that you
write yourself, side A and side B, and asks the saved questions under both. A side says only what it sets other than the collection does:
the cut, the ways to search, `take`, `least`, a model that sorts. Nothing of the collection is changed by a run.

For each side it gives:

| Number | What it says |
| --- | --- |
| `recall`, `mrr`, `ndcg` | as in the table above, over the questions with an answer |
| `nothing` | the share of all questions that got no passage |
| `silent` | the same over the questions that no document answers, where nothing is the right answer |
| `passages` | how many passages this way of cutting makes |
| `ms` | the time for one question, on average and for the slowest one, as measured on the server during this run |
| `modelCalls`, `modelFailed`, `modelTokens`, `costUsd` | the calls of a model that sorts, how many gave no usable answer, and what they took |
| `embeddedTokens` | the tokens sent to the embedding model for this side |

For each question it gives the place of the first right passage on each side (0 when it was not handed over) and which side did better.
With a question that no document answers, the side that gave nothing did better.

- A side that cuts another way is cut in memory for the run. It is tried without lines of context, and the result says so.
- A side with a model that sorts asks that model once for each question that found something. That costs money, and the result says how much.
- A side that searches by meaning has the vector of each question made, and a vector for each passage that has none, for this run only.
  On a collection whose everyday sentences were not measured yet, those are made too, so that the numbers are the ones the search
  will give once the vectors are kept. Those tokens are counted for the collection, also when the run stops half way.
- Both sides are checked before either is run. A side that cannot run (a repeat of more than half of a passage, too many passages,
  meaning without an embedding model) refuses the whole run with a message, and no model is asked.
- Each side says when a sentence that answers a question is in no single passage as that side cuts the documents, and when the
  document that answers a question is switched off or was removed.
- A side that names a model to sort on a platform without one counts no call and says so.
- The times are from one run on one computer, with everything in memory. They tell which side is slower, and little more. A model that sorts is most of the time where one is used.
- With `save: true` the run is kept, with who ran it. The last 50 runs of a collection are kept (`GET /v1/knowledge/:base/bench`).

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
  calls are paid. Start it once and wait until it ends. Index again is the exception: two such calls for one collection
  wait for each other on one server process. Several processes on one database do not.
- The prices on the screen are estimates at four characters a token. `contextUsd` and the cost of a run are what the calls really cost. A call that was paid and then failed is counted too, in `contextUsd` and in `asked` of a comparison.

### Versions, access and the test bench: what is built

Built, and checked by tests that ask no real model:

- Versions of a document with the limit of 20, bringing one back, details, the state, and indexing again.
- The customer and the list of workflows of a collection, checked where a run reads. A run that may not search fails with a message and gets no content.
- `exact` and `terms`, `least`, and a model that picks. Settings saved before them load and search as before.
- The test bench. Its scores are checked against numbers worked out by hand on a small made-up collection.

Tried only with stand-in models:

- Everything in the test bench that asks a model: the count of calls, the cost, the embedded tokens. The stand-ins give fixed answers, so the tests show that the counting is right, not that a real model sorts or embeds well.
- A model that picks. The tests show what is handed over for a given answer, not that a real model picks the right passages.
- Indexing again with an embedding model and a model for lines of context.

Not built, or not checked:

- "Builders only" cannot refuse anyone yet, because every role that may read the knowledge base may also build. The rule is tested on its own, and in each read route with the permission check in front of it taken away.
- The customer of a collection is not checked against the list of customers.
- The list of collections (`GET /v1/knowledge`) is not filtered by who may open a collection. It shows titles and settings, not documents.
- The file of an earlier version is not kept, only its text.
- The times of the test bench were not compared with a real load or a second computer.
- The test bench runs inside one call. With many questions and a model that sorts, that call is long, and it cannot be continued after a stop.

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

Versions, access and the test bench are in `store.ts`, their tables in `packages/documents/src/store.ts` (migrations 314 to 317), their
permissions in `apps/control-api/src/gates/knowledge.ts`, and their tests in `tests/knowledge-search-settings.test.ts`,
`knowledge-versions.test.ts`, `knowledge-access.test.ts`, `knowledge-bench.test.ts` and `knowledge-routes.test.ts`.

## The screens

The **Knowledge** screen lists the collections with whose each one is. A collection has these tabs:

| Tab | What it is for |
| --- | --- |
| Documents | Every document with its state (ready, off, empty, waits for lines of context, waits for search by meaning) and its version. |
| Try a question | One question, searched in the ways you tick, with exact wording and share of words among them. |
| Compare ways to search | The saved questions under each way of searching, as before. |
| Test bench | Side A and side B, each with its own cutting and search settings. The numbers are the ones the server measured in the run: right, found, order, time, model calls and cost, and for each question which side did better. A side can be saved as the settings. |
| Settings | Cutting, the ways to search, the lowest match that counts, the model that sorts and whether it sorts or picks. |
| Who may search it | The customer it belongs to, the workflows that may search it, who may open it, whether other products may reach it, and its details. |

The page of a document shows its details, its versions with "Bring back", and "Index again". "Index everything again" is in the
menu of the collection. Both ask first, because a model may be asked.

The screens are in `apps/console/web/src/screens/Knowledge.tsx`, `KnowledgeDocument.tsx`, `KnowledgeBench.tsx` and `KnowledgeCompare.tsx`.
Their words and what they send are in `knowledge.ts` and `bench-words.ts` next to them, tested in
`apps/console/test/knowledge-screen.test.ts`. The screens themselves were checked by the type check and through those tests, and
were not yet clicked through in a browser.
