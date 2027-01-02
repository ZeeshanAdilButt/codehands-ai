# Changelog

What changes in each release. The form is [Keep a Changelog](https://keepachangelog.com/); versions follow
[semantic versioning](https://semver.org/). Every release has a `Rollback:` line. A release that removes a component
from the library, or makes bundles that an older version cannot run, says so.

## [Unreleased]

Rollback: a workflow with a `flow/wait`, `agents/read-file` or `flow/run-workflow` box does not run on an older version. Nor does one with `code/gather`,
`code/compare-answers`, `agents/judge`, `code/reconcile`, or the quotes, lists and subject of `agents/extract-fields` and `code/fill-letter`. Cancel its waiting runs first. An
older version does not know `due_in` and `need` of `reviews/person`: it waits without an end, and takes one yes where two
are asked for, so answer those reviews first. The database change only adds, so an older version can use the database.

The Customers part of it: the version before is meant to read this database (not tried with an old build). It ignores customers, drafts and
`replace`, and adds any live text. Two things to know: a message that went to a customer's own workflow is not found again by
the version before, so if it is delivered a second time it starts a second run; and a customer text saved while the version
before runs has no number after the next upgrade: it is used, but the screen says "not in use" until it is saved again.

The judges part of it (not tried with an old build): the version before asks a judge with questions or passages with one plain
prompt, without votes and examples. It reads a stored "unsure" as not passed. Marks of several people show as the one they decided.

The assistants part of it: a workflow with an `agents/assistant` or `triggers/chat` box does not run on an older version,
and the keys for other products open nothing there (not tried with an old build).

### Added

- **Ask AI decides what a system needs**: from a plain description it writes down whether the system needs documents, a chat assistant, both or neither, says the decision and its reason in one sentence, picks how documents are cut and searched with a reason, sets what each audience sees, and opens routes for other products only when the owner named another product. Deploy sets the collections and assistants up and says what it made, what was there and what waits. Tried with scripted models only: how well a real model follows these rules is not known.
- **Rows of one customer**: in a conversation that has a customer, the table tools of an assistant read and write only the rows of that customer. The column is `customer` unless the setting `tableCustomer` names another. The setting has no field on a screen yet.
- Assistants, keys for other products, rows of one customer and the Ask AI decisions in this list are not in the 0.3.0 download.
- **Assistants**: a chat that answers from collections of documents, tables and tools, names its sources, says when nothing covers the question and passes the conversation to a person by rules checked in code. A screen to set one up, tick its tools and try it. The box is `agents/assistant`. See `docs/assistants.md`.
- **Keys for other products** and the routes under `/v1/x`: keep documents up to date, search them and talk to assistants from another server, with scopes, a customer, lists and a limit of chat turns a day. The API keys page is in the agency console, not in the client view. See `docs/external-api.md`.
- **Knowledge, documents over time**: earlier versions of a document, who may search a collection, and a test bench that compares two settings.
- Four blueprints: `help-center-assistant`, `order-desk-assistant`, `staff-policy-assistant` and `claim-check`. A blueprint can set up collections and assistants; in the console an assistant on the blueprint's own workflow is made when the workflow is moved to live. Tried with stand-in models only.
- A Licence screen in the desktop app for a key sold through Polar: activate, check and remove. A licence adds the client report on the Cost screen: one page with your company name and the runs, results and decisions of a workspace. Everything else stays free. Both are off until the app is built with `JIFFY_POLAR_ORGANIZATION`. See `docs/desktop.md`.
- **In your browser**: app.codehandsai.com runs the console and the engine in one browser tab, without a server. Workflows, runs, documents and your own API key are stored in that browser. It uses practice systems; real connections, your own code, Claude Code and Codex need the desktop app or a server. See `apps/web/README.md`.
- **Knowledge**: documents that workflows answer from. Add PDF, Word, Excel, Markdown, text, CSV or web page files, see how they are cut into passages, try a question, and compare ways to search on your own questions. Search by words (BM25), words with typing mistakes, and meaning (embeddings from OpenAI or a server of your own such as Ollama). The step is `code/search-knowledge`; the run page shows the passages it found. See `docs/knowledge.md`.
- **Knowledge, better search**: Compare ways to search says in words which way is better, with separate scores for finding, for the order and for staying silent, and the number of questions behind each. A question can name the sentence that answers it. Two things you can switch on with a model of your choice, both off by default: a model that sorts the best passages again and may say that none of them answers, and a line of context for each passage that only the search reads. Two migrations (312, 313) add columns to the knowledge tables and change no data.
- The support example answers from documents under Knowledge instead of a table of articles. A workflow that was deployed before keeps its table.
- A website, codehandsai.com, in the folder `site`, and the first Windows app to download from the releases page.
- `agents/read-file` reads any attachment, scans and photos too: files with text are read as before, and only pages without text go to a Claude model such as Haiku.
- Two blueprints: `referral-letters` for medical practices (a letter is checked for gaps, the sender is asked once after a person agreed, and a person sets every queue and priority) and `claim-first-notice` for insurers (a loss reported by email is confirmed, compared with the policy and opened as a claim file, with a motor and a home specialist workflow). Each has a second look in code for what a reader can miss: another patient line or date of birth in a letter, and words about an injury in a notice. Tested with stand-in models and systems only.
- With `quotes`, `agents/extract-fields` does not take a date that is another day than the words it was read from give. It goes to `doubts`, as a value without words does. A workflow without `quotes` reads as before.
- `triggers/email` gives the `date` of the mail when it has one.
- A second sample in `clients/demo-shop`: expense claims, from an emailed receipt to a row on the Data screen, with a script to show it to people.
- The file of a sample, such as a PDF order, opens from Review and from its run. Before, it said that the run has no such document.
- Every prompt that Ask AI writes says that what comes in is data, as the prompts of the examples do, so a note hidden in a document or an email is not followed.
- On a Mac, the Codex that comes with the ChatGPT app is found, also when it is not on `PATH`.
- Ask AI makes the copied test cases of an example fit the workflow it built: a case that expects a step which is gone keeps its input, and the README names it.
- A PDF, Word, Excel, text, CSV or HTML file can be attached to the input of a try and of a test case.
- The first tab of a workflow and Deploy as draft name the connections that its steps need and that are not set up, before a run stops there.
- A run that finished without doing its work because a list was empty, such as an email without an attachment, says so.
- Deploy as draft names each prompt whose text it replaced with the text of a file, and the version that had the older text.
- The first tab of a workflow offers the samples it was made with when it has none, and names the model that really answers.
- A test case can be changed and deleted on the Tests tab: its name, its input, how it should end, the steps and the values to check. A
  test says which step or value was other than its case expects; before, only the way it ended was compared.
- One step can run on Claude Code and the next on Codex. Both programs are in the model list of a step, on the canvas and in the Playground, next to the models of the workspace. Before, only the whole workflow could use them.
- Free AI in AI settings: use a model that Ollama runs on this computer, or a free Google Gemini key.
- Speak: answer the questions of Ask AI by voice. In the desktop app it turns on the voice typing of Windows.
- A blueprint you started from offers to continue the conversation, or to open the workflow it wrote.
- New projects keep PDF, Word, Excel, PowerPoint and ZIP files out of git, except the samples in `fixtures/`.
- The desktop app starts with a project open: the last one used, or a first one called "My workspace".
- Phase models & cost: choose a provider and model for Understand, Plan, Analyze, Implement and Review, and see the calls, tokens
  and costs of each workflow. An AI review of a build can be asked for before a person accepts it.
- Continue from files: a teammate opens a clone of the project and goes on from the saved plan, without the earlier chat.
- The run page starts with the pipeline: the steps that ran, where the run stands and why, and what comes next. A click on a step shows what it got and what it gave. Under it the email stands as an email beside the result, as in Review. The list with the times is now the tab Time and cost.
- The Playground: one screen to run a workflow with a sample or an earlier run, change the input, a prompt or a model, see
  both results side by side, save what is better as a version and make it live. A test run can carry prompt texts and models
  to try, so trying makes no versions. It takes the place of Rerun on the run page.
- A new Review screen: the pipeline with the step that asks, the email with every value marked where it was read, and the
  result open for change beside it. A correction is negative feedback for the step that gave the value, with the corrected
  output. `GET /v1/reviews/:id` also returns `path` and `madeBy`.
- The stand-in systems of a blueprint are made again when a run asks for them after a restart. Before, its samples and its
  waiting runs failed until the blueprint was set up anew.
- A Run button on Runs, on each workflow and on its page, and Try a change on a run and on a prompt.
- Two samples of real work, both with a made-up wholesaler: `nordline-intake` (a mixed mailbox with orders in many forms) and
  `wrong-delivery` (a complaint that waits for the customer's reply and may need two approvals).
- `flow/wait`: a run waits for a while or until a date, without holding a worker, and goes on by itself.
- `flow/wait` can wait for the reply to an email the run sent, at most as long as you say. Automatic replies do not count,
  and a late reply or one from somebody else starts a run of its own, linked to the first. Not yet tried with a real mailbox.
- `flow/run-workflow`: a workflow hands a part of its work to another one and goes on with its result, or by its other
  exit when that failed. Each has its own run, and the run pages link them. At most three levels, never in a circle.
- `code/claim-once`: asks right before an Action whether an earlier run already did this order, and says which run, when,
  and what is different now. It writes to one of the workspace's own data tables, with the new tool `table-claim`.
- `code/pick-documents`: the attachments of an email, or the email itself when the order is typed into it.
- `code/attachment-text` says with `readable` when there is no text in a file, and `decisions/checks` gives the failed
  checks as sentences (`failed`) for the person who looks at the order.
- On a run whose systems are all stand-ins you can answer as the customer or let the time pass, from its page.
- A review can have a deadline (`due_in`), a reminder at half of it, a second round with somebody else named, and an exit
  for when nobody answers. It can ask for two different people (`need: 2`).
- The page of an Action says whose approval let it through a rule.
- A run writes down what it waits for and until when. The Runs screen, the run page and the API show it.
- Customers: the businesses that write to a client, recognised by address, mail domain, a header or a field. Each has
  values for prompts, a text of their own per prompt, and another workflow where needed.
- A customer's prompt text has versions, a draft and a live one, and can replace the prompt instead of being added to it.
  Texts saved before are kept in the same words; the newest of each customer is live.
- Prompts has its own place in the menu, with what the model will see for a customer.
- On the Code tab a file can be changed and saved, a built in step can be copied to make it your own, and files that differ from
  what is live are marked. Versions shows the files each version runs with.
- Workflows can run with the Claude Code or Codex on your own computer, without an API key: **Run workflows with** in AI
  settings, or one click on Home. A run says who answered. Existing deployments keep practice answers until you change them.
- Steps for any trade: `code/gather` (one list out of a loop, and what is missing from it), `code/compare-answers` (where sources agree and differ), `agents/judge` (rates a text against your questions; the cases it cannot tell go to a person) and `code/reconcile` (what should be there against what is there). `agents/extract-fields` and `code/fill-letter` moved from two blueprints into the library. Extract fields can check in code that the words of each value are in the text, and take lists. A client folder with a component of its own under one of the four new names has to rename it. See "Parts for any trade" in `docs/extending.md`.
- The settings of these steps are fields on the canvas, such as the questions of a judge, instead of JSON.
- Judges for texts with no single right answer, under Quality and through the API: small questions instead of one verdict, several votes with "not sure" for a person to decide, every claim checked against the passages the run kept, two texts compared in both orders, and examples from people's marks. Each person has a mark of their own, with reasons, and a calibration says how far people agree with each other. A changed judge is a draft until a person uses it, and two versions are compared on the same runs. Judges from before keep working. Under Quality you start from a ready checklist (lesson, customer reply, report, summary), try the judge on a run, mark runs one after the other, and read in words how far the judge can be relied on, or that there are too few marks to say. A question can ask that its yes is shown (`needsQuote: true`): a yes without words of the text then counts as "cannot tell". Without it a yes counts as before, and the judge step and the judge screen say of every yes that quoted nothing that nothing shows it. A judge does not pass what it did not check: a number that its claim leaves out, a claim whose words are not in the text and a contradiction without words of the passage go to a person. An example is left out when the run to judge is a replay of it or has the same text. Using a version is refused without a reason when a marked bad run is left with no question of a person that caught it, or when such a question goes that was never tried on a bad run. A text cannot end the tag it is shown in. Judge calls are outside the daily limit of the workspace. See `docs/quality.md` and `docs/operate-screens.md`.
- A ready-made workflow for incoming contracts, `contract-playbook`: each clause is held against your own playbook, with the words of the contract and
  the rule beside it, and required topics that no clause is about are named. A lawyer decides on every contract. It gives no legal advice.
  The lawyer is told about a number it could not tie to a clause, and where the clause numbers start again.
- A ready-made workflow for lesson drafts, `lesson-review`: three judges answer the same questions as a teacher, a learner and an expert, a person
  settles what they see differently, and the author gets a few suggestions after an editor approved them. The editor reads how many points every
  judge answered, and which judge could not tell or said yes without words of the lesson.
- Two more samples, tested with a scripted model only: `business-customer-file` (the papers of a new business customer, held
  against each other and a company register; it opens no account and claims no compliance) and `record-migration` (from an
  old system to a new one: an agent proposes the mapping, code converts, and what the new system holds is compared with what
  was written and with the count and the total of the export; the people who agree and sign see what each old code became).

### Fixed
- "Run a test" and a try in the Playground failed on every workflow that is the chat of an assistant (the three chat blueprints and folders made from them), with "The settings of an assistant are not taken from the input of a run". The server now reads the settings of the assistant itself and runs the sample as one turn. Settings in the request are still refused. A test still makes no assistant.

- Menus no longer close by themselves just after they open, and Esc and the arrow keys work in the first menu opened after the page loads. Links inside a sentence are easier to press.
- `code/claim-once` named a changed line without a quantity as "undefined of ...". It now says only what the line is.
- Try and change runs the sample that the list shows. On a slow computer, Run could start the one that was chosen before; it now waits until the new one is there.
- A computer that is too busy to say who is signed in to Claude Code or Codex gets more time, and the message says that. Before, it said that you are not signed in.
- An app that is already installed offers the newer version of an example, in Try and change and under Run a test. The button makes it the draft, with your prompts and models. Before, the old steps stayed and nothing said so.
- Order intake: a customer who sends the same order in a second email no longer gets two orders. The order desk is asked, and sees which run had it
  and what is different. An order without a number goes to them too. Deploy the workflow again to get it.
- Build it gives the AI the code of the examples it names, also when they come from a blueprint, and says how a step asks a model. Before, those files were missing without a word, and the AI guessed.
- Review names the step that comes after Approve. On the page of a run, the ids are under Details, and Try a change is now called Test a change.
- An unknown product no longer shows "Price ok: Yes". There is no price to compare with, so it says No.
- Models that vote on reading an order are compared by customer, PO number, currency and lines. Before, a different note about the same order counted as a disagreement.
- On the Code tab, a long file name and the text beside it no longer print over each other.
- When Ask AI changes one setting of a step, the other settings of that step stay. Before, a step could lose its model or the name of the person it asks.
- Two Ask AI conversations that began at the same time with the same name each write a folder of their own. Before, the second one replaced the files of the first.
- Ask AI is told to keep the steps of an example and to add one only when the owner asks for something that no step does. Before, it could add a step of its own that needed code, and the workflow did not run.
- In Review the button that takes a line out stays in view when the table is wider than the page.
- A test case with the answer of a person in it is compared up to that person when it runs on screen, where nobody answers. Before, it never matched.
- The first run of another sample is no longer compared with the sample before it.
- The starting blueprint picked with a new project is now the one Ask AI starts from.
- The demo workflow `northwind-supplies` has the lines in its prompts that keep text inside an email or an order from giving orders.
- The test cases that Ask AI writes for a workflow made from an example name its first step right and hold the answers of the people in them. Before, a run that did what the case says was shown as wrong, and the README said that no arrow left the trigger.
- Opening another project, or closing it, while Ask AI answers no longer saves the reply in the wrong project or loses it. Writing
  the workflow, builds and deploys also stay in the project they were started in.
- The console no longer stops right after it starts on a computer that has no program to open the browser (`xdg-open`).
- On a narrow window the Runs table scrolls inside its box, so the whole page no longer scrolls sideways.
- Home: the last three columns of the Workflows table count live runs only, and are named that way.
- A schedule whose run could not be started (for example during a database restart) is tried again on the next ticks, for up to an
  hour, instead of being skipped to the next time.
- A limit, offset, date or number of days that is not a number now gets a 400 with the name of the field, not a 500, on the Runs list,
  the canary comparison, the client costs and the alerts list. A request whose Origin is not an address gets a 403.

### Changed

- **One loader everywhere**: while the app opens, the console, the browser version and the desktop window show the mark and a run line with work passing along it, and the spinner in a button is the same line, smaller. The loader follows the theme a person chose.
- Ask with starts on a program that is signed in with your plan. Before, an API key found on the computer came first and every answer cost money.
- `pnpm start` a second time says that the console is already running. Before, both opened the built-in database, which can
  damage it.
- Workflows run with the newest Codex too. It stops at a setting it does not know, so it now gets only the ones it lists.
- Desktop: Settings and Blueprints open before a project is open. The other screens say that they need one. Before, every
  entry of the menu showed Projects again without a word. The heading of a menu list also closes the list of the screen shown.
- **A rule that needs a person's approval now wants an approval of exactly this.** Before, one yes anywhere in a run let
  every Action of the run through. Now the Action must get the data the person approved, for the same item of a for-each.
  A deployed workflow that changes the data between the review and the Action, or that hands the Action the data from
  before the review, is stopped where it was let through before: see "Give an Action what the person approved" in
  `docs/extending.md`. Reviews answered before the upgrade count as before.
- A replay is no longer stopped by such a rule: it changes nothing outside. It says in the record that it went on.
- The Excel reader keeps an empty cell as an empty place, so a value stays under its heading, and names hidden rows,
  columns and sheets and formulas without a value in the warnings. The text of a sheet with empty cells changes by that.
- Text in a PDF that a person does not see, such as white on white, is named in the warnings of the file, and the order intake sample asks a person
  about it. Before, an order line in white text was ordered. A workflow that is installed already keeps its old check until it is
  deployed again: add `nothing hidden in the file` to its checks and `warnings: $.nodes.text.warnings` to the inputs of that box.
- The order intake sample also asks a person when a price is more than 5 percent off, as its README always said. Until now
  such an order was created without a person.
- The invoice sample posts the numbers as the person corrected them, not as they were read.
- A run that fails closes the question it had open for a person.
- A run keeps the customer texts it started with until it ends. Before, a text saved while a run waited for a person
  reached that run.
- A key in Claude's own settings file no longer keeps Ask AI from using the Claude account that is signed in too.
- A program that is stopped takes everything it started with it.
- `{{customer.x}}` with no value and no fallback stops the box in a live run, as it already did in a test, and is no longer
  sent to the model as written. `{{customer.x|friendly}}` says what to use instead. The Prompts screen names the customers
  without a value before a text goes live. Prompts that run today keep running: every text saved before this upgrade goes on
  as it did, also after "Label live", until its text is saved as a new version. Tests and replays stop for those as before.

## [0.4.0]

The number of the Windows download of 2 January 2027. New in it since 0.3.0: collections of documents with versions and a
test bench, chat assistants that answer with their sources and pass a conversation to a person by your rules, keys and
routes for your own products, four ready-made systems, Ask AI deciding whether a system needs documents or an assistant,
one loader across the app, and plain system names on the Blueprints screen. It holds everything listed under Unreleased up
to that day; that list is not split by release.

Rollback: install the 0.3.0 download again, your projects and runs stay. Tried on 2 January 2027 with one project, one
finished run, one run waiting for a person, one collection with a document and one search: 0.4.0 opened the data of 0.3.0,
and 0.3.0 opened it again afterwards. Not carried back: 0.3.0 has no Assistants or API keys screen, and a workflow of an
assistant (the boxes `triggers/chat` and `agents/assistant`) does not run there. Back up your data before you upgrade.

## [0.3.0]

The number of the Windows download of 1 January 2027. New in it since 0.2.0: judges for texts that have no single right
answer, clearer scores when you compare ways to search your documents, six more ready-made systems (referral letters, first
notice of a claim, a contract against your own playbook, a lesson draft, a new business customer file, moving records to a
new system), Home opens a sample that waits for a person, and Open in Codex works with the Codex that comes with VS Code.
It holds everything listed under Unreleased up to that day; that list is not split by release.

Rollback: install the 0.2.0 download again, your projects and runs stay. Tried on 1 January 2027 with one project, one finished
run and one run waiting for a person: 0.3.0 opened the data of 0.2.0 and of 0.1.0, and the old version opened it again afterwards. Not tried: going
back after making a judge with questions (0.2.0 asks such a judge with one plain prompt and reads "unsure" as not passed), and
a workflow with a box that 0.2.0 does not know, which does not run there. Back up your data before you upgrade.

## [0.2.0]

The number of the Windows download of 31 December 2026, which added Knowledge: your own documents and the search over them.
The app, the API and the desktop app carry one number again. What came after it is under Unreleased.

Rollback: install the 0.1.0 download again. That version has no Knowledge, so what you stored there cannot be used until you go forward again.

## [0.1.0]

The first numbered release.

### Added

- One version number, shown in the account menu, by `GET /v1/auth/me` and by `pnpm ops version`.
- `deploy/upgrade.sh` upgrades a compose server with a backup first and goes back when it fails.
- Released images and the desktop app, with checksums and a list of what is in them.
- A deployment stores the code of its own boxes and always runs that code, so saving or accepting code changes nothing
  that is deployed. A deployment made before holds no code: on the console, deploy the workflow again; a server still runs
  it from the client folder in `clients/` ([client boxes](docs/deploy.md#client-boxes)). Each box runs in a process of its own.
- A workflow has one page with the tabs Canvas, Code, Prompts, Tests, Runs, Versions and Settings. Code shows the real files
  of its folder, says what each is for and which step it belongs to, follows changes made in an editor, and opens the folder
  in VS Code, Explorer, Claude Code or Codex. Only the owner, on the computer the console runs on, can open programs.
- "Get the code" writes the folder of a workflow that has none, for example one from a blueprint.
- `pnpm ops export-workflow` and `import-workflow` move one deployment to another installation, code included.
- Backups hold the uploaded files too, and `deploy/restore.sh` puts both back.

### Changed

- A version refuses a database that a newer version changed in a way it cannot use, and says which.
- `deploy/restore.sh` keeps the database it replaces.
- A client's own box now runs in a process of its own (`docs/extending.md`): with `pnpm start` and `pnpm console`, in the
  desktop app, and on a server. It can no longer read server settings or files, and its `ports` must be a fixed list or a
  list taken from its settings: a box whose exits are worked out by another function does not load.
  `AP_BOX_ISOLATION=off` runs boxes inside the program as before, except on a server stack, which has no such setting.
- A client box with the name of a library box is refused. A workflow that names it does not compile and says why:
  give the box another name.
- A start stops when the key for hidden run values is missing or is not the one the database was sealed with. `AP_ACCEPT_NEW_EXECUTION_KEY=1` goes on without the old values.
- A connection set up with `https` sends nothing to an `http` address.
- Programs the server starts (the coding agent, git, the document reader, the AI programs) get a short list of environment
  variables, not all of the server's. A test command that needs another one names it in the runner's `passEnv` or `env`.
- Removing the last email trigger of a workspace also removes its stored Gmail sign-in, unless a live workflow uses it.
- Git ignores `clients/`, apart from the sample. Keep client folders in a private repository of your own.

### Removed

- The `code-change` blueprint and its five boxes: `triggers/code-task`, `agents/plan-change`, `code/run-coding-job`,
  `agents/review-diff` and `actions/open-pull-request`. A workflow made from it stops with "not in the library".

Rollback: there is no earlier release to go back to. Later releases can go back to this one unless they say otherwise.
