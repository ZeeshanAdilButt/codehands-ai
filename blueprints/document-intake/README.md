# Document intake: contracts and forms to structured data

**For:** law and property firms, insurers, HR and recruiting teams, builders, finance and operations teams, anyone who receives contracts or forms as files.

## The problem

Someone opens every contract or form, reads it, and retypes dates, names and amounts into a spreadsheet or system. It is slow, and a mistyped date or a missed renewal costs more than the typing ever saved.

## What this does

1. A file arrives (upload, shared folder, forwarded email). The original is kept.
2. The workflow **reads the text** and works out what kind of document it is: a contract, a form, or something else.
3. It **extracts the fields** you care about for that type, each with a type (text, number, date, yes or no) and a flag for whether it is required. Contract: parties, effective date, term in months, auto renewal, fee, governing law. Form: applicant, email, phone, requested start, agreement to terms.
4. If a required field is missing, it **looks again** and is told which ones (a date is often in a footer). After the second look it gives up and lists what is still missing.
5. **Nothing missing and reading is sure (80 percent or more):** the record is stored, with the original file name and reference.
6. **Gaps or doubt:** the back office sees the extracted fields, fills what is missing, and approves, or rejects the document.
7. **Neither a contract nor a form:** left alone. Nothing is stored.

## Where a person is asked

| When | Who | What they decide |
| --- | --- | --- |
| A required field is missing, or confidence is under 80 percent | back office | fill the gaps and approve, or reject |

## What you connect

| Connection | What for | Access |
| --- | --- | --- |
| `records` | storing the structured record | write, with an idempotency key |

## What you can tune

- Which fields each document type has: the `fields` list on the `extract_contract` and `extract_form` boxes. Add a field with a name, a label as it appears in the documents, a type and whether it is required. No code.
- Add another document type: copy a read box, give it its own fields, add the class to the `kind` box.
- The confidence bar in the `complete` rules.
- Prompts (`prompts/`), changed in the Prompts screen with no deploy.

This version reads text, CSV and HTML files. A scanned PDF or an image needs a reader component in front of the `text` box (a builder job).

## How we test it

`tests/cases.yaml` holds seven synthetic documents: a clean contract, a clean form, a contract with its date in the footer, a contract with no fee (waits, filled and stored, and rejected), and a meeting memo that is neither. They run end to end in the demo engine with a fake model and a fake records system. Nothing leaves the machine. Run them with `pnpm vitest run tests/blueprints.test.ts`.

## Files

| File | What it is |
| --- | --- |
| `blueprint.yaml` | title, business types, systems needed, interview questions |
| `workflow.yaml` | the boxes and arrows, including the field lists |
| `components/` | store record (the box that extracts the fields is in the shared library) |
| `prompts/` | first versions of the two prompts |
| `fixtures/` | synthetic documents |
| `tests/cases.yaml` | the test set |
