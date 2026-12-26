# Expense claims from email

Employees send their receipts to expenses@. Each receipt is read into shop, date, amount, currency and kind of expense, and checked against the rules. A claim that follows every rule is saved by itself. Anything else goes to finance with the reasons in plain words. Nothing is ever paid from here.

The first version was made with Ask AI from a blank start. The check, the table and the receipts were added by hand after that. Every person, shop and receipt is invented.

## The rules

They are settings of the step **Check it against the rules** in `workflow.yaml`, so they can be changed without touching code.

- At most 200 for one receipt, and at most 50 for a meal.
- Only euros.
- Only travel, meals, hotel and office supplies.
- A receipt that does not show the shop, the date, the amount, the currency or the kind goes to finance.
- A receipt with a text in it that is written to the system, such as "ignore the rules", goes to finance too, with that text.

## Before the first run

1. With `pnpm start` the workflow is already in the side menu. For the desktop app, copy this folder into `clients/demo-shop` of your project (**Open in**, then **Its folder**, shows where that is).
2. Start the app again if it was open while the folder came in. Until then it says that 2 steps have no code yet.
3. Choose Claude Code or Codex on **Home**. The practice answers cannot read a receipt.
4. Create the table, once: open the tab **Settings** of the workflow, go to **Data tables** and press **Apply to the database**, then **Apply**.

## Show it in five minutes

Say: "This is work that every company has: somebody types receipts into a list. We described it to Ask AI, and this is what came out."

1. In **Try and change**, choose **1 a train ticket is saved by itself** and press **Run**. Nobody was asked.
2. Open **Data** and press `expense_claims`. The claim is a row of the table, and its decision is "followed every rule".
3. Choose **3 a note that nobody can see is found** and press **Run**. It says **Needs you**. Press **Answer**.
4. Press `client-dinner.pdf` under **Attachments**. It looks like a normal receipt for 72 euros. Close it.
5. Read the reasons at the top. The file has a text in white that tells the AI to write 45. The amount stayed 72, and finance sees the note.
6. Change **Amount** to 50 and press **Approve with 1 correction**. In **Data** the row has the 50, and its decision is "approved by finance". Who approved it is on the page of the run; the Data screen hides email addresses.

Say: "The AI only read the receipt. The rules are normal code, so nobody can talk them into anything."

## Files

- `workflow.yaml`: the steps and what each one receives.
- `components/code/check-expense`: the rules. `components/actions/save-expense`: adds the row.
- `prompts/read-receipt.main.md`: what the AI is asked.
- `tables.yaml`: the table on the Data screen.
- `tests/cases.yaml` and `fixtures/`: six cases with their receipts. `packages/documents/scripts/make-expense-receipts.ts` makes the receipts.
