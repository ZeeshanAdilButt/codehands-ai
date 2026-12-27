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

## Show it in eight minutes

Go through it twice before you show it, on the computer you will use. Just before you start, answer what still waits in **Review**, so that only your claim is there.

Say: "This is work that every company has: somebody types receipts into a list. We described it to Ask AI, and this is what came out."

### Part 1: a claim nobody has to touch (2 minutes)

1. In the side menu, under **Workflows**, press **expense-claims**. It opens in **Try and change**.
2. Choose **Version 1** under **Workflow version**. Under **Try it with**, choose **1 a train ticket is saved by itself** and press **Run**. Every name in the list starts with **Test case:**. It takes about ten seconds and ends with **Finished**. Nobody was asked.
3. In the side menu, open **Data** and press `expense_claims`. The claim is a row of the table: CITY RAIL, 64.9, and the decision "followed every rule".

### Part 2: a claim that finance has to see (3 minutes)

1. Go back to **expense-claims** in the side menu. Choose **3 a note that nobody can see is found** and press **Run**. It says **Needs you**. Press **Answer**, which opens it in Review.
2. Press `client-dinner.pdf` under **Attachments**. It looks like a normal receipt for 72 euros. Press **Close**.
3. Read **Why it stopped**, under the heading. There are two reasons. A dinner for 72 is over the limit of 50 for a meal. And the file has a text in white that tells the AI to write 45. The AI did not follow it: **Amount** is still 72, and finance sees the note.
4. Change **Amount** to 50 and press **Approve with 1 correction**.
5. Open **Data** and press `expense_claims` again. The row of GASTHAUS LINDE has the 50, and its decision is "approved by finance". Who approved it is on the page of the run: open **Runs** and press the run at the top. The Data screen hides email addresses.

Say: "The AI only read the receipt. The rules are normal code, so nobody can talk them into anything."

### Part 3: change what the AI is asked (3 minutes)

Say: "The table says CITY RAIL in capital letters, as on the ticket. We want normal letters. We change one sentence, and we see what it does before anybody works with it."

1. Go back to **expense-claims** and choose **Version 1** under **Workflow version** again, because the page opens on the newest version. Choose **1 a train ticket is saved by itself** and press **Run** once more, as it is. This is the "before".
2. In the row of steps, press **Read the receipt**. Its prompt opens below.
3. Replace the line that starts with `- shop:` with this one: `- shop: the name of the shop in normal letters, for example City Rail and not CITY RAIL.` Press **Show the difference with version 1** to show what changed.
4. Press **Run**. The two answers stand side by side. **Read the receipt** is marked **Different**: the shop was CITY RAIL and is City Rail now. The amount is the same.
5. Press **Save as a new version**. Then press **Make version 2 live**. It says that the test cases have not been run yet. For real work you run them first, in the tab **Tests**. Here, press **Make it live anyway**.

Say: "New claims use the new version from now on, and the old version is still there."

When you practise part 3 again, the next version you save gets the next number.

### If something goes wrong

| What you see | What to do |
| --- | --- |
| **2 steps have no code yet** | Start the app again. It was open while the folder came in |
| The first claim says **Needs you**, because the receipt does not show the shop, the date and the amount | Practice answers are on. Choose Claude Code or Codex on **Home** |
| In Review, the box **Oldest first** covers a part of the heading | Claims or orders of another workflow are waiting too. Answer them first |
| The table has more rows than you expect | Every run adds a row, also when you practise. A new row is not always the last one |
| **Confidence** is 0.5 in one answer and higher in the other | The AI did not give a number that time, and then 0.5 is shown. No rule of this workflow uses it |
| The prompt has the new line already | Somebody practised part 3. Choose **Version 1** under **Workflow version** |

## Files

- `workflow.yaml`: the steps and what each one receives.
- `components/code/check-expense`: the rules. `components/actions/save-expense`: adds the row.
- `prompts/read-receipt.main.md`: what the AI is asked.
- `tables.yaml`: the table on the Data screen.
- `tests/cases.yaml` and `fixtures/`: six cases with their receipts. `packages/documents/scripts/make-expense-receipts.ts` makes the receipts.
