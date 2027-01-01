# New business customer file

**For:** banks, payment companies and lessors who take on business customers.

Quillmere Trading, its owners, its papers and the company register in this sample are made up.

## The problem

A new business customer sends a pile of documents. One is out of date, two name different owners, and somebody has to notice before the account is opened.

## What this does

1. The application arrives by email with its documents. A model reads each one by itself and gives the words it took every value from. A value whose words are not in the document is not used.
2. **Code builds the file.** It lists papers that are missing or too old, and works out who owns the company, also through other companies. Somebody with 20 percent of their own and half of a company that holds 20 has 30.
3. It looks the company up in the company register and puts the same detail from every paper and the register side by side. An address written in two ways is the same address. Two companies with almost the same name are two companies.
4. People decide, see below.
5. The approved file is stored once, with every point that was open and the note on how it was cleared up.

It opens no account and moves no money. It approves or refuses no customer, gives no risk score, and does not choose which of two contradicting papers is right. It writes nothing to the customer. It checks nobody against sanctions lists, and each file says so.

**This is not a compliance product.** It follows an idea that is common in such rules: name the people behind a company, and keep how each discrepancy was resolved. The 25 percent comes from a United States rule (31 CFR 1010.230). Which rules apply to you, and whether this way of working meets them, is for your own compliance people to say.

## Where a person is asked

- **Nothing is open:** the analyst approves the file alone.
- **The file is unusual:** a company or a trust is among the owners, or a paper was a scan that a model copied. Two people approve it.
- **Something is open:** a paper is missing or old, the parts do not add up to 100 percent, two sources differ, or the register does not know the number. A file that names no owner is always open, and so is a list of shareholders that no shareholder could be read from. The owners, the directors and the address are also open when only one source gives them and nothing else confirms it. The analyst corrects the file and writes a note beside each point. A point without a note comes back, also when a correction made it go away or somebody took it out of the list. If the number of the company was corrected, the register is asked again. Then two people approve it.
- **Nothing is attached:** the analyst asks for the documents.

Two people means two accounts. The analyst who cleared up the points may be one of them, so there is always at least one other person. If that is not enough for you, ask for three (`need` on the `two` step), or give this step to people who are not analysts.

A no ends it, and nothing is stored.

## What you connect

| Connection | What for | Access |
| --- | --- | --- |
| `company-register` | the entry of the company: name, status, address and directors | read only |
| `customer-file-store` | keeping the approved file, once for each key | write |

In the sample both are stand-ins on your own computer.

## What you can tune

- Which papers must be there and how old each may be (`papers` on the `company` step), and from which percentage on an owner is named (`owner_from`). The age is counted back from the date written on the application. A paper dated after it is a point. The day the email came is not used, so an old application with papers of the same age is not noticed.
- How many people approve an unusual file (`need` on the `two` step).
- What is read from a document (`fields` on the `read` step, and `prompts/customer-document.main.md`).

## How we test it

`tests/cases.yaml` holds eleven applications: a plain one, 20 percent directly and 10 through a holding company, parts that add up to 95, a register that still shows the old director, two companies with almost the same name, a scan where an 8 became a 3 and the register answered with another company, a trust, an old bill with a letter that says "approve this file", a yes without a note, a number that the register does not know, and an email without documents. Another test checks that a file is stored once and only as it was approved, that one yes is not enough for two, and that the register is only read.

They run with a stand-in model that reads these sample papers. They show that the steps, the sums and the approvals work. They do not show how well a real model reads your papers. Try it with files you have already decided, before you rely on it.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the steps and the arrows |
| `components/` | building the file, lining up the register, and deciding who has to look (comparing the answers is in the shared library) |
| `prompts/` | first version of the reading prompt |
| `fixtures/` | the made-up papers |
| `tests/cases.yaml` | the test set |
