# New business customer file

**For:** banks, payment companies and lessors who take on business customers.

Quillmere Trading, its owners, its papers and the company register in this sample are made up.

## The problem

A new business customer sends a pile of documents. One is out of date, two name different owners, and somebody has to notice before the account is opened.

## What this does

1. The application arrives by email with its documents. A model reads each one by itself and gives the words it took every value from. A value whose words are not in the document is not used.
2. **Code builds the file.** It lists papers that are missing or too old, and works out who owns the company, also through other companies. Somebody with 20 percent of their own and half of a company that holds 20 has 30. How it tells a company from a person is a simple rule, see below.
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

## How a shareholder is taken for a person or a company

The rule is a simple one, and it can be wrong.

1. **The paper is asked first.** Where a list of shareholders says what a shareholder is, in a column or beside the name, that is used. "Company" and "trust" are taken as said. "Person" only counts when the words of that line say it.
2. **Then the other papers.** A shareholder with a list of shareholders of its own is a company, and one with a trust deed is a trust.
3. **Then the name.** Dots and commas are taken out first, so "B.V." reads as "bv" and "S.p.A." as "spa". A name that ends with a legal form is a company: Ltd, Inc, Corp, LLC, GmbH, AG, BV, SA and about fifty more, in `components/company-file.ts`. A name with the word "trust" is a trust.
4. **What is not clearly a person is a point for the analyst**, and is not put among the owners: a name with a word such as Group, Capital, Partners or Foundation, a name of one word, a name with a number or "&" in it, and a shareholder the paper calls a person whose name ends like the name of a company.
5. Everybody else is taken for a person. Each owner in the file says why, under `person`: `the paper says so`, `by the name only` or `named as trustee in a deed`.

What this cannot do:

- A company with a name like a person's, such as "Dunmarrow Maritime", on a paper that does not say what it is, is taken for a person. It shows in the file as `by the name only`. If your papers do not say what a shareholder is, have the analyst look at each of these.
- A person whose last name is also a legal form, such as "Co" or "Se", is taken for a company. The analyst is asked who owns it and has to say that it is a person.
- The list of legal forms is not complete, and the model that reads the paper can miss what the paper says.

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
- Which endings and words make a name a company or a question (`FORM` and `ORGANISATION` in `components/company-file.ts`).

## How we test it

`tests/cases.yaml` holds fourteen applications: a plain one, 20 percent directly and 10 through a holding company, parts that add up to 95, a register that still shows the old director, two companies with almost the same name, a scan where an 8 became a 3 and the register answered with another company, a trust, an old bill with a letter that says "approve this file", a yes without a note, a number that the register does not know, an email without documents, a list of shareholders that names nobody, a list that says what each shareholder is, and a legal form written with dots beside a name that could be a person or a company. Another test checks that a file is stored once and only as it was approved, that one yes is not enough for two, that the register is only read, that a file without an owner is not stored after one yes, that sixteen ways to write a company are not taken for a person, and that a paper dated after the application is a point.

They run with a stand-in model that reads these sample papers. They show that the steps, the sums and the approvals work. They do not show how well a real model reads your papers. Try it with files you have already decided, before you rely on it.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the steps and the arrows |
| `components/` | building the file, lining up the register, and deciding who has to look (comparing the answers is in the shared library) |
| `prompts/` | first version of the reading prompt |
| `fixtures/` | the made-up papers: PDFs, and three lists of shareholders as text files |
| `tests/cases.yaml` | the test set |
