# Move records to a new system

**For:** companies that replace an old system and have to bring their customers, items or contracts with them.

The customers, the amounts and the two systems in this sample are made up.

## The problem

The old system has fields nobody remembers and codes that changed their meaning. A move that only counts records can look complete and still be wrong.

## What this does

1. An export of the old system arrives. Code loads it and fixes the number of records and the total before anything is changed. A file that was cut short, or holds a number twice, is not used.
2. **An agent works out what the old fields mean.** It takes one field after another, looks in the manual of the old system and at the values, and proposes where each field goes. It has a budget and can only read. What it did not finish stays open.
3. **The owner of the data agrees the mapping**, as a table with one line for each old field. A trial says how many records would move as they are, and what each code would become, such as "STAT 1: 185 records would become active". A mapping the owner changes comes back once with its own trial, before anything is written.
4. **Code converts the records, without a model.** It refuses a mapping with an open field. A code can have two meanings, before and after a day: in the sample, status 9 is "closed" until 2015 and "on hold" after it. A date such as 03/04/2011 is not guessed when the old system mixed both ways to write it.
5. The owner decides the odd records by group, so that 40 records with one cause are one question.
6. The records are written to the new system under their old numbers. Then it is asked what it really holds. That is compared, record by record and field by field, with what was written. The number of each record, its amount, the count and the total amount are compared with the old export. "Stored" is not taken as proof.
7. When that agrees and nothing changed in the old system since the export, two people sign. They see what was compared with what, what each code became, such as "STAT 1: 185 records became active", and a few records with the old fields and the new fields side by side.

**What the comparison cannot find:** a mapping that is wrong and still fits. If the codes are agreed the wrong way round, every record converts, is written that way and is read back that way, and the comparison agrees. Of all the fields, only the number and the amount of each record are held against the old export. That is why the owner and the two who sign are shown what each code became. They have to look.

Nothing is ever written to the old system. No record is dropped without a reason and a name beside it. The move is not called complete while a difference is open, and the workflow never says that the old system can be switched off.

## Where a person is asked

- **The export is not whole:** somebody makes a new one.
- **The mapping:** always. A yes with a field still open comes back. So does a mapping the owner changed, once, with what it would do.
- **The odd records:** a line for each problem, with all its records. The answer is one for all of them (`day first`, `on hold`, `leave out`) or one for each (`7003 = 2011-04-03; 7007 = leave out`). Leaving out needs a reason, and the name of the person who answers is kept with it. When another record points to one that is left out, that is the next question.
- **The new system does not hold what was written:** each record that is missing, there twice or different is named. After a correction in the new system it is read and compared again. A no ends it as not complete.
- **Records changed after the export:** the move is not complete. A new export starts it again, and as the records keep their numbers, nothing is doubled.
- **The signature:** two different people, who see the counts, the totals, what was left out, what each code became and some records side by side. The sentence they sign under says what was compared, and that this does not show that the mapping is right.

## What you connect

| Connection | What for | Access |
| --- | --- | --- |
| `old-system` | asking which records changed after the export | read only |
| `new-system` | writing the records under their old numbers, and reading them back | write |

The manual of the old system is a knowledge base, `old-system-manual`. In the sample both systems are stand-ins on your own computer.

The new system has to replace a record that comes again with the same number. If it adds a second one instead, the comparison finds it, but somebody has to clean it up.

## What you can tune

- The names of the number and of the amount in your export, and the fields of the new system (`load` step). The export is a text file with `;` between the values, a first line with the name of the list and the time, and a last line with the count and the total. Another form needs a change in `components/load-rows.ts`.
- The budget of the agent and the tools it may use (`map` step). In the sample, 30 model calls are enough for nine fields.
- What is compared, and by how much a single amount may differ (`reconcile` step). The total always has to match.
- How many records the signers see side by side (`examples` on the `summary` step). One for each thing a code became comes first.

## Good to know

- The agent sees the most frequent values of each field and up to twenty whole records. With a real model, these go to its provider. Use a local model or an export without personal details if that is not allowed.
- All records of an export are kept in the run. The sample has 200. For many thousands, split the export.
- Stop working in the old system before the last export. A change between the last question and the signature is not seen.

## How we test it

`tests/cases.yaml` holds nine exports: 200 records, a date that can be read in two ways with a code nobody knows, a record that points to one that was left out, equal counts with one record twice and another missing, a name that the new system cut, cents that go missing, a change after the export, an agent that runs out of budget with three fields open, and an export that was cut short. Another test checks that the old system is only read, that nothing is written before the owner agrees, that a second move doubles nothing, that the agent cannot write, and that one signature is not enough. It also moves the 200 records with the two status codes the wrong way round: the comparison agrees, and the owner and the signers are shown that 185 records became closed.

They run with a stand-in model that knows the answers for this sample. They show that the steps, the conversion and the comparison work. They do not show that a real model understands your old system: that is why a person agrees the mapping and sees what it does to the codes. Move to a test copy of the new system first.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the steps and the arrows |
| `components/` | loading the export, the mapping table, the conversion, the final list and the page for the signers (the comparison is in the shared library) |
| `prompts/` | first versions of the five prompts of the agent |
| `knowledge/old-system-manual/` | the made-up manual |
| `fixtures/` | the made-up exports |
| `tests/cases.yaml` | the test set |
