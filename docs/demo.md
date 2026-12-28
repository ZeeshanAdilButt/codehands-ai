# Show it to somebody in fifteen minutes

A script for showing Code Hands AI to people who have not seen it. It has three parts, and each one ends with something they can see.
You need no real mailbox, ERP or help desk: the systems in it are practice systems on your own computer.

## The day before

1. On **Home**, choose Claude Code or Codex if you want real answers. Each step then counts toward the limit of your plan. Without it, practice answers are used: they are free and always the same. Parts 1 and 2 work with them. In part 3, Ask AI needs Claude Code or Codex.
2. Open the order workflow. In the side menu, under **Workflows**, it is called `order-intake` in the desktop app and `northwind-supplies` when you start from the source code.
3. In the tab **Try and change**, open the list under **Try it with**. The samples may be there already: each name starts with **Blueprint sample:**, and the closed list cuts off the longer ones. If there are none, scroll down to **This workflow has no sample yet** and press **Add the samples**.
   If it says **Code Hands AI came with a newer version of this example**, press **Use the newer version**. An app that was installed before keeps the old steps until you do.
4. Go through all three parts twice, on the computer you will use, with the answers you will give.
5. Finish what still waits in **Review**, so that the new order is easy to find.
6. If every page says **You still use the password made at the first start**, press **Change the password**.

Just before you start, run part 1 once. If the plan has reached its limit, you find out then and not in front of people. If Codex is your second choice, press **Test** for it in AI settings on the same day.

## Part 1: an order nobody has to touch (3 minutes)

**Say:** "A customer sends an order by email. Today somebody opens the file and types it into the ERP. Let us see what happens here."

1. Open the order workflow and stay in **Try and change**.
2. Under **Try it with**, choose **clean order is created without a person** and press **Run**.
3. Go down the steps slowly. The email was sorted as an order. The file was read. The customer, the products and the prices were checked against the ERP. Then it looked whether the order has a number and whether we had it before. The order was created, and the last step shows its number.

**Say:** "The AI only did two of these steps: it sorted the email and it read the file. The checks are normal code, so they give the same result every time."

## Part 2: an order that is not right (5 minutes)

**Say:** "Now the same thing with a mistake in the order. The important question is what the system does when it is not sure."

1. Choose **unknown product goes to the order desk and waits** and press **Run**.
2. It says **Needs you**. Press **Answer**, which opens it in Review.
3. Show the email on one side and what was read on the other. To show the file, press its name, `po-2210.txt`, under **Attachments**. It opens over the page; close it with **Close**. The product `WIDGET-9` does not exist in the ERP.
4. In the line with `WIDGET-9`, press the bin icon at the end of the line. Change **Total** from 225 to 180.
5. Press **Approve with 2 corrections**, then open **Runs** and the run at the top. The order was created with the corrected line and total, and the page names who approved it. `WIDGET-9` is still listed under **Read the order**, because that is what was read. What was changed is behind **See the corrections**, lower on the page.

**Say:** "It did not guess and it did not fail. It asked a person, and it kept the correction, so we can use it to make the workflow better."

## Part 3: a new workflow from a description (6 minutes)

**Say:** "This one was already there. Now we make a new one by describing the work."

1. Open **Ask AI** and press **Support questions**. It fills in a description. Press **Start**.
2. Answer the questions. Ask AI can word them differently each time, so read them before you answer. For the question about where emails arrive, this answer works: "The emails arrive at our support address and we work on them in our help desk. The suggested reply should go on the ticket there." If it asks where the help articles are, this works: "In our help center, and we keep them up to date." It may then ask more, for example about refunds, the tone of replies or a sample email. You can leave those unanswered. If it asks who handles the rest, this fits the example: "Senior support looks at everything that is not a common question." Naming other people, for example finance, changes the steps.
3. Say that an outage is urgent. It may not ask about payment problems. Do not add them, because then the billing question also stops for a person.
4. Press **Write the workflow**. If it asks **Write it with open topics?**, press **Write it anyway**. The open points are listed in the README it writes.
5. Press **See the code**. Show the workflow file, the two prompts and the tests: they are files you can read and keep. The code of each step is marked **built in**.
6. Open **Try and change**. If it says that the draft is older than your files, press **Deploy as draft** first. This happens when you made the same workflow before, while practising.
7. Choose **a password question gets a suggested reply** and press **Run**. The reply is put on the ticket. Then run **an outage goes to senior support and waits**: it stops for a person.

**Say:** "What you get is a folder with the steps, the prompts and the tests. It is yours, and it runs on your own computer."

## A second example, if there is time (8 minutes)

Expense claims, from the receipt to the row of a table: a claim that goes through by itself, one that finance corrects, a receipt with a hidden note for the AI, and one sentence of a prompt changed and made live. The steps, and what to set up the day before, are in [its README](../clients/demo-shop/expense-claims/README.md).

## If something goes wrong

| What you see | What to do |
| --- | --- |
| The limit of your plan is reached | Go to **Settings**, then AI settings, and choose the other program or practice answers. Then press **Change it too** and **Change**, because the order workflow is live and keeps the old one until you do |
| Ask AI still uses the program that has no answers left | Ask AI has its own choice. On the **Ask AI** page, choose the other program under **Ask with** |
| Ask AI fails at once with Codex | It uses the model from your own Codex settings, and your plan may not have that model. Go to **Settings**, then AI settings, and write a model that you have in **Codex CLI model** |
| It says **The check found 1 problem** and there is no **See the code** | Ask AI changed the steps of the example. Open the workflow you made when you practised. If you have time, make a new one and write "Please keep the steps of the example as they are." in **Anything else to add?** before you press **Send** |
| Ask AI takes longer than a minute | Keep talking about part 2. Nothing is lost while it thinks |
| Ask AI cannot answer | Open the support workflow you made when you practised, and go on from step 5 |
| A run stops at a connection that is missing | You answered that you have only a mailbox. Use the workflow from your practice |

## Questions people ask

- **Does it change anything in our systems?** Not in this demo. The page says "a practice system" where it wrote the order.
- **What does it cost?** With Claude Code or Codex it counts toward the plan you already have. With an API key, every run shows its cost.
- **What if the text in an email tells the AI to do something else?** The prompts say that an email is only data, and the checks after it are code. Large orders still go to a person.
- **Can we change a prompt?** Yes. Change it in **Try and change**, run the same order again and see what is different. Save it as a new version when you like it, and go back to the older one at any time.
