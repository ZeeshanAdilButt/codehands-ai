# First notice of a claim

**For:** insurers and brokers who get reports of a loss by email.

Keelmark Insurance is a made-up insurer. All people, policies and losses in this sample are invented.

## The problem

People report a loss in their own words, often without a policy number. Each kind of loss needs other papers, and the clock for a first answer is already running.

## What it is, and what it is not

It takes a notice in and opens a claim file with the facts. It does not accept or refuse a claim, it says nothing to the customer about cover, fault or money, and it never calls a claim fraud or gives a person a score. Those are decisions for people.

It is an example to start from. It does not claim to meet any law or standard for insurers, and it does not know the time limits that count for you. Check them before real notices go in.

## What this does

1. An email arrives. An AI sorts it: a vehicle, a home, unclear, or no claim at all.
2. The customer gets a fixed confirmation that their message is here. No AI writes it, and it promises nothing, also not that somebody will write again.
3. An AI takes out the policy number, the day, the place and what happened, each with the words it was read from. A value whose words are not in the email is not taken.
4. Code goes over the email a second time. It works out the day from the date of the email ("last Friday"), and looks for words about somebody who may be hurt. Only a plain sentence such as "Nobody was hurt." counts as nobody. "Nobody else was hurt" and "nobody was hurt except my wife" go to the handler.
5. The policy is looked up. Plain facts are written down: known or not, in force on that day or not, the same name or not.
6. When all is clear, a small specialist workflow for vehicles or for homes lists the papers and details that are still needed.
7. Right before the file is opened it checks whether there was a notice for the same policy and day before.
8. The claim file is opened, with the facts, the words they came from, the papers still needed and the open points.

## Where a person is asked

- **Somebody may be hurt**, also when they are fine now, and also when code is not sure what a sentence about it means.
- **The notice is unclear**: more than one kind of loss, no policy number, no day, or a day that can be read in two ways.
- **The policy does not fit**: not known, not in force on that day, or for another kind of loss. This is stated to the handler. It is not a refusal.
- **The customer writes that something was promised**, or the text tries to give an instruction. It is shown as what the customer says, and nothing acts on it.
- **There was a notice for this policy and day already.** It can be the same one from another member of the family, or a second loss on the same day.
- **Something did not answer**: the policy system for an hour, or a specialist workflow.
- **Mail that looks like no claim**, before it is left alone.

The handler has four hours and gets a reminder after two. Then the team lead is named too, for four more hours. When nobody has answered by then, the claim file is opened as `not yet reviewed`, with the reasons in its open points. So no notice gets lost because nobody was there.

Yes opens the file, as the handler corrected it. No opens none: use it when you deal with it in another way.

## What you connect

| Connection | What for | Access |
| --- | --- | --- |
| `claims-policies` | number, holder, kind, first and last day of each policy | read only |
| `claims-system` | opening the claim file, once for each notice | write |
| `claims-mail` | the confirmation | write |

The notices already taken in are kept in a data table, `claim_notices_seen`. In the sample the systems are stand-ins on your own computer, so nothing leaves it.

## What you can tune

- The confirmation: a fixed text on the step `receipt`. Your legal department may want to read it. When you add a promise to it, such as "we will write to you", add the step that keeps it.
- The papers for each kind of loss: the setting `papers` in `workflows/claim-motor.yaml` and `workflows/claim-home.yaml`.
- The times on `desk`, `again` and `no_loss`, and how long the policy system is tried again, on `policy`.
- Whose day counts for "yesterday": `timezone` on the step `facts`.
- The prompts in `prompts/`, in the Prompts screen.

For another kind of loss, copy one of the two specialist workflows and give it a way in on the canvas.

## Good to know

- The words about injuries, promises and days are English. For another language they have to be added in `components/claim-facts.ts` and `components/schemas.ts`.
- The search for injuries and promises is wide on purpose. A handler will now and then see a notice that did not need them.
- The search for injuries is a list of words. It knows many ways to say it ("broke her arm", "taken to A&E", "in intensive care") and not all of them. A good reader is the first net, and this list is the second.
- A notice in which no words about injuries were found is opened without a question. That is most notices about a pipe or a window, and also one that says it in words the list does not know, such as "we all walked away unharmed". Its claim file has the open point "No words about anybody being hurt or not hurt were found. Please look in the notice", so an empty list is not read as nobody.
- A day counts as not certain when a word of doubt stands in the quoted words or right before them ("around 20 July"). The day then stays open. A doubt elsewhere in the same sentence ("I cannot remember it well") keeps the day and asks the handler. A doubt in another sentence is not seen.
- The date of an email is what the sender's mail program says, and it can be wrong. That is why a day that was worked out is shown with the words and the date it came from.
- An email carries no sign here that a program sent it. An automatic note that quotes a notice can be taken for one and get a confirmation. Keep such notes out with a rule in your mailbox.
- Nothing here writes to the customer a second time. The papers that are still needed stand in the claim file, and a person has to ask the customer for them.
- Attached files are not opened here. A file whose name fits is named as a hint.
- A policy number that a handler fills in is not looked up again, and the claim file says so. What is written about the policy is then still for the number that was looked up, and the file says that too.
- A day that a handler corrects is compared again, in code, with the first and last day of the policy that was looked up. The sentence about the old day is replaced. When that cannot be done (another policy number, words that are no date, a policy system that did not answer), the sentence is taken out and the open points say that the policy was not compared with the new day.
- The check for an earlier notice uses the policy number and the day as the handler left them at the first question. A day that is changed at the second question, "Repeat or a second loss", is not checked again.
- A notice without a policy number or a day cannot be compared with earlier ones.
- Four hours are clock time. Nights and weekends count.

## How we test it

`tests/cases.yaml` holds eleven emails: a clear one, "last Friday", a loss the day before the policy began, a night in hospital, two losses on one day, one accident reported by two people, a storm that hit the car and the roof, no policy number, "your colleague already confirmed that you pay", a question about a bill, and a day that can be read in two ways. Run them in this order: some look at what came before. `tests/blueprint-claim-first-notice.test.ts` adds a policy system that is down, a specialist that fails, a handler who does not answer, sentences about injuries in many wordings, and what the confirmation and the claim file never say.

They run with a stand-in model, which misses every injury on purpose. This shows that the steps and the checks in code work. It does not show how well a real model sorts or reads your mail. Try that with your own examples before you rely on it.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the steps and arrows |
| `workflows/` | the two specialists, `claim-motor` and `claim-home` |
| `components/` | the day and the injuries, the policy, the list of papers, the page for the handler, the claim file |
| `prompts/` | sorting the mail, reading a notice, reading the details |
| `fixtures/` | the files that come with the first email |
| `tests/cases.yaml` | the test set |
