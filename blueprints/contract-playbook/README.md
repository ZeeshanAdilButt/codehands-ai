# Incoming contract against your own playbook

**For:** companies and legal teams that get contracts from customers and suppliers and have their own rules for what they accept.

Quillhaven Payroll and Brackenmoor Hosting are made up, and so are the contracts and the playbook in this sample.

**This is not legal advice.** It compares a contract with rules that you wrote. It does not know the law, it does not say whether a contract is good, and a lawyer decides on every one.

## The problem

Somebody goes through every incoming contract from start to end to find the few clauses that differ from what you accept. A clause that is not there at all is the easiest to overlook.

## What this does

1. A contract arrives as a file. Its text is read exactly as it is.
2. **Code cuts it at the clause numbers and annexes.** Each clause gets what changes its meaning: the definitions it uses, the clauses it refers to, and the places that refer to it, such as "clause 3.1 does not apply to annex B". A reference is read when it is written as clause, section, article, paragraph, cl. or § with a number, in capitals or not. A number with a dot that could not be tied to a clause is named to the lawyer.
3. For each clause the workflow **finds your rules** that may fit in the playbook.
4. A model compares the clause with them: standard, accepted fallback, not accepted, or not covered. One clause can hold several duties, and each gets a finding of its own.
5. **Code checks every finding.** The quoted words must be in the contract, and the rule must be one that was found. If not, the model is asked again. If it never works out, the lawyer is told to read that clause.
6. **Code names the topics that no clause is about**, with the rule that asks for them.
7. The lawyer sees one list, the worst first. They change it, approve it or reject it. What they approve is filed.

Every part of the contract has a finding, the lines before clause 1 and the annexes too, so nothing is passed over in silence.

## Where a person is asked

| When | Who | What they decide |
| --- | --- | --- |
| For every contract | lawyer | whether the findings are right; they can change or remove any |
| The file is a scan, or it has no numbered clauses | lawyer | they read it themselves, nothing was compared |
| A review of the very same text was filed before | lawyer | whether a second one is right |

Approving files the **review**. It does not approve the contract.

## What it never does

- It does not approve, sign or refuse a contract, and it sends nothing to the other side.
- It does not call a clause fine because it knows no rule. That clause is "not covered".
- It shows no finding without words from the contract. A missing topic has no words, so it comes with the rule that asks for it.

## What you connect

| Connection | What for | Access |
| --- | --- | --- |
| `contracts` | filing the approved review beside the contract | write, once for each run |

Your rules go into the knowledge base **Contract playbook** on the Knowledge screen. It starts with eleven made-up rules. Their topics follow the list in [Article 28(3) of the GDPR](https://gdpr-info.eu/art-28-GDPR/), which says what a contract with a data processor must have; the limits in them are invented. Write one document for each rule, and **give it the topic as its title**: the title is how a rule and a topic are matched. Two rules with the same title are both shown, and the lawyer is asked which one counts.

## What you can tune

- The topics every contract must have a clause for: `expected` on the `gather` step. They must be the titles of your rules.
- The order of the list: `order` on the same step.
- The prompt (`prompts/compare-clause.main.md`), changed in the Prompts screen with no deploy.
- Speed: a long contract takes a while, because the clauses go one after another. Set `parallel: 4` on the `each_clause` step. The findings come out in the same order, but the steps of a run do not, so take the long paths out of the test cases then. Look at the time and cost limit of a run too.

## What to know

- A quote proves that the words are there. It does not prove that the model read them right, and it does not find what the model overlooked.
- The search finds your rules by their words. A rule that uses quite other words than the contract can be missed, and its clause is then "not covered". If the topic is a required one, it also shows as missing.
- Definitions are found when they are written like `"Fees" means ...`. Contracts without clause numbers go to the lawyer.
- A reference that is written in another way, such as "item 3.1" or "3.1 above", is not read, and nothing is attached because of it. The lawyer gets a warning when such a number is the number of a clause. A whole number, as in "item 3", gives no warning. "Article 28 of the GDPR" and "Article 28 GDPR" are taken for the law and not for clause 28 of the contract. Another law that is named without "of", as in "Section 28 BDSG", is not told apart, and "Clause 7 of the Main Agreement" is read as clause 7 of this contract. Both put a clause of this contract beside the text that the reference did not mean.
- An attached part that is not headed Annex, Schedule, Appendix or Exhibit and counts its clauses from 1 again is not cut apart. Its clauses end up in the last clause before it, or count on as clauses of the contract. The numbers alone do not tell such a part from a list, so the lawyer is told where the numbers start again and that the cut is not sure there.
- A sentence that speaks to an AI reader is shown to the lawyer when it is written in one of the usual ways. Any other is still in the list as text of its clause.

## How we test it

`tests/cases.yaml` holds twelve made-up cases: a contract that follows the playbook, a limit that a definition empties, a missing clause about audits, an exception in an annex, a sentence for AI reviewers, two rules on one topic, a clause the playbook is silent about, three duties under one number, a scan, a letter without numbers, the same contract twice, and a review the lawyer rejects. `tests/blueprint-contract-playbook.test.ts` checks what was filed and what was not, and quotes that are not in the contract.

The model in these tests is scripted. They prove that the steps do the right thing with an answer, not how well a model compares clauses. Try it on contracts your lawyer knows before you rely on it.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the steps and arrows, with the required topics |
| `components/` | cut into clauses, compare a clause, lay out the findings |
| `knowledge/contract-playbook/` | the made-up rules |
| `prompts/` | first version of the prompt |
| `fixtures/` | made-up contracts |
| `tests/cases.yaml` | the test set |
